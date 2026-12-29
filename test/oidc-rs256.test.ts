import assert from 'node:assert/strict'
import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, beforeEach, describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import * as jose from 'jose'
import * as openid from 'openid-client'
import { generators, Issuer } from 'openid-client-v5'

import { readIdTokenHint } from '../src/app/oauth/id-token-hint.js'
import { idTokenAlgs, type IdTokenAlg } from '../src/app/oidc/constants.js'
import { getPublishedJwks, getSigningKeys, ownKeyForKid, resetSigningKeyForTests } from '../src/app/oidc/keys.js'
import { db } from '../src/db/index.js'
import { oauthClientsTable, oauthConsentsTable, usersTable } from '../src/db/schema.js'
import { Client, createUser, resetDatabase, signIn, startApp } from './helpers.js'
import { ALL_SCOPES, insertApp, oidcApp, type App } from './oidc-app.js'

// RS256 ID tokens (docs/specs/09-rs256.md). "row n" is the spec's pass-or-fail table. changing and listing the two keys is
// in oidc-keys.test.ts, the admin's side in admin-apps.test.ts
const baseUrl = await startApp()

const SECRET = 'shop-secret'
const SIGNED_OUT = 'https://shop.example/signed-out'

// the client libraries do real discovery, so the issuer has to be an address they can reach. they reach the api through this
// door, which can also damage the signature of the id token on its way, as someone in between could
let damage = false
let damaged = 0

function withDamagedSignature(token: string) {
  const [header, payload, signature = ''] = token.split('.')
  const bytes = Buffer.from(signature, 'base64url')
  bytes[10]! ^= 1
  return `${header}.${payload}.${bytes.toString('base64url')}`
}

const door = http.createServer((req, res) => {
  void (async () => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(chunk as Buffer)
    }
    const {host: _host, connection: _connection, 'content-length': _length, ...headers} = req.headers
    const response = await fetch(`${baseUrl}${req.url}`, {
      method: req.method!, headers: headers as Record<string, string>, redirect: 'manual', ...(chunks.length ? {body: Buffer.concat(chunks)} : {}),
    })
    let body = await response.text()
    if(damage && req.url === '/oauth/token') {
      const answer = JSON.parse(body)
      answer.id_token = withDamagedSignature(answer.id_token)
      body = JSON.stringify(answer)
      damaged += 1
    }
    res.writeHead(response.status, {'content-type': response.headers.get('content-type') ?? 'text/plain'})
    res.end(body)
  })()
})
await new Promise<void>((resolve) => door.listen(0, '127.0.0.1', resolve))
const ISSUER = `http://127.0.0.1:${(door.address() as AddressInfo).port}`
process.env.FRONTEND_URL = ISSUER
after(() => {
  door.closeAllConnections()
  door.close()
})

const {authorize, connect, refresh, userinfo, person} = oidcApp(baseUrl)

beforeEach(async () => {
  damage = false
  await resetDatabase()
})

const headerOf = (token: string) => jose.decodeProtectedHeader(token)
const registerApp = (idTokenAlg: IdTokenAlg) => insertApp('Shop', {idTokenAlg, postLogoutRedirectUris: [SIGNED_OUT]})

// someone signed in to ckauth who has already allowed the app, so /authorize answers with a code at once
async function allowedVisitor(app: App) {
  const user = await createUser({firstName: 'Asha'})
  await db.insert(oauthConsentsTable).values({userId: user.id, clientId: app.id, scopes: [...ALL_SCOPES]})
  return signIn(baseUrl, user)
}

type Answer = {id_token?: string | undefined, access_token: string, refresh_token?: string | undefined}
type Library = {signIn: (browser: Client) => Promise<Answer>, refresh: (token: string) => Promise<Answer>}

// onlyAccept: the algorithm the app is set to accept. left out, the library's own default
type Settings = {onlyAccept?: IdTokenAlg, checkSignatures?: boolean}

async function withOpenidClient6(app: App, {onlyAccept, checkSignatures = false}: Settings): Promise<Library> {
  const config = await openid.discovery(new URL(ISSUER), app.id, onlyAccept ? {id_token_signed_response_alg: onlyAccept} : undefined, openid.ClientSecretBasic(SECRET), {
    // without the second, it doesn't check the signature of an id token that came straight from /token
    execute: [openid.allowInsecureRequests, ...(checkSignatures ? [openid.enableNonRepudiationChecks] : [])],
  })
  return {
    async signIn(browser) {
      const pkceCodeVerifier = openid.randomPKCECodeVerifier()
      const expectedState = openid.randomState()
      const expectedNonce = openid.randomNonce()
      const start = openid.buildAuthorizationUrl(config, {
        redirect_uri: app.redirectUri, scope: ALL_SCOPES.join(' '), state: expectedState, nonce: expectedNonce,
        code_challenge: await openid.calculatePKCECodeChallenge(pkceCodeVerifier), code_challenge_method: 'S256',
      })
      const {location} = await browser.navigate(`${start.pathname}${start.search}`)
      assert.ok(location)
      return openid.authorizationCodeGrant(config, location, {pkceCodeVerifier, expectedState, expectedNonce})
    },
    refresh: (token) => openid.refreshTokenGrant(config, token),
  }
}

// the older major version, which many apps still run. it checks every id token's signature, and unless told otherwise takes
// RS256 only
async function withOpenidClient5(app: App, {onlyAccept}: Settings): Promise<Library> {
  const issuer = await Issuer.discover(ISSUER)
  const client = new issuer.Client({
    client_id: app.id, client_secret: SECRET, redirect_uris: [app.redirectUri], response_types: ['code'],
    ...(onlyAccept ? {id_token_signed_response_alg: onlyAccept} : {}),
  })
  return {
    async signIn(browser) {
      const [state, nonce, verifier] = [generators.state(), generators.nonce(), generators.codeVerifier()]
      const start = new URL(client.authorizationUrl({
        redirect_uri: app.redirectUri, scope: ALL_SCOPES.join(' '), state, nonce,
        code_challenge: generators.codeChallenge(verifier), code_challenge_method: 'S256',
      }))
      const {location} = await browser.navigate(`${start.pathname}${start.search}`)
      assert.ok(location)
      return client.callback(app.redirectUri, client.callbackParams(location.href), {code_verifier: verifier, state, nonce})
    },
    refresh: (token) => client.refresh(token),
  }
}

// the library signs in and refreshes; one that checks signatures then refuses both answers once they're damaged
async function drive(name: string, library: typeof withOpenidClient6, idTokenAlg: IdTokenAlg, settings: Settings, checks: boolean) {
  await resetDatabase()
  const app = await registerApp(idTokenAlg)
  const browser = await allowedVisitor(app)
  const shop = await library(app, settings)

  const first = await shop.signIn(browser)
  const second = await shop.refresh(first.refresh_token!)
  for(const answer of [first, second]) {
    assert.equal(headerOf(answer.id_token!).alg, idTokenAlg, name)
  }
  if(!checks) {
    return
  }
  const before = damaged
  damage = true
  const badSignature = (error: any) => /signature/i.test(`${error.message} ${error.cause?.message}`)
  await assert.rejects(shop.signIn(browser), badSignature, `${name}: a damaged sign-in was accepted`)
  await assert.rejects(shop.refresh(second.refresh_token!), badSignature, `${name}: a damaged refresh was accepted`)
  damage = false
  assert.equal(damaged - before, 2, `${name}: the door damaged nothing`)
}

describe('spec 09: two independent client libraries, each with real discovery', () => {
  test('row 1: an app on RS256 works with openid-client 5 and 6 on their default settings', async () => {
    await drive('6', withOpenidClient6, 'RS256', {}, false)
    await drive('6, checking signatures', withOpenidClient6, 'RS256', {checkSignatures: true}, true)
    await drive('5', withOpenidClient5, 'RS256', {}, true)
  })

  test('row 2: both set to accept only ES256, they work with an app on ES256', async () => {
    await drive('6', withOpenidClient6, 'ES256', {onlyAccept: 'ES256'}, false)
    await drive('6, checking signatures', withOpenidClient6, 'ES256', {onlyAccept: 'ES256', checkSignatures: true}, true)
    await drive('5', withOpenidClient5, 'ES256', {onlyAccept: 'ES256'}, true)
  })
})

// signed with CKAuth's own keys, to change one thing at a time
function signed(claims: jose.JWTPayload, header: jose.JWTHeaderParameters, key: CryptoKey | Uint8Array) {
  return new jose.SignJWT(claims).setProtectedHeader(header).sign(key)
}

describe('spec 09: access tokens stay ES256', () => {
  test('row 4: an app on either algorithm gets an ES256 access token, which works at /oauth/userinfo', async () => {
    const {kid} = (await getSigningKeys()).ES256
    for(const idTokenAlg of idTokenAlgs) {
      const app = await insertApp(idTokenAlg, {idTokenAlg})
      const {browser} = await person()
      const tokens = await connect(browser, app)
      const again = await refresh(app, tokens.refreshToken)
      assert.equal(again.status, 200, JSON.stringify(again.body))
      assert.equal(headerOf(again.body.id_token).alg, idTokenAlg)
      for(const accessToken of [tokens.accessToken, again.body.access_token]) {
        assert.deepEqual(headerOf(accessToken), {alg: 'ES256', kid, typ: 'at+jwt'}, idTokenAlg)
        assert.equal(await userinfo(accessToken), 200, idTokenAlg)
      }
    }
  })

  test('row 5: an access token in every claim and in its typ, but signed with the RSA key, is refused', async () => {
    const app = await registerApp('RS256')
    const {browser} = await person()
    const claims = jose.decodeJwt((await connect(browser, app)).accessToken)
    const keys = await getSigningKeys()
    const resigned = (alg: IdTokenAlg) => signed(claims, {alg, kid: keys[alg].kid, typ: 'at+jwt'}, keys[alg].privateKey)
    assert.equal(await userinfo(await resigned('ES256')), 200, 'the claims must be good')
    assert.equal(await userinfo(await resigned('RS256')), 401)
  })
})

describe('spec 09: a key is used for its own algorithm only', () => {
  test('row 6: the key finder matches the kid and the algorithm together, and no mix gets through', async () => {
    const keys = await getSigningKeys()
    const {ES256: ec, RS256: rsa} = keys
    const finder = await ownKeyForKid()
    const find = (alg: string, kid: string) => finder({alg, kid}, {} as jose.FlattenedJWSInput)
    for(const alg of idTokenAlgs) {
      assert.ok(await find(alg, keys[alg].kid), alg)
    }
    for(const [alg, kid] of [['ES256', rsa.kid], ['RS256', ec.kid]] as const) {
      assert.throws(() => find(alg, kid), jose.errors.JWKSNoMatchingKey, `${alg} under the other key's kid`)
    }

    const app = await registerApp('RS256')
    const {browser} = await person()
    const grant = await connect(browser, app)
    const [rsaJwk] = await getPublishedJwks()
    const rsaPublicPem = createPublicKey(process.env.OIDC_RSA_SIGNING_KEY!).export({type: 'spki', format: 'pem'}) as string
    const pss = await jose.importPKCS8(process.env.OIDC_RSA_SIGNING_KEY!, 'PS256')
    const secret = (text: string) => new TextEncoder().encode(text)
    const mixes: [string, string, string, CryptoKey | Uint8Array][] = [
      ['ES256 under the RSA kid', 'ES256', rsa.kid, ec.privateKey],
      ['RS256 under the EC kid', 'RS256', ec.kid, rsa.privateKey],
      ['PS256 with the RSA key', 'PS256', rsa.kid, pss],
      ['HS256 with the RSA public key, as published', 'HS256', rsa.kid, secret(JSON.stringify(rsaJwk))],
      ['HS256 with the RSA public key, as a PEM', 'HS256', rsa.kid, secret(rsaPublicPem)],
    ]

    const hintClaims = {iss: ISSUER, sub: grant.sub, aud: app.id, exp: 9999999999}
    const accessClaims = jose.decodeJwt(grant.accessToken)
    const logout = async (hint: string) => (await new Client(baseUrl).navigate(`/oauth/logout?${new URLSearchParams({id_token_hint: hint, post_logout_redirect_uri: SIGNED_OUT})}`)).location!.href
    // each control differs from a mix in the header and key alone
    for(const alg of idTokenAlgs) {
      assert.equal(await logout(await signed(hintClaims, {alg, kid: keys[alg].kid, typ: 'JWT'}, keys[alg].privateKey)), SIGNED_OUT, alg)
    }
    assert.equal(await userinfo(await signed(accessClaims, {alg: 'ES256', kid: ec.kid, typ: 'at+jwt'}, ec.privateKey)), 200)
    for(const [what, alg, kid, key] of mixes) {
      const hint = await signed(hintClaims, {alg, kid, typ: 'JWT'}, key)
      assert.equal(await readIdTokenHint(hint), null, what)
      assert.equal(await logout(hint), `${ISSUER}/authorize/logout`, what)
      assert.equal(await userinfo(await signed(accessClaims, {alg, kid, typ: 'at+jwt'}, key)), 401, what)
    }
  })
})

describe('spec 09: an id_token_hint from before a change still names its app', () => {
  const setAlg = (app: App, idTokenAlg: IdTokenAlg) => db.update(oauthClientsTable).set({idTokenAlg}).where(eq(oauthClientsTable.id, app.id))

  async function assertNames(app: App, hint: string) {
    assert.equal((await readIdTokenHint(hint))?.clientId, app.id)
    const {location} = await new Client(baseUrl).navigate(`/oauth/logout?${new URLSearchParams({id_token_hint: hint, post_logout_redirect_uri: SIGNED_OUT})}`)
    assert.equal(location!.href, SIGNED_OUT)
  }

  test('row 7: whichever algorithm the app is set to by then', async () => {
    for(const [from, to] of [['ES256', 'RS256'], ['RS256', 'ES256']] as const) {
      await resetDatabase()
      const app = await registerApp(from)
      const browser = await allowedVisitor(app)
      const hint = (await (await withOpenidClient6(app, {})).signIn(browser)).id_token!
      assert.equal(headerOf(hint).alg, from)
      await setAlg(app, to)
      await assertNames(app, hint)
    }
  })

  test('row 7: the longest ID token CKAuth can make is still read', async () => {
    const usual = process.env.OIDC_RSA_SIGNING_KEY!
    try {
      process.env.OIDC_RSA_SIGNING_KEY = generateKeyPairSync('rsa', {modulusLength: 4096}).privateKey.export({type: 'pkcs8', format: 'pem'}) as string
      resetSigningKeyForTests()
      const app = await registerApp('RS256')
      // the longest of everything sign-up and /authorize allow, in characters json writes longer than they are
      const email = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(56)}.test`
      assert.equal(email.length, 254)
      const user = await createUser({email, firstName: '\u0001'.repeat(45)})
      await db.update(usersTable).set({lastName: '\u0001'.repeat(45)}).where(eq(usersTable.id, user.id))
      await db.insert(oauthConsentsTable).values({userId: user.id, clientId: app.id, scopes: [...ALL_SCOPES]})
      const browser = await signIn(baseUrl, user)
      const nonce = '"\\'.repeat(256)
      const visit = await authorize(browser, app, {nonce})
      assert.ok(visit.code, `no code: ${visit.location}`)
      const response = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST', headers: {authorization: `Basic ${Buffer.from(`${app.id}:${SECRET}`).toString('base64')}`},
        body: new URLSearchParams(visit.redeem(visit.code)),
      })
      const hint = (await response.json() as {id_token: string}).id_token
      const claims = jose.decodeJwt(hint)
      assert.deepEqual([claims.nonce, claims.email, (claims.name as string).length], [nonce, email, 91])
      // longer than any token with an ordinary key could be, so the limit is really tried
      assert.ok(hint.length > 3500, `only ${hint.length} characters`)
      await assertNames(app, hint)
    } finally {
      process.env.OIDC_RSA_SIGNING_KEY = usual
      resetSigningKeyForTests()
    }
  })
})

describe('spec 09: discovery', () => {
  test('row 13: it lists exactly what an ID token can be signed with, RS256 first', async () => {
    const body = await (await fetch(`${baseUrl}/.well-known/openid-configuration`)).json() as any
    assert.deepEqual(body.id_token_signing_alg_values_supported, ['RS256', 'ES256'])
    // the same list an app can be set to, and each has a key
    const {rows} = await db.execute<{algs: string}>(sql`select enum_range(null::oauth_id_token_alg)::text as algs`)
    assert.equal(rows[0]!.algs, '{RS256,ES256}')
    assert.deepEqual(Object.keys(await getSigningKeys()).sort(), ['ES256', 'RS256'])
    assert.deepEqual((await getPublishedJwks()).map(({alg}) => alg), ['RS256', 'ES256'])
  })
})
