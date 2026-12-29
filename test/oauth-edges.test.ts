import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import * as jose from 'jose'

import { addressIssues } from '../src/app/oauth/app-addresses.js'
import { parseAuthorizeParams } from '../src/app/oauth/authorize-params.js'
import { BearerError, handleBearerFailure } from '../src/app/oauth/bearer.js'
import { browserBindingHash } from '../src/app/oauth/browser.js'
import { needsFreshSignIn } from '../src/app/oauth/grant.js'
import { readIdTokenHint } from '../src/app/oauth/id-token-hint.js'
import { isRegisteredRedirectUri } from '../src/app/oauth/redirect-uri.js'
import { handleTokenFailure, TokenError } from '../src/app/oauth/token-errors.js'
import { getSigningKeys, ownKeyForKid } from '../src/app/oidc/keys.js'
import { oidcIssuer } from '../src/app/oidc/controller.js'
import { ApiError } from '../src/utils/api-error.js'
import { Client, resetDatabase, startApp } from './helpers.js'
import { insertApp, oidcApp } from './oidc-app.js'

// what mutation testing changed without any other test noticing (docs/OIDC-PROOF.md, gate P9): the exact edges of a few
// checks, and the exact words an app's developer reads when something is refused
const baseUrl = await startApp()
const {authorize, token, userinfo} = oidcApp(baseUrl)

// what a failure handler answered, without a server
function answerOf(handler: typeof handleBearerFailure, fault: unknown) {
  const headers: Record<string, string> = {}
  const res = {
    statusCode: 0, sent: undefined as any, err: undefined as Error | undefined,
    set(name: string, value: string) { headers[name] = value },
    status(code: number) { this.statusCode = code; return this },
    json(body: unknown) { this.sent = body },
  }
  handler(fault, {} as any, res as any, () => {})
  return {status: res.statusCode, body: res.sent, err: res.err, headers}
}

test('each fault at /token, /revoke and /userinfo gets its own status and words, and is never cached', () => {
  // only our own errors may choose their status
  const pretender = Object.assign(new Error('a detail'), {statusCode: 503})
  const cases: [fault: unknown, status: number, error: string, words: string][] = [
    [new ApiError(429, 'x'), 429, 'temporarily_unavailable', 'Too many requests, please try again later'],
    [new ApiError(503, 'x'), 503, 'temporarily_unavailable', 'Sign in with CKAuth is not available right now'],
    [ApiError.internal('x'), 500, 'server_error', 'CKAuth could not finish the request, please try again'],
    [pretender, 500, 'server_error', 'CKAuth could not finish the request, please try again'],
  ]
  for(const handler of [handleTokenFailure, handleBearerFailure]) {
    for(const [fault, status, error, words] of cases) {
      const answer = answerOf(handler, fault)
      assert.equal(answer.status, status)
      assert.deepEqual(answer.body, {error, error_description: words})
      assert.deepEqual(answer.headers, {'Cache-Control': 'no-store', Pragma: 'no-cache'})
      // our own faults reach the log, a refusal doesn't
      assert.equal(answer.err !== undefined, status >= 500, String(status))
    }
  }
  // the form parser's refusals are marked expose: anything else keeps its words to itself
  assert.equal(answerOf(handleTokenFailure, Object.assign(new Error('x'), {expose: true})).body.error_description, 'The request body could not be read')
  assert.equal(answerOf(handleTokenFailure, Object.assign(new Error('x'), {expose: false})).status, 500)
})

test('a refusal says how to authenticate', async () => {
  assert.equal(answerOf(handleTokenFailure, new TokenError('invalid_client', 'x')).headers['WWW-Authenticate'], 'Basic realm="ckauth", charset="UTF-8"')
  assert.equal(answerOf(handleBearerFailure, new BearerError('invalid_token', 'x')).headers['WWW-Authenticate'], 'Bearer realm="ckauth", error="invalid_token", error_description="x"')
  const answer = await fetch(`${baseUrl}/oauth/userinfo`)
  assert.equal((await answer.json() as any).error_description, 'Send an access token in the Authorization header')
})

test('a client id with something before or after it is unknown, and never reaches the database', async () => {
  await resetDatabase()
  const app = await insertApp()
  for(const id of [`x${app.id}`, `${app.id}x`]) {
    assert.equal((await authorize(new Client(baseUrl), {...app, id})).error, 'invalid_client', id)
  }
})

test('a sign-in exactly as old as max_age allows is too old, and one made as the request started is fresh', () => {
  mock.timers.enable({apis: ['Date'], now: 1_000_000})
  try {
    const session = {authTime: new Date(1_000_000 - 60_000)} as Parameters<typeof needsFreshSignIn>[0]
    assert.equal(needsFreshSignIn(session, {prompt: [], maxAge: 60}), true)
    assert.equal(needsFreshSignIn(session, {prompt: [], maxAge: 61}), false)
    // max_age=0 always asks, even in the millisecond of the sign-in itself
    assert.equal(needsFreshSignIn({...session, authTime: new Date()}, {prompt: [], maxAge: 0}), true)
    assert.equal(needsFreshSignIn(session, {prompt: ['login'], maxAge: undefined}, session.authTime), false)
  } finally {
    mock.timers.reset()
  }
})

test('a signing key is found by its id or not at all', async () => {
  const keyFor = await ownKeyForKid()
  for(const kid of [undefined, '', 'someone-elses']) {
    assert.throws(() => keyFor({alg: 'ES256', kid} as any, {} as any), jose.errors.JWKSNoMatchingKey)
  }
})

test('an id token hint needs a person and one app, by its id', async () => {
  const {kid, privateKey} = (await getSigningKeys()).ES256
  const app = randomUUID()
  const hint = (claims: Record<string, unknown>) => new jose.SignJWT({iss: oidcIssuer(), sub: 'person', aud: app, exp: 1, ...claims})
    .setProtectedHeader({alg: 'ES256', typ: 'JWT', kid}).sign(privateKey)
  assert.deepEqual(await readIdTokenHint(await hint({})), {clientId: app, subject: 'person'})
  for(const claims of [{sub: undefined}, {aud: undefined}, {aud: 'shop'}, {aud: [app]}, {aud: [app, randomUUID()]}]) {
    assert.equal(await readIdTokenHint(await hint(claims)), null, JSON.stringify(claims))
  }
})

test('a loopback address inside another address gets no freedom of port', () => {
  const registered = ['http://127.0.0.1/cb']
  assert.equal(isRegisteredRedirectUri(registered, 'http://127.0.0.1:51004/cb'), true)
  for(const uri of ['https://evil.example/http://127.0.0.1/cb', 'evil:http://127.0.0.1:51004/cb', ' http://127.0.0.1:51004/cb']) {
    assert.equal(isRegisteredRedirectUri(registered, uri), false, uri)
  }
})

test('response_mode=query is the default said out loud, and is accepted', () => {
  const query = {response_type: 'code', scope: 'openid', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256'}
  assert.equal(parseAuthorizeParams({...query, response_mode: 'query'}, ['openid']).ok, true)
  assert.equal(parseAuthorizeParams({...query, response_mode: 'fragment'}, ['openid']).ok, false)
})

// a pattern read when the program starts makes the mutation run try every file, which can end in a timeout and look caught
test('nothing before or after: the Basic and Bearer headers, and the browser\'s own cookie', async () => {
  await resetDatabase()
  const app = await insertApp()
  const credentials = Buffer.from(`${app.id}:${app.secret}`).toString('base64')
  // known credentials and an unknown token: invalid_grant means they were read
  const errorFor = async (authorization: string) => (await token(app, {grant_type: 'refresh_token', refresh_token: 'f'.repeat(64)}, {authorization})).body.error
  assert.equal(await errorFor(`Basic   ${credentials} `), 'invalid_grant')
  for(const header of [`XBasic ${credentials}`, `Basic ${credentials} more`]) {
    assert.equal(await errorFor(header), 'invalid_client', header)
  }
  // "Bearer" has to come first: anything else is the wrong kind of header, not a bad token
  assert.equal(await userinfo('x'), 401)
  assert.equal((await fetch(`${baseUrl}/oauth/userinfo`, {headers: {authorization: 'XBearer x'}})).status, 400)

  const value = 'ab'.repeat(32)
  const hashOf = (cookie: string) => browserBindingHash({cookies: {oauth_binding: cookie}} as any)
  assert.ok(hashOf(value))
  for(const cookie of [`x${value}`, `${value}x`]) assert.equal(hashOf(cookie), null, cookie)
})

test('an address with an empty label in its scheme or half a %-code is refused', () => {
  const problems = (uri: string) => addressIssues({type: 'public', redirectUris: [uri], postLogoutRedirectUris: []}, 'ckauth.example').length
  assert.equal(problems('com.example.app:/cb'), 0)
  assert.equal(problems('https://shop.example/%41?a=%41'), 0)
  for(const uri of ['com..example.app:/cb', 'com.example.app.:/cb', 'https://shop.example/%4z', 'https://shop.example/cb?a=%4z']) {
    assert.equal(problems(uri), 1, uri)
  }
})
