import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { beforeEach, describe, test } from 'node:test'
import * as jose from 'jose'

import { getPublishedJwks, resetSigningKeyForTests, getSigningKeys } from '../src/app/oidc/keys.js'
import { requestFields } from '../src/app/middlewares/request-logger.js'
import { db } from '../src/db/index.js'
import { oauthClientsTable, oauthConsentsTable, oauthRefreshTokensTable } from '../src/db/schema.js'
import { Client, createUser, resetDatabase, sessionsOf, sha256, signIn, startApp } from './helpers.js'

// signing out at ckauth when an app asks: GET and POST /oauth/logout, and the page's two calls. the rows of
// docs/specs/01-logout.md's "Pass or fail" table are named in the tests ("row 1"); row 10 is the browser's (e2e)
const baseUrl = await startApp()

beforeEach(resetDatabase)

const ISSUER = new URL(process.env.FRONTEND_URL || 'http://localhost:3000').origin
const REDIRECT_URI = 'https://shop.example/callback'
const SIGNED_OUT = 'https://shop.example/signed-out'
const SIGNED_OUT_QUERY = 'https://shop.example/bye?lang=en'
const SECRET = 'shop-secret'
const SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const

async function registerApp(values: Partial<typeof oauthClientsTable.$inferInsert> = {}) {
  const [app] = await db.insert(oauthClientsTable).values({
    name: 'Shop', type: 'confidential', secretHash: sha256(SECRET), redirectUris: [REDIRECT_URI],
    postLogoutRedirectUris: [SIGNED_OUT, SIGNED_OUT_QUERY], allowedScopes: [...SCOPES], sector: 'shop.example', ...values,
  }).returning({id: oauthClientsTable.id})
  assert.ok(app)
  return app.id
}

const otherApp = () => registerApp({name: 'Other', redirectUris: ['https://other.example/cb'], postLogoutRedirectUris: ['https://other.example/out'], sector: 'other.example'})

type HintOptions = {claims?: jose.JWTPayload, header?: Partial<jose.JWTHeaderParameters>, key?: CryptoKey | Uint8Array, age?: number}

// an id token as /token signs it, `age` seconds old; each refusal test changes one thing
async function hintFor(clientId: string, {claims = {}, header = {}, key, age = 0}: HintOptions = {}) {
  const signing = (await getSigningKeys()).ES256
  const now = Math.floor(Date.now() / 1000) - age
  return new jose.SignJWT({iss: ISSUER, sub: 'a-pairwise-sub', aud: clientId, iat: now, exp: now + 300, name: 'Asha Rao', email: 'asha@example.com', ...claims})
    .setProtectedHeader({alg: 'ES256', kid: signing.kid, typ: 'JWT', ...header})
    .sign(key ?? signing.privateKey)
}

type Params = Record<string, string> | [string, string][]
const logoutPath = (params: Params = {}) => `/oauth/logout?${new URLSearchParams(params)}`
const requestPath = (params: Params = {}) => `/oauth/logout/request?${new URLSearchParams(params)}`

// row 9: whatever was sent, the page's address holds only these, and never the hint
function assertAsksOnPage(location: URL | null, expected: Record<string, string>) {
  assert.ok(location)
  assert.equal(`${location.origin}${location.pathname}`, `${ISSUER}/authorize/logout`)
  assert.deepEqual(Object.fromEntries(location.searchParams), expected)
}

async function postForm(client: Client | null, body: string, contentType = 'application/x-www-form-urlencoded') {
  const cookie = client ? `access_token=${client.cookie('access_token')}; refresh_token=${client.cookie('refresh_token')}` : ''
  return fetch(`${baseUrl}/oauth/logout`, {method: 'POST', redirect: 'manual', body, headers: {
    'content-type': contentType, 'x-forwarded-for': '10.220.0.1', origin: 'https://shop.example', 'sec-fetch-site': 'cross-site', ...(cookie ? {cookie} : {}),
  }})
}

const stillSignedIn = async (client: Client) => (await client.get('/auth/me')).status === 200

describe('/oauth/logout: what the front door does', () => {
  test('row 1: get and post from another site change nothing, with or without a valid hint', async () => {
    const clientId = await registerApp()
    const user = await createUser()
    const browser = await signIn(baseUrl, user)
    browser.browserHeaders = {'sec-fetch-site': 'cross-site'}
    const params = {id_token_hint: await hintFor(clientId), post_logout_redirect_uri: SIGNED_OUT, state: 's1'}

    const got = await browser.navigate(logoutPath(params))
    assert.equal(got.status, 302)
    assert.equal(got.headers.get('cache-control'), 'no-store')
    assertAsksOnPage(got.location, {client_id: clientId, post_logout_redirect_uri: SIGNED_OUT, state: 's1'})
    const posted = await postForm(browser, new URLSearchParams(params).toString())

    assert.deepEqual(got.setCookies, [])
    assert.deepEqual(posted.headers.getSetCookie(), [])
    assert.equal((await sessionsOf(user.id)).length, 1)
    browser.browserHeaders = {}
    assert.ok(await stillSignedIn(browser))
  })

  test('a post becomes the same get: 303, a relative address, and repeated parameters kept for the get to refuse', async () => {
    const response = await postForm(null, 'state=a%26b+c&client_id=one&client_id=two')
    assert.equal(response.status, 303)
    assert.equal(response.headers.get('location'), '?state=a%26b+c&client_id=one&client_id=two')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal((await postForm(null, '')).headers.get('location'), '?')
  })

  test('row 11: a body that is too long, not a form, or too long as an address ends on the error page', async () => {
    const errorPage = `${ISSUER}/authorize/error?error=invalid_logout`
    // the last is under 8 kb as a body, but every character becomes three in an address
    for(const [body, type] of [[`state=${'x'.repeat(9000)}`, 'application/x-www-form-urlencoded'], ['{"state":"s"}', 'application/json'],
      ['{"state":', 'application/json'], [JSON.stringify({state: 'x'.repeat(60_000)}), 'application/json'], [`state=${'"'.repeat(5000)}`, 'application/x-www-form-urlencoded']] as const) {
      const response = await postForm(null, body, type)
      assert.equal(response.status, 302, type)
      assert.equal(response.headers.get('location'), errorPage)
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
  })

  test('over the rate limit it is still a page, not json', async () => {
    const browser = new Client(baseUrl)
    for(let call = 0; call < 100; call++) {
      await browser.navigate(logoutPath())
    }
    const limited = await browser.navigate(logoutPath())
    assert.equal(limited.location?.href, `${ISSUER}/authorize/error?error=temporarily_unavailable`)
  })
})

describe('/oauth/logout: what a renewal or a stranger must not break', () => {
  test('a cookie that was just renewed in another tab leads to the page that asks, not straight back to the app', async () => {
    const clientId = await registerApp()
    const tab = await signIn(baseUrl, await createUser())
    const stale = tab.clone()
    assert.equal((await tab.post('/auth/refresh')).status, 200)
    const {location} = await stale.navigate(logoutPath({id_token_hint: await hintFor(clientId), post_logout_redirect_uri: SIGNED_OUT}))
    assertAsksOnPage(location, {client_id: clientId, post_logout_redirect_uri: SIGNED_OUT})
  })

  test('signing out with a cookie renewed a moment earlier still ends the session', async () => {
    const user = await createUser()
    const tab = await signIn(baseUrl, user)
    const other = await signIn(baseUrl, user)
    const stale = tab.clone()
    assert.equal((await tab.post('/auth/refresh')).status, 200)
    assert.equal((await stale.post('/oauth/logout/confirm', {signOut: true})).status, 200)
    assert.equal(await stillSignedIn(tab), false)
    assert.equal((await tab.post('/auth/refresh')).status, 401)
    assert.ok(await stillSignedIn(other))
  })

  test('the front door\'s limit, which any site can use up, never blocks the page or the sign-out', async () => {
    const browser = await signIn(baseUrl, await createUser())
    for(let call = 0; call < 101; call++) {
      await browser.navigate(logoutPath())
    }
    assert.match((await browser.navigate(logoutPath())).location?.href ?? '', /temporarily_unavailable/)
    assert.equal((await browser.get(requestPath())).status, 200)
    assert.equal((await browser.post('/oauth/logout/confirm', {signOut: true})).status, 200)
    assert.equal(await stillSignedIn(browser), false)
  })

  test('another site can neither read the page\'s call nor use up its limit', async () => {
    const browser = await signIn(baseUrl, await createUser())
    for(const site of ['cross-site', 'same-site', 'none']) {
      browser.browserHeaders = {'sec-fetch-site': site}
      assert.equal((await browser.get(requestPath())).status, 403, site)
    }
    for(let call = 0; call < 101; call++) {
      await browser.get(requestPath())
    }
    browser.browserHeaders = {'sec-fetch-site': 'same-origin'}
    assert.equal((await browser.get(requestPath())).status, 200)
  })

  test('the page\'s own limit never blocks the sign-out either', async () => {
    const browser = await signIn(baseUrl, await createUser())
    for(let call = 0; call < 100; call++) {
      await browser.get(requestPath())
    }
    assert.equal((await browser.get(requestPath())).status, 429)
    assert.equal((await browser.post('/oauth/logout/confirm', {signOut: true})).status, 200)
    assert.equal(await stillSignedIn(browser), false)
  })
})

describe('/oauth/logout: which app, and where it may return to', () => {
  test('row 2: an address one character off, on another app or on a disabled app is dropped', async () => {
    const clientId = await registerApp()
    const other = await otherApp()
    const disabled = await registerApp({status: 'disabled'})
    const browser = new Client(baseUrl)
    const attempts: [string, string][] = [
      [clientId, `${SIGNED_OUT}/`], [clientId, SIGNED_OUT.toUpperCase()], [clientId, `${SIGNED_OUT}?x=1`], [clientId, 'https://evil.example/'],
      [clientId, REDIRECT_URI], [clientId, `${SIGNED_OUT}\0`], [clientId, ''], [other, SIGNED_OUT], [disabled, SIGNED_OUT], [randomUUID(), SIGNED_OUT], ['shop', SIGNED_OUT],
    ]
    for(const [app, uri] of attempts) {
      // even with a genuine hint and nobody signed in, the one case that would otherwise go straight back
      const params = {id_token_hint: await hintFor(app), post_logout_redirect_uri: uri, state: 's'}
      assertAsksOnPage((await browser.navigate(logoutPath(params))).location, {})
      const shown = await browser.get(requestPath({client_id: app, post_logout_redirect_uri: uri}))
      assert.equal(shown.body.data.app, null, `${app} ${uri}`)
    }
  })

  test('a loopback address gets no free port here', async () => {
    const clientId = await registerApp({postLogoutRedirectUris: ['http://127.0.0.1/out']})
    const {location} = await new Client(baseUrl).navigate(logoutPath({id_token_hint: await hintFor(clientId), post_logout_redirect_uri: 'http://127.0.0.1:5000/out'}))
    assertAsksOnPage(location, {})
  })

  test('row 4: a genuine hint proves the app though it expired long ago, and nobody signed in means straight back', async () => {
    const clientId = await registerApp()
    const hint = await hintFor(clientId, {age: 30 * 24 * 3600})
    const params = {id_token_hint: hint, post_logout_redirect_uri: SIGNED_OUT}
    assert.equal((await new Client(baseUrl).navigate(logoutPath(params))).location?.href, SIGNED_OUT)
    assert.equal((await new Client(baseUrl).navigate(logoutPath({...params, client_id: clientId, state: 'abc'}))).location?.href, `${SIGNED_OUT}?state=abc`)
  })

  test('a client_id alone is never sent straight back, signed in or not', async () => {
    const clientId = await registerApp()
    const params = {client_id: clientId, post_logout_redirect_uri: SIGNED_OUT}
    assertAsksOnPage((await new Client(baseUrl).navigate(logoutPath(params))).location, params)
  })

  test('row 3: a hint ckauth did not sign as an id token proves nothing', async () => {
    const clientId = await registerApp()
    const {kid} = (await getSigningKeys()).ES256
    const publicJwk = (await getPublishedJwks()).find(({alg}) => alg === 'ES256')
    const foreign = await jose.generateKeyPair('ES256')
    const good = await hintFor(clientId)
    const [, payload = '', signature = ''] = good.split('.')
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const hsInput = `${encode({alg: 'HS256', kid, typ: 'JWT'})}.${payload}`
    const hints: Record<string, string> = {
      'a changed payload': `${good.split('.')[0]}.${encode({iss: ISSUER, sub: 'x', aud: clientId, exp: 9999999999})}.${signature}`,
      'an access token': await hintFor(clientId, {header: {typ: 'at+jwt'}}),
      'no typ': await hintFor(clientId, {header: {typ: undefined as unknown as string}}),
      'hs256 with the public key': `${hsInput}.${createHmac('sha256', JSON.stringify(publicJwk)).update(hsInput).digest('base64url')}`,
      'alg none': `${encode({alg: 'none', kid, typ: 'JWT'})}.${payload}.`,
      'another key under our kid': await hintFor(clientId, {key: foreign.privateKey}),
      'an unknown kid': await hintFor(clientId, {header: {kid: 'other'}}),
      'another issuer': await hintFor(clientId, {claims: {iss: 'https://evil.example'}}),
      'two audiences': await hintFor(clientId, {claims: {aud: [clientId, randomUUID()]}}),
      'an audience that is no app id': await hintFor(clientId, {claims: {aud: 'shop'}}),
      'over 4 kb': await hintFor(clientId, {claims: {name: 'x'.repeat(4000)}}),
      'not a jwt': 'nonsense',
    }
    for(const [what, hint] of Object.entries(hints)) {
      const params = {id_token_hint: hint, post_logout_redirect_uri: SIGNED_OUT}
      assertAsksOnPage((await new Client(baseUrl).navigate(logoutPath(params))).location, {})
      // with a client_id beside it the app is known again, but not proved: the page, not a redirect to the app
      assert.equal((await new Client(baseUrl).navigate(logoutPath({...params, client_id: clientId}))).location?.pathname, '/authorize/logout', what)
    }
  })

  test('no signing key: the hint proves nothing, and signing out still works', async () => {
    const clientId = await registerApp()
    const hint = await hintFor(clientId)
    const pem = process.env.OIDC_SIGNING_KEY
    try {
      delete process.env.OIDC_SIGNING_KEY
      resetSigningKeyForTests()
      const {location} = await new Client(baseUrl).navigate(logoutPath({id_token_hint: hint, client_id: clientId, post_logout_redirect_uri: SIGNED_OUT}))
      assertAsksOnPage(location, {client_id: clientId, post_logout_redirect_uri: SIGNED_OUT})
    } finally {
      process.env.OIDC_SIGNING_KEY = pem
      resetSigningKeyForTests()
    }
  })

  test('a hint and a client_id that disagree, or any parameter twice: no app', async () => {
    const clientId = await registerApp()
    const other = await otherApp()
    const hint = await hintFor(clientId)
    const base: [string, string][] = [['id_token_hint', hint], ['post_logout_redirect_uri', SIGNED_OUT], ['client_id', clientId], ['state', 's']]
    const attempts: [string, string][][] = [[['id_token_hint', hint], ['client_id', other], ['post_logout_redirect_uri', SIGNED_OUT]], ...base.map((pair) => [...base, pair])]
    for(const params of attempts) {
      assertAsksOnPage((await new Client(baseUrl).navigate(logoutPath(params))).location, {})
    }
  })

  test('a state /authorize would refuse is left out', async () => {
    const clientId = await registerApp()
    const hint = await hintFor(clientId)
    for(const state of ['line\nbreak', 'é', 'x'.repeat(513), '']) {
      const {location} = await new Client(baseUrl).navigate(logoutPath({id_token_hint: hint, post_logout_redirect_uri: SIGNED_OUT, state}))
      assert.equal(location?.href, SIGNED_OUT)
    }
  })
})

describe('the sign-out page\'s calls', () => {
  test('shows the app, its host and the signed-in account, also after the access token is gone', async () => {
    const clientId = await registerApp()
    const user = await createUser()
    const browser = await signIn(baseUrl, user)
    browser.setCookie('access_token', 'expired')
    const shown = await browser.get(requestPath({client_id: clientId, post_logout_redirect_uri: SIGNED_OUT}))
    assert.equal(shown.status, 200)
    assert.equal(shown.headers.get('cache-control'), 'no-store')
    assert.deepEqual(shown.body.data, {app: {name: 'Shop', kind: 'web', host: 'shop.example'}, signedInAs: user.email})
    assert.deepEqual((await new Client(baseUrl).get(requestPath())).body.data, {app: null, signedInAs: null})
  })

  test('row 7: sign out ends this device only; another device and the app\'s refresh token live on', async () => {
    const clientId = await registerApp()
    const user = await createUser()
    const laptop = await signIn(baseUrl, user)
    const phone = await signIn(baseUrl, user)
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: [...SCOPES]})
    const verifier = randomBytes(32).toString('base64url')
    const code = (await laptop.navigate(`/oauth/authorize?${new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: REDIRECT_URI, scope: SCOPES.join(' '),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    })}`)).location?.searchParams.get('code')
    const token = (form: Record<string, string>) => fetch(`${baseUrl}/oauth/token`, {method: 'POST', body: new URLSearchParams(form), headers: {authorization: `Basic ${Buffer.from(`${clientId}:${SECRET}`).toString('base64')}`}})
    const tokens = await (await token({grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier})).json() as any

    // the real id token /token issued, as the app would send it
    assertAsksOnPage((await laptop.navigate(logoutPath({id_token_hint: tokens.id_token, post_logout_redirect_uri: SIGNED_OUT}))).location, {client_id: clientId, post_logout_redirect_uri: SIGNED_OUT})
    const stolen = laptop.clone()
    laptop.setCookie('access_token', 'expired')
    const answer = await laptop.post('/oauth/logout/confirm', {clientId, postLogoutRedirectUri: SIGNED_OUT, state: 'a&b', signOut: true})

    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.equal(answer.headers.get('cache-control'), 'no-store')
    assert.equal(answer.body.data.redirectTo, `${SIGNED_OUT}?state=a%26b`)
    assert.equal(laptop.cookie('refresh_token'), undefined)
    assert.equal(laptop.cookie('access_token'), undefined)
    assert.equal(await stillSignedIn(stolen), false)
    assert.ok(await stillSignedIn(phone))
    assert.equal((await sessionsOf(user.id)).length, 1)
    assert.equal((await db.select().from(oauthRefreshTokensTable)).length, 1)
    assert.equal((await token({grant_type: 'refresh_token', refresh_token: tokens.refresh_token})).status, 200)
  })

  test('staying signed in changes nothing and still returns; row 8: the state joins an existing query', async () => {
    const clientId = await registerApp()
    const browser = await signIn(baseUrl, await createUser())
    const answer = await browser.post('/oauth/logout/confirm', {clientId, postLogoutRedirectUri: SIGNED_OUT_QUERY, state: 'x y', signOut: false})
    assert.equal(answer.body.data.redirectTo, `${SIGNED_OUT_QUERY}&state=x+y`)
    assert.deepEqual(answer.setCookies, [])
    assert.ok(await stillSignedIn(browser))
  })

  test('row 5: an unregistered address never comes back, and the person is signed out all the same', async () => {
    const clientId = await registerApp()
    const bodies = [{clientId, postLogoutRedirectUri: 'https://evil.example/'}, {clientId}, {postLogoutRedirectUri: SIGNED_OUT}, {}]
    for(const body of bodies) {
      const browser = await signIn(baseUrl, await createUser())
      const answer = await browser.post('/oauth/logout/confirm', {...body, signOut: true})
      assert.equal(answer.body.data.redirectTo, null)
      assert.equal(await stillSignedIn(browser), false)
    }
  })

  test('row 6: refused from a sibling or another site; an unknown field or no answer is a 400', async () => {
    const browser = await signIn(baseUrl, await createUser())
    for(const headers of [{'sec-fetch-site': 'same-site'}, {'sec-fetch-site': 'cross-site'}, {origin: 'https://blog.chiragdev.com'}]) {
      browser.browserHeaders = headers as unknown as Record<string, string>
      assert.equal((await browser.post('/oauth/logout/confirm', {signOut: true})).status, 403)
    }
    browser.browserHeaders = {}
    assert.equal((await browser.post('/oauth/logout/confirm', {})).status, 400)
    assert.equal((await browser.post('/oauth/logout/confirm', {signOut: true, userId: 'x'})).status, 400)
    assert.ok(await stillSignedIn(browser))
  })

  test('row 9: the request log names the route and never the query', () => {
    const fields = requestFields({method: 'GET', originalUrl: '/oauth/logout?id_token_hint=ey.secret.x', route: {path: '/logout'}, headers: {}, ip: '203.0.113.7'} as any, {statusCode: 302} as any, 1)
    assert.equal(fields.route, '/oauth/logout')
    assert.doesNotMatch(JSON.stringify(fields), /secret/)
  })
})
