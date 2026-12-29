import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { auditEventsTable, usersTable } from '../src/db/schema.js'
import { settled } from '../src/utils/background.js'
import { logger } from '../src/utils/logger.js'
import { captureLogs, Client, createUser, findUser, mailsTo, resetDatabase, startApp } from './helpers.js'
import { untilBlocked } from './oidc-app.js'

// forgot password, resend and a wrong password answer before doing what only an existing account needs, so the time they
// take doesn't say whether there is one
const baseUrl = await startApp()

beforeEach(resetDatabase)
afterEach(() => mock.restoreAll())

const failedSignIns = () => db.select().from(auditEventsTable).where(eq(auditEventsTable.action, 'sign_in_failed'))

// a request that gives up rather than wait, and unlike Client doesn't wait for the work behind the answer
async function answerWithin(path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body), signal: AbortSignal.timeout(3000)})
  return response.status
}

describe('the answer does not wait for the database', () => {
  for(const [path, subject, verified] of [['/auth/forgot-password', 'Reset your password', true], ['/auth/resend-verification', 'verify', false]] as const) {
    test(`${path} answers while the accounts are locked, and does its work afterwards`, async () => {
      const user = await createUser({verified})

      await db.transaction(async (tx) => {
        await tx.execute(sql`lock table users in access exclusive mode`)
        assert.equal(await answerWithin(path, {email: user.email}), 200)
        assert.equal(mailsTo(user.email).length, 0)
      })

      await settled()
      assert.equal(mailsTo(user.email).length, 1)
      assert.match(mailsTo(user.email)[0]!.subject.toLowerCase(), new RegExp(subject.toLowerCase()))
    })
  }

  test('a wrong password answers while its event cannot be written', async () => {
    const user = await createUser()

    await db.transaction(async (tx) => {
      // blocks writing, not reading
      await tx.execute(sql`lock table audit_events in exclusive mode`)
      assert.equal(await answerWithin('/auth/sign-in', {email: user.email, password: 'not-the-password'}), 401)
    })

    await settled()
    assert.equal((await failedSignIns()).length, 1)
  })
})

describe('when that work fails', () => {
  test('a wrong password is still a 401, and the failure is logged', async () => {
    const user = await createUser()
    mock.method(db, 'insert', () => { throw new Error('insert failed') })
    const log = captureLogs(logger)

    const response = await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: 'not-the-password'})
    log.restore()

    assert.equal(response.status, 401)
    assert.deepEqual(log.entries().filter(({msg}) => msg === 'background task failed').map(({task, userId}) => ({task, userId})), [{task: 'sign_in_failed event', userId: user.id}])
  })

  for(const [path, task] of [['/auth/forgot-password', 'forgot-password'], ['/auth/resend-verification', 'resend-verification']] as const) {
    test(`${path} still answers 200, and the failure is logged without the address`, async () => {
      const user = await createUser({verified: false})
      mock.method(db, 'update', () => { throw new Error('update failed') })
      const log = captureLogs(logger)

      const response = await new Client(baseUrl).post(path, {email: user.email})
      log.restore()

      assert.equal(response.status, 200)
      assert.deepEqual(log.entries().filter(({msg}) => msg === 'background task failed').map((entry) => entry.task), [task])
      assert.equal(log.lines.join('').includes(user.email), false)
    })
  }
})

describe('a reset asked for while the email is changing', () => {
  test('sends nothing to the address the account has just left', async () => {
    const user = await createUser()

    let asked: ReturnType<Client['post']> | undefined
    await db.transaction(async (tx) => {
      await tx.update(usersTable).set({email: 'moved@ckauth.test'}).where(eq(usersTable.id, user.id))
      asked = new Client(baseUrl).post('/auth/forgot-password', {email: user.email})
      await untilBlocked(1)
    })

    assert.equal((await asked!).status, 200)
    assert.equal(mailsTo(user.email).length, 0)
    assert.equal((await findUser('moved@ckauth.test'))?.resetPasswordToken, null)
  })
})
