import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { beforeEach, test } from 'node:test'
import { asc, eq, sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { auditEventsTable, oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable, oauthRequestsTable, oauthSubjectsTable, usersTable } from '../src/db/schema.js'
import { Client, resetDatabase, startApp } from './helpers.js'
import { heldBy, insertApp, oidcApp, type App } from './oidc-app.js'

// the sql a person runs after restoring a backup (docs/specs/08-launch.md, B9; docs/DEPLOYMENT.md, "Restoring a backup"),
// run here from the same files. the database stands for the restored one: it still has what was withdrawn, switched off or
// replaced after the backup, and the events that say so
const baseUrl = await startApp()
const {authorize, connect, unusedCode, person, userinfo, refresh, token} = oidcApp(baseUrl)

beforeEach(resetDatabase)

const BACKUP = '2026-12-14 02:30'
const BEFORE = '2026-12-14 02:29:59'
const AFTER = '2026-12-14 02:30:00'

type Counts = Record<string, number>

// as psql runs it: one connection, the time set first, then the file, and the person's own commit
async function runRepair(file: string, restoredTo?: string): Promise<{counts: Counts, lists: Record<string, unknown>[]}> {
  const connection = await db.$client.connect()
  try {
    if(restoredTo !== undefined) {
      await connection.query("select set_config('ckauth.restored_to', $1, false)", [restoredTo])
    }
    const results = await connection.query(readFileSync(new URL(`../deploy/${file}`, import.meta.url), 'utf8')) as unknown as {command: string, rows: any[]}[]
    const [counts, lists] = results.filter(({command}) => command === 'SELECT').slice(-2)
    await connection.query('commit')
    return {counts: Object.fromEntries(counts!.rows.map(({what, n}) => [what, Number(n)])), lists: lists!.rows}
  } catch (error) {
    await connection.query('rollback')
    throw error
  } finally {
    // the setting belongs to the connection, which goes back to the pool
    connection.release(true)
  }
}

const event = (action: string, at: string, details: Record<string, string | number>, targetId: string | null = null) =>
  db.insert(auditEventsTable).values({action, targetId, details, source: 'api', createdAt: sql`${at}::timestamp`})

const events = () => db.select().from(auditEventsTable).orderBy(asc(auditEventsTable.id))
const statusOf = async (app: App) => (await db.select({status: oauthClientsTable.status}).from(oauthClientsTable).where(eq(oauthClientsTable.id, app.id)))[0]!.status

// an app a person has connected, with a token of each kind, a code on its way and a sign-in waiting
async function connected(name: string) {
  const app = await insertApp(name)
  const {user, browser} = await person()
  const tokens = await connect(browser, app)
  const code = await unusedCode(browser, app)
  // another browser, not signed in: its sign-in waits
  const waiting = await authorize(new Client(baseUrl), app)
  assert.equal(waiting.location.pathname, '/sign-in')
  return {app, user, browser, tokens, code}
}

test('with the events: codes and waiting sign-ins go, withdrawn permissions go again, changed apps are switched off, and nothing else changes', async () => {
  const withdrawn = await connected('Withdrawn')
  const changed = await Promise.all(['Registered', 'Updated', 'Rotated', 'Disabled', 'Enabled'].map((name) => insertApp(name)))
  const rotated = await connected('Renewed')
  const untouched = await connected('Untouched')
  // switched off before the backup: one is only edited afterwards, the other is switched on again
  const offBefore = await insertApp('Off', {status: 'disabled'})
  const onAgain = await insertApp('Again', {status: 'disabled'})
  // another person allows the same app as the one who disconnected it: theirs stays
  const other = await person()
  const otherTokens = await connect(other.browser, withdrawn.app)

  await event('consent_revoked', AFTER, {clientId: withdrawn.app.id, reason: 'user'}, withdrawn.user.id)
  // before the backup: the restored tables already show it, so these change nothing
  await event('consent_revoked', BEFORE, {clientId: untouched.app.id, reason: 'user'}, untouched.user.id)
  await event('app_disabled', BEFORE, {clientId: untouched.app.id, name: 'Untouched'})
  // not an app event, though it names the app
  await event('consent_granted', AFTER, {clientId: untouched.app.id, scopes: 'openid'}, untouched.user.id)
  const actions = ['app_registered', 'app_updated', 'app_secret_rotated', 'app_disabled', 'app_enabled']
  for(const [index, action] of actions.entries()) {
    await event(action, AFTER, {clientId: changed[index]!.id, name: 'x'})
  }
  await event('app_secret_rotated', AFTER, {clientId: rotated.app.id, name: 'Renewed', overlapHours: 0})
  const lost = '0b7e3a52-55a3-4a53-9a43-6d9f0f6f6f6f'
  await event('app_registered', AFTER, {clientId: lost, name: 'Made after the backup'})
  await event('app_updated', AFTER, {clientId: offBefore.id, name: 'Off', previousName: 'Older'})
  await event('app_enabled', AFTER, {clientId: onAgain.id, name: 'Again'})

  const before = {
    events: await events(),
    consents: await db.select().from(oauthConsentsTable),
    apps: await db.select().from(oauthClientsTable),
    users: await db.select().from(usersTable),
    subjects: await db.select().from(oauthSubjectsTable),
  }

  const {counts, lists} = await runRepair('after-restore-oidc.sql', BACKUP)

  assert.deepEqual(counts, {
    // eleven app events, one revocation and one consent_granted at or after the backup's time, and what the app's own
    // sign-ins above recorded
    'events found since the backup': before.events.filter((row) => row.createdAt >= new Date(`${BACKUP}Z`)).length,
    'waiting sign-ins deleted': 3, 'sign-in codes deleted': 7, 'refresh tokens deleted': 4,
    'permissions withdrawn again': 1, 'permissions kept, under a new ID': 3, 'apps switched off': 6,
  })
  assert.deepEqual(await db.select().from(oauthRequestsTable), [])
  assert.deepEqual(await db.select().from(oauthCodesTable), [])
  assert.deepEqual(await db.select().from(oauthRefreshTokensTable), [])

  // only that person's permission for that app is gone
  const consents = await db.select().from(oauthConsentsTable)
  const who = (rows: typeof consents) => rows.map(({userId, clientId, scopes, createdAt, updatedAt}) => ({userId, clientId, scopes, createdAt, updatedAt}))
    .sort((a, b) => `${a.userId}${a.clientId}`.localeCompare(`${b.userId}${b.clientId}`))
  assert.deepEqual(who(consents), who(before.consents.filter((row) => !(row.userId === withdrawn.user.id && row.clientId === withdrawn.app.id))))
  for(const consent of consents) {
    assert.notEqual(consent.grantId, before.consents.find((row) => row.userId === consent.userId && row.clientId === consent.clientId)!.grantId)
  }

  for(const app of [...changed, rotated.app]) {
    assert.equal(await statusOf(app), 'disabled')
  }
  assert.equal(await statusOf(withdrawn.app), 'active')
  assert.equal(await statusOf(untouched.app), 'active')
  // nothing about any app but its status and its date
  const settings = (rows: typeof before.apps) => rows.map(({status, updatedAt, ...app}) => app).sort((a, b) => a.id.localeCompare(b.id))
  assert.deepEqual(settings(await db.select().from(oauthClientsTable)), settings(before.apps))
  assert.deepEqual(await db.select().from(usersTable), before.users)
  assert.deepEqual(await db.select().from(oauthSubjectsTable), before.subjects)
  assert.deepEqual(await events(), before.events)

  // no old token works, whether the permission stayed or not
  for(const [app, tokens] of [[withdrawn.app, withdrawn.tokens], [withdrawn.app, otherTokens], [untouched.app, untouched.tokens], [rotated.app, rotated.tokens]] as const) {
    assert.equal(await userinfo(tokens.accessToken), 401, app.id)
  }
  assert.equal((await refresh(untouched.app, untouched.tokens.refreshToken)).body.error, 'invalid_grant')
  assert.equal((await refresh(rotated.app, rotated.tokens.refreshToken)).body.error, 'invalid_client')
  assert.equal((await token(untouched.app, untouched.code)).body.error, 'invalid_grant')
  // the person who stayed allowed isn't asked again; the one who had withdrawn is
  assert.ok((await authorize(untouched.browser, untouched.app)).code)
  assert.ok((await authorize(withdrawn.browser, withdrawn.app)).request)

  // the list to check by hand: every app with an event, the one the backup doesn't know included
  assert.deepEqual([...new Set(lists.map((row) => row.client_id))].sort(), [...changed.map((app) => app.id), rotated.app.id, lost, offBefore.id, onAgain.id].sort())
  // and how each stood in the backup, which the repair's own switch-off would otherwise hide
  const was = Object.fromEntries(lists.map((row) => [row.client_id, row.was]))
  assert.deepEqual([was[rotated.app.id], was[offBefore.id], was[onAgain.id], was[lost]], ['active', 'disabled', 'disabled', null])
  assert.equal(await statusOf(offBefore), 'disabled')
  assert.equal(await statusOf(onAgain), 'disabled')
  assert.equal(lists.find((row) => row.client_id === lost)!.now, 'NOT in the backup: register it again')
})

test('the events are lost: every permission goes and every app is switched off', async () => {
  const shop = await connected('Shop')
  const notes = await connected('Notes')
  await insertApp('Off', {status: 'disabled'})
  await insertApp('Phone', {type: 'public'})
  await event('sign_in', AFTER, {})
  const before = {events: await events(), users: await db.select().from(usersTable), subjects: await db.select().from(oauthSubjectsTable)}

  const {counts, lists} = await runRepair('after-restore-oidc-no-events.sql')

  assert.deepEqual(counts, {'waiting sign-ins deleted': 2, 'sign-in codes deleted': 4, 'refresh tokens deleted': 2, 'permissions withdrawn': 2, 'apps switched off': 3})
  for(const {app, tokens} of [shop, notes]) {
    assert.deepEqual(await heldBy(app), {requests: [], unusedCodes: [], consents: [], tokens: []})
    assert.equal(await statusOf(app), 'disabled')
    assert.equal(await userinfo(tokens.accessToken), 401)
    assert.equal((await refresh(app, tokens.refreshToken)).body.error, 'invalid_client')
  }
  // a secret replaced after the backup is back, and nobody can tell which: every app with a secret gets a new one
  const renew = 'renew the secret with "Not at all" first'
  assert.deepEqual(lists.map((row) => [row.app, row.was, row.before_switching_on]), [
    ['Notes', 'active', renew], ['Off', 'disabled', renew], ['Phone', 'active', 'it has no secret'], ['Shop', 'active', renew],
  ])
  assert.deepEqual(await db.select().from(usersTable), before.users)
  assert.deepEqual(await db.select().from(oauthSubjectsTable), before.subjects)
  assert.deepEqual(await events(), before.events)
})

test('without the backup\'s time, the file stops and changes nothing', async () => {
  const shop = await connected('Shop')
  const before = await heldBy(shop.app)

  await assert.rejects(runRepair('after-restore-oidc.sql'), /ckauth\.restored_to/)

  assert.deepEqual(await heldBy(shop.app), before)
  assert.equal(await userinfo(shop.tokens.accessToken), 200)
})

test('a wrong date finds no events, and the count says so', async () => {
  const shop = await connected('Shop')
  await event('consent_revoked', AFTER, {clientId: shop.app.id, reason: 'user'}, shop.user.id)

  const {counts} = await runRepair('after-restore-oidc.sql', '2099-01-01 00:00')

  assert.equal(counts['events found since the backup'], 0)
  assert.equal(counts['permissions withdrawn again'], 0)
})

test('neither file commits: the person reads the counts first', () => {
  for(const file of ['after-restore-oidc.sql', 'after-restore-oidc-no-events.sql']) {
    const statements = readFileSync(new URL(`../deploy/${file}`, import.meta.url), 'utf8').split('\n').filter((line) => !line.startsWith('--')).join('\n')
    assert.match(statements, /^begin;$/m)
    assert.doesNotMatch(statements, /\bcommit\s*;/i)
    assert.doesNotMatch(statements, /\b(delete\s+from|update|insert\s+into|truncate( table)?)\s+audit_events\b/i)
  }
})
