import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, test } from 'node:test'
import dotenv from 'dotenv'
import * as jose from 'jose'
import * as openid from 'openid-client'

import { createExpressApplication } from '../src/app/index.js'
import { requestLogger } from '../src/app/middlewares/request-logger.js'
import { readIdTokenHint } from '../src/app/oauth/id-token-hint.js'
import { publicJwkOf, resetSigningKeyForTests } from '../src/app/oidc/keys.js'
import { db } from '../src/db/index.js'
import { oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRequestsTable } from '../src/db/schema.js'
import { logger } from '../src/utils/logger.js'
import { allowRequest, captureLogs, Client, createUser, resetDatabase, sha256, signIn, startApp } from './helpers.js'

// changing the key that signs tokens (docs/specs/03-signing-keys.md), and what happens when the settings are wrong
const baseUrl = await startApp()

const ISSUER = 'http://ckauth.test'
const REDIRECT_URI = 'https://shop.example/callback'
const SECRET = 'shop-secret'
const UNAVAILABLE = 'Sign in with CKAuth is not available right now'

function newPem(namedCurve = 'P-256') {
  return generateKeyPairSync('ec', {namedCurve}).privateKey.export({type: 'pkcs8', format: 'pem'}) as string
}

type TestKey = {pem: string, privateKey: CryptoKey, jwk: jose.JWK, d: string}

async function newKey(): Promise<TestKey> {
  const pem = newPem()
  const privateKey = await jose.importPKCS8(pem, 'ES256', {extractable: true})
  return {pem, privateKey, jwk: await publicJwkOf(pem), d: (await jose.exportJWK(privateKey)).d as string}
}

const envKey = process.env.OIDC_SIGNING_KEY

// what editing api.env and `docker compose up -d api` do: both settings change together, and the keys are read again
function restartWith(signing: string | undefined, extras?: unknown) {
  process.env.OIDC_SIGNING_KEY = signing ?? ''
  if(extras === undefined) {
    delete process.env.OIDC_EXTRA_PUBLIC_KEYS
  } else {
    process.env.OIDC_EXTRA_PUBLIC_KEYS = typeof extras === 'string' ? extras : JSON.stringify(extras)
  }
  resetSigningKeyForTests()
}

beforeEach(resetDatabase)
afterEach(() => restartWith(envKey))

async function registerApp(values: Partial<typeof oauthClientsTable.$inferInsert> = {}) {
  const [app] = await db.insert(oauthClientsTable).values({
    name: 'Shop', type: 'confidential', secretHash: sha256(SECRET), redirectUris: [REDIRECT_URI],
    allowedScopes: ['openid', 'profile', 'email', 'offline_access'], sector: 'shop.example', ...values,
  }).returning({id: oauthClientsTable.id})
  assert.ok(app)
  return app.id
}

async function getJwks() {
  const response = await fetch(`${baseUrl}/.well-known/jwks.json`)
  return {status: response.status, body: await response.json() as any}
}

async function userinfoStatus(accessToken: string) {
  return (await fetch(`${baseUrl}/oauth/userinfo`, {headers: {authorization: `Bearer ${accessToken}`}})).status
}

// an app built with openid-client, a library that knows nothing about ckauth. discover() is an app that has just started, or
// whose copy of the key list has just run out: it then keeps the list it fetches, as real ones do
function shopOf(clientId: string) {
  let jwksFetches = 0
  const customFetch = (url: string, options: RequestInit) => {
    if(url.endsWith('/jwks.json')) jwksFetches++
    return fetch(url.replace(ISSUER, baseUrl), options)
  }
  async function discover() {
    const config = await openid.discovery(new URL(ISSUER), clientId, undefined, openid.ClientSecretBasic(SECRET), {
      [openid.customFetch]: customFetch as openid.CustomFetch,
      // the second makes it check the id token's signature even though it came straight from /token
      execute: [openid.allowInsecureRequests, openid.enableNonRepudiationChecks],
    })
    return {
      async signIn(browser: Client) {
        const pkceCodeVerifier = openid.randomPKCECodeVerifier()
        const expectedState = openid.randomState()
        const expectedNonce = openid.randomNonce()
        const start = openid.buildAuthorizationUrl(config, {
          redirect_uri: REDIRECT_URI, scope: 'openid profile email offline_access', state: expectedState, nonce: expectedNonce,
          code_challenge: await openid.calculatePKCECodeChallenge(pkceCodeVerifier), code_challenge_method: 'S256',
        })
        const {location} = await browser.navigate(`${start.pathname}${start.search}`)
        assert.ok(location)
        const tokens = await openid.authorizationCodeGrant(config, location, {pkceCodeVerifier, expectedState, expectedNonce})
        const sub = tokens.claims()!.sub
        assert.equal((await openid.fetchUserInfo(config, tokens.access_token, sub)).sub, sub)
        return tokens
      },
      refresh: (token: string) => openid.refreshTokenGrant(config, token),
    }
  }
  return {discover, jwksFetches: () => jwksFetches}
}

async function signedInShop() {
  const clientId = await registerApp()
  const user = await createUser({firstName: 'Asha'})
  await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: ['openid', 'profile', 'email', 'offline_access']})
  return {clientId, user, browser: await signIn(baseUrl, user), shop: shopOf(clientId)}
}

const kidOf = (token: string) => jose.decodeProtectedHeader(token).kid

describe('changing the key, seen by an independent client library', () => {
  test('the planned change: every sign-in works, and so does every token issued before each step', async () => {
    const [oldKey, nextKey] = [await newKey(), await newKey()]
    const {browser, shop} = await signedInShop()

    // before
    restartWith(oldKey.pem)
    const appBefore = await shop.discover()
    const before = await appBefore.signIn(browser)
    assert.equal(kidOf(before.id_token!), oldKey.jwk.kid)

    // step 2: the next key is published and signs nothing. an app still holding the old list notices nothing
    restartWith(oldKey.pem, [nextKey.jwk])
    assert.deepEqual((await getJwks()).body.keys, [oldKey.jwk, nextKey.jwk])
    assert.equal(await userinfoStatus(before.access_token), 200)
    assert.equal(kidOf((await appBefore.signIn(browser)).id_token!), oldKey.jwk.kid)

    // …24 hours later, every app has fetched the list again
    const appAfterWait = await shop.discover()
    const published = await appAfterWait.signIn(browser)

    // step 3: the next key signs. the app holds step 2's list and must not need another
    restartWith(nextKey.pem, [oldKey.jwk])
    assert.deepEqual((await getJwks()).body.keys, [nextKey.jwk, oldKey.jwk])
    assert.equal(await userinfoStatus(published.access_token), 200)
    const fetches = shop.jwksFetches()
    const switched = await appAfterWait.signIn(browser)
    assert.equal(kidOf(switched.id_token!), nextKey.jwk.kid)
    assert.equal(kidOf(switched.access_token), nextKey.jwk.kid)
    assert.equal(kidOf((await appAfterWait.refresh(published.refresh_token!)).id_token!), nextKey.jwk.kid)
    assert.equal(shop.jwksFetches(), fetches, 'the app had to fetch the key list again')
    // an old id token still says which app is asking to sign someone out
    assert.ok(await readIdTokenHint(published.id_token!))
    const appLater = await shop.discover()
    const later = await appLater.signIn(browser)

    // step 4: the old key is gone. what it signed expired long ago
    restartWith(nextKey.pem)
    assert.deepEqual((await getJwks()).body.keys, [nextKey.jwk])
    assert.equal(await userinfoStatus(later.access_token), 200)
    assert.equal(kidOf((await appLater.signIn(browser)).id_token!), nextKey.jwk.kid)
    assert.equal(await readIdTokenHint(published.id_token!), null)
  })

  test('why it takes steps: swapping the key in one go breaks an app that holds the old list', async () => {
    const [oldKey, nextKey] = [await newKey(), await newKey()]
    const {browser, shop} = await signedInShop()
    restartWith(oldKey.pem)
    const app = await shop.discover()
    await app.signIn(browser)
    restartWith(nextKey.pem)
    await assert.rejects(app.signIn(browser))
  })

  test('a leaked key: once it\'s replaced and not listed, nothing it signs is accepted', async () => {
    const [leaked, nextKey] = [await newKey(), await newKey()]
    const {browser, shop} = await signedInShop()
    restartWith(leaked.pem)
    const real = await (await shop.discover()).signIn(browser)
    // what the thief can make: the same claims, signed again
    const forged = await new jose.SignJWT({...jose.decodeJwt(real.access_token), jti: crypto.randomUUID()})
      .setProtectedHeader({alg: 'ES256', kid: leaked.jwk.kid!, typ: 'at+jwt'}).sign(leaked.privateKey)
    assert.equal(await userinfoStatus(forged), 200, 'the forgery must be good before the key is replaced')

    restartWith(nextKey.pem)
    assert.equal(await userinfoStatus(real.access_token), 401)
    assert.equal(await userinfoStatus(forged), 401)
    assert.equal(await readIdTokenHint(real.id_token!), null)
    // the person carries on: an app that starts again gets tokens from the new key
    await (await shop.discover()).signIn(browser)
  })
})

describe('a token is checked against the published key its kid names, and no other', () => {
  test('a published extra key is accepted; an unknown kid, no kid, or another key\'s signature is not', async () => {
    const [signing, extra, stranger] = [await newKey(), await newKey(), await newKey()]
    const {browser, shop} = await signedInShop()
    restartWith(signing.pem, [extra.jwk])
    const claims = jose.decodeJwt((await (await shop.discover()).signIn(browser)).access_token)
    const sign = (kid: string | undefined, key: TestKey) =>
      new jose.SignJWT(claims).setProtectedHeader({alg: 'ES256', typ: 'at+jwt', ...(kid !== undefined ? {kid} : {})}).sign(key.privateKey)

    assert.equal(await userinfoStatus(await sign(extra.jwk.kid, extra)), 200)
    assert.equal(await userinfoStatus(await sign(stranger.jwk.kid, stranger)), 401, 'unknown kid')
    // signed with a good key, so only the kid is wrong: falling back to either key would accept them
    for(const key of [signing, extra]) {
      assert.equal(await userinfoStatus(await sign('made-up', key)), 401, 'made-up kid')
      assert.equal(await userinfoStatus(await sign(undefined, key)), 401, 'no kid')
    }
    assert.equal(await userinfoStatus(await sign(extra.jwk.kid, stranger)), 401, 'extra kid, unknown key')
    assert.equal(await userinfoStatus(await sign(extra.jwk.kid, signing)), 401, 'extra kid, signing key')
    assert.equal(await userinfoStatus(await sign(signing.jwk.kid, extra)), 401, 'signing kid, extra key')
  })
})

describe('OIDC_EXTRA_PUBLIC_KEYS', () => {
  test('empty or blank is no extra keys, and three are allowed', async () => {
    const signing = await newKey()
    for(const empty of ['', '  ', '[]']) {
      restartWith(signing.pem, empty)
      assert.deepEqual((await getJwks()).body, {keys: [signing.jwk]}, JSON.stringify(empty))
    }
    const extras = [(await newKey()).jwk, (await newKey()).jwk, (await newKey()).jwk]
    restartWith(signing.pem, extras)
    assert.deepEqual((await getJwks()).body, {keys: [signing.jwk, ...extras]})
  })

  test('both settings survive api.env as the runbook writes them', async () => {
    const [signing, extra] = [await newKey(), await newKey()]
    const file = `OIDC_SIGNING_KEY=${signing.pem.replaceAll('\n', '\\n')}\nOIDC_EXTRA_PUBLIC_KEYS=[${JSON.stringify(extra.jwk)}]\n`
    const parsed = dotenv.parse(file)
    restartWith(parsed.OIDC_SIGNING_KEY, parsed.OIDC_EXTRA_PUBLIC_KEYS)
    assert.deepEqual((await getJwks()).body.keys, [signing.jwk, extra.jwk])
    // a line break left in front or behind is no mistake
    restartWith(`\n ${signing.pem} \n`)
    assert.deepEqual((await getJwks()).body.keys, [signing.jwk])
  })

  // each: the setting, and what the log must say about it
  const bad: Record<string, (good: jose.JWK, signing: TestKey, other: TestKey) => [unknown, RegExp]> = {
    'not json': () => ['[{"kty":', /not valid JSON/],
    'a private key pasted in as it is': (_good, _signing, other) => [other.pem, /not valid JSON/],
    // JSON.parse quotes the start of this one in its error
    'a private key in single quotes': (_good, _signing, other) => [`'${other.d}'`, /not valid JSON/],
    'one key, not a list': (good) => [good, /not a JSON list/],
    'a jwks object': (good) => [{keys: [good]}, /not a JSON list/],
    'a private part': (good, _signing, other) => [[{...good, d: other.d}], /entry 1 .*private key/],
    'a private part in the second entry': (good, _signing, other) => [[good, {...other.jwk, d: other.d}], /entry 2 .*private key/],
    'an rsa key': () => [[{...generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey.export({format: 'jwk'}), alg: 'RS256', use: 'sig'}], /not an ES256/],
    'a p-384 key': (good) => [[{...good, ...generateKeyPairSync('ec', {namedCurve: 'P-384'}).publicKey.export({format: 'jwk'})}], /not an ES256/],
    'another kty': (good) => [[{...good, kty: 'OKP'}], /not an ES256/],
    'another alg': (good) => [[{...good, alg: 'ES384'}], /not an ES256/],
    'no alg': ({alg: _alg, ...rest}) => [[rest], /not an ES256/],
    'a key for encryption': (good) => [[{...good, use: 'enc'}], /not an ES256/],
    'a field it doesn\'t know': (good) => [[{...good, k: 'secret'}], /not an ES256/],
    'null': () => [[null], /not an ES256/],
    'a string': () => [['key'], /not an ES256/],
    'a point that isn\'t on the curve': (good) => [[{...good, y: good.x}], /not a valid P-256/],
    'no x': ({x: _x, ...rest}) => [[rest], /not a valid P-256/],
    'another key\'s kid': (good, signing) => [[{...good, kid: signing.jwk.kid}], /thumbprint/],
    'no kid': ({kid: _kid, ...rest}) => [[rest], /thumbprint/],
    'the signing key again': (_good, signing) => [[signing.jwk], /entry 1 .*again/],
    'the same key twice': (good) => [[good, good], /entry 2 .*again/],
  }
  for(const [name, make] of Object.entries(bad)) {
    test(`${name}: 503 on sign in with ckauth, one clear log line, and /auth/sign-in works`, async () => {
      const [signing, other] = [await newKey(), await newKey()]
      const [value, reason] = make((await newKey()).jwk, signing, other)
      await assertUnavailable(() => restartWith(signing.pem, value), reason, [signing, other])
    })
  }

  test('four keys: refused, though each is good', async () => {
    const signing = await newKey()
    const extras = await Promise.all([1, 2, 3, 4].map(async () => (await newKey()).jwk))
    await assertUnavailable(() => restartWith(signing.pem, extras), /more than 3/, [signing])
  })
})

// sign in with ckauth answers 503 with nothing half-loaded, everything else works, and the log names the mistake once, with
// no private part anywhere
async function assertUnavailable(breakIt: () => void, reason: RegExp, keys: TestKey[]) {
  const user = await createUser()
  const log = captureLogs(logger)
  const requests = captureLogs(requestLogger.logger)
  try {
    breakIt()
    for(let hit = 0; hit < 3; hit++) {
      const {status, body} = await getJwks()
      assert.equal(status, 503)
      assert.equal(body.message, UNAVAILABLE)
      assert.equal(body.keys, undefined)
    }
    assert.equal(await userinfoStatus('a.b.c'), 503)
    await signIn(baseUrl, user)
  } finally {
    log.restore()
    requests.restore()
  }
  assert.ok(requests.lines.length >= 5, 'the request lines were not caught')
  const entries = log.entries().filter((entry) => /^oidc keys unusable/.test(entry.msg))
  assert.equal(entries.length, 1, 'one line, not one per request')
  assert.equal(entries[0].level, 'error')
  assert.match(entries[0].err.message, reason)
  assertNothingPrivate([...log.lines, ...requests.lines].join('\n'), keys)
}

// the private part in both forms it could appear in, whole or as the piece JSON.parse quotes, and any field named d
function assertNothingPrivate(text: string, keys: TestKey[]) {
  assert.doesNotMatch(text, /"d\\?"|PRIVATE KEY|-----BEGIN|MIGH/)
  for(const {d, pem} of keys) {
    const body = pem.split('\n').slice(1, -2).join('')
    for(const secret of [d, body]) {
      for(let start = 0; start + 8 <= secret.length; start += 8) {
        assert.ok(!text.includes(secret.slice(start, start + 8)), 'a piece of a private key was written')
      }
    }
  }
}

describe('a server whose keys are unusable', () => {
  function authorizePath(clientId: string, extra: Record<string, string> = {}) {
    const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url')
    return `/oauth/authorize?${new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: REDIRECT_URI, scope: 'openid email', state: 'the-state',
      code_challenge: challenge, code_challenge_method: 'S256', ...extra,
    })}`
  }

  test('the signing key missing, garbage, doubled or on another curve is logged as such, never quoted', async () => {
    const key = await newKey()
    await assertUnavailable(() => restartWith(undefined), /OIDC_SIGNING_KEY is not set/, [])
    await assertUnavailable(() => restartWith(key.pem.replace('PRIVATE', 'EC PRIVATE')), /OIDC_SIGNING_KEY is not one ES256/, [key])
    // the old and the new one together, as a rushed step 3 might leave them
    const next = await newKey()
    await assertUnavailable(() => restartWith(key.pem + next.pem), /OIDC_SIGNING_KEY is not one ES256/, [key, next])
    await assertUnavailable(() => restartWith(newPem('P-384')), /OIDC_SIGNING_KEY is not one ES256/, [])
  })

  test('the mistake is logged when the app is created, before any request; a switched-off app reads no keys', async () => {
    const enabled = process.env.OIDC_ENABLED
    const log = captureLogs(logger)
    try {
      restartWith('garbage')
      process.env.OIDC_ENABLED = 'false'
      createExpressApplication()
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(log.lines.length, 0)
      process.env.OIDC_ENABLED = 'true'
      createExpressApplication()
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(log.lines.length, 1)
    } finally {
      process.env.OIDC_ENABLED = enabled
      log.restore()
    }
  })

  test('/oauth/authorize tells the app so, before anyone signs in or answers, and leaves nothing behind', async () => {
    const {clientId, browser} = await signedInShop()
    restartWith('garbage')
    for(const who of [browser, new Client(baseUrl)]) {
      for(const extra of [{}, {prompt: 'none'}, {prompt: 'login'}] as Record<string, string>[]) {
        const {status, location, headers} = await who.navigate(authorizePath(clientId, extra))
        assert.equal(status, 302)
        assert.equal(`${location!.origin}${location!.pathname}`, REDIRECT_URI)
        assert.deepEqual(Object.fromEntries(location!.searchParams), {error: 'temporarily_unavailable', error_description: UNAVAILABLE, state: 'the-state', iss: ISSUER})
        assert.equal(headers.get('cache-control'), 'no-store')
      }
    }
    assert.equal((await db.select().from(oauthCodesTable)).length, 0)
    assert.equal((await db.select().from(oauthRequestsTable)).length, 0)
    // an address that isn't the app's is still never sent anywhere
    const {location} = await browser.navigate(authorizePath(clientId, {redirect_uri: 'https://evil.example/'}))
    assert.equal(location!.href, `${ISSUER}/authorize/error?error=invalid_redirect_uri`)
  })

  test('a sign-in already waiting gets no code and stays usable; cancelling still works', async () => {
    const clientId = await registerApp()
    const user = await createUser()
    const browser = await signIn(baseUrl, user)
    const pending = async () => (await browser.navigate(authorizePath(clientId))).location!.searchParams.get('request')!
    const id = await pending()

    restartWith('garbage')
    const refused = await allowRequest(browser, id)
    assert.equal(refused.status, 503)
    assert.equal(refused.body.message, UNAVAILABLE)
    assert.equal((await db.select().from(oauthConsentsTable)).length, 0, 'the consent was saved')
    assert.equal((await db.select().from(oauthCodesTable)).length, 0)

    // already allowed, so /continue would answer with a code
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: ['openid', 'email']})
    assert.equal((await browser.post(`/oauth/requests/${id}/continue`)).status, 503)
    assert.equal((await db.select().from(oauthCodesTable)).length, 0)
    assert.equal((await db.select().from(oauthRequestsTable)).length, 1)

    // the keys are fixed within the 10 minutes, and the same request finishes
    restartWith(envKey)
    assert.match((await browser.post(`/oauth/requests/${id}/continue`)).body.data.redirectTo, /[?&]code=/)

    await db.delete(oauthConsentsTable)
    const second = await pending()
    restartWith('garbage')
    const cancelled = await browser.post(`/oauth/requests/${second}/consent`, {allow: false})
    assert.equal(cancelled.status, 200)
    assert.match(cancelled.body.data.redirectTo, /error=access_denied/)
  })
})

describe('the oidc-public-key command', () => {
  async function run(input: string, args: string[] = []) {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/scripts/oidc-public-key.ts', ...args], {stdio: ['pipe', 'pipe', 'pipe']})
    let [stdout, stderr] = ['', '']
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    // it may exit without reading its input (an argument was given)
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    const code = await new Promise((resolve) => child.once('close', resolve))
    return {code, stdout, stderr}
  }

  test('prints the public half on one line, from a pem file or from api.env\'s form, ready to be listed', async () => {
    const [signing, key] = [await newKey(), await newKey()]
    const {x, y, kid} = key.jwk
    for(const input of [key.pem, key.pem.replaceAll('\n', '\\n'), `${key.pem.replaceAll('\n', '\\n')}\n`]) {
      const {code, stdout, stderr} = await run(input)
      assert.equal(code, 0, stderr)
      assert.match(stdout, /^[^\n]+\n$/)
      assert.deepEqual(JSON.parse(stdout), {kty: 'EC', crv: 'P-256', x, y, kid, alg: 'ES256', use: 'sig'})
      assert.equal(stderr, '')
      assertNothingPrivate(stdout, [key])
      restartWith(signing.pem, `[${stdout.trim()}]`)
      assert.deepEqual((await getJwks()).body.keys, [signing.jwk, key.jwk])
    }
  })

  test('anything else: an error that repeats none of it, and no output', async () => {
    const key = await newKey()
    const jwk = JSON.stringify({...key.jwk, d: key.d})
    for(const [input, args] of [['', []], ['hello', []], [newPem('P-384'), []], [jwk, []], [`junk ${key.pem}`, []], [key.pem + newPem(), []], [key.pem, [key.pem]]] as [string, string[]][]) {
      const {code, stdout, stderr} = await run(input, args)
      assert.equal(code, 1)
      assert.equal(stdout, '')
      assert.match(stderr, /^error: /)
      assert.doesNotMatch(stderr, new RegExp(key.d))
      assert.ok(!stderr.includes(key.pem.split('\n')[1]!))
    }
  })
})
