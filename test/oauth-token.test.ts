import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { after, beforeEach, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import * as jose from 'jose'

import { db } from '../src/db/index.js'
import { auditEventsTable, oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable, oauthSubjectsTable, usersTable } from '../src/db/schema.js'
import { resetSigningKeyForTests } from '../src/app/oidc/keys.js'
import { pruneExpiredOauthGrants } from '../src/app/oauth/prune.js'
import { handleTokenFailure } from '../src/app/oauth/token-errors.js'
import { requestLogger } from '../src/app/middlewares/request-logger.js'
import { captureLogs, createUser, resetDatabase, sha256, signIn, startApp } from './helpers.js'

// POST /oauth/token (docs/OIDC.md, steps 6 and 8; rules 2, 3, 6, 8, 14, 16, 17, 20, 21, 23, 24). negative cases first, and
// each refusal also checks what it left behind: a code still usable or spent, a family alive or revoked, an event or none
const baseUrl = await startApp()

beforeEach(resetDatabase)

const ISSUER = 'http://ckauth.test'
const REDIRECT_URI = 'https://shop.example/callback'
const SECRET = 'shop-secret'
const ALL_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const
// rfc 6749 §5.2: error_description is %x20-21 / %x23-5B / %x5D-7E
const descriptionCharset = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/

async function registerApp(values: Partial<typeof oauthClientsTable.$inferInsert> = {}) {
  const [app] = await db.insert(oauthClientsTable).values({
    name: 'Shop', type: 'confidential', secretHash: sha256(SECRET), redirectUris: [REDIRECT_URI],
    allowedScopes: [...ALL_SCOPES], sector: 'shop.example', ...values,
  }).returning({id: oauthClientsTable.id})
  assert.ok(app)
  return app.id
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url')
  return {verifier, challenge: createHash('sha256').update(verifier).digest('base64url')}
}

type CodeOptions = {clientId?: string, scope?: string, user?: {id: string, email: string, password: string}, nonce?: string | null, redirectUri?: string}

// a real code, from a signed-in browser that already allowed the app: /authorize answers it straight away (single sign-on)
async function codeFor({clientId, scope = 'openid profile email offline_access', user, nonce = 'n-0S6_WzA2Mj', redirectUri = REDIRECT_URI}: CodeOptions = {}) {
  const app = clientId ?? await registerApp()
  const person = user ?? await createUser({firstName: 'Asha'})
  await db.insert(oauthConsentsTable).values({userId: person.id, clientId: app, scopes: [...ALL_SCOPES]}).onConflictDoNothing()
  const browser = await signIn(baseUrl, person)
  const {verifier, challenge} = pkce()
  const query = new URLSearchParams({
    response_type: 'code', client_id: app, redirect_uri: redirectUri, scope, state: 'af0ifjsldkj',
    code_challenge: challenge, code_challenge_method: 'S256', ...(nonce !== null ? {nonce} : {}),
  })
  const sent = await browser.navigate(`/oauth/authorize?${query}`)
  const code = sent.location?.searchParams.get('code')
  assert.ok(code, `no code: ${sent.location}`)
  return {clientId: app, user: person, code, verifier, redirectUri}
}

let ipCount = 0
const freshIp = () => { ipCount += 1; return `10.200.${(ipCount >> 8) & 255}.${ipCount & 255}` }

function basic(id: string, secret: string) {
  return `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}`
}

type TokenCall = {authorization?: string | null, contentType?: string, ip?: string, clientId?: string}

// the app's server calling /token. a confidential app authenticates with basic by default; each call gets its own ip
// unless one is given, so the per-ip failure limit only matters in the test about it
async function token(form: Record<string, string> | string, {authorization, contentType = 'application/x-www-form-urlencoded', ip = freshIp(), clientId}: TokenCall = {}) {
  const headers: Record<string, string> = {'content-type': contentType, 'x-forwarded-for': ip}
  const auth = authorization === undefined && clientId !== undefined ? basic(clientId, SECRET) : authorization
  if(auth) {
    headers.authorization = auth
  }
  const body = typeof form === 'string' ? form : new URLSearchParams(form).toString()
  const response = await fetch(`${baseUrl}/oauth/token`, {method: 'POST', headers, body})
  const parsed: any = await response.json().catch(() => null)
  return {status: response.status, body: parsed, headers: response.headers}
}

function exchange(got: {clientId: string, code: string, verifier: string, redirectUri?: string}, extra: Record<string, string> = {}, call: TokenCall = {}) {
  return token({grant_type: 'authorization_code', code: got.code, redirect_uri: got.redirectUri ?? REDIRECT_URI, code_verifier: got.verifier, ...extra}, {clientId: got.clientId, ...call})
}

function refresh(clientId: string, refreshToken: string, extra: Record<string, string> = {}, call: TokenCall = {}) {
  return token({grant_type: 'refresh_token', refresh_token: refreshToken, ...extra}, {clientId, ...call})
}

// every refusal: the status, rfc 6749's json, a description in its character set, and never cached
function assertTokenError(result: {status: number, body: any, headers: Headers}, status: number, error: string) {
  assert.equal(result.status, status, JSON.stringify(result.body))
  assert.equal(result.body?.error, error, JSON.stringify(result.body))
  assert.match(result.body.error_description, descriptionCharset)
  assert.equal(result.body.access_token, undefined)
  assert.equal(result.body.success, undefined, 'the ApiResponse envelope leaked into an oauth answer')
  assert.equal(result.headers.get('cache-control'), 'no-store')
  assert.equal(result.headers.get('pragma'), 'no-cache')
  if(status === 401) {
    assert.match(result.headers.get('www-authenticate') ?? '', /^Basic realm="ckauth"/)
  }
}

async function codeRow(code: string) {
  const [row] = await db.select().from(oauthCodesTable).where(eq(oauthCodesTable.codeHash, sha256(code)))
  return row
}

function reuseWarnings(log: ReturnType<typeof captureLogs>) {
  return log.entries().filter(({msg}) => msg === 'oauth token reuse detected')
    .map(({level, userId, clientId, grant, revoked}) => ({level, userId, clientId, grant, revoked}))
}

async function reuseEvents() {
  return db.select().from(auditEventsTable).where(eq(auditEventsTable.action, 'token_reuse_detected'))
}

const jwks = jose.createLocalJWKSet(await (await fetch(`${baseUrl}/.well-known/jwks.json`)).json() as jose.JSONWebKeySet)

function verifyIdToken(idToken: string, clientId: string) {
  return jose.jwtVerify(idToken, jwks, {issuer: ISSUER, audience: clientId, algorithms: ['ES256'], typ: 'JWT'})
}

function verifyAccessToken(accessToken: string) {
  return jose.jwtVerify(accessToken, jwks, {issuer: ISSUER, audience: ISSUER, algorithms: ['ES256'], typ: 'at+jwt'})
}

describe('the client proves who it is first (rule 8)', () => {
  test('no credentials, a wrong secret, an unknown, malformed or disabled app: one 401, and the code stays usable', async () => {
    const got = await codeFor()
    const disabled = await registerApp({status: 'disabled', redirectUris: ['https://other.example/cb'], sector: 'other.example'})
    const attempts: TokenCall[] = [
      {authorization: null},
      {authorization: null, clientId: got.clientId},
      {authorization: basic(got.clientId, 'wrong-secret')},
      {authorization: basic(got.clientId, '')},
      {authorization: basic(crypto.randomUUID(), SECRET)},
      {authorization: basic('not-a-uuid', SECRET)},
      {authorization: basic(got.clientId.toUpperCase(), SECRET)},
      {authorization: basic(disabled, SECRET)},
      {authorization: `Bearer ${Buffer.from(`${got.clientId}:${SECRET}`).toString('base64')}`},
      {authorization: `Basic ${Buffer.from(`${got.clientId}${SECRET}`).toString('base64')}`},
      {authorization: `Basic ${Buffer.from(`${got.clientId}:%E0%A4%A`).toString('base64')}`},
      {authorization: 'Basic !!!'},
      {authorization: ''},
    ]
    for(const call of attempts) {
      // the body's client_id is what an unauthenticated confidential app would send
      const result = await token({grant_type: 'authorization_code', code: got.code, redirect_uri: REDIRECT_URI, code_verifier: got.verifier, ...(call.clientId ? {client_id: call.clientId} : {})}, {authorization: call.authorization ?? null})
      assertTokenError(result, 401, 'invalid_client')
      assert.equal(result.body.error_description, 'Client authentication failed', JSON.stringify(call))
    }
    assert.equal((await codeRow(got.code))?.usedAt, null, 'a refused client spent the code')
    assert.equal((await exchange(got)).status, 200)
  })

  test('the scheme is case-insensitive, and the id and secret are form-decoded (rfc 6749 §2.3.1)', async () => {
    const secret = 'sp ace:colon+plus%'
    const clientId = await registerApp({secretHash: sha256(secret)})
    const got = await codeFor({clientId})
    const encoded = `${clientId}:${encodeURIComponent(secret).replace(/%20/g, '+')}`
    const result = await token({grant_type: 'authorization_code', code: got.code, redirect_uri: REDIRECT_URI, code_verifier: got.verifier}, {authorization: `bAsIc ${Buffer.from(encoded).toString('base64')}`})
    assert.equal(result.status, 200, JSON.stringify(result.body))
  })

  test('client_secret in the body is refused, even beside a valid header (client_secret_post isn\'t supported)', async () => {
    const got = await codeFor()
    assertTokenError(await exchange(got, {client_secret: SECRET}), 400, 'invalid_request')
    assertTokenError(await exchange(got, {client_id: got.clientId, client_secret: SECRET}, {authorization: null}), 400, 'invalid_request')
    assert.equal((await codeRow(got.code))?.usedAt, null)
  })

  test('a client_id in the body must match the header; the same one is fine', async () => {
    const got = await codeFor()
    const other = await registerApp({redirectUris: ['https://other.example/cb'], sector: 'other.example'})
    const mismatch = await exchange(got, {client_id: other})
    assertTokenError(mismatch, 400, 'invalid_request')
    // with nothing before the colon the ids differ too, and without a colon there are no credentials to compare
    assertTokenError(await exchange(got, {client_id: got.clientId}, {authorization: `Basic ${Buffer.from(`:${SECRET}`).toString('base64')}`}), 400, 'invalid_request')
    assertTokenError(await exchange(got, {client_id: got.clientId}, {authorization: `Basic ${Buffer.from(SECRET).toString('base64')}`}), 401, 'invalid_client')
    assert.equal(mismatch.body.error_description, 'The client_id in the body differs from the Authorization header')
    assert.equal((await exchange(got, {client_id: got.clientId})).status, 200)
  })

  test('a public app sends client_id alone; one that sends a secret is refused', async () => {
    const clientId = await registerApp({type: 'public', secretHash: null})
    const got = await codeFor({clientId})
    assertTokenError(await exchange(got, {}, {authorization: basic(clientId, '')}), 401, 'invalid_client')
    assertTokenError(await exchange(got, {}, {authorization: basic(clientId, SECRET)}), 401, 'invalid_client')
    // a secret that can't be read is still a secret, never the same as none
    assertTokenError(await exchange(got, {}, {authorization: `Basic ${Buffer.from(`${clientId}:%E0%A4%A`).toString('base64')}`}), 401, 'invalid_client')
    assert.equal((await exchange(got, {client_id: clientId}, {authorization: null})).status, 200)
  })

  test('during a rotation the old secret works until its end date, and not after', async () => {
    const clientId = await registerApp({secretHash: sha256('new-secret'), previousSecretHash: sha256(SECRET), previousSecretExpiresAt: new Date(Date.now() + 60_000)})
    const first = await codeFor({clientId})
    assert.equal((await exchange(first)).status, 200, 'the old secret before its end date')
    const second = await codeFor({clientId, user: first.user})
    assert.equal((await exchange(second, {}, {authorization: basic(clientId, 'new-secret')})).status, 200, 'the new secret')

    await db.update(oauthClientsTable).set({previousSecretExpiresAt: new Date(Date.now() - 1000)}).where(eq(oauthClientsTable.id, clientId))
    const third = await codeFor({clientId, user: first.user})
    assertTokenError(await exchange(third), 401, 'invalid_client')
  })
})

describe('the request\'s shape is checked before the code is touched', () => {
  test('a json body is refused: rfc 6749 asks for a form', async () => {
    const got = await codeFor()
    const result = await token(JSON.stringify({grant_type: 'authorization_code', code: got.code, redirect_uri: REDIRECT_URI, code_verifier: got.verifier}), {clientId: got.clientId, contentType: 'application/json'})
    assertTokenError(result, 400, 'invalid_request')
    assert.equal((await codeRow(got.code))?.usedAt, null)
  })

  test('a repeated parameter is refused, named only when it\'s one of ours (rfc 6749 §3.2)', async () => {
    const got = await codeFor()
    const base = `grant_type=authorization_code&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_verifier=${got.verifier}&code=${got.code}`
    const ours = await token(`${base}&code=${got.code}`, {clientId: got.clientId})
    assertTokenError(ours, 400, 'invalid_request')
    assert.equal(ours.body.error_description, 'The code parameter must appear once')
    const theirs = await token(`${base}&%22%3E%3Cscript%3E=1&%22%3E%3Cscript%3E=2`, {clientId: got.clientId})
    assertTokenError(theirs, 400, 'invalid_request')
    assert.equal(theirs.body.error_description, 'A parameter appears more than once')
    assert.equal((await codeRow(got.code))?.usedAt, null)
  })

  test('grant_type is required, and only the two supported ones are accepted', async () => {
    const clientId = await registerApp()
    assertTokenError(await token({}, {clientId}), 400, 'invalid_request')
    assertTokenError(await token({grant_type: ''}, {clientId}), 400, 'invalid_request')
    for(const grantType of ['password', 'client_credentials', 'implicit', 'urn:ietf:params:oauth:grant-type:device_code']) {
      assertTokenError(await token({grant_type: grantType, username: 'a', password: 'b'}, {clientId}), 400, 'unsupported_grant_type')
    }
  })

  test('a missing code, redirect_uri or code_verifier, or a malformed verifier, leaves the code unspent (rules 2–3)', async () => {
    const got = await codeFor()
    const cases: Record<string, string>[] = [
      {code: ''},
      {redirect_uri: ''},
      {code_verifier: ''},
      {code_verifier: 'a'.repeat(42)},
      {code_verifier: 'a'.repeat(129)},
      {code_verifier: `${'a'.repeat(42)}+`},
      {code_verifier: `${'a'.repeat(42)}=`},
    ]
    for(const extra of cases) {
      assertTokenError(await exchange(got, extra), 400, 'invalid_request')
    }
    assert.equal((await codeRow(got.code))?.usedAt, null)
    // the longest and shortest legal verifiers still reach the pkce comparison (and fail it, being someone else's)
    assertTokenError(await exchange(got, {code_verifier: '~'.repeat(128)}), 400, 'invalid_grant')
  })

  test('a body over 8 KB or with too many parameters is invalid_request, not a 413 or 500', async () => {
    const clientId = await registerApp()
    assertTokenError(await token({grant_type: 'refresh_token', refresh_token: 'x'.repeat(9000)}, {clientId}), 400, 'invalid_request')
    const many = Object.fromEntries(Array.from({length: 25}, (_, index) => [`p${index}`, 'x']))
    assertTokenError(await token({grant_type: 'refresh_token', ...many}, {clientId}), 400, 'invalid_request')
  })
})

describe('the code exchange (docs/OIDC.md, step 6)', () => {
  test('a good exchange: a verified id token, an rfc 9068 access token and a hashed refresh token', async () => {
    const got = await codeFor()
    await db.update(usersTable).set({lastName: 'Rao'}).where(eq(usersTable.id, got.user.id))
    const result = await exchange(got)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.equal(result.body.token_type, 'Bearer')
    assert.equal(result.body.expires_in, 600)
    assert.equal(result.body.scope, 'openid profile email offline_access')

    const {payload: id, protectedHeader: idHeader} = await verifyIdToken(result.body.id_token, got.clientId)
    const [subject] = await db.select().from(oauthSubjectsTable).where(eq(oauthSubjectsTable.userId, got.user.id))
    const code = await codeRow(got.code)
    assert.ok(subject && code)
    assert.equal(idHeader.kid?.length, 43)
    assert.equal(id.sub, subject.subject)
    assert.match(id.sub!, /^[A-Za-z0-9_-]{43}$/)
    assert.notEqual(id.sub, got.user.id, 'the internal user id leaked')
    assert.equal(id.nonce, 'n-0S6_WzA2Mj')
    assert.equal(id.auth_time, Math.floor(code.authTime.getTime() / 1000))
    assert.equal(id.exp! - id.iat!, 300)
    assert.equal(id.email, got.user.email)
    assert.equal(id.email_verified, true)
    assert.equal(id.name, 'Asha Rao')

    const {payload: access} = await verifyAccessToken(result.body.access_token)
    assert.equal(access.sub, subject.subject)
    assert.equal(access.client_id, got.clientId)
    assert.equal(access.scope, 'openid profile email offline_access')
    assert.equal(access.exp! - access.iat!, 600)
    assert.match(String(access.jti), /^[0-9a-f-]{36}$/)
    assert.equal(access.email, undefined, 'the access token carries profile data')
    // gid names the consent the tokens came from, and the refresh token's family keeps it
    const [consent] = await db.select({grantId: oauthConsentsTable.grantId}).from(oauthConsentsTable).where(eq(oauthConsentsTable.userId, got.user.id))
    assert.equal(access.gid, consent?.grantId)
    const [family] = await db.select({grantId: oauthRefreshTokensTable.grantId}).from(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.userId, got.user.id))
    assert.equal(family?.grantId, consent?.grantId)

    // rule 14: neither passes as the other
    await assert.rejects(verifyAccessToken(result.body.id_token))
    await assert.rejects(verifyIdToken(result.body.access_token, got.clientId))

    assert.match(result.body.refresh_token, /^[0-9a-f]{64}$/)
    const [stored] = await db.select().from(oauthRefreshTokensTable)
    assert.ok(stored)
    assert.equal(stored.tokenHash, sha256(result.body.refresh_token), 'only the hash is stored')
    assert.equal(stored.familyId, code.familyId)
    assert.deepEqual(stored.scopes, [...ALL_SCOPES])
    const days = (date: Date) => (date.getTime() - stored.createdAt.getTime()) / 86_400_000
    assert.ok(Math.abs(days(stored.expiresAt) - 30) < 0.001)
    assert.ok(Math.abs(days(stored.idleExpiresAt) - 14) < 0.001)
    assert.notEqual(code.usedAt, null)
  })

  test('claims follow the granted scopes; no offline_access, no refresh token; no nonce, no nonce claim (rule 20)', async () => {
    const got = await codeFor({scope: 'openid', nonce: null})
    const result = await exchange(got)
    assert.equal(result.status, 200)
    assert.equal(result.body.refresh_token, undefined)
    assert.equal(result.body.scope, 'openid')
    const {payload} = await verifyIdToken(result.body.id_token, got.clientId)
    for(const claim of ['email', 'email_verified', 'name', 'nonce']) {
      assert.equal(payload[claim], undefined, claim)
    }
    assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 0)

    const named = await codeFor({clientId: got.clientId, scope: 'openid profile', user: got.user})
    const {payload: profile} = await verifyIdToken((await exchange(named)).body.id_token, got.clientId)
    assert.equal(profile.name, 'Asha', 'a person without a last name')
    assert.equal(profile.email, undefined)
  })

  test('a second redemption is refused and revokes the refresh tokens the first one got (rfc 6749 §4.1.2)', async () => {
    const got = await codeFor()
    const first = await exchange(got)
    assert.equal(first.status, 200)
    const log = captureLogs(requestLogger.logger)
    assertTokenError(await exchange(got), 400, 'invalid_grant')
    log.restore()
    assert.deepEqual(reuseWarnings(log), [{level: 'warn', userId: got.user.id, clientId: got.clientId, grant: 'authorization_code', revoked: 1}])
    assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 0, 'the family survived')
    assertTokenError(await refresh(got.clientId, first.body.refresh_token), 400, 'invalid_grant')

    const [event] = await reuseEvents()
    assert.ok(event)
    assert.equal(event.targetId, got.user.id)
    assert.deepEqual(event.details, {clientId: got.clientId, grant: 'authorization_code', revoked: 1})
  })

  test('a wrong verifier, a redirect uri off by one character, or another app: refused, and the code is spent', async () => {
    const cases: [string, (got: Awaited<ReturnType<typeof codeFor>>, other: string) => ReturnType<typeof exchange>][] = [
      ['wrong verifier', (got) => exchange(got, {code_verifier: pkce().verifier})],
      ['trailing slash', (got) => exchange(got, {redirect_uri: `${REDIRECT_URI}/`})],
      ['different case', (got) => exchange(got, {redirect_uri: REDIRECT_URI.replace('shop', 'Shop')})],
      ['an added query', (got) => exchange(got, {redirect_uri: `${REDIRECT_URI}?a=1`})],
      ['another app', (got, other) => exchange({...got, clientId: other})],
    ]
    for(const [name, attempt] of cases) {
      const got = await codeFor()
      const other = await registerApp({name: 'Other', redirectUris: [REDIRECT_URI], sector: 'shop.example'})
      assertTokenError(await attempt(got, other), 400, 'invalid_grant')
      assert.notEqual((await codeRow(got.code))?.usedAt, null, `${name}: the code wasn't spent`)
      // the real app then can't use it, and its try counts as reuse (with nothing to revoke yet)
      assertTokenError(await exchange(got), 400, 'invalid_grant')
      await resetDatabase()
    }
  })

  test('an unknown or expired code is refused without a reuse event', async () => {
    const got = await codeFor()
    assertTokenError(await exchange({...got, code: randomBytes(32).toString('hex')}), 400, 'invalid_grant')
    await db.update(oauthCodesTable).set({createdAt: sql`now() - interval '2 minutes'`, expiresAt: sql`now() - interval '1 minute'`})
    assertTokenError(await exchange(got), 400, 'invalid_grant')
    assert.equal((await codeRow(got.code))?.usedAt, null)
    assert.equal((await reuseEvents()).length, 0)
  })

  test('a code whose consent was withdrawn, or withdrawn and given again, in its 60 seconds issues nothing (rule 19)', async () => {
    for(const regrant of [false, true]) {
      const got = await codeFor()
      await db.delete(oauthConsentsTable).where(eq(oauthConsentsTable.userId, got.user.id))
      if(regrant) {
        await db.insert(oauthConsentsTable).values({userId: got.user.id, clientId: got.clientId, scopes: [...ALL_SCOPES]})
      }
      assertTokenError(await exchange(got), 400, 'invalid_grant')
      assert.ok((await codeRow(got.code))?.usedAt, 'the code was left usable')
      assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 0)
    }
  })

  test('a code whose account is no longer verified issues nothing (rule 21)', async () => {
    const got = await codeFor()
    await db.update(usersTable).set({emailVerified: false}).where(eq(usersTable.id, got.user.id))
    assertTokenError(await exchange(got), 400, 'invalid_grant')
    assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 0)
  })

  test('eight racing redemptions: exactly one wins, and the rest revoke what it got', async () => {
    const got = await codeFor()
    const results = await Promise.all(Array.from({length: 8}, () => exchange(got)))
    assert.equal(results.filter((result) => result.status === 200).length, 1)
    for(const result of results.filter((result) => result.status !== 200)) {
      assertTokenError(result, 400, 'invalid_grant')
    }
    assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 0)
    assert.equal((await reuseEvents()).length, 7)
  })

  test('without a signing key: 503 before the code is spent', async () => {
    const got = await codeFor()
    const key = process.env.OIDC_SIGNING_KEY
    process.env.OIDC_SIGNING_KEY = ''
    resetSigningKeyForTests()
    try {
      assertTokenError(await exchange(got), 503, 'temporarily_unavailable')
      assertTokenError(await refresh(got.clientId, 'a'.repeat(64)), 503, 'temporarily_unavailable')
    } finally {
      process.env.OIDC_SIGNING_KEY = key
      resetSigningKeyForTests()
    }
    assert.equal((await codeRow(got.code))?.usedAt, null)
    assert.equal((await exchange(got)).status, 200)
  })

  test('without the RSA key alone: 503 before the code is spent, though the app is on ES256', async () => {
    const got = await codeFor()
    const key = process.env.OIDC_RSA_SIGNING_KEY
    process.env.OIDC_RSA_SIGNING_KEY = ''
    resetSigningKeyForTests()
    try {
      assertTokenError(await exchange(got), 503, 'temporarily_unavailable')
    } finally {
      process.env.OIDC_RSA_SIGNING_KEY = key
      resetSigningKeyForTests()
    }
    assert.equal((await codeRow(got.code))?.usedAt, null)
    assert.equal((await exchange(got)).status, 200)
  })

  test('a database fault is a json 500 server_error, and nothing is half-issued', async () => {
    const got = await codeFor()
    await db.execute(sql`create function fail_oauth_subject() returns trigger language plpgsql as $$ begin raise exception 'test fault'; end $$`)
    await db.execute(sql`create trigger fail_oauth_subject before insert on oauth_subjects for each row execute function fail_oauth_subject()`)
    try {
      assertTokenError(await exchange(got), 500, 'server_error')
    } finally {
      await db.execute(sql`drop trigger fail_oauth_subject on oauth_subjects`)
      await db.execute(sql`drop function fail_oauth_subject()`)
    }
    assert.equal((await codeRow(got.code))?.usedAt, null, 'the rollback left the code spent')
    assert.equal((await exchange(got)).status, 200)
  })

  test('a fault that isn\'t an Error is still a json 500, logged', () => {
    const sent: {status?: number, body?: any, headers: Record<string, string>, err?: Error} = {headers: {}}
    const res = {
      set(name: string, value: string) { sent.headers[name] = value },
      status(code: number) { sent.status = code; return this },
      json(body: unknown) { sent.body = body },
      set err(error: Error) { sent.err = error },
    }
    handleTokenFailure('not an Error', {} as any, res as any, () => {})
    assert.equal(sent.status, 500)
    assert.equal(sent.body.error, 'server_error')
    assert.equal(sent.headers['Cache-Control'], 'no-store')
    assert.equal(sent.err?.message, 'not an Error')
  })
})

describe('the pairwise sub (docs/OIDC.md, "Pairwise sub")', () => {
  async function subOf(got: Awaited<ReturnType<typeof codeFor>>) {
    const result = await exchange(got)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return (await verifyIdToken(result.body.id_token, got.clientId)).payload.sub
  }

  test('one per user and sector: stable for an app, shared on a host, different across hosts and people', async () => {
    const shop = await registerApp()
    const shopAdmin = await registerApp({name: 'Shop admin', redirectUris: ['https://shop.example/admin/cb'], sector: 'shop.example'})
    const clinic = await registerApp({name: 'Clinic', redirectUris: ['https://clinic.example/cb'], sector: 'clinic.example'})
    const asha = await createUser({firstName: 'Asha'})
    const ravi = await createUser({firstName: 'Ravi'})

    const first = await subOf(await codeFor({clientId: shop, user: asha}))
    assert.equal(await subOf(await codeFor({clientId: shop, user: asha})), first, 'not stable for the same app')
    assert.equal(await subOf(await codeFor({clientId: shopAdmin, user: asha, redirectUri: 'https://shop.example/admin/cb'})), first, 'not shared on one host')
    assert.notEqual(await subOf(await codeFor({clientId: clinic, user: asha, redirectUri: 'https://clinic.example/cb'})), first, 'two hosts can match their lists')
    assert.notEqual(await subOf(await codeFor({clientId: shop, user: ravi})), first, 'two people share a sub')
    assert.equal((await db.select().from(oauthSubjectsTable)).length, 3)
  })

  test('two first sign-ins racing on one sector get the same sub', async () => {
    const shop = await registerApp()
    const shopAdmin = await registerApp({name: 'Shop admin', redirectUris: [REDIRECT_URI], sector: 'shop.example'})
    const asha = await createUser({firstName: 'Asha'})
    const codes = [await codeFor({clientId: shop, user: asha}), await codeFor({clientId: shopAdmin, user: asha})]
    const subs = await Promise.all(codes.map(subOf))
    assert.equal(subs[0], subs[1])
    assert.equal((await db.select().from(oauthSubjectsTable)).length, 1)
  })
})

describe('refresh tokens rotate, and a reused one revokes its family (rule 17)', () => {
  async function refreshable(options: CodeOptions = {}) {
    const got = await codeFor(options)
    const result = await exchange(got)
    assert.equal(result.status, 200)
    return {...got, refreshToken: result.body.refresh_token as string, idToken: result.body.id_token as string}
  }

  test('a refresh gives new tokens and a new refresh token in the same family, keeping its absolute expiry', async () => {
    const got = await refreshable()
    const [before] = await db.select().from(oauthRefreshTokensTable)
    assert.ok(before)
    const result = await refresh(got.clientId, got.refreshToken)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.notEqual(result.body.refresh_token, got.refreshToken)
    assert.equal(result.body.scope, 'openid profile email offline_access')

    const {payload: original} = await verifyIdToken(got.idToken, got.clientId)
    const {payload: renewed} = await verifyIdToken(result.body.id_token, got.clientId)
    assert.equal(renewed.sub, original.sub)
    assert.equal(renewed.auth_time, original.auth_time, 'auth_time is the original sign-in (oidc core 12.2)')
    assert.equal(renewed.nonce, undefined, 'a refreshed id token repeats the nonce')
    assert.equal(renewed.email, got.user.email)
    await verifyAccessToken(result.body.access_token)

    const rows = await db.select().from(oauthRefreshTokensTable)
    const old = rows.find((row) => row.id === before.id)
    const next = rows.find((row) => row.tokenHash === sha256(result.body.refresh_token))
    assert.ok(old && next)
    assert.notEqual(old.usedAt, null)
    assert.equal(next.usedAt, null)
    assert.equal(next.familyId, before.familyId)
    assert.equal(next.expiresAt.getTime(), before.expiresAt.getTime(), 'rotating stretched the absolute expiry')
    assert.deepEqual(next.scopes, before.scopes)
    assert.equal(next.authTime.getTime(), before.authTime.getTime())
  })

  test('presenting a rotated-out token again revokes the whole family, the new token too', async () => {
    const got = await refreshable()
    const next = await refresh(got.clientId, got.refreshToken)
    assert.equal(next.status, 200)
    // and a warning, for whoever watches the log
    const log = captureLogs(requestLogger.logger)
    assertTokenError(await refresh(got.clientId, got.refreshToken), 400, 'invalid_grant')
    log.restore()
    assert.deepEqual(reuseWarnings(log), [{level: 'warn', userId: got.user.id, clientId: got.clientId, grant: 'refresh_token', revoked: 2}])
    assertTokenError(await refresh(got.clientId, next.body.refresh_token), 400, 'invalid_grant')
    assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 0)
    const events = await reuseEvents()
    assert.equal(events.length, 1, 'the revoked new token counted as a second reuse')
    assert.deepEqual(events[0]?.details, {clientId: got.clientId, grant: 'refresh_token', revoked: 2})
  })

  test('another app presenting the token is treated as theft', async () => {
    const got = await refreshable()
    const other = await registerApp({name: 'Other', redirectUris: ['https://other.example/cb'], sector: 'other.example'})
    assertTokenError(await refresh(other, got.refreshToken), 400, 'invalid_grant')
    assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 0)
    assert.equal((await reuseEvents()).length, 1)
    assertTokenError(await refresh(got.clientId, got.refreshToken), 400, 'invalid_grant')
  })

  test('scope can narrow the answer but never widen it; a refused widening leaves the token usable (rule 20)', async () => {
    const got = await refreshable()
    const narrowed = await refresh(got.clientId, got.refreshToken, {scope: 'email openid email'})
    assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body))
    assert.equal(narrowed.body.scope, 'openid email')
    const {payload} = await verifyIdToken(narrowed.body.id_token, got.clientId)
    assert.equal(payload.name, undefined)
    assert.equal(payload.email, got.user.email)
    assert.equal((await verifyAccessToken(narrowed.body.access_token)).payload.scope, 'openid email')
    const [next] = await db.select().from(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.tokenHash, sha256(narrowed.body.refresh_token)))
    assert.deepEqual(next?.scopes, [...ALL_SCOPES], 'the family lost scopes')

    const small = await refreshable({scope: 'openid offline_access'})
    for(const scope of ['openid email', 'openid  offline_access', 'openid admin', 'offline_access', '']) {
      const result = await refresh(small.clientId, small.refreshToken, {scope})
      if(scope === '') {
        // sent without a value counts as omitted (rfc 6749 §3.1): the full scopes, and it rotates
        assert.equal(result.status, 200)
        small.refreshToken = result.body.refresh_token
        continue
      }
      assertTokenError(result, 400, 'invalid_scope')
    }
    assert.equal((await refresh(small.clientId, small.refreshToken)).status, 200, 'a refused scope spent the token')
  })

  test('an unknown, expired or idle token is refused without a reuse event', async () => {
    const got = await refreshable()
    assertTokenError(await refresh(got.clientId, randomBytes(32).toString('hex')), 400, 'invalid_grant')
    await db.update(oauthRefreshTokensTable).set({createdAt: sql`now() - interval '15 days'`, idleExpiresAt: sql`now() - interval '1 day'`, expiresAt: sql`now() + interval '15 days'`})
    assertTokenError(await refresh(got.clientId, got.refreshToken), 400, 'invalid_grant')
    assert.equal((await reuseEvents()).length, 0)
    assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 1)
  })

  test('a withdrawn or narrowed consent, or an unverified account, ends the family (rules 18, 21)', async () => {
    const breakers: [string, (got: Awaited<ReturnType<typeof refreshable>>) => Promise<unknown>][] = [
      ['consent deleted', (got) => db.delete(oauthConsentsTable).where(eq(oauthConsentsTable.userId, got.user.id))],
      // withdrawn and given again straight away: a new grant, so the old family is no longer covered by it
      ['consent withdrawn and given again', async (got) => {
        await db.delete(oauthConsentsTable).where(eq(oauthConsentsTable.userId, got.user.id))
        await db.insert(oauthConsentsTable).values({userId: got.user.id, clientId: got.clientId, scopes: [...ALL_SCOPES]})
      }],
      ['consent narrowed', (got) => db.update(oauthConsentsTable).set({scopes: ['openid', 'email']}).where(eq(oauthConsentsTable.userId, got.user.id))],
      ['unverified', (got) => db.update(usersTable).set({emailVerified: false}).where(eq(usersTable.id, got.user.id))],
    ]
    for(const [name, breakGrant] of breakers) {
      const got = await refreshable()
      await breakGrant(got)
      assertTokenError(await refresh(got.clientId, got.refreshToken), 400, 'invalid_grant')
      assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 0, `${name}: the family survived`)
      assert.equal((await reuseEvents()).length, 0, `${name}: counted as theft`)
      await resetDatabase()
    }
  })

  test('refresh_token is required; a public app refreshes with its client_id alone', async () => {
    const clientId = await registerApp({type: 'public', secretHash: null})
    assertTokenError(await token({grant_type: 'refresh_token', client_id: clientId}), 400, 'invalid_request')
    const got = await codeFor({clientId})
    const first = await exchange(got, {client_id: clientId}, {authorization: null})
    const result = await token({grant_type: 'refresh_token', refresh_token: first.body.refresh_token, client_id: clientId})
    assert.equal(result.status, 200, JSON.stringify(result.body))
  })
})

describe('rate limits (rule 23)', () => {
  test('per ip only failures count: an app server\'s successes never use up its address', async () => {
    const got = await codeFor()
    const ip = '10.250.0.1'
    for(let index = 0; index < 49; index++) {
      assertTokenError(await token({grant_type: 'password'}, {clientId: got.clientId, ip}), 400, 'unsupported_grant_type')
    }
    assert.equal((await exchange(got, {}, {ip})).status, 200, 'a success from the address')
    assertTokenError(await token({grant_type: 'password'}, {clientId: got.clientId, ip}), 400, 'unsupported_grant_type')
    assertTokenError(await token({grant_type: 'password'}, {clientId: got.clientId, ip}), 429, 'temporarily_unavailable')
    // the limit is the address's, not the app's
    assertTokenError(await token({grant_type: 'password'}, {clientId: got.clientId}), 400, 'unsupported_grant_type')
  })

  test('a public app: only issued tokens count, per address, so one stuck refresh loop stops nobody else', async () => {
    const clientId = await registerApp({type: 'public', secretHash: null})
    const ip = '10.251.0.1'
    for(let index = 0; index < 40; index++) {
      assertTokenError(await token({grant_type: 'refresh_token', refresh_token: 'x', client_id: clientId}, {ip}), 400, 'invalid_grant')
    }
    const got = await codeFor({clientId})
    let current = (await exchange(got, {client_id: clientId}, {authorization: null, ip})).body.refresh_token as string
    for(let index = 1; index < 600; index++) {
      const result = await token({grant_type: 'refresh_token', refresh_token: current, client_id: clientId}, {ip})
      assert.equal(result.status, 200, `refresh ${index}: ${JSON.stringify(result.body)}`)
      current = result.body.refresh_token
    }
    assertTokenError(await token({grant_type: 'refresh_token', refresh_token: current, client_id: clientId}, {ip}), 429, 'temporarily_unavailable')
    // someone else, at another address, still signs in to the same app
    assert.equal((await exchange(await codeFor({clientId}), {client_id: clientId}, {authorization: null})).status, 200)
    // and the person at the used-up address still signs in to a different public app
    const other = await registerApp({name: 'Other', type: 'public', secretHash: null})
    assert.equal((await exchange(await codeFor({clientId: other}), {client_id: other}, {authorization: null, ip})).status, 200)
  })

  test('an app with a secret has one allowance, from however many addresses it calls', async () => {
    const got = await codeFor()
    let current = (await exchange(got)).body.refresh_token as string
    for(let index = 1; index < 600; index++) {
      const result = await refresh(got.clientId, current)
      assert.equal(result.status, 200, `refresh ${index}: ${JSON.stringify(result.body)}`)
      current = result.body.refresh_token
    }
    assertTokenError(await refresh(got.clientId, current), 429, 'temporarily_unavailable')
    // a different app has its own allowance
    const other = await codeFor({clientId: await registerApp({name: 'Other', redirectUris: ['https://other.example/cb'], sector: 'other.example'}), redirectUri: 'https://other.example/cb'})
    assert.equal((await token({grant_type: 'authorization_code', code: other.code, redirect_uri: 'https://other.example/cb', code_verifier: other.verifier}, {clientId: other.clientId})).status, 200)
  })
})

describe('pruning spent grants', () => {
  test('codes a day past expiry and refresh tokens past idle expiry go; the rest stay', async () => {
    const got = await codeFor()
    const recent = await codeFor({clientId: got.clientId, user: got.user})
    const live = await exchange(recent)
    assert.equal(live.status, 200)
    const dead = await exchange(await codeFor({clientId: got.clientId, user: got.user}))
    await db.update(oauthCodesTable).set({createdAt: sql`now() - interval '25 hours'`, expiresAt: sql`now() - interval '25 hours' + interval '60 seconds'`}).where(eq(oauthCodesTable.codeHash, sha256(got.code)))
    await db.update(oauthCodesTable).set({createdAt: sql`now() - interval '2 hours'`, expiresAt: sql`now() - interval '2 hours' + interval '60 seconds'`}).where(eq(oauthCodesTable.codeHash, sha256(recent.code)))
    await db.update(oauthRefreshTokensTable).set({createdAt: sql`now() - interval '15 days'`, idleExpiresAt: sql`now() - interval '1 day'`, expiresAt: sql`now() + interval '15 days'`}).where(eq(oauthRefreshTokensTable.tokenHash, sha256(dead.body.refresh_token)))

    assert.deepEqual(await pruneExpiredOauthGrants(), {codes: 1, refreshTokens: 1})
    assert.equal(await codeRow(got.code), undefined)
    assert.ok(await codeRow(recent.code), 'a code inside its reuse window was pruned')
    const left = await db.select().from(oauthRefreshTokensTable).where(and(eq(oauthRefreshTokensTable.tokenHash, sha256(live.body.refresh_token))))
    assert.equal(left.length, 1)
    assert.deepEqual(await pruneExpiredOauthGrants(), {codes: 0, refreshTokens: 0})
  })
})

after(() => resetSigningKeyForTests())
