import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { auditEventsTable, usersTable } from '../src/db/schema.js'
import { ACCOUNT_EVENT_RETENTION_DAYS, pruneAuditEvents, ROUTINE_EVENT_RETENTION_DAYS, withAuditMaintenance } from '../src/app/auth/utils/audit.js'
import { Client, createAdmin, createUser, freshCode, lastMailTo, resetDatabase, signIn, signUp, startApp, tokenFrom } from './helpers.js'

// the activity log: every action that changes an account writes one audit_events row, in the same transaction as the
// change, and admins read them through GET /admin/activity

const baseUrl = await startApp()

beforeEach(resetDatabase)

async function events(action?: string) {
  const rows = await db.select().from(auditEventsTable).orderBy(auditEventsTable.createdAt)
  return action ? rows.filter(row => row.action === action) : rows
}

async function adminSession() {
  const admin = await createAdmin({firstName: 'Boss'})
  const client = await signIn(baseUrl, admin)
  assert.equal((await client.post('/admin/reauth', {password: admin.password, code: await freshCode(admin)})).status, 200)
  return {admin, client}
}

describe('what gets recorded', () => {
  test('a sign-in, with whether the browser is new, the ip and the request id', async () => {
    const user = await createUser()
    const client = new Client(baseUrl)
    client.userAgent = 'Firefox on Linux'
    const first = await client.post('/auth/sign-in', {email: user.email, password: user.password})
    await client.post('/auth/sign-in', {email: user.email, password: user.password})

    const [newDevice, sameDevice] = await events('sign_in')
    assert.deepEqual(newDevice?.details, {newDevice: true})
    assert.deepEqual(sameDevice?.details, {newDevice: false})
    assert.equal(newDevice?.actorId, user.id)
    assert.equal(newDevice?.targetId, user.id)
    assert.equal(newDevice?.source, 'api')
    assert.equal(newDevice?.ipAddress, client.ip)
    // the id the client got back, so an event leads to the request's application log lines
    assert.equal(newDevice?.requestId, first.headers.get('x-request-id'))
  })

  test('a wrong password for a real account, but nothing for an email nobody has', async () => {
    const user = await createUser()
    await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: 'wrong-password'})
    await new Client(baseUrl).post('/auth/sign-in', {email: 'nobody@ckauth.test', password: 'wrong-password'})

    const all = await events()
    assert.equal(all.length, 1)
    assert.equal(all[0]?.action, 'sign_in_failed')
    assert.equal(all[0]?.targetId, user.id)
    assert.equal(all[0]?.actorId, null)
  })

  test('verifying an email', async () => {
    const token = await signUp(baseUrl, 'ada@ckauth.test')
    await new Client(baseUrl).post(`/auth/verify-email/${token}`, {password: 'secret123'})
    assert.equal((await events('email_verified')).length, 1)
  })

  test('changing a password', async () => {
    const user = await createUser()
    const client = await signIn(baseUrl, user)
    assert.equal((await client.post('/auth/change-password', {currentPassword: user.password, newPassword: 'brand-new-password'})).status, 200)
    assert.equal((await events('password_changed'))[0]?.actorId, user.id)
  })

  test('a reset, and an invite finished through the reset link as a first password', async () => {
    const user = await createUser()
    await new Client(baseUrl).post('/auth/forgot-password', {email: user.email})
    await new Client(baseUrl).post(`/auth/reset-password/${tokenFrom(lastMailTo(user.email))}`, {newPassword: 'brand-new-password'})

    const {client} = await adminSession()
    await client.post('/admin/users', {firstName: 'New', email: 'invited@ckauth.test'})
    await new Client(baseUrl).post(`/auth/reset-password/${tokenFrom(lastMailTo('invited@ckauth.test'))}`, {newPassword: 'brand-new-password'})

    const resets = await events('password_reset')
    assert.deepEqual(resets.map(row => row.details), [{firstPassword: false}, {firstPassword: true}])
  })

  test('an email change keeps the old address, since the account no longer shows it', async () => {
    const user = await createUser()
    const client = await signIn(baseUrl, user)
    await client.post('/auth/change-email', {newEmail: 'moved@ckauth.test', password: user.password})
    await new Client(baseUrl).post(`/auth/confirm-email/${tokenFrom(lastMailTo('moved@ckauth.test'))}`)

    const [changed] = await events('email_changed')
    assert.deepEqual(changed?.details, {previousEmail: user.email})
  })

  test('deleting your own account keeps your email on the event, which outlives the account', async () => {
    const user = await createUser()
    const client = await signIn(baseUrl, user)
    assert.equal((await client.delete('/auth/me', {password: user.password})).status, 200)

    const [deleted] = await events('account_deleted')
    assert.equal(deleted?.actorId, user.id)
    assert.deepEqual(deleted?.details, {email: user.email})
  })

  test('admin actions: confirming the password (right and wrong), inviting and deleting', async () => {
    const {admin, client} = await adminSession()
    await client.post('/admin/reauth', {password: 'wrong-password', code: '000000'})
    const invited = (await client.post('/admin/users', {firstName: 'New', email: 'invited@ckauth.test'})).body.data
    await client.delete(`/admin/users/${invited.id}`)

    const byAction = Object.fromEntries((await events()).filter(row => row.actorId === admin.id && row.action !== 'sign_in').map(row => [row.action, row]))
    assert.deepEqual(Object.keys(byAction).sort(), ['admin_reauth', 'admin_reauth_failed', 'user_deleted', 'user_invited'])
    assert.equal(byAction.user_invited?.targetId, invited.id)
    assert.equal(byAction.user_deleted?.targetId, invited.id)
    assert.deepEqual(byAction.user_deleted?.details, {email: 'invited@ckauth.test'})
  })

  test('a profile edit', async () => {
    const user = await createUser()
    const client = await signIn(baseUrl, user)
    assert.equal((await client.patch('/auth/me', {firstName: 'Renamed', age: 41})).status, 200)

    const [updated] = await events('profile_updated')
    assert.equal(updated?.actorId, user.id)
    assert.equal(updated?.targetId, user.id)
    // field names only: neither the new name nor the age is kept
    assert.deepEqual(updated?.details, {firstName: true, age: true})
  })

  test('a profile save that changes nothing records nothing, and only changed fields are named', async () => {
    const user = await createUser()
    const client = await signIn(baseUrl, user)
    assert.equal((await client.patch('/auth/me', {firstName: 'Test'})).status, 200)
    assert.equal((await events('profile_updated')).filter(row => row.targetId === user.id).length, 0)

    assert.equal((await client.patch('/auth/me', {firstName: 'Test', age: 52})).status, 200)
    const recorded = (await events('profile_updated')).filter(row => row.targetId === user.id)
    assert.deepEqual(recorded.map(row => row.details), [{age: true}])
  })

  test('removing a photo, but not removing one that is already gone', async () => {
    const user = await createUser()
    const client = await signIn(baseUrl, user)
    // imagekit is off in the tests, so the photo is put in place directly; the upload path is covered by its catch
    await db.update(usersTable).set({avatarUrl: 'https://ik.imagekit.io/test/a.png', avatarFileId: 'file-1'}).where(eq(usersTable.id, user.id))
    await client.delete('/auth/avatar')
    await client.delete('/auth/avatar')

    const changes = await events('avatar_changed')
    assert.deepEqual(changes.map(row => row.details), [{removed: true}])
  })

  test('signing out one device, the others, and nothing when there were none', async () => {
    const user = await createUser()
    const phone = await signIn(baseUrl, user)
    const laptop = await signIn(baseUrl, user)
    await signIn(baseUrl, user)
    const phoneSession = (await laptop.get('/auth/sessions')).body.data.find((session: {current: boolean}) => !session.current)
    assert.equal((await laptop.delete(`/auth/sessions/${phoneSession.id}`)).status, 200)
    await laptop.delete('/auth/sessions')
    await laptop.delete('/auth/sessions')
    void phone

    const revoked = await events('sessions_revoked')
    assert.deepEqual(revoked.map(row => row.details), [{count: 1, current: false}, {count: 1, current: false}])
  })

  test('an email change request, recorded the same whether or not the new address is taken', async () => {
    const user = await createUser()
    const other = await createUser()
    const client = await signIn(baseUrl, user)
    await client.post('/auth/change-email', {newEmail: 'free@ckauth.test', password: user.password})
    await client.post('/auth/change-email', {newEmail: other.email, password: user.password})

    const requests = await events('email_change_requested')
    assert.equal(requests.length, 2)
    assert.deepEqual(requests.map(row => [row.actorId, row.details]), [[user.id, null], [user.id, null]])
  })

  test('a refused action records nothing', async () => {
    const {admin, client} = await adminSession()
    const otherAdmin = await createUser({role: 'admin'})
    assert.equal((await client.delete(`/admin/users/${otherAdmin.id}`)).status, 403)
    assert.equal((await client.post('/admin/users', {firstName: 'Dup', email: admin.email})).status, 409)
    assert.deepEqual((await events()).map(row => row.action).sort(), ['admin_reauth', 'sign_in'])
  })

  // the promise of the design: an action and its record commit together or not at all. a check constraint makes the
  // audit insert fail, and the password change it belongs to must roll back with it
  test('if the record cannot be written, the action does not happen either', async () => {
    const user = await createUser()
    const client = await signIn(baseUrl, user)
    await db.execute(sql`alter table audit_events add constraint test_block check (action <> 'password_changed')`)
    try {
      const response = await client.post('/auth/change-password', {currentPassword: user.password, newPassword: 'brand-new-password'})
      assert.equal(response.status, 500)
    } finally {
      await db.execute(sql`alter table audit_events drop constraint test_block`)
    }
    // the old password still works, so the change rolled back
    assert.equal((await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: user.password})).status, 200)
  })

  // the same promise for the events added on 7 Nov, which moved single writes into transactions
  test('a profile edit rolls back when its record cannot be written', async () => {
    const user = await createUser({firstName: 'Original'})
    const client = await signIn(baseUrl, user)
    await db.execute(sql`alter table audit_events add constraint test_block check (action <> 'profile_updated')`)
    try {
      assert.equal((await client.patch('/auth/me', {firstName: 'Renamed'})).status, 500)
    } finally {
      await db.execute(sql`alter table audit_events drop constraint test_block`)
    }
    const [row] = await db.select({firstName: usersTable.firstName}).from(usersTable).where(eq(usersTable.id, user.id))
    assert.equal(row?.firstName, 'Original')
  })
})

describe('GET /admin/activity', () => {
  test('admins only', async () => {
    assert.equal((await new Client(baseUrl).get('/admin/activity')).status, 401)
    const user = await createUser()
    assert.equal((await (await signIn(baseUrl, user)).get('/admin/activity')).status, 403)
  })

  test('newest first, with names joined in and no ip address', async () => {
    const {admin, client} = await adminSession()
    const response = await client.get('/admin/activity')
    assert.equal(response.status, 200)

    const [newest, oldest] = response.body.data.events
    assert.equal(newest.action, 'admin_reauth')
    assert.equal(oldest.action, 'sign_in')
    assert.equal(newest.actorEmail, admin.email)
    assert.equal(newest.actorFirstName, 'Boss')
    assert.ok(newest.requestId)
    // an admin sees what happened and to whom, not where people are
    assert.equal('ipAddress' in newest, false)
    assert.deepEqual(response.body.data.pagination, {page: 1, limit: 20, total: 2})
  })

  test('a deleted account still shows, by the email kept on its event', async () => {
    const {client} = await adminSession()
    const invited = (await client.post('/admin/users', {firstName: 'Gone', email: 'gone@ckauth.test'})).body.data
    await client.delete(`/admin/users/${invited.id}`)

    const [deleted] = (await client.get('/admin/activity?action=user_deleted')).body.data.events
    assert.equal(deleted.targetEmail, null)
    assert.deepEqual(deleted.details, {email: 'gone@ckauth.test'})
  })

  test('filters by action, and by person: what they did and what was done to them', async () => {
    const {client} = await adminSession()
    const user = await createUser()
    await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: 'wrong-password'})
    await signIn(baseUrl, user)
    const invited = (await client.post('/admin/users', {firstName: 'New', email: 'invited@ckauth.test'})).body.data

    const failed = (await client.get('/admin/activity?action=sign_in_failed')).body.data.events
    assert.deepEqual(failed.map((row: {targetId: string}) => row.targetId), [user.id])

    const theirs = (await client.get(`/admin/activity?userId=${user.id}`)).body.data.events
    assert.deepEqual(theirs.map((row: {action: string}) => row.action).sort(), ['sign_in', 'sign_in_failed'])

    // invited, not acting: found through the target
    const invitedLog = (await client.get(`/admin/activity?userId=${invited.id}`)).body.data.events
    assert.deepEqual(invitedLog.map((row: {action: string}) => row.action), ['user_invited'])
  })

  test('rejects an unknown action, a bad user id and a page size over 100', async () => {
    const {client} = await adminSession()
    for(const query of ['action=hacked', 'userId=not-a-uuid', 'limit=101']) {
      assert.equal((await client.get(`/admin/activity?${query}`)).status, 400, query)
    }
  })

  test('pages through the log', async () => {
    const {client} = await adminSession()
    const user = await createUser()
    for(let i = 0; i < 3; i++) await signIn(baseUrl, user)

    const page = (await client.get('/admin/activity?limit=2&page=2')).body.data
    assert.equal(page.events.length, 2)
    assert.deepEqual(page.pagination, {page: 2, limit: 2, total: 5})
  })
})

describe('pruneAuditEvents', () => {
  test(`keeps routine events ${ROUTINE_EVENT_RETENTION_DAYS} days and everything else ${ACCOUNT_EVENT_RETENTION_DAYS}`, async () => {
    const day = 24 * 60 * 60 * 1000
    const planted = [
      ['sign_in', ROUTINE_EVENT_RETENTION_DAYS - 1, true],
      ['sign_in', ROUTINE_EVENT_RETENTION_DAYS + 1, false],
      ['sign_in_failed', ROUTINE_EVENT_RETENTION_DAYS + 1, false],
      ['admin_reauth', ROUTINE_EVENT_RETENTION_DAYS + 1, false],
      ['admin_reauth_failed', ROUTINE_EVENT_RETENTION_DAYS + 1, true],
      ['user_deleted', ACCOUNT_EVENT_RETENTION_DAYS - 1, true],
      ['user_deleted', ACCOUNT_EVENT_RETENTION_DAYS + 1, false],
    ] as const
    for(const [action, daysOld] of planted) {
      await db.insert(auditEventsTable).values({action, source: 'api', details: {label: `${action} ${daysOld}`}, createdAt: new Date(Date.now() - daysOld * day)})
    }

    assert.equal(await pruneAuditEvents(), planted.filter(([, , kept]) => !kept).length)
    const left = (await events()).map(row => row.details?.label).sort()
    assert.deepEqual(left, planted.filter(([, , kept]) => kept).map(([action, daysOld]) => `${action} ${daysOld}`).sort())
  })

  test('touches nothing recent', async () => {
    const user = await createUser()
    await signIn(baseUrl, user)
    assert.equal(await pruneAuditEvents(), 0)
    assert.equal((await db.select().from(auditEventsTable).where(eq(auditEventsTable.targetId, user.id))).length, 1)
    assert.ok(await db.select().from(usersTable).where(eq(usersTable.id, user.id)))
  })
})

// the database refuses to rewrite history (drizzle/20261107063859_audit_events_append_only), whatever the code asks
describe('the activity log is append-only', () => {
  // drizzle wraps the postgres error; the trigger's message is on its cause
  const refused = (error: any) => /append-only/.test(error?.cause?.message ?? error?.message ?? '')

  async function oneEvent() {
    const user = await createUser()
    await signIn(baseUrl, user)
    return user
  }

  test('an event can never be edited, even inside maintenance', async () => {
    await oneEvent()
    await assert.rejects(db.update(auditEventsTable).set({action: 'sign_in_failed'}), refused)
    await assert.rejects(withAuditMaintenance((tx) => tx.update(auditEventsTable).set({ipAddress: null})), refused)
  })

  test('deleting or emptying the log is refused outside maintenance', async () => {
    const user = await oneEvent()
    await assert.rejects(db.delete(auditEventsTable).where(eq(auditEventsTable.targetId, user.id)), refused)
    await assert.rejects(db.execute(sql`truncate table ${auditEventsTable}`), refused)
    assert.equal((await events('sign_in')).length, 1)
  })

  test('the opt-in ends with its transaction, so it never carries over to the next query', async () => {
    await oneEvent()
    await withAuditMaintenance(async () => undefined)
    await assert.rejects(db.delete(auditEventsTable), refused)
  })
})

// production's api connects as ckauth_api (drizzle/20261107081824_api_database_role); these run a transaction as that role
describe('the api database role', () => {
  async function asApiRole<T>(work: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>) {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`set local role ckauth_api`)
      return await work(tx)
    })
  }
  const denied = (error: any) => /permission denied|must be owner/.test(error?.cause?.message ?? error?.message ?? '')

  test('can add and read events, and change the other tables', async () => {
    const user = await createUser()
    await asApiRole(async (tx) => {
      await tx.insert(auditEventsTable).values({action: 'sign_in', source: 'api', targetId: user.id})
      assert.equal((await tx.select().from(auditEventsTable)).length, 1)
      await tx.update(usersTable).set({firstName: 'Renamed'}).where(eq(usersTable.id, user.id))
      await tx.delete(usersTable).where(eq(usersTable.id, user.id))
    })
  })

  test('can never edit, delete or empty the log, even with the maintenance opt-in, nor drop its guard', async () => {
    await createUser().then(user => signIn(baseUrl, user))
    const attempts = [
      sql`update audit_events set ip_address = null`,
      sql`delete from audit_events`,
      sql`truncate table audit_events`,
      sql`drop trigger audit_events_no_delete on audit_events`,
      sql`alter table audit_events disable trigger all`,
    ]
    for(const attempt of attempts) {
      await assert.rejects(asApiRole(async (tx) => {
        await tx.execute(sql`set local ckauth.audit_maintenance = 'on'`)
        await tx.execute(attempt)
      }), denied, String(attempt.queryChunks))
    }
    assert.equal((await events('sign_in')).length, 1)
  })

  test('prunes only through prune_audit_events, which deletes only what is due and leaves nothing unlocked', async () => {
    const day = 24 * 60 * 60 * 1000
    await db.insert(auditEventsTable).values([
      {action: 'sign_in', source: 'api', createdAt: new Date(Date.now() - (ROUTINE_EVENT_RETENTION_DAYS + 1) * day)},
      {action: 'sign_in', source: 'api'},
    ])
    const deleted = await asApiRole(async (tx) => {
      const result = await tx.execute<{deleted: number}>(sql`select prune_audit_events() as deleted`)
      // the opt-in the function used is switched off again before it returns
      const after = await tx.execute<{flag: string}>(sql`select current_setting('ckauth.audit_maintenance', true) as flag`)
      assert.equal(after.rows[0]?.flag, 'off')
      return Number(result.rows[0]?.deleted)
    })
    assert.equal(deleted, 1)
    assert.equal((await events('sign_in')).length, 1)
  })

  test('cannot re-run its own grants', async () => {
    await assert.rejects(asApiRole((tx) => tx.execute(sql`select ensure_api_role()`)), denied)
  })
})
