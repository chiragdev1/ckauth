import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import bcrypt from 'bcrypt'
import { eq, sql } from 'drizzle-orm'
import type { Request, Response } from 'express'

import { requireRecentReauth, requireSecondFactor } from '../src/app/admin/middleware.js'
import { resetTotpKeyForTests } from '../src/app/auth/utils/totp-secret.js'
import { db } from '../src/db/index.js'
import { auditEventsTable, sessionsTable, userTotpTable, usersTable } from '../src/db/schema.js'
import { ApiError } from '../src/utils/api-error.js'
import { Client, codeFrom, createAdmin, freshCode, mailsTo, resetDatabase, sessionsOf, sha256, signIn, startApp } from './helpers.js'
import { untilBlocked } from './oidc-app.js'

// POST /admin/reauth: a right password and code start a new session on that device, in place of the one the request came with
const baseUrl = await startApp()

beforeEach(resetDatabase)
afterEach(() => mock.restoreAll())

type Admin = Awaited<ReturnType<typeof createAdmin>>

const ENDED = 'Session has ended'
const REUSE_SUBJECT = 'We signed one of your devices out'

const confirm = (client: Client, admin: Admin, code: string, password = admin.password) => client.post('/admin/reauth', {password, code})
const invite = (client: Client, email = 'invited@ckauth.test') => client.post('/admin/users', {firstName: 'Nia', email})
const eventsNamed = (action: string) => db.select().from(auditEventsTable).where(eq(auditEventsTable.action, action))
const factorOf = async (userId: string) => (await db.select().from(userTotpTable).where(eq(userTotpTable.userId, userId)))[0]!
const sidOf = (client: Client) => JSON.parse(Buffer.from(client.cookie('access_token')!.split('.')[1]!, 'base64url').toString()).sid as string
const ageSession = (id: string, ms: number) => db.update(sessionsTable).set({lastUsedAt: new Date(Date.now() - ms)}).where(eq(sessionsTable.id, id))

async function signedInAdmin() {
  const admin = await createAdmin()
  const browser = await signIn(baseUrl, admin)
  const [session] = await sessionsOf(admin.id)
  return {admin, browser, session: session!}
}

// runs meanwhile between the next request's password compare and whatever that request does with the answer
function afterCompare(meanwhile: () => Promise<unknown>) {
  const compare = bcrypt.compare.bind(bcrypt) as (data: string, hash: string) => Promise<boolean>
  const held = mock.method(bcrypt, 'compare', (async (data: string, hash: string) => {
    held.mock.restore()
    const matches = await compare(data, hash)
    assert.equal(matches, true, 'the held request should have had the right password')
    await meanwhile()
    return matches
  }) as any)
}

// holds the session's row while the requests are sent, so each stops where it needs that row, in the order they were sent.
// beforeRelease runs while all of them wait
async function whileHeld<T extends unknown[]>(sessionId: string, requests: {[K in keyof T]: () => Promise<T[K]>}, beforeRelease?: () => Promise<void>): Promise<T> {
  const sent: Promise<unknown>[] = []
  await db.transaction(async (tx) => {
    await tx.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId)).for('update')
    for(const request of requests) {
      sent.push(request())
      await untilBlocked(sent.length)
    }
    await beforeRelease?.()
  })
  return await Promise.all(sent) as T
}

type Answer = Awaited<ReturnType<Client['post']>>

describe('confirming', () => {
  test('ends the session before: its cookies open nothing, and the browser that confirmed goes on', async () => {
    const {admin, browser} = await signedInAdmin()
    const before = browser.clone()

    assert.equal((await confirm(browser, admin, await freshCode(admin))).status, 200)

    assert.equal((await before.get('/auth/me')).status, 401)
    assert.equal((await before.get('/admin/stats')).status, 401)
    assert.equal((await invite(before)).status, 401)
    assert.equal((await before.post('/auth/refresh')).status, 401)
    assert.equal((await db.select().from(usersTable)).length, 1, 'someone was invited')

    assert.equal((await browser.get('/auth/me')).status, 200)
    assert.equal((await browser.get('/admin/stats')).status, 200)
    assert.equal((await invite(browser)).status, 201)
    assert.equal((await browser.post('/auth/refresh')).status, 200)
  })

  test('sets both cookies as sign-in does, for one new session, and says only when it runs out', async () => {
    const admin = await createAdmin()
    const browser = new Client(baseUrl)
    const signedIn = await browser.post('/auth/sign-in', {email: admin.email, password: admin.password, code: await freshCode(admin)})
    const [first] = await sessionsOf(admin.id)
    const cookies = [browser.cookie('access_token'), browser.cookie('refresh_token')]

    const response = await confirm(browser, admin, await freshCode(admin))

    assert.equal(response.status, 200)
    assert.deepEqual(Object.keys(response.body.data), ['expiresAt'])
    // everything but the value and the time it ends
    const shapeOf = ({setCookies}: Answer) => setCookies.filter((line) => /^(access|refresh)_token=/.test(line))
      .map((line) => line.replace(/=[^;]*/, '').replace(/Expires=[^;]*/i, 'Expires')).sort()
    assert.equal(shapeOf(response).length, 2)
    assert.deepEqual(shapeOf(response), shapeOf(signedIn))
    assert.equal(response.setCookies.length, 2, 'another cookie was set')
    assert.notEqual(browser.cookie('access_token'), cookies[0])
    assert.notEqual(browser.cookie('refresh_token'), cookies[1])

    const sessions = await sessionsOf(admin.id)
    assert.equal(sessions.length, 1)
    assert.notEqual(sessions[0]!.id, first!.id)
    assert.equal(sidOf(browser), sessions[0]!.id)
    assert.equal(sessions[0]!.refreshTokenHash, sha256(browser.cookie('refresh_token')!))
    const list = (await browser.get('/auth/sessions')).body.data
    assert.deepEqual(list.map(({id, current}: {id: string, current: boolean}) => ({id, current})), [{id: sessions[0]!.id, current: true}])
  })

  test('marks the new session with this code and this confirmation', async () => {
    const {admin, browser, session} = await signedInAdmin()
    // far enough back that the two times can't be equal by chance
    const earlier = new Date(Date.now() - 60_000)
    await db.update(sessionsTable).set({mfaVerifiedAt: earlier}).where(eq(sessionsTable.id, session.id))

    const response = await confirm(browser, admin, await freshCode(admin))

    const [after] = await sessionsOf(admin.id)
    assert.ok(after!.mfaVerifiedAt! > earlier)
    assert.equal(after!.reauthenticatedAt!.getTime() + 15 * 60_000, new Date(response.body.data.expiresAt).getTime())
  })

  test('leaves another device signed in, and unconfirmed', async () => {
    const {admin, browser} = await signedInAdmin()
    const laptop = await signIn(baseUrl, admin)

    assert.equal((await confirm(browser, admin, await freshCode(admin))).status, 200)

    assert.equal((await laptop.get('/admin/stats')).status, 200)
    const refused = await invite(laptop)
    assert.deepEqual([refused.status, refused.body.code], [403, 'REAUTH_REQUIRED'])
  })

  test('with the most sessions an account can have, costs no other device its own', async () => {
    const {admin, browser} = await signedInAdmin()
    const others = Array.from({length: 9}, (_, i) => ({
      id: randomUUID(), userId: admin.id, refreshTokenHash: sha256(randomBytes(8).toString('hex')),
      expiresAt: new Date(Date.now() + 60_000), lastUsedAt: new Date(Date.now() - (i + 1) * 1000),
    }))
    await db.insert(sessionsTable).values(others)

    assert.equal((await confirm(browser, admin, await freshCode(admin))).status, 200)

    const left = (await sessionsOf(admin.id)).map(({id}) => id)
    assert.equal(left.length, 10)
    assert.deepEqual(others.filter(({id}) => !left.includes(id)), [])
  })
})

describe('a refused or failed confirmation', () => {
  // the same session, unmarked and working, and no cookie touched
  async function assertUntouched(response: Answer, browser: Client, admin: Admin, sessionId: string) {
    assert.deepEqual(response.setCookies, [])
    const sessions = await sessionsOf(admin.id)
    assert.deepEqual(sessions.map(({id, reauthenticatedAt}) => ({id, reauthenticatedAt})), [{id: sessionId, reauthenticatedAt: null}])
    assert.equal((await browser.get('/admin/stats')).status, 200)
    assert.equal((await eventsNamed('admin_reauth')).length, 0)
  }

  test('changes nothing: wrong password, wrong code, used code, codes locked, codes that can\'t be checked', async () => {
    const {admin, browser, session} = await signedInAdmin()
    const used = codeFrom(admin.secret)
    await db.update(userTotpTable).set({lastUsedStep: Math.floor(Date.now() / 30_000) + 1}).where(eq(userTotpTable.userId, admin.id))

    for(const [what, status, code, answer] of [
      ['wrong password', 400, undefined, () => confirm(browser, admin, used, 'not-the-password')],
      ['wrong code', 403, 'MFA_INVALID', () => confirm(browser, admin, codeFrom(admin.secret, 50))],
      ['used code', 403, 'MFA_INVALID', () => confirm(browser, admin, used)],
      ['codes locked', 429, 'MFA_LOCKED', async () => {
        await db.update(userTotpTable).set({failedAttempts: 5, lockedUntil: new Date(Date.now() + 60_000)}).where(eq(userTotpTable.userId, admin.id))
        return confirm(browser, admin, used)
      }],
      ['no key', 503, 'MFA_UNAVAILABLE', async () => {
        const key = process.env.TOTP_ENCRYPTION_KEY!
        process.env.TOTP_ENCRYPTION_KEY = randomBytes(32).toString('hex')
        resetTotpKeyForTests()
        try {
          return await confirm(browser, admin, used)
        } finally {
          process.env.TOTP_ENCRYPTION_KEY = key
          resetTotpKeyForTests()
        }
      }],
    ] as const) {
      const response = await answer()
      assert.deepEqual([response.status, response.body.code], [status, code], what)
      await assertUntouched(response, browser, admin, session.id)
    }
  })

  test('an error once the session has been ended brings it back, and the same code works afterwards', async () => {
    const {admin, browser, session} = await signedInAdmin()
    const code = await freshCode(admin)
    const secret = process.env.REFRESH_TOKEN_SECRET_KEY!

    let response: Answer
    try {
      // the new session's refresh token can't be signed
      afterCompare(async () => { delete process.env.REFRESH_TOKEN_SECRET_KEY })
      response = await confirm(browser, admin, code)
    } finally {
      process.env.REFRESH_TOKEN_SECRET_KEY = secret
    }

    assert.equal(response.status, 500)
    await assertUntouched(response, browser, admin, session.id)
    assert.equal((await confirm(browser, admin, code)).status, 200)
  })
})

describe('two tabs confirming together', () => {
  test('with one code: one new session, one event, and the other is told the code was used', async () => {
    const {admin, browser, session} = await signedInAdmin()
    const tab = browser.clone()
    const code = await freshCode(admin)

    const answers = await whileHeld<[Answer, Answer]>(session.id, [() => confirm(browser, admin, code), () => confirm(tab, admin, code)])

    assert.deepEqual(answers.map(({status, body}) => [status, body.code]), [[200, undefined], [403, 'MFA_INVALID']])
    assert.equal((await sessionsOf(admin.id)).length, 1)
    assert.equal((await eventsNamed('admin_reauth')).length, 1)
    assert.equal((await browser.get('/admin/stats')).status, 200)
  })

  test('with two codes: the later one finds its session gone, keeps its code, and succeeds with the new cookies', async () => {
    const {admin, browser} = await signedInAdmin()
    const tab = browser.clone()
    const code = await freshCode(admin)
    const nextCode = codeFrom(admin.secret, 1)
    let stepOfFirst = 0

    afterCompare(async () => {
      assert.equal((await confirm(tab, admin, code)).status, 200)
      stepOfFirst = (await factorOf(admin.id)).lastUsedStep
    })
    const held = await confirm(browser, admin, nextCode)

    assert.deepEqual([held.status, held.body.message], [401, ENDED])
    assert.deepEqual(held.setCookies, [])
    const factor = await factorOf(admin.id)
    assert.deepEqual([factor.lastUsedStep, factor.failedAttempts], [stepOfFirst, 0])
    assert.equal((await eventsNamed('admin_reauth')).length, 1)
    assert.equal((await sessionsOf(admin.id)).length, 1)

    // as the page does: the browser holds the first tab's cookies by now
    assert.equal((await confirm(tab, admin, nextCode)).status, 200)
    assert.equal((await sessionsOf(admin.id)).length, 1)
  })
})

describe('confirming while the session is renewed', () => {
  test('a renewal that was first: confirmed, and the renewed cookies end with the session', async () => {
    const {admin, browser} = await signedInAdmin()
    const tab = browser.clone()
    const code = await freshCode(admin)

    afterCompare(async () => { assert.equal((await tab.post('/auth/refresh')).status, 200) })
    assert.equal((await confirm(browser, admin, code)).status, 200)

    assert.equal((await tab.get('/auth/me')).status, 401)
    assert.equal((await tab.post('/auth/refresh')).status, 401)
    assert.equal((await sessionsOf(admin.id)).length, 1)
    assert.equal((await browser.post('/auth/refresh')).status, 200)
  })

  test('a renewal that was second: refused, and the new session works', async () => {
    const {admin, browser, session} = await signedInAdmin()
    const tab = browser.clone()
    const code = await freshCode(admin)

    const [confirmed, renewed] = await whileHeld<[Answer, Answer]>(session.id, [() => confirm(browser, admin, code), () => tab.post('/auth/refresh')])

    assert.equal(confirmed.status, 200)
    assert.deepEqual([renewed.status, renewed.body.code], [401, undefined])
    assert.equal(tab.cookie('refresh_token'), undefined)
    assert.equal((await sessionsOf(admin.id)).length, 1)
    assert.equal((await browser.post('/auth/refresh')).status, 200)
  })

  test('the refresh token from before, sent later: refused, and the new session is left alone', async () => {
    const {admin, browser} = await signedInAdmin()
    const before = browser.clone()
    const beforeToo = browser.clone()
    assert.equal((await confirm(browser, admin, await freshCode(admin))).status, 200)
    const mails = mailsTo(admin.email).length

    assert.equal((await before.post('/auth/refresh')).status, 401)
    assert.equal(before.cookie('refresh_token'), undefined)
    await ageSession(sidOf(browser), 120_000)
    assert.equal((await beforeToo.post('/auth/refresh')).status, 401)

    assert.equal((await eventsNamed('session_reuse_detected')).length, 0)
    assert.equal(mailsTo(admin.email).length, mails)
    assert.equal((await browser.get('/admin/stats')).status, 200)
  })
})

describe('confirming while the session or the password ends', () => {
  test('signed out meanwhile: no session, no event, and it isn\'t counted as a wrong password', async () => {
    const admin = await createAdmin()

    for(let attempt = 0; attempt < 5; attempt += 1) {
      const browser = await signIn(baseUrl, admin)
      const tab = browser.clone()
      const code = await freshCode(admin)
      afterCompare(async () => { assert.equal((await tab.post('/auth/logout')).status, 200) })
      const response = await confirm(browser, admin, code)

      assert.deepEqual([response.status, response.body.message], [401, ENDED])
      assert.deepEqual(response.setCookies, [])
      assert.deepEqual(await sessionsOf(admin.id), [])
    }
    assert.equal((await eventsNamed('admin_reauth')).length, 0)

    assert.equal((await confirm(await signIn(baseUrl, admin), admin, await freshCode(admin))).status, 200)
  })

  test('a password reset waits for the confirmation, then ends the session it started', async () => {
    const {admin, browser, session} = await signedInAdmin()
    const token = randomBytes(32).toString('hex')
    await db.update(usersTable).set({resetPasswordToken: sha256(token), resetPasswordTokenExpiry: new Date(Date.now() + 60_000)}).where(eq(usersTable.id, admin.id))
    const code = await freshCode(admin)

    const [confirmed, reset] = await whileHeld<[Answer, Answer]>(session.id, [
      () => confirm(browser, admin, code),
      () => new Client(baseUrl).post(`/auth/reset-password/${token}`, {newPassword: 'the-password-from-the-reset'}),
    ], async () => {
      const {rows} = await db.execute<{query: string}>(sql`select query from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)
      assert.ok(rows.some(({query}) => query.startsWith('update "users"')), 'the reset got past the lock on the account')
    })

    assert.deepEqual([confirmed.status, reset.status], [200, 200])
    assert.deepEqual(await sessionsOf(admin.id), [])
  })

  test('a password change that was second: its session is the one left, and has to confirm again', async () => {
    const {admin, browser, session} = await signedInAdmin()
    const tab = browser.clone()
    const code = await freshCode(admin)
    // the same code would be refused for that alone
    const nextCode = codeFrom(admin.secret, 1)

    const [confirmed, changed] = await whileHeld<[Answer, Answer]>(session.id, [
      () => confirm(browser, admin, code),
      () => tab.post('/auth/change-password', {currentPassword: admin.password, newPassword: 'another-secret-9', code: nextCode}),
    ])

    assert.deepEqual([confirmed.status, changed.status], [200, 200])
    const sessions = await sessionsOf(admin.id)
    assert.deepEqual(sessions.map(({id, reauthenticatedAt}) => ({id, reauthenticatedAt})), [{id: sidOf(tab), reauthenticatedAt: null}])
  })

  test('a session that ended between two checks is a 401, not a question', async () => {
    const req = {sessionId: randomUUID()} as Request
    for(const check of [requireSecondFactor, requireRecentReauth]) {
      await assert.rejects(check(req, {} as Response, () => assert.fail('let through')), (error: unknown) =>
        error instanceof ApiError && error.statusCode === 401 && error.message === ENDED)
    }
  })
})

describe('confirming with a refresh token that was replaced long ago', () => {
  for(const [who, userAgent, mails] of [['another browser', 'somewhere-else', 1], ['the same browser', undefined, 0]] as const) {
    test(`renewed by ${who}: confirmed, recorded once, and ${mails} mail`, async () => {
      const {admin, browser, session} = await signedInAdmin()
      const other = browser.clone()
      other.userAgent = userAgent
      assert.equal((await other.post('/auth/refresh')).status, 200)
      await ageSession(session.id, 61_000)

      assert.equal((await confirm(browser, admin, await freshCode(admin))).status, 200)

      assert.deepEqual((await eventsNamed('session_reuse_detected')).map(({targetId}) => targetId), [admin.id])
      assert.equal((await eventsNamed('admin_reauth')).length, 1)
      assert.equal(mailsTo(admin.email).filter(({subject}) => subject === REUSE_SUBJECT).length, mails)
      assert.equal((await other.get('/auth/me')).status, 401)
      assert.equal((await other.post('/auth/refresh')).status, 401)
      assert.equal((await invite(browser)).status, 201)
      assert.equal((await sessionsOf(admin.id)).length, 1)
    })
  }

  test('an error after that check undoes it too: the session stays, nothing is recorded and nobody is told', async () => {
    const {admin, browser, session} = await signedInAdmin()
    const other = browser.clone()
    other.userAgent = 'somewhere-else'
    assert.equal((await other.post('/auth/refresh')).status, 200)
    await ageSession(session.id, 61_000)
    const code = await freshCode(admin)
    const secret = process.env.ACCESS_TOKEN_SECRET_KEY!

    let response: Answer
    try {
      // the new session's access token can't be signed. the refresh secret would stop the check itself
      afterCompare(async () => { delete process.env.ACCESS_TOKEN_SECRET_KEY })
      response = await confirm(browser, admin, code)
    } finally {
      process.env.ACCESS_TOKEN_SECRET_KEY = secret
    }

    assert.equal(response.status, 500)
    assert.deepEqual(response.setCookies, [])
    assert.deepEqual((await sessionsOf(admin.id)).map(({id}) => id), [session.id])
    assert.equal((await eventsNamed('session_reuse_detected')).length, 0)
    assert.equal(mailsTo(admin.email).filter(({subject}) => subject === REUSE_SUBJECT).length, 0)
  })

  test('of another session: that one is not looked at', async () => {
    const {admin, browser} = await signedInAdmin()
    const laptop = await signIn(baseUrl, admin)
    const laptopSession = sidOf(laptop)
    browser.setCookie('refresh_token', laptop.cookie('refresh_token')!)
    assert.equal((await laptop.post('/auth/refresh')).status, 200)
    await ageSession(laptopSession, 61_000)

    assert.equal((await confirm(browser, admin, await freshCode(admin))).status, 200)

    assert.equal((await eventsNamed('session_reuse_detected')).length, 0)
    assert.equal((await sessionsOf(admin.id)).some(({id}) => id === laptopSession), true)
    assert.equal((await laptop.get('/auth/me')).status, 200)
  })
})
