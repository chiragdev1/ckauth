import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { beforeEach, describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { auditEventsTable, oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable } from '../src/db/schema.js'
import { createUser, resetDatabase, sha256, signIn, startApp } from './helpers.js'

// apps that run in the browser on another site (docs/specs/02-public-routes.md, R6 to R11; docs/OIDC.md, rule 25). the rows of
// its "Pass or fail" table are named in the tests; row 7, a real browser, is e2e/oauth-browser-app.spec.ts
const baseUrl = await startApp()

beforeEach(resetDatabase)

const SPA = 'https://spa.example'
const OTHER = 'https://other.example'
const SECRET = 'shop-secret'
const SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const
const ROUTES = [['/oauth/token', 'POST'], ['/oauth/revoke', 'POST'], ['/oauth/userinfo', 'GET, POST']] as const

async function registerApp(origin: string, values: Partial<typeof oauthClientsTable.$inferInsert> = {}) {
  const [app] = await db.insert(oauthClientsTable).values({
    name: 'Spa', type: 'public', redirectUris: [`${origin}/callback`], allowedOrigins: [origin], allowedScopes: [...SCOPES], sector: new URL(origin).hostname, ...values,
  }).returning({id: oauthClientsTable.id})
  assert.ok(app)
  return app.id
}

const confidential = (origin: string) => registerApp(origin, {type: 'confidential', secretHash: sha256(SECRET), allowedOrigins: []})

let ipCount = 0
const freshIp = () => { ipCount += 1; return `10.230.${ipCount >> 8}.${ipCount & 255}` }

type Call = {method?: string, origin?: string | undefined, form?: Record<string, string>, headers?: Record<string, string>, ip?: string}
async function call(path: string, {method = 'POST', origin, form, headers = {}, ip = freshIp()}: Call = {}) {
  const response = await fetch(`${baseUrl}${path}`, {method, body: form ? new URLSearchParams(form) : null, headers: {'x-forwarded-for': ip, ...(origin !== undefined ? {origin} : {}), ...headers}})
  const body: any = await response.json().catch(() => null)
  return {status: response.status, body, headers: response.headers}
}

function preflight(path: string, origin: string, method = 'POST') {
  return call(path, {method: 'OPTIONS', origin, headers: {'access-control-request-method': method, 'access-control-request-headers': 'authorization'}})
}

const allowed = (result: {headers: Headers}) => result.headers.get('access-control-allow-origin')

// true of every answer on the three routes, whoever asked
function assertAlways(result: {headers: Headers}, what: string) {
  assert.match(result.headers.get('vary') ?? '', /\bOrigin\b/, `no Vary: Origin on ${what}`)
  assert.equal(result.headers.get('access-control-allow-credentials'), null, what)
  assert.notEqual(allowed(result), '*', what)
}

// a real code for a person who already allowed the app
async function codeFor(clientId: string, origin: string) {
  const user = await createUser({firstName: 'Asha'})
  await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: [...SCOPES]})
  const browser = await signIn(baseUrl, user)
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: `${origin}/callback`, scope: SCOPES.join(' '),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })
  const code = (await browser.navigate(`/oauth/authorize?${query}`)).location?.searchParams.get('code')
  assert.ok(code)
  return {user, form: {grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: `${origin}/callback`, code_verifier: verifier}}
}

describe('row 6: the preflight', () => {
  test('a registered origin may send each route\'s own methods and two headers, remembered for ten minutes', async () => {
    await registerApp(SPA)
    for(const [path, methods] of ROUTES) {
      const result = await preflight(path, SPA)
      assertAlways(result, path)
      assert.equal(result.status, 204)
      assert.equal(allowed(result), SPA)
      assert.equal(result.headers.get('access-control-allow-methods'), methods)
      assert.equal(result.headers.get('access-control-allow-headers'), 'Authorization, Content-Type')
      assert.equal(result.headers.get('access-control-max-age'), '600')
    }
  })

  test('every other origin gets nothing: unregistered, a disabled or confidential app\'s, null, look-alikes, http', async () => {
    await registerApp(SPA)
    await registerApp('https://disabled.example', {status: 'disabled'})
    await confidential('https://shop.example')
    const origins = ['https://unknown.example', 'https://disabled.example', 'https://shop.example', 'null', '', 'https://spa.example.evil.com', 'https://evilspa.example',
      'http://spa.example', 'https://spa.example:8443', 'https://spa.example/', 'https://SPA.example', 'https://spa.example, https://spa.example', '*', 'https://ckauth.test', 'http://ckauth.test']
    for(const [path] of ROUTES) {
      for(const origin of origins) {
        const result = await preflight(path, origin)
        assertAlways(result, `${path} ${origin}`)
        assert.equal(result.status, 204)
        for(const name of ['origin', 'methods', 'headers']) {
          assert.equal(result.headers.get(`access-control-allow-${name}`), null, `${path} allowed ${origin}`)
        }
      }
    }
  })

  test('an app turned off stops being allowed at once', async () => {
    const clientId = await registerApp(SPA)
    await db.update(oauthClientsTable).set({status: 'disabled'}).where(eq(oauthClientsTable.id, clientId))
    assert.equal(allowed(await preflight('/oauth/token', SPA)), null)
  })

  test('nowhere else: /authorize, /logout, the consent api, /auth, /admin and /metrics send no cors header', async () => {
    await registerApp(SPA)
    for(const path of ['/oauth/authorize', '/oauth/logout', '/oauth/logout/request', '/oauth/logout/confirm', `/oauth/requests/${crypto.randomUUID()}`, `/oauth/requests/${crypto.randomUUID()}/consent`, '/auth/sign-in', '/auth/me', '/admin/stats', '/metrics/visit']) {
      for(const method of ['OPTIONS', 'GET', 'POST']) {
        const {headers} = await fetch(`${baseUrl}${path}`, {method, redirect: 'manual', headers: {origin: SPA, 'x-forwarded-for': freshIp(), 'access-control-request-method': 'POST'}})
        assert.deepEqual([...headers.keys()].filter((name) => name.startsWith('access-control-')), [], `${method} ${path}`)
      }
    }
  })
})

describe('row 5: the real request belongs to the app\'s own origin', () => {
  test('a code: refused from anywhere else before it is spent, and it still works for its app', async () => {
    await registerApp(OTHER)
    const clientId = await registerApp(SPA)
    const {form} = await codeFor(clientId, SPA)
    // a form needs no preflight, so these arrive even though every preflight above was refused
    for(const origin of [OTHER, 'https://evil.example', 'null', 'http://spa.example']) {
      const result = await call('/oauth/token', {origin, form})
      assertAlways(result, origin)
      assert.equal(result.status, 400)
      assert.equal(result.body.error, 'invalid_request')
      assert.equal(result.body.access_token, undefined)
      assert.equal(allowed(result), null, `${origin} may read the answer`)
      assert.equal(result.headers.get('access-control-expose-headers'), null)
    }
    assert.equal((await db.select().from(oauthCodesTable))[0]?.usedAt, null, 'a refused origin spent the code')
    const result = await call('/oauth/token', {origin: SPA, form})
    assertAlways(result, 'success')
    assert.equal(result.status, 200)
    assert.equal(allowed(result), SPA)
    assert.equal(result.headers.get('access-control-expose-headers'), 'WWW-Authenticate, Retry-After')
  })

  test('a refresh token: neither refreshing nor revoking from another origin touches it, and nothing is reported stolen', async () => {
    await registerApp(OTHER)
    const clientId = await registerApp(SPA)
    const {body: tokens} = await call('/oauth/token', {origin: SPA, form: (await codeFor(clientId, SPA)).form})
    const refresh = {grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token}
    const revoke = {client_id: clientId, token: tokens.refresh_token}
    for(const [path, form] of [['/oauth/token', refresh], ['/oauth/revoke', revoke]] as const) {
      const result = await call(path, {origin: OTHER, form})
      assert.equal(result.body.error, 'invalid_request')
      assert.equal(allowed(result), null)
    }
    const rows = await db.select().from(oauthRefreshTokensTable)
    assert.deepEqual(rows.map((row) => row.usedAt), [null])
    assert.equal((await db.select().from(auditEventsTable).where(eq(auditEventsTable.action, 'token_reuse_detected'))).length, 0)

    const renewed = await call('/oauth/token', {origin: SPA, form: refresh})
    assert.equal(renewed.status, 200)
    const revoked = await call('/oauth/revoke', {origin: SPA, form: {...revoke, token: renewed.body.refresh_token}})
    assert.equal(revoked.status, 200)
    assert.equal(allowed(revoked), SPA)
    assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 0)
  })

  test('without an Origin (a server, a mobile app) a public app works as before, with no cors header', async () => {
    const clientId = await registerApp(SPA)
    const result = await call('/oauth/token', {form: (await codeFor(clientId, SPA)).form})
    assert.equal(result.status, 200)
    assertAlways(result, 'no origin')
    assert.deepEqual([...result.headers.keys()].filter((name) => name.startsWith('access-control-')), [])
    // express's own answer to an OPTIONS that isn't a preflight
    assert.equal((await call('/oauth/token', {method: 'OPTIONS'})).headers.get('allow'), 'POST')
  })

  test('a confidential app is answered whatever its Origin says, never with an allow header', async () => {
    await registerApp(OTHER)
    const clientId = await confidential('https://shop.example')
    const {form: {client_id: _, ...form}} = await codeFor(clientId, 'https://shop.example')
    const result = await call('/oauth/token', {origin: OTHER, form, headers: {authorization: `Basic ${Buffer.from(`${clientId}:${SECRET}`).toString('base64')}`}})
    assert.equal(result.status, 200)
    assertAlways(result, 'confidential')
    assert.equal(allowed(result), null)
  })

  test('/userinfo: the app\'s own origin may read it; another\'s gets the answer without the header', async () => {
    await registerApp(OTHER)
    const clientId = await registerApp(SPA)
    const {body: tokens} = await call('/oauth/token', {origin: SPA, form: (await codeFor(clientId, SPA)).form})
    const headers = {authorization: `Bearer ${tokens.access_token}`}
    for(const method of ['GET', 'POST']) {
      const own = await call('/oauth/userinfo', {method, origin: SPA, headers})
      assert.equal(own.status, 200)
      assert.equal(own.body.name, 'Asha')
      assert.equal(allowed(own), SPA)
      for(const origin of [OTHER, 'https://evil.example']) {
        const result = await call('/oauth/userinfo', {method, origin, headers})
        assertAlways(result, origin)
        assert.equal(allowed(result), null, origin)
        assert.equal(result.headers.get('access-control-expose-headers'), null)
      }
      const server = await call('/oauth/userinfo', {method, headers})
      assert.equal(server.status, 200)
      assert.equal(allowed(server), null)
    }
  })
})

describe('row 8: errors are readable, and every answer varies by origin', () => {
  test('a permitted origin reads each error, on every route', async () => {
    const clientId = await registerApp(SPA)
    const cases: [string, Call, number, string][] = [
      ['/oauth/token', {form: {grant_type: 'authorization_code', client_id: clientId, code: 'dead', redirect_uri: `${SPA}/callback`, code_verifier: 'v'.repeat(43)}}, 400, 'invalid_grant'],
      ['/oauth/token', {form: {grant_type: 'password', client_id: clientId}}, 400, 'unsupported_grant_type'],
      ['/oauth/token', {form: {grant_type: 'refresh_token', client_id: crypto.randomUUID()}}, 401, 'invalid_client'],
      ['/oauth/token', {headers: {'content-type': 'application/json'}}, 400, 'invalid_request'],
      ['/oauth/token', {form: {code: 'x'.repeat(9000)}}, 400, 'invalid_request'],
      ['/oauth/revoke', {form: {client_id: clientId}}, 400, 'invalid_request'],
      ['/oauth/revoke', {form: {client_id: clientId, token: 'a.b.c'}}, 400, 'unsupported_token_type'],
      ['/oauth/userinfo', {method: 'GET'}, 401, 'invalid_token'],
      ['/oauth/userinfo', {method: 'GET', headers: {authorization: 'Bearer a.b.c'}}, 401, 'invalid_token'],
    ]
    for(const [path, options, status, error] of cases) {
      const result = await call(path, {...options, origin: SPA})
      assert.equal(result.status, status, `${path} ${error}: ${JSON.stringify(result.body)}`)
      assert.equal(result.body.error, error)
      assertAlways(result, `${path} ${error}`)
      assert.equal(allowed(result), SPA, `${path} ${error}`)
    }
  })

  test('a broken json body and a method the route doesn\'t have vary too', async () => {
    for(const [path] of ROUTES) {
      const broken = await fetch(`${baseUrl}${path}`, {method: 'POST', body: '{"a":', headers: {'content-type': 'application/json', 'x-forwarded-for': freshIp()}})
      assertAlways(broken, `${path} broken json`)
      assert.ok([400, 401].includes(broken.status), `${path} ${broken.status}`)
      const wrongMethod = await call(path, {method: 'DELETE'})
      assert.equal(wrongMethod.status, 404)
      assertAlways(wrongMethod, `${path} DELETE`)
    }
  })

  test('a 429 on /token and /revoke is readable by a permitted origin', async () => {
    const clientId = await registerApp(SPA)
    const ip = freshIp()
    const form = {grant_type: 'refresh_token', client_id: clientId, refresh_token: 'dead'}
    for(let i = 0; i < 50; i++) {
      assert.equal((await call('/oauth/token', {origin: SPA, form, ip})).status, 400)
    }
    for(const path of ['/oauth/token', '/oauth/revoke']) {
      const result = await call(path, {origin: SPA, form, ip})
      assert.equal(result.status, 429)
      assertAlways(result, `${path} 429`)
      assert.equal(allowed(result), SPA)
      assert.ok(Number(result.headers.get('retry-after')) > 0)
    }
  })

  test('a 429 on /userinfo too, for this app at this address', async () => {
    const clientId = await registerApp(SPA)
    const {body: tokens} = await call('/oauth/token', {origin: SPA, form: (await codeFor(clientId, SPA)).form})
    const options = {method: 'GET', origin: SPA, ip: freshIp(), headers: {authorization: `Bearer ${tokens.access_token}`}}
    for(let i = 0; i < 1200; i += 100) {
      const batch = await Promise.all(Array.from({length: 100}, () => call('/oauth/userinfo', options)))
      assert.ok(batch.every((result) => result.status === 200))
    }
    const last = await call('/oauth/userinfo', options)
    assert.equal(last.status, 429)
    assertAlways(last, '/oauth/userinfo 429')
    assert.equal(allowed(last), SPA)
    assert.ok(last.headers.get('retry-after'))
  })

  test('a fault while looking the origin up answers in the route\'s own json, never ckauth\'s envelope', async () => {
    await db.execute(sql`alter table oauth_clients rename to oauth_clients_gone`)
    try {
      for(const [path] of ROUTES) {
        const result = await call(path, {origin: SPA})
        assert.equal(result.status, 500)
        assert.equal(result.body.error, 'server_error')
        assertAlways(result, `${path} fault`)
        assert.equal(allowed(result), null)
      }
    } finally {
      await db.execute(sql`alter table oauth_clients_gone rename to oauth_clients`)
    }
  })
})

describe('another site can\'t use up its visitor\'s limits', () => {
  test('junk forms from an origin no app registered are counted apart, and limited too', async () => {
    const clientId = await registerApp(SPA)
    const ip = freshIp()
    const junk = {grant_type: 'refresh_token', client_id: clientId, refresh_token: 'dead'}
    for(const origin of ['https://evil.example', 'null']) {
      for(let i = 0; i < 25; i++) {
        assert.equal((await call('/oauth/token', {origin, form: junk, ip})).status, 400)
      }
    }
    assert.equal((await call('/oauth/token', {origin: 'https://evil.example', form: junk, ip})).status, 429)
    const {form} = await codeFor(clientId, SPA)
    assert.equal((await call('/oauth/token', {origin: SPA, form, ip})).status, 200, 'the visitor\'s own app is locked out')
  })

  test('images and frames pointed at /authorize and /logout are counted apart from real visits, and limited too', async () => {
    const ip = freshIp()
    const visit = async (path: string, destination?: string) => {
      const response = await fetch(`${baseUrl}${path}`, {redirect: 'manual', headers: {'x-forwarded-for': ip, ...(destination ? {'sec-fetch-dest': destination} : {})}})
      return new URL(response.headers.get('location') ?? '').searchParams.get('error')
    }
    for(const [path, normal] of [['/oauth/authorize', 'invalid_client'], ['/oauth/logout', null]] as const) {
      const embedded = await Promise.all(Array.from({length: 100}, (_, i) => visit(path, i % 2 ? 'image' : 'iframe')))
      assert.ok(embedded.every((error) => error === normal), path)
      assert.equal(await visit(path, 'iframe'), 'temporarily_unavailable', path)
      assert.equal(await visit(path, 'document'), normal, `${path}: the visitor is locked out`)
      // a browser that doesn't say shares the visit's count
      const visits = await Promise.all(Array.from({length: 99}, (_, i) => visit(path, i % 2 ? 'document' : undefined)))
      assert.ok(visits.every((error) => error === normal), path)
      assert.equal(await visit(path), 'temporarily_unavailable', path)
    }
  })

  test('a stranger\'s page revoking junk never reaches the app\'s per-address count', async () => {
    const clientId = await registerApp(SPA)
    const result = await call('/oauth/revoke', {origin: 'https://evil.example', form: {client_id: clientId, token: 'dead'}})
    assert.equal(result.status, 400)
    // the only limit it met is the per-ip one, whose policy is 50; a request that is counted by both names the last, 600
    assert.match(result.headers.get('ratelimit-policy') ?? '', /q=50\b/)
    assert.doesNotMatch(result.headers.get('ratelimit-policy') ?? '', /q=600\b/)
    const own = await call('/oauth/revoke', {origin: SPA, form: {client_id: clientId, token: 'dead'}})
    assert.match(own.headers.get('ratelimit-policy') ?? '', /q=600\b/)
  })
})
