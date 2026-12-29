import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { beforeEach, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import express from 'express'

import { generateRefreshToken } from '../src/app/auth/utils/jwt-token.js'
import { db } from '../src/db/index.js'
import { auditEventsTable, sessionsTable, usersTable } from '../src/db/schema.js'
import { Client, createUser, lastMailTo, mailsTo, resetDatabase, sessionsOf, sha256, signIn, startApp } from './helpers.js'
import { untilBlocked } from './oidc-app.js'

// a refresh token that was already replaced coming back means two parties may hold one sign-in, so that session ends
const baseUrl = await startApp()

beforeEach(resetDatabase)

const SUBJECT = 'We signed one of your devices out'

const reuseEvents = () => db.select().from(auditEventsTable).where(eq(auditEventsTable.action, 'session_reuse_detected'))
const reuseMails = (email: string) => mailsTo(email).filter(({subject}) => subject === SUBJECT)

// makes the last renewal of every session of this account older than the minute a lost race is forgiven for
async function age(userId: string) {
  await db.update(sessionsTable).set({lastUsedAt: new Date(Date.now() - 61_000)}).where(eq(sessionsTable.userId, userId))
}

// a signed-in browser, and a copy of its cookies taken before it renewed them: the copy's token has been replaced
async function renewed() {
  const user = await createUser()
  const browser = await signIn(baseUrl, user)
  const copy = browser.clone()
  assert.equal((await browser.post('/auth/refresh')).status, 200)
  return {user, browser, copy}
}

function assertSignedOut(response: {status: number, body: any}, client: Client) {
  assert.equal(response.status, 401)
  assert.equal(response.body.code, undefined)
  assert.equal(client.cookie('refresh_token'), undefined)
  assert.equal(client.cookie('access_token'), undefined)
}

describe('a replaced refresh token that comes back', () => {
  test('after a minute, ends its session, the newest token with it', async () => {
    const {user, browser, copy} = await renewed()
    await age(user.id)

    assertSignedOut(await copy.post('/auth/refresh'), copy)

    assert.deepEqual(await sessionsOf(user.id), [])
    assert.equal((await browser.get('/auth/me')).status, 401)
    assert.deepEqual((await reuseEvents()).map(({actorId, targetId}) => ({actorId, targetId})), [{actorId: null, targetId: user.id}])
  })

  test('two renewals back, ends the session even within the minute', async () => {
    const {user, browser, copy} = await renewed()
    assert.equal((await browser.post('/auth/refresh')).status, 200)

    assertSignedOut(await copy.post('/auth/refresh'), copy)
    assert.deepEqual(await sessionsOf(user.id), [])
    assert.equal((await reuseEvents()).length, 1)
  })

  test('within a minute of being replaced, is a lost race: try again', async () => {
    const {user, copy} = await renewed()

    const response = await copy.post('/auth/refresh')

    assert.equal(response.status, 401)
    assert.equal(response.body.code, 'SESSION_RENEWED')
    assert.equal((await sessionsOf(user.id)).length, 1)
    assert.equal((await reuseEvents()).length, 0)
  })

  test('at a session renewed before the replaced token was kept, ends nothing', async () => {
    const {user, copy} = await renewed()
    await db.update(sessionsTable).set({previousRefreshTokenHash: null}).where(eq(sessionsTable.userId, user.id))
    await age(user.id)

    const response = await copy.post('/auth/refresh')

    assert.equal(response.body.code, 'SESSION_RENEWED')
    assert.equal((await sessionsOf(user.id)).length, 1)
    assert.equal((await reuseEvents()).length, 0)
  })

  test('ten times at once, is one ending, one event and one mail, and other devices stay', async () => {
    const {user, copy} = await renewed()
    const phone = await signIn(baseUrl, user)
    await age(user.id)

    const answers = await Promise.all(Array.from({length: 10}, () => {
      const tab = copy.clone()
      tab.userAgent = 'somewhere-else'
      return tab.post('/auth/refresh')
    }))

    assert.deepEqual([...new Set(answers.map(({status}) => status))], [401])
    assert.equal((await reuseEvents()).length, 1)
    assert.equal(reuseMails(user.email).length, 1)
    assert.equal((await sessionsOf(user.id)).length, 1)
    assert.equal((await phone.post('/auth/refresh')).status, 200)
  })

  // the same, with the order forced: all of them have found the row before any can delete it
  test('by several that reach the row together, is still one event and one mail', async () => {
    const {user, copy} = await renewed()
    await age(user.id)

    let answers: Promise<{status: number}[]> | undefined
    await db.transaction(async (tx) => {
      await tx.select().from(sessionsTable).where(eq(sessionsTable.userId, user.id)).for('update')
      answers = Promise.all(Array.from({length: 3}, () => {
        const tab = copy.clone()
        tab.userAgent = 'somewhere-else'
        return tab.post('/auth/refresh')
      }))
      await untilBlocked(3)
    })

    assert.deepEqual((await answers!).map(({status}) => status), [401, 401, 401])
    assert.equal((await reuseEvents()).length, 1)
    assert.equal(reuseMails(user.email).length, 1)
  })
})

describe('telling the owner', () => {
  test('with no address on either side, is not taken for the same browser', async () => {
    const {user, copy} = await renewed()
    await db.update(sessionsTable).set({ipAddress: null}).where(eq(sessionsTable.userId, user.id))
    await age(user.id)
    // http always gives the app an address, so it is taken away
    const address = Object.getOwnPropertyDescriptor(express.request, 'ip')!
    Object.defineProperty(express.request, 'ip', {configurable: true, get: () => undefined})
    try {
      await copy.post('/auth/refresh')
    } finally {
      Object.defineProperty(express.request, 'ip', address)
    }

    assert.deepEqual((await reuseEvents()).map(({details}) => details), [{sameBrowser: false}])
    assert.equal(reuseMails(user.email).length, 1)
  })

  test('the same browser at the same address gets no mail, and the event says so', async () => {
    const {user, copy} = await renewed()
    await age(user.id)

    await copy.post('/auth/refresh')

    assert.equal(reuseMails(user.email).length, 0)
    assert.deepEqual((await reuseEvents()).map(({details}) => details), [{sameBrowser: true}])
  })

  // each returns the replaced token in the hands of someone who differs in one way only
  for(const [what, holderOf] of [
    ['another browser', (copy: Client) => Object.assign(copy.clone(), {userAgent: 'another-browser'})],
    ['another address', (copy: Client) => {
      const elsewhere = new Client(baseUrl)
      elsewhere.setCookie('refresh_token', copy.cookie('refresh_token')!)
      return elsewhere
    }],
  ] as const) {
    test(`from ${what}, mails the owner what renewed the session last`, async () => {
      const {user, browser, copy} = await renewed()
      await age(user.id)

      await holderOf(copy).post('/auth/refresh')

      assert.deepEqual((await reuseEvents()).map(({details}) => details), [{sameBrowser: false}])
      assert.equal(reuseMails(user.email).length, 1)
      const mail = lastMailTo(user.email)
      assert.ok(mail.text.includes(browser.ip), 'the address of the last renewal')
      assert.ok(mail.text.includes('/forgot-password'), 'a way to reset the password')
    })
  }
})

describe('a token that is not this session\'s reused one', () => {
  test('one naming another account\'s session ends nothing', async () => {
    const {user} = await renewed()
    const other = await createUser()
    await age(user.id)
    const [session] = await sessionsOf(user.id)
    const client = new Client(baseUrl)
    client.setCookie('refresh_token', generateRefreshToken({userId: other.id, sid: session!.id}))

    assertSignedOut(await client.post('/auth/refresh'), client)

    assert.equal((await sessionsOf(user.id)).length, 1)
    assert.equal((await reuseEvents()).length, 0)
  })

  test('one of a session that has ended records nothing', async () => {
    const {user, browser, copy} = await renewed()
    await age(user.id)
    assert.equal((await browser.post('/auth/logout')).status, 200)

    assertSignedOut(await copy.post('/auth/refresh'), copy)
    assert.equal((await reuseEvents()).length, 0)
  })

  test('one of a session that has expired records nothing', async () => {
    const {user, copy} = await renewed()
    await db.update(sessionsTable).set({expiresAt: new Date(Date.now() - 1000), lastUsedAt: new Date(Date.now() - 61_000)}).where(eq(sessionsTable.userId, user.id))

    assertSignedOut(await copy.post('/auth/refresh'), copy)
    assert.equal((await reuseEvents()).length, 0)
  })
})

describe('signing in or verifying in a browser that holds a session', () => {
  async function unverified() {
    const user = await createUser({verified: false})
    const token = randomBytes(32).toString('hex')
    await db.update(usersTable).set({emailVerificationToken: sha256(token), emailVerificationTokenExpiry: new Date(Date.now() + 60_000)}).where(eq(usersTable.id, user.id))
    return {...user, verify: (client: Client) => client.post(`/auth/verify-email/${token}`, {password: user.password})}
  }

  test('a sign-in with the token just replaced leaves one session, and calls it no reuse', async () => {
    const {user, copy} = await renewed()

    assert.equal((await copy.post('/auth/sign-in', {email: user.email, password: user.password})).status, 200)

    assert.equal((await sessionsOf(user.id)).length, 1)
    assert.equal((await reuseEvents()).length, 0)
  })

  test('verifying another email with the token just replaced ends the session it belonged to', async () => {
    const {user, copy} = await renewed()
    const second = await unverified()

    assert.equal((await second.verify(copy)).status, 200)

    assert.deepEqual(await sessionsOf(user.id), [])
    assert.equal((await sessionsOf(second.id)).length, 1)
    assert.equal((await reuseEvents()).length, 0)
  })

  test('a sign-in after a renewal, with the current token, is no reuse however long after', async () => {
    const {user, browser} = await renewed()
    await age(user.id)

    assert.equal((await browser.post('/auth/sign-in', {email: user.email, password: user.password})).status, 200)

    assert.equal((await sessionsOf(user.id)).length, 1)
    assert.equal((await reuseEvents()).length, 0)
  })

  test('a copied token renewed elsewhere is found when the owner signs in again', async () => {
    const {user, copy} = await renewed()
    await age(user.id)
    copy.userAgent = 'the-owner'

    assert.equal((await copy.post('/auth/sign-in', {email: user.email, password: user.password})).status, 200)

    assert.equal((await sessionsOf(user.id)).length, 1)
    assert.equal((await reuseEvents()).length, 1)
    assert.equal(reuseMails(user.email).length, 1)
  })

  test('and when an email is verified there', async () => {
    const {user, copy} = await renewed()
    const second = await unverified()
    await age(user.id)
    copy.userAgent = 'the-owner'

    assert.equal((await second.verify(copy)).status, 200)

    assert.deepEqual(await sessionsOf(user.id), [])
    assert.equal((await reuseEvents()).length, 1)
    assert.equal(reuseMails(user.email).length, 1)
  })
})
