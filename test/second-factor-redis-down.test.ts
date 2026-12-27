import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { eq } from 'drizzle-orm'

// as in redis-down.test.ts: a redis nobody listens on, set before the app is imported, so every rate limiter lets everything
// through and only the count in the database is left (docs/specs/06-admin-mfa.md, M6, rows 5 and 13)
process.env.REDIS_URL = 'redis://127.0.0.1:1'

const { captureLogs, Client, codeFrom, createAdmin, freshCode, mailsTo, resetDatabase, sessionsOf, startApp } = await import('./helpers.js')
const { closeRateLimitStore } = await import('../src/app/middlewares/rate-limit.js')
const { logger } = await import('../src/utils/logger.js')
const { db } = await import('../src/db/index.js')
const { auditEventsTable, userTotpTable } = await import('../src/db/schema.js')

const baseUrl = await startApp()
after(closeRateLimitStore)
beforeEach(resetDatabase)

const attempt = (user: {email: string, password: string}, code: string) => new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: user.password, code})

// different codes, none of them right anywhere near now
function wrongCodes(secret: Buffer, count: number) {
  const right = new Set([-3, -2, -1, 0, 1, 2, 3].map((away) => codeFrom(secret, away)))
  return Array.from({length: count + 7}, (_, index) => String(200_000 + index)).filter((code) => !right.has(code)).slice(0, count)
}

async function countOf(action: string) {
  return (await db.select().from(auditEventsTable).where(eq(auditEventsTable.action, action))).length
}

test('row 5: after five wrong codes the sixth is refused even when right, and one email is sent', async () => {
  const admin = await createAdmin()
  const log = captureLogs(logger)
  try {
    for(const code of wrongCodes(admin.secret, 5)) {
      await attempt(admin, code)
    }
  } finally {
    log.restore()
  }
  // what an alert looks for (docs/specs/08-launch.md, B7)
  assert.deepEqual(log.entries().filter(({msg}) => msg === 'mfa locked').map(({userId, where}) => ({userId, where})), [{userId: admin.id, where: 'sign_in'}])
  for(let round = 0; round < 3; round++) {
    const response = await attempt(admin, await freshCode(admin))
    assert.equal(response.status, 429)
    assert.equal(response.body.code, 'MFA_LOCKED')
  }
  assert.deepEqual(await sessionsOf(admin.id), [])
  assert.equal(mailsTo(admin.email).length, 1)
  assert.equal(await countOf('mfa_locked'), 1)
})

test('row 13: of 200 different codes sent at once, five are checked', async () => {
  const admin = await createAdmin()
  const answers = await Promise.all(wrongCodes(admin.secret, 200).map((code) => attempt(admin, code)))

  const codes = answers.map(({body}) => body.code)
  assert.equal(codes.filter((code) => code === 'MFA_INVALID').length, 4)
  assert.equal(codes.filter((code) => code === 'MFA_LOCKED').length, 196)
  // an event is written for every code that was compared and found wrong
  assert.equal(await countOf('mfa_failed'), 5)
  assert.equal(await countOf('mfa_locked'), 1)
  assert.equal(mailsTo(admin.email).length, 1)
  const [factor] = await db.select().from(userTotpTable).where(eq(userTotpTable.userId, admin.id))
  assert.equal(factor?.failedAttempts, 5)
})
