import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { beforeEach, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { auditEventsTable, oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable, oauthRequestsTable } from '../src/db/schema.js'
import { Client, createUser, lastMailTo, resetDatabase, sha256, signIn, startApp, tokenFrom } from './helpers.js'

// POST /oauth/revoke (rfc 7009; docs/OIDC.md, step 9; rules 8, 16, 23, 24), and the apps a password change or reset cuts
// off (rule 18). negative cases first, each checking what was left behind. the races hold a row lock of their own and
// wait until postgres says the request is blocked on it, so the bad order happens every time, not by luck
const baseUrl = await startApp()

beforeEach(resetDatabase)

const REDIRECT_URI = 'https://shop.example/callback'
const SECRET = 'shop-secret'
const ALL_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const
const NEW_PASSWORD = 'brand-new-password'

type Person = {id: string, email: string, password: string}

async function registerApp(values: Partial<typeof oauthClientsTable.$inferInsert> = {}) {
  const [app] = await db.insert(oauthClientsTable).values({
    name: 'Shop', type: 'confidential', secretHash: sha256(SECRET), redirectUris: [REDIRECT_URI],
    allowedScopes: [...ALL_SCOPES], sector: 'shop.example', ...values,
  }).returning({id: oauthClientsTable.id})
  assert.ok(app)
  return app.id
}

const otherApp = () => registerApp({name: 'Other', redirectUris: ['https://other.example/cb'], sector: 'other.example'})
const publicApp = () => registerApp({type: 'public', secretHash: null})

let ipCount = 0
const freshIp = () => { ipCount += 1; return `10.210.${(ipCount >> 8) & 255}.${ipCount & 255}` }

type Call = {clientId?: string, secret?: string, ip?: string, contentType?: string}

// an app's server posting a form; without a clientId it sends no credentials in the header
async function post(path: string, form: Record<string, string> | string, {clientId, secret = SECRET, ip = freshIp(), contentType = 'application/x-www-form-urlencoded'}: Call = {}) {
  const headers: Record<string, string> = {'content-type': contentType, 'x-forwarded-for': ip}
  if(clientId !== undefined) {
    headers.authorization = `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`
  }
  const response = await fetch(`${baseUrl}${path}`, {method: 'POST', headers, body: typeof form === 'string' ? form : new URLSearchParams(form).toString()})
  const text = await response.text()
  return {status: response.status, text, body: text === '' ? null : JSON.parse(text) as any, headers: response.headers}
}

const revoke = (token: string, call: Call) => post('/oauth/revoke', {token}, call)
const refresh = (clientId: string, token: string) => post('/oauth/token', {grant_type: 'refresh_token', refresh_token: token}, {clientId})

function assertRevoked(result: Awaited<ReturnType<typeof post>>) {
  assert.equal(result.status, 200, result.text)
  assert.equal(result.text, '')
  assert.equal(result.headers.get('cache-control'), 'no-store')
}

function assertRefused(result: Awaited<ReturnType<typeof post>>, status: number, error: string) {
  assert.equal(result.status, status, result.text)
  assert.equal(result.body.error, error, result.text)
  assert.match(result.body.error_description, /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/)
  assert.equal(result.headers.get('cache-control'), 'no-store')
}

// a code from a browser whose person already allowed the app
async function codeFor(clientId: string, person: Person, redirectUri = REDIRECT_URI) {
  await db.insert(oauthConsentsTable).values({userId: person.id, clientId, scopes: [...ALL_SCOPES]}).onConflictDoNothing()
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: ALL_SCOPES.join(' '), state: 's',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })
  const code = (await (await signIn(baseUrl, person)).navigate(`/oauth/authorize?${query}`)).location?.searchParams.get('code')
  assert.ok(code, 'no code')
  return {grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier}
}

async function tokensFor(clientId: string, person: Person, redirectUri = REDIRECT_URI) {
  const result = await post('/oauth/token', await codeFor(clientId, person, redirectUri), {clientId})
  assert.equal(result.status, 200, result.text)
  return {refreshToken: result.body.refresh_token as string, accessToken: result.body.access_token as string}
}

async function signedInApp() {
  const clientId = await registerApp()
  const user = await createUser({firstName: 'Asha'})
  return {clientId, user, ...await tokensFor(clientId, user)}
}

const refreshRows = () => db.select().from(oauthRefreshTokensTable)
const consentRows = () => db.select().from(oauthConsentsTable)
const eventsOf = (action: string) => db.select().from(auditEventsTable).where(eq(auditEventsTable.action, action))
const userinfo = async (accessToken: string) => (await fetch(`${baseUrl}/oauth/userinfo`, {headers: {authorization: `Bearer ${accessToken}`}})).status

// resolves once this many of the app's queries are waiting for a lock someone holds
async function untilBlocked(count: number) {
  for(const deadline = Date.now() + 5000; Date.now() < deadline;) {
    const {rows} = await db.execute<{waiting: number}>(sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)
    if(Number(rows[0]?.waiting) >= count) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`never saw ${count} blocked queries`)
}

describe('POST /oauth/revoke: what it refuses', () => {
  test('no credentials, a wrong secret, an unknown or disabled app: 401, and the token keeps working', async () => {
    const got = await signedInApp()
    const disabled = await registerApp({status: 'disabled'})
    for(const call of [{}, {clientId: got.clientId, secret: 'wrong'}, {clientId: randomUUID()}, {clientId: disabled}]) {
      assertRefused(await revoke(got.refreshToken, call), 401, 'invalid_client')
    }
    assert.equal((await refresh(got.clientId, got.refreshToken)).status, 200)
  })

  test('a json body, and a missing, empty or repeated token: 400, and nothing is revoked', async () => {
    const got = await signedInApp()
    const call = {clientId: got.clientId}
    assertRefused(await post('/oauth/revoke', JSON.stringify({token: got.refreshToken}), {...call, contentType: 'application/json'}), 400, 'invalid_request')
    // broken json never reaches the app's json parser, whose error would be a 500
    for(const path of ['/oauth/revoke', '/oauth/revoke/', '/oauth/token', '/OAuth/Token']) {
      assertRefused(await post(path, '{"token":', {...call, contentType: 'application/json'}), 400, 'invalid_request')
    }
    for(const form of ['', 'token=', `token=${got.refreshToken}&token=${got.refreshToken}`]) {
      assertRefused(await post('/oauth/revoke', form, call), 400, 'invalid_request')
    }
    assert.equal((await refreshRows()).length, 1)
  })

  test('an access token is refused out loud, since it would keep working', async () => {
    const got = await signedInApp()
    assertRefused(await revoke(got.accessToken, {clientId: got.clientId}), 400, 'unsupported_token_type')
    assert.equal(await userinfo(got.accessToken), 200)
    assert.equal((await refreshRows()).length, 1)
  })

  test('another app\'s token is theft: refused, its family gone, one event (rule 24)', async () => {
    const got = await signedInApp()
    const other = await otherApp()
    assertRefused(await revoke(got.refreshToken, {clientId: other}), 400, 'invalid_grant')
    assert.equal((await refreshRows()).length, 0)
    const events = await eventsOf('token_reuse_detected')
    assert.equal(events.length, 1)
    assert.equal(events[0]?.targetId, got.user.id)
    assert.deepEqual(events[0]?.details, {clientId: got.clientId, grant: 'refresh_token', revoked: 1})
  })
})

describe('POST /oauth/revoke: what it does', () => {
  test('ends this sign-in only: the consent, another device and another person keep working', async () => {
    const got = await signedInApp()
    const tablet = await tokensFor(got.clientId, got.user)
    const someone = await tokensFor(got.clientId, await createUser())
    assertRevoked(await revoke(got.refreshToken, {clientId: got.clientId}))
    assertRefused(await refresh(got.clientId, got.refreshToken), 400, 'invalid_grant')
    assert.equal((await refresh(got.clientId, tablet.refreshToken)).status, 200)
    assert.equal((await refresh(got.clientId, someone.refreshToken)).status, 200)
    assert.equal((await consentRows()).length, 2)
    assert.equal((await eventsOf('token_reuse_detected')).length, 0)
  })

  test('a used token of the family ends it too, and isn\'t theft', async () => {
    const got = await signedInApp()
    const next = await refresh(got.clientId, got.refreshToken)
    assertRevoked(await revoke(got.refreshToken, {clientId: got.clientId}))
    assertRefused(await refresh(got.clientId, next.body.refresh_token), 400, 'invalid_grant')
    assert.equal((await refreshRows()).length, 0)
    assert.equal((await eventsOf('token_reuse_detected')).length, 0)
  })

  test('an unknown or already revoked token is a 200, whatever the hint says', async () => {
    const got = await signedInApp()
    assertRevoked(await revoke('never-issued', {clientId: got.clientId}))
    assertRevoked(await post('/oauth/revoke', {token: got.refreshToken, token_type_hint: 'access_token'}, {clientId: got.clientId}))
    assert.equal((await refreshRows()).length, 0)
    assertRevoked(await revoke(got.refreshToken, {clientId: got.clientId}))
  })

  test('a public app revokes with its client_id alone', async () => {
    const got = await signedInApp()
    const app = await publicApp()
    await db.update(oauthRefreshTokensTable).set({clientId: app})
    assertRevoked(await post('/oauth/revoke', {token: got.refreshToken, client_id: app}))
    assert.equal((await refreshRows()).length, 0)
  })
})

describe('rate limits (rule 23)', () => {
  test('600 per app and address: a stranger using up a public app\'s client_id doesn\'t block the app', async () => {
    const app = await publicApp()
    const form = {token: 'never-issued', client_id: app}
    const ip = '10.251.0.1'
    for(let index = 0; index < 600; index++) {
      assert.equal((await post('/oauth/revoke', form, {ip})).status, 200, `request ${index + 1}`)
    }
    assertRefused(await post('/oauth/revoke', form, {ip}), 429, 'temporarily_unavailable')
    assertRevoked(await post('/oauth/revoke', form))
    assertRevoked(await post('/oauth/revoke', {...form, client_id: await publicApp()}, {ip}))
  })

  test('failures from one address add up with /token\'s: 50', async () => {
    const app = await registerApp()
    const call = {clientId: app, secret: 'wrong', ip: '10.251.0.2'}
    for(let index = 0; index < 25; index++) {
      assertRefused(await revoke('x', call), 401, 'invalid_client')
      assertRefused(await post('/oauth/token', {grant_type: 'refresh_token'}, call), 401, 'invalid_client')
    }
    assertRefused(await revoke('x', call), 429, 'temporarily_unavailable')
  })
})

describe('revoking races', () => {
  test('a refresh that commits during the revoke leaves no token behind', async () => {
    const got = await signedInApp()
    const [current] = await refreshRows()
    let revoking: ReturnType<typeof revoke> | undefined
    // what a refresh does, held open: the old token is spent and its successor added, not yet committed
    await db.transaction(async (tx) => {
      await tx.update(oauthRefreshTokensTable).set({usedAt: sql`now()`}).where(eq(oauthRefreshTokensTable.id, current!.id))
      await tx.execute(sql`insert into oauth_refresh_tokens (token_hash, family_id, client_id, user_id, grant_id, scopes, auth_time, expires_at, idle_expires_at)
        select ${sha256('successor')}, family_id, client_id, user_id, grant_id, scopes, auth_time, expires_at, idle_expires_at from oauth_refresh_tokens where id = ${current!.id}`)
      revoking = revoke(got.refreshToken, {clientId: got.clientId})
      await untilBlocked(1)
    })
    assertRevoked(await revoking!)
    assert.equal((await refreshRows()).length, 0, 'the new token survived')
  })

  test('two thefts of one family at once don\'t deadlock', async () => {
    const got = await signedInApp()
    const [oldest] = await refreshRows()
    const current = (await refresh(got.clientId, got.refreshToken)).body.refresh_token as string
    const other = await otherApp()
    let first: ReturnType<typeof post> | undefined
    let second: ReturnType<typeof post> | undefined
    await db.transaction(async (tx) => {
      await tx.select().from(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.id, oldest!.id)).for('update')
      // first in line for the oldest row, and will want the current one next
      first = revoke(got.refreshToken, {clientId: got.clientId})
      await untilBlocked(1)
      // must not hold the current row while it waits for the oldest
      second = refresh(other, current)
      await untilBlocked(2)
    })
    assertRevoked(await first!)
    assertRefused(await second!, 400, 'invalid_grant')
    assert.equal((await refreshRows()).length, 0)
  })
})

// a signed-in browser on the consent screen, with the request's id
async function onConsentScreen() {
  const clientId = await registerApp()
  const user = await createUser({firstName: 'Asha'})
  const browser = await signIn(baseUrl, user)
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT_URI, scope: ALL_SCOPES.join(' '), state: 's',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })
  const id = (await browser.navigate(`/oauth/authorize?${query}`)).location?.searchParams.get('request')
  assert.ok(id, 'no consent screen')
  return {clientId, user, browser, id}
}

async function resetPassword(user: Person) {
  const client = new Client(baseUrl)
  await client.post('/auth/forgot-password', {email: user.email})
  return client.post(`/auth/reset-password/${tokenFrom(lastMailTo(user.email))}`, {newPassword: NEW_PASSWORD})
}

const changePassword = async (user: Person) => (await signIn(baseUrl, user)).post('/auth/change-password', {currentPassword: user.password, newPassword: NEW_PASSWORD})

describe('a password change or reset cuts off every app (rule 18)', () => {
  for(const [reason, act] of [['password_changed', changePassword], ['password_reset', resetPassword]] as const) {
    test(`${reason}: refresh, an unused code and /userinfo stop working, one event per app, nobody else touched`, async () => {
      const got = await signedInApp()
      const other = await otherApp()
      const second = await tokensFor(other, got.user, 'https://other.example/cb')
      const unused = await codeFor(got.clientId, got.user)
      const someone = await createUser()
      const theirs = await tokensFor(got.clientId, someone)

      const result = await act(got.user)
      assert.equal(result.status, 200, JSON.stringify(result.body))
      assert.equal(result.body.data.appsDisconnected, 2)

      assertRefused(await refresh(got.clientId, got.refreshToken), 400, 'invalid_grant')
      assertRefused(await post('/oauth/token', unused, {clientId: got.clientId}), 400, 'invalid_grant')
      assert.equal(await userinfo(got.accessToken), 401)
      assert.equal(await userinfo(second.accessToken), 401)
      assert.equal(await userinfo(theirs.accessToken), 200)
      assert.equal((await refresh(got.clientId, theirs.refreshToken)).status, 200)

      const events = await eventsOf('consent_revoked')
      assert.deepEqual(events.map((event) => (event.details as any).clientId).sort(), [got.clientId, other].sort())
      for(const event of events) {
        assert.equal((event.details as any).reason, reason)
        assert.equal(event.actorId, got.user.id)
        assert.equal(event.targetId, got.user.id)
      }
      assert.match(lastMailTo(got.user.email).text, /Apps you use with .+ were disconnected too/)
    })
  }

  test('with no apps: no event, and the email doesn\'t mention apps', async () => {
    const user = await createUser()
    assert.equal((await changePassword(user)).body.data.appsDisconnected, 0)
    assert.equal((await eventsOf('consent_revoked')).length, 0)
    assert.doesNotMatch(lastMailTo(user.email).text, /Apps you use/)
  })

  test('an Allow already running when the password changes doesn\'t survive it', async () => {
    const screen = await onConsentScreen()
    const owner = await signIn(baseUrl, screen.user)
    let allowing: ReturnType<Client['post']> | undefined
    let changing: ReturnType<Client['post']> | undefined
    await db.transaction(async (tx) => {
      // Allow has checked its session, and waits here for its pending request
      await tx.select().from(oauthRequestsTable).where(eq(oauthRequestsTable.id, screen.id)).for('update')
      allowing = screen.browser.post(`/oauth/requests/${screen.id}/consent`, {allow: true})
      await untilBlocked(1)
      changing = owner.post('/auth/change-password', {currentPassword: screen.user.password, newPassword: NEW_PASSWORD})
      // either it finishes, or it waits for the Allow
      await Promise.race([changing, untilBlocked(2)])
    })
    await allowing
    assert.equal((await changing!).status, 200)
    assert.equal((await consentRows()).length, 0, 'the consent outlived the password change')
  })

  test('an Allow that starts while the password change is finishing is a 401', async () => {
    const screen = await onConsentScreen()
    const owner = await signIn(baseUrl, screen.user)
    const other = await otherApp()
    await db.insert(oauthConsentsTable).values({userId: screen.user.id, clientId: other, scopes: ['openid']})
    let allowing: ReturnType<Client['post']> | undefined
    let changing: ReturnType<Client['post']> | undefined
    await db.transaction(async (tx) => {
      // the change has deleted the sessions, and waits here to delete this consent
      await tx.select().from(oauthConsentsTable).where(and(eq(oauthConsentsTable.userId, screen.user.id), eq(oauthConsentsTable.clientId, other))).for('update')
      changing = owner.post('/auth/change-password', {currentPassword: screen.user.password, newPassword: NEW_PASSWORD})
      await untilBlocked(1)
      allowing = screen.browser.post(`/oauth/requests/${screen.id}/consent`, {allow: true})
      await Promise.race([allowing, untilBlocked(2)])
    })
    assert.equal((await changing!).status, 200)
    assert.equal((await allowing!).status, 401)
    assert.equal((await consentRows()).length, 0)
    assert.equal((await db.select().from(oauthCodesTable)).length, 0)
  })
})
