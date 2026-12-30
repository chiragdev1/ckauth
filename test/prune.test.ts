import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { eq, sql } from 'drizzle-orm'

import { clearExpiredEmailChanges, pruneExpiredSessions } from '../src/app/auth/utils/prune.js'
import { db } from '../src/db/index.js'
import { auditEventsTable, sessionsTable, usersTable } from '../src/db/schema.js'
import { Client, createUser, findUser, lastMailTo, resetDatabase, sessionsOf, signIn, startApp, tokenFrom } from './helpers.js'

// expired personal data is deleted on time, as the privacy policy says: sessions and unconfirmed email changes
const baseUrl = await startApp()

beforeEach(resetDatabase)

const PAST = () => new Date(Date.now() - 1000)
const FUTURE = () => new Date(Date.now() + 60 * 60 * 1000)
// long ago, so a prune that moved updated_at would show
const UNTOUCHED = new Date('2026-01-02T03:04:05Z')

const expireSession = (id: string) => db.update(sessionsTable).set({expiresAt: PAST()}).where(eq(sessionsTable.id, id))

// a signed-in person with one session, whose id is returned
async function signedIn() {
  const user = await createUser()
  const client = await signIn(baseUrl, user)
  const [session] = await sessionsOf(user.id)
  assert.ok(session)
  return {user, client, sessionId: session.id}
}

// an account that asked for a new email address
async function changingEmail(newEmail: string) {
  const user = await createUser()
  const client = await signIn(baseUrl, user)
  assert.equal((await client.post('/auth/change-email', {newEmail, password: user.password})).status, 200)
  await db.update(usersTable).set({updatedAt: UNTOUCHED}).where(eq(usersTable.id, user.id))
  return user
}

const expireEmailChange = (id: string) => db.update(usersTable).set({emailChangeTokenExpiry: PAST(), updatedAt: UNTOUCHED}).where(eq(usersTable.id, id))

const emailChangeOf = async (email: string) => {
  const row = await findUser(email)
  assert.ok(row)
  return {pendingEmail: row.pendingEmail, hasToken: row.emailChangeToken !== null, expires: row.emailChangeTokenExpiry !== null, updatedAt: row.updatedAt}
}

// resolves once the work has finished, or postgres says it is waiting for a lock: the order is then known, not lucky
async function finishedOrBlocked(work: Promise<unknown>) {
  let done = false
  void work.then(() => { done = true }, () => { done = true })
  for(const deadline = Date.now() + 5000; Date.now() < deadline;) {
    const {rows} = await db.execute<{waiting: number}>(sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)
    if(done || Number(rows[0]?.waiting) >= 1) {
      return
    }
    await sleep(5)
  }
  assert.fail('the prune neither finished nor waited for the lock')
}

// what the prune answers while someone holds a row, or 'waited' if it queued behind that
const withoutWaiting = <T>(work: Promise<T>) => Promise.race([work, sleep(3000, 'waited' as const, {ref: false})])

describe('expired sessions', () => {
  test('an expired one is deleted, a live one stays and still renews, and nothing else is touched', async () => {
    const {user, client: stale, sessionId} = await signedIn()
    const live = await signIn(baseUrl, user)
    await expireSession(sessionId)
    const others = async () => ({
      user: await findUser(user.email),
      events: await db.select().from(auditEventsTable),
      sessions: (await sessionsOf(user.id)).filter(({id}) => id !== sessionId),
    })
    const before = await others()

    assert.equal(await pruneExpiredSessions(), 1)

    assert.deepEqual((await sessionsOf(user.id)).map(({id}) => id), before.sessions.map(({id}) => id))
    assert.deepEqual(await others(), before)
    assert.equal((await live.post('/auth/refresh')).status, 200)
    assert.equal((await stale.post('/auth/refresh')).status, 401)
  })

  test('one somebody has locked is left for the next run, without waiting for it', async () => {
    const held = await signedIn()
    const free = await signedIn()
    await expireSession(held.sessionId)
    await expireSession(free.sessionId)

    await db.transaction(async (tx) => {
      await tx.select().from(sessionsTable).where(eq(sessionsTable.id, held.sessionId)).for('update')
      assert.equal(await withoutWaiting(pruneExpiredSessions()), 1)
    })

    assert.equal((await sessionsOf(held.user.id)).length, 1)
    assert.equal(await pruneExpiredSessions(), 1)
    assert.equal((await sessionsOf(held.user.id)).length, 0)
  })

  test('one renewed while the prune runs survives', async () => {
    const {user, sessionId} = await signedIn()
    await expireSession(sessionId)

    let pruned: Promise<number> | undefined
    await db.transaction(async (tx) => {
      // what a renewal writes, not yet committed: the prune still sees the old expiry
      await tx.update(sessionsTable).set({expiresAt: FUTURE(), lastUsedAt: new Date()}).where(eq(sessionsTable.id, sessionId))
      pruned = pruneExpiredSessions()
      await finishedOrBlocked(pruned)
    })

    assert.equal(await pruned!, 0)
    assert.deepEqual((await sessionsOf(user.id)).map(({id}) => id), [sessionId])
  })
})

describe('expired email changes', () => {
  test('an expired one is cleared, a waiting one still confirms, and updated_at does not move', async () => {
    const expired = await changingEmail('expired-new@ckauth.test')
    const waiting = await changingEmail('waiting-new@ckauth.test')
    const token = tokenFrom(lastMailTo('waiting-new@ckauth.test'))
    await expireEmailChange(expired.id)

    assert.equal(await clearExpiredEmailChanges(), 1)

    assert.deepEqual(await emailChangeOf(expired.email), {pendingEmail: null, hasToken: false, expires: false, updatedAt: UNTOUCHED})
    assert.deepEqual(await emailChangeOf(waiting.email), {pendingEmail: 'waiting-new@ckauth.test', hasToken: true, expires: true, updatedAt: UNTOUCHED})
    assert.equal((await new Client(baseUrl).post(`/auth/confirm-email/${token}`)).status, 200)
  })

  test('one on a locked account is left for the next run, without waiting for it', async () => {
    const held = await changingEmail('held-new@ckauth.test')
    const free = await changingEmail('free-new@ckauth.test')
    await expireEmailChange(held.id)
    await expireEmailChange(free.id)

    await db.transaction(async (tx) => {
      await tx.select().from(usersTable).where(eq(usersTable.id, held.id)).for('update')
      assert.equal(await withoutWaiting(clearExpiredEmailChanges()), 1)
    })

    assert.equal((await emailChangeOf(held.email)).pendingEmail, 'held-new@ckauth.test')
    assert.equal(await clearExpiredEmailChanges(), 1)
    assert.equal((await emailChangeOf(held.email)).pendingEmail, null)
  })

  test('a new change asked for while the old one is being cleared survives', async () => {
    const user = await changingEmail('first-new@ckauth.test')
    await expireEmailChange(user.id)

    let cleared: Promise<number> | undefined
    await db.transaction(async (tx) => {
      // what asking again writes, not yet committed, under the same lock
      await tx.select().from(usersTable).where(eq(usersTable.id, user.id)).for('no key update')
      await tx.update(usersTable).set({pendingEmail: 'second-new@ckauth.test', emailChangeToken: 'a'.repeat(64), emailChangeTokenExpiry: FUTURE()}).where(eq(usersTable.id, user.id))
      cleared = clearExpiredEmailChanges()
      await finishedOrBlocked(cleared)
    })

    assert.equal(await cleared!, 0)
    const after = await emailChangeOf(user.email)
    assert.equal(after.pendingEmail, 'second-new@ckauth.test')
    assert.ok(after.hasToken && after.expires)
  })
})
