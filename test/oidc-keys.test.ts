import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto'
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

// changing a key that signs tokens (docs/specs/03-signing-keys.md), and what happens when the settings are wrong. what's
// new with the second key, the rsa one, is in docs/specs/09-rs256.md
const baseUrl = await startApp()

const ISSUER = 'http://ckauth.test'
const REDIRECT_URI = 'https://shop.example/callback'
const SECRET = 'shop-secret'
const UNAVAILABLE = 'Sign in with CKAuth is not available right now'

function newPem(namedCurve = 'P-256') {
  return generateKeyPairSync('ec', {namedCurve}).privateKey.export({type: 'pkcs8', format: 'pem'}) as string
}

// secrets: what of the key must never be written anywhere
type TestKey = {pem: string, privateKey: CryptoKey, jwk: jose.JWK, d: string, secrets: string[]}

// the base64 of a pem, without the lines around it
const bodyOf = (pem: string) => pem.split('\n').slice(1, -2).join('')

async function newKey(): Promise<TestKey> {
  const pem = newPem()
  const privateKey = await jose.importPKCS8(pem, 'ES256', {extractable: true})
  const d = (await jose.exportJWK(privateKey)).d as string
  return {pem, privateKey, jwk: await publicJwkOf(pem), d, secrets: [d, bodyOf(pem)]}
}

// made here and not by publicJwkOf, which refuses the sizes and exponents some of these tests need. a pem's base64 holds
// the modulus too, so it counts as secret in a log but not beside the public half
async function newRsaKey(modulusLength = 2048, publicExponent = 65537) {
  const {privateKey: keyObject} = generateKeyPairSync('rsa', {modulusLength, publicExponent})
  assert.equal(keyObject.asymmetricKeyDetails!.modulusLength, modulusLength, 'the key is not of the size asked for')
  const pem = keyObject.export({type: 'pkcs8', format: 'pem'}) as string
  const {kty, n, e, d, p, q, dp, dq, qi} = keyObject.export({format: 'jwk'}) as Record<string, string>
  const bare = {kty: kty!, n: n!, e: e!}
  const jwk: jose.JWK = {...bare, kid: await jose.calculateJwkThumbprint(bare, 'sha256'), alg: 'RS256', use: 'sig'}
  const parts: Record<string, string> = {d: d!, p: p!, q: q!, dp: dp!, dq: dq!, qi: qi!}
  const privateKey = await jose.importPKCS8(pem, 'RS256')
  return {pem, privateKey, jwk, parts, secrets: [...Object.values(parts), bodyOf(pem)]}
}

// one bit of the modulus wrong, as a slip in copying leaves it: it still reads as a key of the right size and exponent
function withOneBitWrong(key: {pem: string, secrets: string[]}) {
  const der = createPrivateKey(key.pem).export({type: 'pkcs8', format: 'der'})
  der[100]! ^= 1
  // its own first and last line around the changed bytes
  const [first, ...rest] = key.pem.trim().split('\n')
  const pem = [first, ...der.toString('base64').match(/.{1,64}/g)!, rest.at(-1), ''].join('\n')
  return {pem, secrets: [...key.secrets, bodyOf(pem)]}
}

const envKey = process.env.OIDC_SIGNING_KEY
const envRsaKey = process.env.OIDC_RSA_SIGNING_KEY!
// the rsa key every test runs with unless it names another: published first
const rsaJwk = await publicJwkOf(envRsaKey)

// what editing api.env and `docker compose up -d api` do: the settings change together, and the keys are read again
function restartWith(signing: string | undefined, extras?: unknown, rsa = envRsaKey) {
  process.env.OIDC_SIGNING_KEY = signing ?? ''
  process.env.OIDC_RSA_SIGNING_KEY = rsa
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

async function signedInShop(values: Partial<typeof oauthClientsTable.$inferInsert> = {}) {
  const clientId = await registerApp(values)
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
    assert.deepEqual((await getJwks()).body.keys, [rsaJwk, oldKey.jwk, nextKey.jwk])
    assert.equal(await userinfoStatus(before.access_token), 200)
    assert.equal(kidOf((await appBefore.signIn(browser)).id_token!), oldKey.jwk.kid)

    // …24 hours later, every app has fetched the list again
    const appAfterWait = await shop.discover()
    const published = await appAfterWait.signIn(browser)

    // step 3: the next key signs. the app holds step 2's list and must not need another
    restartWith(nextKey.pem, [oldKey.jwk])
    assert.deepEqual((await getJwks()).body.keys, [rsaJwk, nextKey.jwk, oldKey.jwk])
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
    assert.deepEqual((await getJwks()).body.keys, [rsaJwk, nextKey.jwk])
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
      assert.deepEqual((await getJwks()).body, {keys: [rsaJwk, signing.jwk]}, JSON.stringify(empty))
    }
    const extras = [(await newKey()).jwk, (await newKey()).jwk, (await newKey()).jwk]
    restartWith(signing.pem, extras)
    assert.deepEqual((await getJwks()).body, {keys: [rsaJwk, signing.jwk, ...extras]})
  })

  test('both settings survive api.env as the runbook writes them', async () => {
    const [signing, extra] = [await newKey(), await newKey()]
    const rsa = await newRsaKey()
    const oneLine = (pem: string) => pem.replaceAll('\n', '\\n')
    const file = `OIDC_SIGNING_KEY=${oneLine(signing.pem)}\nOIDC_RSA_SIGNING_KEY=${oneLine(rsa.pem)}\nOIDC_EXTRA_PUBLIC_KEYS=[${JSON.stringify(extra.jwk)}]\n`
    const parsed = dotenv.parse(file)
    restartWith(parsed.OIDC_SIGNING_KEY, parsed.OIDC_EXTRA_PUBLIC_KEYS, parsed.OIDC_RSA_SIGNING_KEY)
    assert.deepEqual((await getJwks()).body.keys, [rsa.jwk, signing.jwk, extra.jwk])
    // a line break left in front or behind is no mistake
    restartWith(`\n ${signing.pem} \n`, undefined, `\n ${rsa.pem} \n`)
    assert.deepEqual((await getJwks()).body.keys, [rsa.jwk, signing.jwk])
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
    'an rsa key without its kid': () => [[{...generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey.export({format: 'jwk'}), alg: 'RS256', use: 'sig'}], /thumbprint/],
    'an rsa key marked es256': () => [[{...generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey.export({format: 'jwk'}), alg: 'ES256', use: 'sig'}], /not an ES256/],
    'a p-384 key': (good) => [[{...good, ...generateKeyPairSync('ec', {namedCurve: 'P-384'}).publicKey.export({format: 'jwk'})}], /not an ES256/],
    'another kty': (good) => [[{...good, kty: 'OKP'}], /not an ES256/],
    'another alg': (good) => [[{...good, alg: 'ES384'}], /not an ES256/],
    'no alg': ({alg: _alg, ...rest}) => [[rest], /not an ES256/],
    'a key for encryption': (good) => [[{...good, use: 'enc'}], /not an ES256/],
    'a field it doesn\'t know': (good) => [[{...good, ext: true}], /not an ES256/],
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
async function assertUnavailable(breakIt: () => void, reason: RegExp, keys: {secrets: string[]}[]) {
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
  const entries = log.entries().filter((entry) => entry.msg === 'oidc keys unusable')
  assert.equal(entries.length, 1, 'one line, not one per request')
  assert.equal(entries[0].level, 'error')
  assert.equal(entries[0].hint, 'sign in with ckauth is unavailable')
  assert.match(entries[0].err.message, reason)
  assertNothingPrivate([...log.lines, ...requests.lines].join('\n'), keys)
}

// the private parts in every form they could appear in, whole or as the piece JSON.parse quotes, and any field named d.
// MIGH and MII[EJ] are how an ec and an rsa private key's base64 starts
function assertNothingPrivate(text: string, keys: {secrets: string[]}[]) {
  assert.doesNotMatch(text, /"d\\?"|PRIVATE KEY|-----BEGIN|MIGH|MII[EJ]/)
  for(const {secrets} of keys) {
    for(const secret of secrets) {
      for(let start = 0; start + 8 <= secret.length; start += 8) {
        assert.ok(!text.includes(secret.slice(start, start + 8)), 'a piece of a private key was written')
      }
    }
  }
}

describe('spec 09: the RSA key, and both settings', () => {
  test('row 8: the RSA key missing, garbage, doubled, of the wrong size or exponent, or an EC key there: each is logged once, never quoted', async () => {
    const [signing, rsa, second, small, large, exponent] = [await newKey(), await newRsaKey(), await newRsaKey(), await newRsaKey(1024), await newRsaKey(4104), await newRsaKey(2048, 3)]
    const beside = (value: string) => () => restartWith(signing.pem, undefined, value)
    const wrong = /^OIDC_RSA_SIGNING_KEY is not one RSA private key of 2048 to 4096 bits with exponent 65537/
    await assertUnavailable(beside(''), /^OIDC_RSA_SIGNING_KEY is not set$/, [signing])
    await assertUnavailable(beside('garbage'), wrong, [signing])
    await assertUnavailable(beside(rsa.pem + second.pem), wrong, [signing, rsa, second])
    for(const key of [small, large, exponent]) {
      await assertUnavailable(beside(key.pem), wrong, [signing, key])
    }
    await assertUnavailable(beside(signing.pem), wrong, [signing])
    // and the sizes at both ends are taken
    for(const key of [rsa, await newRsaKey(4096)]) {
      restartWith(signing.pem, undefined, key.pem)
      assert.deepEqual((await getJwks()).body.keys, [key.jwk, signing.jwk])
    }
  })

  test('row 8: an RSA key with one bit wrong imports, but can\'t sign for its own public half: unusable, never quoted', async () => {
    const [signing, rsa] = [await newKey(), await newRsaKey()]
    const wrongBit = withOneBitWrong(rsa)
    // jose takes it as it is, so only trying it out can tell
    await jose.importPKCS8(wrongBit.pem, 'RS256')
    await assertUnavailable(() => restartWith(signing.pem, undefined, wrongBit.pem), /^OIDC_RSA_SIGNING_KEY is not one RSA private key/, [signing, wrongBit])
  })

  test('row 8: the ES256 key missing, or an RSA key there, beside a good RSA key: logged once, never quoted', async () => {
    const rsa = await newRsaKey()
    await assertUnavailable(() => restartWith(undefined, undefined, rsa.pem), /^OIDC_SIGNING_KEY is not set$/, [rsa])
    await assertUnavailable(() => restartWith(rsa.pem, undefined, rsa.pem), /^OIDC_SIGNING_KEY is not one ES256/, [rsa])
    // both wrong: the line names the ES256 one, read first
    await assertUnavailable(() => restartWith('garbage', undefined, 'garbage'), /^OIDC_SIGNING_KEY is not one ES256/, [])
  })

  test('row 9: an RSA public key listed as an extra is published, and accepted for hints', async () => {
    const [signing, extra] = [await newKey(), await newRsaKey()]
    restartWith(signing.pem, [extra.jwk])
    assert.deepEqual((await getJwks()).body.keys, [rsaJwk, signing.jwk, extra.jwk])
    const app = crypto.randomUUID()
    const hint = await new jose.SignJWT({iss: ISSUER, sub: 'a-pairwise-sub', aud: app, exp: 1})
      .setProtectedHeader({alg: 'RS256', kid: extra.jwk.kid!, typ: 'JWT'}).sign(extra.privateKey)
    assert.deepEqual(await readIdTokenHint(hint), {clientId: app, subject: 'a-pairwise-sub'})
    restartWith(signing.pem)
    assert.equal(await readIdTokenHint(hint), null)
  })

  test('row 9: a bad RSA entry refuses the whole list, and one with a private field says it is a private key', async () => {
    const [signing, good, other] = [await newKey(), await newRsaKey(), await newRsaKey()]
    const refused = (entry: unknown, reason: RegExp) => assertUnavailable(() => restartWith(signing.pem, [good.jwk, entry]), reason, [signing, other])
    const badRsa = /^entry 2 of OIDC_EXTRA_PUBLIC_KEYS is not an RSA public key of 2048 to 4096 bits with exponent 65537$/
    await refused((await newRsaKey(1024)).jwk, badRsa)
    await refused((await newRsaKey(4104)).jwk, badRsa)
    await refused((await newRsaKey(2048, 3)).jwk, badRsa)
    await refused({...other.jwk, ext: true}, /^entry 2 of OIDC_EXTRA_PUBLIC_KEYS is not an ES256 \(P-256\) or RS256 \(RSA\) public key/)
    const parts: Record<string, unknown> = {...other.parts, oth: [], k: 'c2VjcmV0'}
    for(const field of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']) {
      await refused({...other.jwk, [field]: parts[field]}, /^entry 2 of OIDC_EXTRA_PUBLIC_KEYS holds a private key: list public keys only, and treat that private key as leaked$/)
    }
  })

  test('row 10: changing the RSA key in four steps breaks no sign-in, and a leaked one is accepted nowhere once replaced', async () => {
    const [oldKey, nextKey, afterLeak] = [await newRsaKey(), await newRsaKey(), await newRsaKey()]
    const {browser, shop} = await signedInShop({idTokenAlg: 'RS256'})

    // before
    restartWith(envKey, undefined, oldKey.pem)
    const appBefore = await shop.discover()
    const before = await appBefore.signIn(browser)
    assert.equal(kidOf(before.id_token!), oldKey.jwk.kid)
    const es256 = (await getJwks()).body.keys[1]

    // step 2: the next key is published and signs nothing
    restartWith(envKey, [nextKey.jwk], oldKey.pem)
    assert.deepEqual((await getJwks()).body.keys, [oldKey.jwk, es256, nextKey.jwk])
    assert.equal(kidOf((await appBefore.signIn(browser)).id_token!), oldKey.jwk.kid)

    // …24 hours later, every app has fetched the list again
    const appAfterWait = await shop.discover()
    const published = await appAfterWait.signIn(browser)

    // step 3: the next key signs, and the app must not need another list
    restartWith(envKey, [oldKey.jwk], nextKey.pem)
    assert.deepEqual((await getJwks()).body.keys, [nextKey.jwk, es256, oldKey.jwk])
    const fetches = shop.jwksFetches()
    assert.equal(kidOf((await appAfterWait.signIn(browser)).id_token!), nextKey.jwk.kid)
    assert.equal(kidOf((await appAfterWait.refresh(published.refresh_token!)).id_token!), nextKey.jwk.kid)
    assert.equal(shop.jwksFetches(), fetches, 'the app had to fetch the key list again')
    assert.ok(await readIdTokenHint(published.id_token!))

    // step 4: the old key is gone
    restartWith(envKey, undefined, nextKey.pem)
    const current = await (await shop.discover()).signIn(browser)
    assert.equal(kidOf(current.id_token!), nextKey.jwk.kid)
    assert.equal(await readIdTokenHint(published.id_token!), null)

    // the next key leaks: it is replaced at once and not listed. neither what it signed nor what a thief signs with it works
    const forged = await new jose.SignJWT(jose.decodeJwt(current.id_token!))
      .setProtectedHeader({alg: 'RS256', kid: nextKey.jwk.kid!, typ: 'JWT'}).sign(nextKey.privateKey)
    assert.ok(await readIdTokenHint(forged), 'the forgery must be good before the key is replaced')
    restartWith(envKey, undefined, afterLeak.pem)
    assert.equal(await readIdTokenHint(current.id_token!), null)
    assert.equal(await readIdTokenHint(forged), null)
    await (await shop.discover()).signIn(browser)
  })
})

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

  test('only the RSA key missing: /oauth/authorize tells the app so too, though the app is on ES256', async () => {
    const {clientId, browser} = await signedInShop()
    restartWith(envKey, undefined, '')
    const {status, location} = await browser.navigate(authorizePath(clientId, {prompt: 'none'}))
    assert.equal(status, 302)
    assert.equal(`${location!.origin}${location!.pathname}`, REDIRECT_URI)
    assert.deepEqual(Object.fromEntries(location!.searchParams), {error: 'temporarily_unavailable', error_description: UNAVAILABLE, state: 'the-state', iss: ISSUER})
    assert.equal((await db.select().from(oauthCodesTable)).length, 0)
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
      assert.deepEqual((await getJwks()).body.keys, [rsaJwk, signing.jwk, key.jwk])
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

  test('row 11: prints an RSA key\'s public half ready to be listed, nothing private, and refuses one CKAuth would not sign with', async () => {
    const [signing, key] = [await newKey(), await newRsaKey()]
    const {n, e, kid} = key.jwk
    for(const input of [key.pem, key.pem.replaceAll('\n', '\\n')]) {
      const {code, stdout, stderr} = await run(input)
      assert.equal(code, 0, stderr)
      assert.match(stdout, /^[^\n]+\n$/)
      assert.deepEqual(JSON.parse(stdout), {kty: 'RSA', n, e, kid, alg: 'RS256', use: 'sig'})
      assert.equal(stderr, '')
      assertNothingPrivate(stdout, [{secrets: Object.values(key.parts)}])
      restartWith(signing.pem, `[${stdout.trim()}]`)
      assert.deepEqual((await getJwks()).body.keys, [rsaJwk, signing.jwk, key.jwk])
    }
    for(const unfit of [await newRsaKey(1024), await newRsaKey(2048, 3), withOneBitWrong(key)]) {
      const {code, stdout, stderr} = await run(unfit.pem)
      assert.equal(code, 1)
      assert.equal(stdout, '')
      assert.match(stderr, /^error: the input is not one ES256 \(P-256\) or RSA \(2048 to 4096 bits, exponent 65537\) private key/)
      assertNothingPrivate(stderr, [unfit])
    }
  })
})
