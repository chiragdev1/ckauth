import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { beforeEach, describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import type { ErrorRequestHandler, Request, Response } from 'express'
import * as jose from 'jose'

import { db } from '../src/db/index.js'
import { oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRequestsTable, oauthSubjectsTable, sessionsTable, usersTable } from '../src/db/schema.js'
import { isRegisteredRedirectUri } from '../src/app/oauth/redirect-uri.js'
import { browserBindingCookieName } from '../src/app/oauth/browser.js'
import { handleAuthorizeFailure } from '../src/app/oauth/controller.js'
import { formToGet } from '../src/app/oauth/form-post.js'
import { pruneExpiredOauthRequests } from '../src/app/oauth/prune.js'
import { getPublishedJwks, getSigningKeys } from '../src/app/oidc/keys.js'
import { insertedRow } from '../src/utils/inserted-row.js'
import { routeOf } from '../src/app/middlewares/request-logger.js'
import { allowRequest, Client, createUser, resetDatabase, sessionsOf, sha256, signIn, startApp } from './helpers.js'

// GET /oauth/authorize (docs/OIDC.md, steps 2–5 and rules 1–7, 10, 20–22). the negative cases come first: each one
// checks what comes back *and* that nothing was saved, since a refused request must leave no code and no pending request
const baseUrl = await startApp()

beforeEach(resetDatabase)

const ISSUER = 'http://ckauth.test'
const REDIRECT_URI = 'https://shop.example/callback'
const verifier = randomBytes(32).toString('base64url')
const CHALLENGE = createHash('sha256').update(verifier).digest('base64url')

type NewApp = Partial<typeof oauthClientsTable.$inferInsert>
async function registerApp(values: NewApp = {}) {
  const [app] = await db.insert(oauthClientsTable).values({
    name: 'Shop', type: 'confidential', secretHash: sha256('shop-secret'), redirectUris: [REDIRECT_URI],
    allowedScopes: ['openid', 'profile', 'email'], sector: 'shop.example', ...values,
  }).returning({id: oauthClientsTable.id})
  assert.ok(app)
  return app.id
}

// a well-formed request; null leaves a parameter out, and an array repeats it
type Params = Record<string, string | string[] | null>
function authorizePath(clientId: string, overrides: Params = {}) {
  const params: Params = {
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT_URI, scope: 'openid email',
    state: 'af0ifjsldkj', nonce: 'n-0S6_WzA2Mj', code_challenge: CHALLENGE, code_challenge_method: 'S256', ...overrides,
  }
  const query = new URLSearchParams()
  for(const [name, value] of Object.entries(params)) {
    for(const one of value === null ? [] : [value].flat()) {
      query.append(name, one)
    }
  }
  return `/oauth/authorize?${query}`
}

async function savedRows() {
  const [requests, codes] = await Promise.all([db.select().from(oauthRequestsTable), db.select().from(oauthCodesTable)])
  return {requests, codes}
}

async function assertNothingSaved(result: {setCookies: string[]}) {
  const {requests, codes} = await savedRows()
  assert.equal(requests.length, 0, 'a pending request was saved')
  assert.equal(codes.length, 0, 'a code was issued')
  assert.ok(!result.setCookies.some((line) => line.startsWith('oauth_binding=')), 'a binding cookie was set')
}

type Navigation = Awaited<ReturnType<Client['navigate']>>

// ckauth's own error page: never the app's redirect uri (rule 5), and only a fixed code in the url
async function assertErrorPage(result: Navigation, error: string) {
  assert.equal(result.status, 302)
  assert.equal(result.location?.origin, ISSUER)
  assert.equal(result.location?.pathname, '/authorize/error')
  assert.deepEqual([...result.location!.searchParams], [['error', error]])
  assert.equal(result.headers.get('cache-control'), 'no-store')
  await assertNothingSaved(result)
}

// an error sent back to the app: its redirect uri, with error, state and iss (rule 4)
async function assertClientError(result: Navigation, error: string, state: string | null = 'af0ifjsldkj') {
  assert.equal(result.status, 302)
  assert.equal(`${result.location?.origin}${result.location?.pathname}`, REDIRECT_URI)
  assert.equal(result.location?.searchParams.get('error'), error)
  // rfc 6749 §4.1.2.1: printable ascii without " or \, so it's safe wherever the app shows it
  assert.match(result.location?.searchParams.get('error_description') ?? '', /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/)
  assert.equal(result.location?.searchParams.get('state'), state)
  assert.equal(result.location?.searchParams.get('iss'), ISSUER)
  assert.equal(result.location?.searchParams.get('code'), null)
  assert.equal(result.headers.get('cache-control'), 'no-store')
  await assertNothingSaved(result)
}

async function signedInUser() {
  const user = await createUser()
  const browser = await signIn(baseUrl, user)
  return {user, browser}
}

async function consent(userId: string, clientId: string, scopes: ('openid' | 'profile' | 'email' | 'offline_access')[]) {
  await db.insert(oauthConsentsTable).values({userId, clientId, scopes})
}

describe('the redirect uri comparison (rule 6)', () => {
  const registered = ['https://shop.example/callback']

  test('an https redirect matches only character for character', () => {
    assert.ok(isRegisteredRedirectUri(registered, 'https://shop.example/callback'))
    for(const uri of [
      'https://shop.example/callback/', 'https://shop.example/callbac', 'https://SHOP.example/callback',
      'http://shop.example/callback', 'https://shop.example/callback?x=1', 'https://shop.example/callback#x',
      'https://shop.example:443/callback', 'https://shop.example:8443/callback', 'https://shop.example.evil.test/callback',
      'https://shop.example/x/../callback', ' https://shop.example/callback', '', 'http://127.0.0.1/callback',
    ]) {
      assert.ok(!isRegisteredRedirectUri(registered, uri), uri)
    }
  })

  test('a registered http://127.0.0.1 redirect accepts any port, and nothing else differs', () => {
    const loopback = ['http://127.0.0.1/callback']
    for(const uri of ['http://127.0.0.1/callback', 'http://127.0.0.1:51234/callback', 'http://127.0.0.1:1/callback', 'http://127.0.0.1:65535/callback']) {
      assert.ok(isRegisteredRedirectUri(loopback, uri), uri)
    }
    for(const uri of [
      'http://127.0.0.1:51234/other', 'http://127.0.0.1:51234/callback?x=1', 'http://127.0.0.1:51234/callback/',
      'http://127.0.0.1:51234/callback#x', 'http://localhost:51234/callback', 'http://127.0.0.2:51234/callback',
      'https://127.0.0.1:51234/callback', 'http://[::1]:51234/callback', 'http://127.0.0.1:0/callback',
      'http://127.0.0.1:65536/callback', 'http://127.0.0.1:051234/callback', 'http://127.0.0.1:/callback',
      'http://127.0.0.1:51234@evil.test/callback', 'http://127.0.0.1.evil.test/callback', 'http://127.0.0.1:51234',
    ]) {
      assert.ok(!isRegisteredRedirectUri(loopback, uri), uri)
    }
  })

  test('the port exception also covers a loopback registered with a port, or with no path', () => {
    assert.ok(isRegisteredRedirectUri(['http://127.0.0.1:8080/cb'], 'http://127.0.0.1:9999/cb'))
    assert.ok(isRegisteredRedirectUri(['http://127.0.0.1'], 'http://127.0.0.1:5000'))
    assert.ok(!isRegisteredRedirectUri(['http://127.0.0.1'], 'http://127.0.0.1:5000/'))
  })
})

describe('GET /oauth/authorize: the client and redirect uri come first, on ckauth\'s own page (rule 5)', () => {
  test('an unknown, malformed, missing or repeated client_id never redirects', async () => {
    const clientId = await registerApp()
    const browser = new Client(baseUrl)
    for(const id of [crypto.randomUUID(), 'shop_123', clientId.toUpperCase(), `${clientId} `, '']) {
      await assertErrorPage(await browser.navigate(authorizePath(id)), 'invalid_client')
    }
    await assertErrorPage(await browser.navigate(authorizePath(clientId, {client_id: null})), 'invalid_client')
    await assertErrorPage(await browser.navigate(authorizePath(clientId, {client_id: [clientId, clientId]})), 'invalid_client')
  })

  test('a disabled app is unknown', async () => {
    const clientId = await registerApp({status: 'disabled'})
    await assertErrorPage(await new Client(baseUrl).navigate(authorizePath(clientId)), 'invalid_client')
  })

  test('a redirect uri that is missing, repeated or one character off never redirects', async () => {
    const clientId = await registerApp()
    const browser = new Client(baseUrl)
    for(const uri of ['https://shop.example/callback/', 'https://shop.example/callbacks', 'https://evil.test/callback', '']) {
      await assertErrorPage(await browser.navigate(authorizePath(clientId, {redirect_uri: uri})), 'invalid_redirect_uri')
    }
    await assertErrorPage(await browser.navigate(authorizePath(clientId, {redirect_uri: null})), 'invalid_redirect_uri')
    await assertErrorPage(await browser.navigate(authorizePath(clientId, {redirect_uri: [REDIRECT_URI, REDIRECT_URI]})), 'invalid_redirect_uri')
  })

  test('a bad redirect uri wins over every other error, so nothing is sent to an unregistered address', async () => {
    const clientId = await registerApp()
    const result = await new Client(baseUrl).navigate(authorizePath(clientId, {redirect_uri: 'https://evil.test/cb', code_challenge: null, response_type: 'token', scope: 'admin'}))
    await assertErrorPage(result, 'invalid_redirect_uri')
  })

  test('a redirect uri registered to another app is refused', async () => {
    await registerApp({redirectUris: ['https://other.example/callback'], sector: 'other.example'})
    const clientId = await registerApp()
    await assertErrorPage(await new Client(baseUrl).navigate(authorizePath(clientId, {redirect_uri: 'https://other.example/callback'})), 'invalid_redirect_uri')
  })
})

describe('GET /oauth/authorize: every other problem goes back to the app as ?error=', () => {
  const cases: [string, Params, string][] = [
    ['no response_type', {response_type: null}, 'invalid_request'],
    ['the implicit flow (rule 1)', {response_type: 'token'}, 'unsupported_response_type'],
    ['a hybrid flow (rule 1)', {response_type: 'code id_token'}, 'unsupported_response_type'],
    ['answers in the fragment (rule 1)', {response_mode: 'fragment'}, 'invalid_request'],
    ['answers in a form post', {response_mode: 'form_post'}, 'invalid_request'],
    ['no openid scope', {scope: 'email'}, 'invalid_scope'],
    ['no scope at all', {scope: null}, 'invalid_scope'],
    ['a scope the app is not registered for (rule 20)', {scope: 'openid offline_access'}, 'invalid_scope'],
    ['a scope nobody knows', {scope: 'openid admin'}, 'invalid_scope'],
    ['two spaces between scopes', {scope: 'openid  email'}, 'invalid_scope'],
    ['no pkce challenge (rule 3)', {code_challenge: null}, 'invalid_request'],
    ['no challenge method, which means plain (rule 2)', {code_challenge_method: null}, 'invalid_request'],
    ['plain pkce (rule 2)', {code_challenge_method: 'plain'}, 'invalid_request'],
    ['a lowercase method name', {code_challenge_method: 's256'}, 'invalid_request'],
    ['a challenge too short for s256', {code_challenge: 'abc'}, 'invalid_request'],
    ['a challenge one character too long', {code_challenge: `${CHALLENGE}A`}, 'invalid_request'],
    ['a challenge in base64, not base64url', {code_challenge: `${CHALLENGE.slice(0, 41)}+=`}, 'invalid_request'],
    ['a nonce over 512 characters', {nonce: 'n'.repeat(513)}, 'invalid_request'],
    ['a nonce with a control character', {nonce: 'n\n1'}, 'invalid_request'],
    ['prompt=none with another value (rule 22)', {prompt: 'none login'}, 'invalid_request'],
    ['an unknown prompt value', {prompt: 'bogus'}, 'invalid_request'],
    ['a double space in prompt', {prompt: 'login  consent'}, 'invalid_request'],
    ['a request object', {request: 'eyJhbGciOiJub25lIn0.e30.'}, 'request_not_supported'],
    ['a request_uri', {request_uri: 'https://evil.test/request.jwt'}, 'request_uri_not_supported'],
    ['dynamic registration', {registration: '{}'}, 'registration_not_supported'],
    ['a repeated scope (parameter pollution)', {scope: ['openid', 'openid email']}, 'invalid_request'],
    ['a repeated code_challenge', {code_challenge: [CHALLENGE, CHALLENGE]}, 'invalid_request'],
    ['a repeated parameter the app need not send', {nonce: ['a', 'b']}, 'invalid_request'],
  ]
  for(const [name, overrides, error] of cases) {
    test(name, async () => {
      const clientId = await registerApp()
      await assertClientError(await new Client(baseUrl).navigate(authorizePath(clientId, overrides)), error)
    })
  }

  test('max_age must be a whole, non-negative number of seconds', async () => {
    const clientId = await registerApp()
    for(const maxAge of ['-1', '1.5', 'abc', '1e3', '0100', '9999999999', ' ']) {
      await assertClientError(await new Client(baseUrl).navigate(authorizePath(clientId, {max_age: maxAge})), 'invalid_request')
    }
  })

  test('a state that is too long, repeated or unprintable is refused and never reflected', async () => {
    const clientId = await registerApp()
    for(const state of ['s'.repeat(513), 'a\u0000b', 'café']) {
      await assertClientError(await new Client(baseUrl).navigate(authorizePath(clientId, {state})), 'invalid_request', null)
    }
    await assertClientError(await new Client(baseUrl).navigate(authorizePath(clientId, {state: ['a', 'b']})), 'invalid_request', null)
  })

  test('without state, the error carries none', async () => {
    const clientId = await registerApp()
    await assertClientError(await new Client(baseUrl).navigate(authorizePath(clientId, {state: null, code_challenge: null})), 'invalid_request', null)
  })

  test('the answer is appended to a registered query string, which stays exactly as registered', async () => {
    const redirectUri = 'https://shop.example/callback?tenant=a%20b'
    const clientId = await registerApp({redirectUris: [redirectUri]})
    const result = await new Client(baseUrl).navigate(authorizePath(clientId, {redirect_uri: redirectUri, response_type: 'token'}))
    assert.match(result.headers.get('location') ?? '', /^https:\/\/shop\.example\/callback\?tenant=a%20b&error=unsupported_response_type&/)
  })
})

describe('GET /oauth/authorize: without a usable session, the request waits for sign-in', () => {
  test('a valid request from a signed-out browser is saved and sent to /sign-in?continue=<id>', async () => {
    const clientId = await registerApp()
    const browser = new Client(baseUrl)
    const result = await browser.navigate(authorizePath(clientId, {scope: 'email profile openid', max_age: '300', prompt: 'consent login consent'}))

    assert.equal(result.status, 302)
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.equal(result.location?.origin, ISSUER)
    assert.equal(result.location?.pathname, '/sign-in')
    // an id, never a url (no open redirect through the sign-in page)
    const id = result.location?.searchParams.get('continue')
    assert.match(id ?? '', /^[0-9a-f-]{36}$/)
    assert.deepEqual([...result.location!.searchParams.keys()], ['continue'])

    const {requests, codes} = await savedRows()
    assert.equal(codes.length, 0)
    assert.equal(requests.length, 1)
    const [saved] = requests
    assert.equal(saved?.id, id)
    assert.equal(saved?.clientId, clientId)
    assert.equal(saved?.redirectUri, REDIRECT_URI)
    // one fixed order, whatever the app asked for
    assert.deepEqual(saved?.scopes, ['openid', 'profile', 'email'])
    assert.equal(saved?.state, 'af0ifjsldkj')
    assert.equal(saved?.nonce, 'n-0S6_WzA2Mj')
    assert.equal(saved?.codeChallenge, CHALLENGE)
    assert.equal(saved?.prompt, 'consent login')
    assert.equal(saved?.maxAge, 300)
    assert.equal(saved!.expiresAt.getTime() - saved!.createdAt.getTime(), 10 * 60 * 1000)
  })

  test('the request is tied to this browser by a random cookie whose hash is stored (rule 10)', async () => {
    const clientId = await registerApp()
    const browser = new Client(baseUrl)
    const result = await browser.navigate(authorizePath(clientId))

    const line = result.setCookies.find((cookie) => cookie.startsWith('oauth_binding='))
    assert.ok(line, 'no binding cookie')
    assert.match(line, /; Max-Age=600;/)
    assert.match(line, /; Path=\//)
    assert.match(line, /; HttpOnly/)
    assert.match(line, /; SameSite=Lax/)
    const value = browser.cookie('oauth_binding')
    assert.match(value ?? '', /^[0-9a-f]{64}$/)
    const [saved] = (await savedRows()).requests
    assert.equal(saved?.browserBindingHash, sha256(value!))
  })

  test('a second request from the same browser keeps its cookie, so two tabs both stay valid', async () => {
    const clientId = await registerApp()
    const browser = new Client(baseUrl)
    await browser.navigate(authorizePath(clientId))
    const first = browser.cookie('oauth_binding')
    await browser.navigate(authorizePath(clientId, {state: 'second-tab'}))
    assert.equal(browser.cookie('oauth_binding'), first)
    const {requests} = await savedRows()
    assert.equal(requests.length, 2)
    assert.ok(requests.every((request) => request.browserBindingHash === sha256(first!)))
  })

  test('a binding cookie that is not one ckauth made is replaced', async () => {
    const clientId = await registerApp()
    const browser = new Client(baseUrl)
    browser.setCookie('oauth_binding', 'attacker-chosen')
    await browser.navigate(authorizePath(clientId))
    const value = browser.cookie('oauth_binding')
    assert.match(value ?? '', /^[0-9a-f]{64}$/)
    assert.equal((await savedRows()).requests[0]?.browserBindingHash, sha256(value!))
  })

  test('the cookie is __Host- prefixed when cookies are Secure, so a sibling subdomain cannot plant one', () => {
    assert.equal(browserBindingCookieName(true), '__Host-oauth_binding')
    assert.equal(browserBindingCookieName(false), 'oauth_binding')
  })

  test('a parameter without a value counts as left out (rfc 6749 §3.1)', async () => {
    const clientId = await registerApp()
    await new Client(baseUrl).navigate(authorizePath(clientId, {state: '', nonce: '', prompt: '', max_age: '', response_mode: '', request: '', request_uri: '', registration: ''}))
    const [saved] = (await savedRows()).requests
    assert.equal(saved?.state, null)
    assert.equal(saved?.nonce, null)
    assert.equal(saved?.prompt, null)
    assert.equal(saved?.maxAge, null)
  })

  test('parameters it does not use are ignored, as oidc core allows', async () => {
    const clientId = await registerApp()
    const result = await new Client(baseUrl).navigate(authorizePath(clientId, {ui_locales: 'en', display: 'page', login_hint: 'asha@example.com'}))
    assert.equal(result.location?.pathname, '/sign-in')
  })

  test('a forged, unreadable, expired or signed-out session counts as none', async () => {
    const clientId = await registerApp()
    const forged = new Client(baseUrl)
    forged.setCookie('refresh_token', 'not-a-jwt')
    assert.equal((await forged.navigate(authorizePath(clientId))).location?.pathname, '/sign-in')

    // cookie-parser turns a j: cookie into an object
    const json = new Client(baseUrl)
    json.setCookie('refresh_token', 'j%3A%7B%22a%22%3A1%7D')
    assert.equal((await json.navigate(authorizePath(clientId))).location?.pathname, '/sign-in')

    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    await db.update(sessionsTable).set({expiresAt: new Date(Date.now() - 1000)}).where(eq(sessionsTable.userId, user.id))
    assert.equal((await browser.navigate(authorizePath(clientId))).location?.pathname, '/sign-in')

    const other = await signedInUser()
    await consent(other.user.id, clientId, ['openid', 'email'])
    assert.equal((await other.browser.post('/auth/logout')).status, 200)
    // logout clears the cookies; a copy kept from before is a token for a row that's gone
    const replay = new Client(baseUrl)
    const stale = await signIn(baseUrl, other.user)
    replay.setCookie('refresh_token', stale.cookie('refresh_token')!)
    await stale.post('/auth/logout')
    assert.equal((await replay.navigate(authorizePath(clientId))).location?.pathname, '/sign-in')
  })

  test('an unverified user\'s session never counts (rule 21)', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    await db.update(usersTable).set({emailVerified: false}).where(eq(usersTable.id, user.id))
    const result = await browser.navigate(authorizePath(clientId))
    assert.equal(result.location?.pathname, '/sign-in')
    assert.equal((await savedRows()).codes.length, 0)
  })
})

describe('GET /oauth/authorize: signed in', () => {
  test('without a stored consent, the request waits on the consent screen', async () => {
    const clientId = await registerApp()
    const {browser} = await signedInUser()
    const result = await browser.navigate(authorizePath(clientId))
    assert.equal(result.location?.origin, ISSUER)
    assert.equal(result.location?.pathname, '/authorize/consent')
    const [saved] = (await savedRows()).requests
    assert.deepEqual([...result.location!.searchParams], [['request', saved?.id]])
    assert.equal((await savedRows()).codes.length, 0)
  })

  test('a consent for fewer scopes than asked shows the screen again (rule 29)', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid'])
    assert.equal((await browser.navigate(authorizePath(clientId))).location?.pathname, '/authorize/consent')
  })

  test('another user\'s or another app\'s consent does not count', async () => {
    const clientId = await registerApp()
    const otherApp = await registerApp({redirectUris: ['https://other.example/cb'], sector: 'other.example'})
    const someoneElse = await createUser()
    const {user, browser} = await signedInUser()
    await consent(user.id, otherApp, ['openid', 'email'])
    await consent(someoneElse.id, clientId, ['openid', 'email'])
    assert.equal((await browser.navigate(authorizePath(clientId))).location?.pathname, '/authorize/consent')
  })

  test('with a consent that covers the request, it sends a one-time code straight back (single sign-on)', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'profile', 'email'])
    const result = await browser.navigate(authorizePath(clientId, {scope: 'email openid email'}))

    assert.equal(result.status, 302)
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.equal(`${result.location?.origin}${result.location?.pathname}`, REDIRECT_URI)
    assert.deepEqual([...result.location!.searchParams.keys()], ['code', 'state', 'iss'])
    assert.equal(result.location?.searchParams.get('state'), 'af0ifjsldkj')
    assert.equal(result.location?.searchParams.get('iss'), ISSUER)
    const code = result.location?.searchParams.get('code')
    assert.match(code ?? '', /^[0-9a-f]{64}$/)

    const {requests, codes} = await savedRows()
    assert.equal(requests.length, 0)
    assert.ok(!result.setCookies.some((line) => line.startsWith('oauth_binding=')))
    assert.equal(codes.length, 1)
    const [saved] = codes
    // only the hash is stored
    assert.equal(saved?.codeHash, sha256(code!))
    assert.equal(saved?.clientId, clientId)
    assert.equal(saved?.userId, user.id)
    assert.equal(saved?.redirectUri, REDIRECT_URI)
    assert.equal(saved?.codeChallenge, CHALLENGE)
    assert.equal(saved?.nonce, 'n-0S6_WzA2Mj')
    assert.deepEqual(saved?.scopes, ['openid', 'email'])
    assert.equal(saved?.usedAt, null)
    assert.equal(saved!.expiresAt.getTime() - saved!.createdAt.getTime(), 60 * 1000)
    const [session] = await sessionsOf(user.id)
    assert.equal(saved?.authTime.getTime(), session?.createdAt.getTime())
  })

  test('auth_time is the later of the sign-in and a sudo-mode password check', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    await db.update(sessionsTable).set({reauthenticatedAt: sql`${sessionsTable.createdAt} + interval '5 minutes'`}).where(eq(sessionsTable.userId, user.id))
    await browser.navigate(authorizePath(clientId))
    const [session] = await sessionsOf(user.id)
    assert.equal((await savedRows()).codes[0]?.authTime.getTime(), session?.reauthenticatedAt?.getTime())

    // a sudo time older than the sign-in (it can't happen today) doesn't move auth_time back
    await db.delete(oauthCodesTable)
    await db.update(sessionsTable).set({reauthenticatedAt: sql`${sessionsTable.createdAt} - interval '5 minutes'`}).where(eq(sessionsTable.userId, user.id))
    await browser.navigate(authorizePath(clientId))
    assert.equal((await savedRows()).codes[0]?.authTime.getTime(), session?.createdAt.getTime())
  })

  test('a loopback redirect gets its code on the port it asked for, and /token must name that same uri', async () => {
    const clientId = await registerApp({type: 'public', secretHash: null, redirectUris: ['http://127.0.0.1/callback'], sector: 'native.example'})
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    const result = await browser.navigate(authorizePath(clientId, {redirect_uri: 'http://127.0.0.1:51234/callback'}))
    const allowed = await allowRequest(browser, result.location?.searchParams.get('request') ?? '')
    assert.equal(new URL(allowed.body.data.redirectTo).host, '127.0.0.1:51234')
    assert.equal((await savedRows()).codes[0]?.redirectUri, 'http://127.0.0.1:51234/callback')
  })

  test('a private-use scheme redirect keeps its exact form', async () => {
    const clientId = await registerApp({type: 'public', secretHash: null, redirectUris: ['com.example.app:/callback'], sector: 'com.example.app'})
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    const result = await browser.navigate(authorizePath(clientId, {redirect_uri: 'com.example.app:/callback'}))
    const allowed = await allowRequest(browser, result.location?.searchParams.get('request') ?? '')
    assert.match(allowed.body.data.redirectTo, /^com\.example\.app:\/callback\?code=[0-9a-f]{64}&state=af0ifjsldkj&iss=/)
  })

  test('prompt=consent shows the screen even with a stored consent (rule 22)', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    assert.equal((await browser.navigate(authorizePath(clientId, {prompt: 'consent'}))).location?.pathname, '/authorize/consent')
  })

  test('prompt=login, prompt=select_account and max_age=0 ask for the password again (rule 22)', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    for(const overrides of [{prompt: 'login'}, {prompt: 'select_account'}, {max_age: '0'}]) {
      assert.equal((await browser.navigate(authorizePath(clientId, overrides))).location?.pathname, '/sign-in', JSON.stringify(overrides))
    }
    assert.equal((await savedRows()).codes.length, 0)
  })

  test('max_age is measured from auth_time', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    await db.update(sessionsTable).set({createdAt: sql`${sessionsTable.createdAt} - interval '10 minutes'`}).where(eq(sessionsTable.userId, user.id))
    assert.equal((await browser.navigate(authorizePath(clientId, {max_age: '300'}))).location?.pathname, '/sign-in')
    assert.equal((await browser.navigate(authorizePath(clientId, {max_age: '3600'}))).location?.searchParams.has('code'), true)
  })
})

describe('GET /oauth/authorize: prompt=none never shows a page (rule 22)', () => {
  test('signed out: login_required, and nothing is saved', async () => {
    const clientId = await registerApp()
    await assertClientError(await new Client(baseUrl).navigate(authorizePath(clientId, {prompt: 'none'})), 'login_required')
  })

  test('a session too old for max_age: login_required', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    await assertClientError(await browser.navigate(authorizePath(clientId, {prompt: 'none', max_age: '0'})), 'login_required')
  })

  test('signed in without consent: consent_required', async () => {
    const clientId = await registerApp()
    const {browser} = await signedInUser()
    await assertClientError(await browser.navigate(authorizePath(clientId, {prompt: 'none'})), 'consent_required')
  })

  test('signed in with consent: a code', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    const result = await browser.navigate(authorizePath(clientId, {prompt: 'none'}))
    assert.match(result.location?.searchParams.get('code') ?? '', /^[0-9a-f]{64}$/)
  })
})

describe('GET /oauth/authorize: rate limit', () => {
  test('100 requests per 15 minutes per IP address, then the error page, not a json 429 (rule 23)', async () => {
    const clientId = await registerApp()
    const browser = new Client(baseUrl)
    for(let i = 0; i < 100; i++) {
      assert.equal((await browser.navigate(authorizePath(crypto.randomUUID()))).status, 302)
    }
    await assertErrorPage(await browser.navigate(authorizePath(clientId)), 'temporarily_unavailable')
    // another address is unaffected
    assert.equal((await new Client(baseUrl).navigate(authorizePath(clientId))).status, 302)
  })
})

describe('insertedRow', () => {
  test('returns the row, or a 500 when the write gave none back', () => {
    assert.deepEqual(insertedRow([{id: 'a'}], 'a thing'), {id: 'a'})
    assert.throws(() => insertedRow([], 'the authorization code'), (error: any) => error.statusCode === 500 && /Could not save the authorization code/.test(error.message))
  })
})

describe('GET /oauth/authorize: hostile and edge-case input', () => {
  test('a repeated parameter with a hostile name is refused without echoing the name', async () => {
    const clientId = await registerApp()
    const name = '"><script>alert(1)</script>'
    const path = `${authorizePath(clientId)}&${encodeURIComponent(name)}=1&${encodeURIComponent(name)}=2`
    const result = await new Client(baseUrl).navigate(path)
    await assertClientError(result, 'invalid_request')
    assert.equal(result.location?.searchParams.get('error_description'), 'A parameter appears more than once')
    // ("description" itself contains "script", so look for the payload's other half)
    assert.ok(!(result.headers.get('location') ?? '').includes('alert'))
  })

  test('a repeated parameter of ours is named', async () => {
    const clientId = await registerApp()
    const result = await new Client(baseUrl).navigate(authorizePath(clientId, {scope: ['openid', 'openid']}))
    assert.equal(result.location?.searchParams.get('error_description'), 'The scope parameter must appear once')
  })

  test('object-property names as parameters change nothing', async () => {
    const clientId = await registerApp()
    const result = await new Client(baseUrl).navigate(authorizePath(clientId, {['__proto__']: 'x', constructor: 'y', toString: 'z', hasOwnProperty: 'w'}))
    assert.equal(result.location?.pathname, '/sign-in')
  })

  test('bracket syntax is just another name: client_id[] and redirect_uri[] are missing ids', async () => {
    const clientId = await registerApp()
    const browser = new Client(baseUrl)
    await assertErrorPage(await browser.navigate(authorizePath(clientId, {client_id: null, 'client_id[]': clientId})), 'invalid_client')
    await assertErrorPage(await browser.navigate(authorizePath(clientId, {redirect_uri: null, 'redirect_uri[]': REDIRECT_URI})), 'invalid_redirect_uri')
  })

  test('state comes back exactly as sent, every printable character included', async () => {
    const state = ' !"#$%&\'()*+,-./09:;<=>?@AZ[\\]^_`az{|}~'
    const clientId = await registerApp()
    const error = await new Client(baseUrl).navigate(authorizePath(clientId, {state, response_type: 'token'}))
    assert.equal(error.location?.searchParams.get('state'), state)

    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    const success = await browser.navigate(authorizePath(clientId, {state}))
    assert.equal(success.location?.searchParams.get('state'), state)
  })

  test('a state that decodes to invalid utf-8 is refused and not reflected', async () => {
    const clientId = await registerApp()
    const result = await new Client(baseUrl).navigate(`${authorizePath(clientId, {state: null})}&state=%C3`)
    await assertClientError(result, 'invalid_request', null)
  })

  test('the limits are inclusive: 512-character state and nonce, a 9-digit max_age, and a repeated prompt value once', async () => {
    const clientId = await registerApp()
    const state = 's'.repeat(512)
    const nonce = 'n'.repeat(512)
    await new Client(baseUrl).navigate(authorizePath(clientId, {state, nonce, max_age: '999999999', prompt: 'login login'}))
    const [saved] = (await savedRows()).requests
    assert.equal(saved?.state, state)
    assert.equal(saved?.nonce, nonce)
    assert.equal(saved?.maxAge, 999999999)
    assert.equal(saved?.prompt, 'login')
  })

  test('offline_access is allowed again without prompt=consent when it was consented to (oidc core 11)', async () => {
    const clientId = await registerApp({allowedScopes: ['openid', 'email', 'offline_access']})
    const {user, browser} = await signedInUser()
    // asked, never allowed: the consent screen
    await consent(user.id, clientId, ['openid', 'email'])
    assert.equal((await browser.navigate(authorizePath(clientId, {scope: 'openid email offline_access'}))).location?.pathname, '/authorize/consent')
    await db.update(oauthConsentsTable).set({scopes: ['openid', 'email', 'offline_access']})
    const result = await browser.navigate(authorizePath(clientId, {scope: 'openid offline_access email'}))
    assert.ok(result.location?.searchParams.get('code'))
    assert.deepEqual((await savedRows()).codes[0]?.scopes, ['openid', 'email', 'offline_access'])
  })

  test('every redirect is a 302, never a 307, which would replay a body to the app (rfc 9700 §4.12)', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    for(const path of [authorizePath(crypto.randomUUID()), authorizePath(clientId, {response_type: 'token'}), authorizePath(clientId), authorizePath(clientId, {prompt: 'login'})]) {
      assert.equal((await browser.navigate(path)).status, 302, path)
    }
  })

  test('the request log names the route, never the query that carries state, nonce and the challenge', () => {
    const req = {originalUrl: `/oauth/authorize?state=secret&nonce=secret&code_challenge=${CHALLENGE}`, route: {path: '/authorize'}}
    assert.equal(routeOf(req as any), '/oauth/authorize')
  })
})

describe('GET /oauth/authorize: review fixes (26 nov 2026)', () => {
  test('the database connection runs in utc, which auth_time relies on (sessions.created_at has no time zone)', async () => {
    const result = await db.execute<{zone: string}>(sql`select current_setting('TimeZone') as zone`)
    assert.equal(result.rows[0]?.zone, 'UTC')
  })

  test('a refresh token whose user is not the session row\'s user is no session, as at /auth/refresh', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    const other = await createUser()
    // the other user has allowed the app, so without the check this browser would get a code for them
    await consent(other.id, clientId, ['openid', 'email'])
    await db.update(sessionsTable).set({userId: other.id}).where(eq(sessionsTable.userId, user.id))
    const result = await browser.navigate(authorizePath(clientId))
    assert.equal(result.location?.pathname, '/sign-in')
    assert.equal((await savedRows()).codes.length, 0)
  })

  test('expired pending requests are pruned, and only those', async () => {
    const clientId = await registerApp()
    const row = {clientId, browserBindingHash: sha256('binding'), redirectUri: REDIRECT_URI, scopes: ['openid' as const], codeChallenge: CHALLENGE}
    await db.insert(oauthRequestsTable).values([
      {...row, createdAt: sql`now() - interval '11 minutes'`, expiresAt: sql`now() - interval '1 minute'`},
      {...row, createdAt: sql`now() - interval '10 minutes'`, expiresAt: sql`now()`},
      {...row, expiresAt: sql`now() + interval '10 minutes'`},
    ])
    assert.equal(await pruneExpiredOauthRequests(), 2)
    const left = (await savedRows()).requests
    assert.equal(left.length, 1)
    assert.ok(left[0]!.expiresAt > new Date())
    assert.equal(await pruneExpiredOauthRequests(), 0)
  })

  // oauth_requests and oauth_codes store at most 2048 characters; oauth_clients limits only the whole list
  const loopbackOfLength = (length: number, port = '') => {
    const start = `http://127.0.0.1${port}/`
    return start + 'a'.repeat(length - start.length)
  }

  test('a loopback redirect that reaches 2048 characters with its port is saved', async () => {
    const registered = loopbackOfLength(2042)
    const requested = registered.replace('127.0.0.1/', '127.0.0.1:54321/')
    assert.equal(requested.length, 2048)
    const clientId = await registerApp({type: 'public', secretHash: null, redirectUris: [registered]})
    const result = await new Client(baseUrl).navigate(authorizePath(clientId, {redirect_uri: requested}))
    assert.equal(result.location?.pathname, '/sign-in')
    assert.equal((await savedRows()).requests[0]?.redirectUri, requested)
  })

  test('a redirect longer than 2048 characters goes to the error page, even when it matches (no raw 500)', async () => {
    const registered = loopbackOfLength(2043)
    const clientId = await registerApp({type: 'public', secretHash: null, redirectUris: [registered, loopbackOfLength(2049)]})
    const browser = new Client(baseUrl)
    await assertErrorPage(await browser.navigate(authorizePath(clientId, {redirect_uri: registered.replace('127.0.0.1/', '127.0.0.1:54321/')})), 'invalid_redirect_uri')
    await assertErrorPage(await browser.navigate(authorizePath(clientId, {redirect_uri: loopbackOfLength(2049)})), 'invalid_redirect_uri')
  })

  test('a database fault after the checks goes back to the app as server_error with state, not a json 500', async () => {
    const clientId = await registerApp()
    await db.execute(sql`create function fail_oauth_request() returns trigger language plpgsql as $$ begin raise exception 'test fault'; end $$`)
    await db.execute(sql`create trigger fail_oauth_request before insert on oauth_requests for each row execute function fail_oauth_request()`)
    try {
      await assertClientError(await new Client(baseUrl).navigate(authorizePath(clientId)), 'server_error')
    } finally {
      await db.execute(sql`drop trigger fail_oauth_request on oauth_requests`)
      await db.execute(sql`drop function fail_oauth_request()`)
    }
  })

  test('a fault before the checks passed goes to the error page, and is logged as an error', () => {
    const sent: {headers: Record<string, string>, location?: string, err?: Error} = {headers: {}}
    const res = {
      locals: {},
      set(name: string, value: string) { sent.headers[name] = value },
      redirect(location: string) { sent.location = location },
      set err(error: Error) { sent.err = error },
    }
    handleAuthorizeFailure('not an Error', {} as any, res as any, () => {})
    assert.equal(sent.location, `${ISSUER}/authorize/error?error=server_error`)
    assert.equal(sent.headers['Cache-Control'], 'no-store')
    assert.equal(sent.err?.message, 'not an Error')
  })
})

// docs/specs/02-public-routes.md, "Pass or fail"; its rows are named in the tests
describe('POST /oauth/authorize becomes the GET (oidc core 3.1.2.1)', () => {
  // like a form on the app's own page: no cookie, since a cross-site post doesn't carry a lax one
  async function postForm(body: string, contentType = 'application/x-www-form-urlencoded', ip = '10.221.0.1') {
    return fetch(`${baseUrl}/oauth/authorize`, {method: 'POST', redirect: 'manual', body, headers: {
      'content-type': contentType, 'x-forwarded-for': ip, origin: 'https://shop.example', 'sec-fetch-site': 'cross-site',
    }})
  }
  const queryOf = (path: string) => path.slice(path.indexOf('?') + 1)

  test('row 3: a 303 to the same request as a GET, which gives a signed-in, allowed person their code', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    const posted = await postForm(queryOf(authorizePath(clientId)))
    assert.equal(posted.status, 303)
    assert.equal(posted.headers.get('cache-control'), 'no-store')
    const location = posted.headers.get('location') ?? ''
    // relative, so it works behind any proxy prefix
    assert.ok(location.startsWith('?'), location)
    assert.equal((await savedRows()).requests.length, 0, 'the post itself saves nothing')
    const landed = await browser.navigate(`/oauth/authorize${location}`)
    assert.match(landed.location?.searchParams.get('code') ?? '', /^[0-9a-f]{64}$/)
    assert.equal(landed.location?.searchParams.get('state'), 'af0ifjsldkj')
  })

  test('row 4: a parameter sent twice is refused exactly as on the GET', async () => {
    const [clientId, other] = [await registerApp(), await registerApp({name: 'Other'})]
    const twoApps = await postForm(queryOf(authorizePath(clientId, {client_id: [clientId, other]})))
    await assertErrorPage(await new Client(baseUrl).navigate(`/oauth/authorize${twoApps.headers.get('location')}`), 'invalid_client')
    const twoScopes = await postForm(queryOf(authorizePath(clientId, {scope: ['openid', 'openid email']})))
    await assertClientError(await new Client(baseUrl).navigate(`/oauth/authorize${twoScopes.headers.get('location')}`), 'invalid_request')
  })

  test('a query on the post\'s own address is dropped, so it can\'t mix with the body', async () => {
    const clientId = await registerApp()
    const response = await fetch(`${baseUrl}${authorizePath(clientId)}`, {method: 'POST', redirect: 'manual', body: 'scope=openid', headers: {'content-type': 'application/x-www-form-urlencoded'}})
    assert.equal(response.headers.get('location'), '?scope=openid')
  })

  test('a body that is not a form, too large, or in an unknown charset ends on the error page', async () => {
    const attempts: [string, string][] = [
      ['{"client_id":"x"}', 'application/json'], ['{"client_id":', 'application/json'], ['a=b', 'text/plain'],
      [`state=${'a'.repeat(9000)}`, 'application/x-www-form-urlencoded'],
      // under 8 kb as a body, over it once each character is escaped
      [`state=${'<'.repeat(4000)}`, 'application/x-www-form-urlencoded'],
      ['a=b', 'application/x-www-form-urlencoded; charset=made-up'],
    ]
    for(const [body, type] of attempts) {
      const response = await postForm(body, type)
      assert.equal(response.status, 302, type)
      assert.equal(response.headers.get('location'), `${ISSUER}/authorize/error?error=invalid_request`, type)
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
  })

  test('a fault of ours while reading the form is a server_error, not blamed on the sender, and is logged', () => {
    const failure = formToGet('invalid_request').at(-1) as ErrorRequestHandler
    const redirects: string[] = []
    const res = {set: () => res, locals: {}, redirect: (url: string) => { redirects.push(url) }} as unknown as Response
    const fault = new Error('out of memory')
    failure(fault, {} as Request, res, () => {})
    assert.deepEqual(redirects, [`${ISSUER}/authorize/error?error=server_error`])
    assert.equal(res.err, fault)
  })

  test('the post isn\'t counted: the GET after it is, once', async () => {
    const clientId = await registerApp()
    for(let i = 0; i < 101; i++) {
      assert.equal((await postForm(queryOf(authorizePath(clientId)), undefined, '10.221.0.9')).status, 303)
    }
    assert.equal((await new Client(baseUrl, '10.221.0.9').navigate(authorizePath(clientId))).location?.pathname, '/sign-in')
  })
})

describe('row 9: an address any program on the device can claim always asks (rfc 8252 §8.6)', () => {
  const native = [['http://127.0.0.1/callback', 'http://127.0.0.1:51234/callback'], ['http://127.0.0.1:8000/callback', 'http://127.0.0.1:8000/callback'], ['com.example.app:/callback', 'com.example.app:/callback']] as const
  for(const [registered, redirectUri] of native) {
    test(`${redirectUri}: consent again, and prompt=none gives consent_required`, async () => {
      const clientId = await registerApp({type: 'public', secretHash: null, redirectUris: [registered], sector: 'native.example'})
      const {user, browser} = await signedInUser()
      await consent(user.id, clientId, ['openid', 'email'])
      const silent = await browser.navigate(authorizePath(clientId, {redirect_uri: redirectUri, prompt: 'none'}))
      assert.equal(silent.location?.searchParams.get('error'), 'consent_required')
      await assertNothingSaved(silent)
      const asked = await browser.navigate(authorizePath(clientId, {redirect_uri: redirectUri}))
      assert.equal(asked.location?.pathname, '/authorize/consent')
      assert.equal((await savedRows()).codes.length, 0)
    })
  }

  test('after signing in, too: the pending request goes to the consent page, not back with a code', async () => {
    const clientId = await registerApp({type: 'public', secretHash: null, redirectUris: ['http://127.0.0.1/callback'], sector: 'native.example'})
    const user = await createUser()
    await consent(user.id, clientId, ['openid', 'email'])
    const browser = new Client(baseUrl)
    const started = await browser.navigate(authorizePath(clientId, {redirect_uri: 'http://127.0.0.1:5000/callback'}))
    await browser.post('/auth/sign-in', {email: user.email, password: user.password})
    const next = await browser.post(`/oauth/requests/${started.location?.searchParams.get('continue')}/continue`)
    assert.equal(new URL(next.body.data.redirectTo).pathname, '/authorize/consent')
    assert.equal((await savedRows()).codes.length, 0)
  })

  test('an app with both kinds: its https address still goes straight back', async () => {
    const clientId = await registerApp({type: 'public', secretHash: null, redirectUris: [REDIRECT_URI, 'http://127.0.0.1/callback']})
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    assert.ok((await browser.navigate(authorizePath(clientId))).location?.searchParams.get('code'))
    assert.ok((await browser.navigate(authorizePath(clientId, {prompt: 'none'}))).location?.searchParams.get('code'))
  })
})

describe('row 10: prompt=none with an id_token_hint answers for that person only', () => {
  type Hint = {claims?: jose.JWTPayload, header?: Partial<jose.JWTHeaderParameters>, key?: CryptoKey | Uint8Array, age?: number}
  async function hintFor(clientId: string, sub: string, {claims = {}, header = {}, key, age = 0}: Hint = {}) {
    const signing = (await getSigningKeys()).ES256
    const now = Math.floor(Date.now() / 1000) - age
    return new jose.SignJWT({iss: ISSUER, sub, aud: clientId, iat: now, exp: now + 300, ...claims})
      .setProtectedHeader({alg: 'ES256', kid: signing.kid, typ: 'JWT', ...header}).sign(key ?? signing.privateKey)
  }
  const subjects = () => db.select().from(oauthSubjectsTable)

  // asha and ravi both allowed the app and both have a sub there; ravi's browser is the one asking
  async function twoPeople() {
    const clientId = await registerApp()
    const [asha, {user: ravi, browser}] = [await createUser({firstName: 'Asha'}), await signedInUser()]
    await consent(asha.id, clientId, ['openid', 'email'])
    await consent(ravi.id, clientId, ['openid', 'email'])
    await db.insert(oauthSubjectsTable).values([{userId: asha.id, sector: 'shop.example', subject: 'a'.repeat(43)}, {userId: ravi.id, sector: 'shop.example', subject: 'r'.repeat(43)}])
    return {clientId, browser, ravi, ashaSub: 'a'.repeat(43), raviSub: 'r'.repeat(43)}
  }

  test('someone else\'s hint: login_required, the same answer as signed out; their own, even expired: a code', async () => {
    const {clientId, browser, ashaSub, raviSub} = await twoPeople()
    const refused = await browser.navigate(authorizePath(clientId, {prompt: 'none', id_token_hint: await hintFor(clientId, ashaSub)}))
    await assertClientError(refused, 'login_required')
    const signedOut = await new Client(baseUrl).navigate(authorizePath(clientId, {prompt: 'none'}))
    assert.equal(refused.location?.href, signedOut.location?.href, 'the answers differ, so the app learns someone else is signed in')
    for(const age of [0, 86_400]) {
      const own = await browser.navigate(authorizePath(clientId, {prompt: 'none', id_token_hint: await hintFor(clientId, raviSub, {age})}))
      assert.ok(own.location?.searchParams.get('code'), `age ${age}`)
    }
  })

  test('a hint that isn\'t a valid id token for this app: login_required', async () => {
    const {clientId, browser, raviSub} = await twoPeople()
    const sameSector = await registerApp({name: 'Sister'})
    const jwk = (await getPublishedJwks()).find(({alg}) => alg === 'ES256')
    const good = await hintFor(clientId, raviSub)
    const hints = {
      'another app\'s, with the same sub': await hintFor(sameSector, raviSub),
      'an access token': await hintFor(clientId, raviSub, {header: {typ: 'at+jwt'}}),
      'another issuer': await hintFor(clientId, raviSub, {claims: {iss: 'https://evil.example'}}),
      'another key': await hintFor(clientId, raviSub, {key: (await jose.generateKeyPair('ES256')).privateKey}),
      'hs256': await hintFor(clientId, raviSub, {header: {alg: 'HS256'}, key: Buffer.from(JSON.stringify(jwk))}),
      'tampered': `${good.slice(0, -4)}${good.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`,
      'not a token': 'x', 'too long': 'a'.repeat(4097),
    }
    for(const [name, hint] of Object.entries(hints)) {
      const result = await browser.navigate(authorizePath(clientId, {prompt: 'none', id_token_hint: hint}))
      assert.equal(result.location?.searchParams.get('error'), 'login_required', name)
      await assertNothingSaved(result)
    }
  })

  test('someone without a sub at this app: login_required, and none is made', async () => {
    const clientId = await registerApp()
    const {user, browser} = await signedInUser()
    await consent(user.id, clientId, ['openid', 'email'])
    await assertClientError(await browser.navigate(authorizePath(clientId, {prompt: 'none', id_token_hint: await hintFor(clientId, 'someone')})), 'login_required')
    assert.equal((await subjects()).length, 0)
  })

  test('the right person who hasn\'t allowed enough: consent_required; the wrong one hears login_required first', async () => {
    const {clientId, browser, ashaSub, raviSub} = await twoPeople()
    await db.update(oauthConsentsTable).set({scopes: ['openid']})
    await assertClientError(await browser.navigate(authorizePath(clientId, {prompt: 'none', id_token_hint: await hintFor(clientId, raviSub)})), 'consent_required')
    await assertClientError(await browser.navigate(authorizePath(clientId, {prompt: 'none', id_token_hint: await hintFor(clientId, ashaSub)})), 'login_required')
  })

  test('ignored without prompt=none, and an empty one counts as none; sent twice, it is named', async () => {
    const {clientId, browser, ashaSub} = await twoPeople()
    const hint = await hintFor(clientId, ashaSub)
    assert.ok((await browser.navigate(authorizePath(clientId, {id_token_hint: hint}))).location?.searchParams.get('code'))
    assert.ok((await browser.navigate(authorizePath(clientId, {prompt: 'none', id_token_hint: ''}))).location?.searchParams.get('code'))
    const twice = await browser.navigate(authorizePath(clientId, {prompt: 'none', id_token_hint: [hint, hint]}))
    assert.equal(twice.location?.searchParams.get('error_description'), 'The id_token_hint parameter must appear once')
  })
})
