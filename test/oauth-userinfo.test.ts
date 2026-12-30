import assert from 'node:assert/strict'
import { createHash, createPublicKey, randomBytes } from 'node:crypto'
import { beforeEach, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import * as jose from 'jose'

import { db } from '../src/db/index.js'
import { oauthClientsTable, oauthConsentsTable, usersTable } from '../src/db/schema.js'
import { getPublishedJwks, getSigningKeys, resetSigningKeyForTests } from '../src/app/oidc/keys.js'
import { handleBearerFailure } from '../src/app/oauth/bearer.js'
import { createUser, resetDatabase, sha256, signIn, startApp } from './helpers.js'

// GET and POST /oauth/userinfo (docs/OIDC.md, step 8; oidc core 5.3; rules 14, 16, 19, 20, 21, 23). negative cases first:
// every forged token below is signed with ckauth's real key unless the test is about the key, so the one thing wrong
// with it is the thing under test
const baseUrl = await startApp()

beforeEach(resetDatabase)

const ISSUER = 'http://ckauth.test'
const REDIRECT_URI = 'https://shop.example/callback'
const SECRET = 'shop-secret'
const ALL_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const
// rfc 6750 §3: error_description is %x20-21 / %x23-5B / %x5D-7E
const descriptionCharset = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/

async function registerApp(values: Partial<typeof oauthClientsTable.$inferInsert> = {}) {
  const [app] = await db.insert(oauthClientsTable).values({
    name: 'Shop', type: 'confidential', secretHash: sha256(SECRET), redirectUris: [REDIRECT_URI],
    allowedScopes: [...ALL_SCOPES], sector: 'shop.example', ...values,
  }).returning({id: oauthClientsTable.id})
  assert.ok(app)
  return app.id
}

type Grant = {clientId: string, user: {id: string, email: string, password: string}, accessToken: string, idToken: string, subject: string, grantId: string}

// the whole front door: a signed-in person who already allowed the app, /authorize, then /token. the access token is
// the one a real app would hold
async function signedInApp({clientId, scope = 'openid profile email', user, redirectUri = REDIRECT_URI}: {clientId?: string, scope?: string, user?: Grant['user'], redirectUri?: string} = {}): Promise<Grant> {
  const app = clientId ?? await registerApp()
  const person = user ?? await createUser({firstName: 'Asha'})
  await db.insert(oauthConsentsTable).values({userId: person.id, clientId: app, scopes: [...ALL_SCOPES]}).onConflictDoNothing()
  const browser = await signIn(baseUrl, person)
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    response_type: 'code', client_id: app, redirect_uri: redirectUri, scope, state: 's',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })
  const code = (await browser.navigate(`/oauth/authorize?${query}`)).location?.searchParams.get('code')
  assert.ok(code, 'no code')
  const response = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: {'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`${app}:${SECRET}`).toString('base64')}`},
    body: new URLSearchParams({grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier}),
  })
  const body: any = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  const claims = jose.decodeJwt(body.access_token)
  return {clientId: app, user: person, accessToken: body.access_token, idToken: body.id_token, subject: claims.sub as string, grantId: claims.gid as string}
}

type Call = {method?: 'GET' | 'POST', authorization?: string | null, query?: string, ip?: string}

async function userinfo(accessToken: string | null, {method = 'GET', authorization, query = '', ip}: Call = {}) {
  const headers: Record<string, string> = ip === undefined ? {} : {'x-forwarded-for': ip}
  const auth = authorization === undefined ? (accessToken !== null ? `Bearer ${accessToken}` : null) : authorization
  if(auth !== null) {
    headers.authorization = auth
  }
  const response = await fetch(`${baseUrl}/oauth/userinfo${query}`, {method, headers})
  const body: any = await response.json().catch(() => null)
  return {status: response.status, body, headers: response.headers}
}

// every refusal: the status, rfc 6750's challenge, the same code in json, and never cached
function assertRefused(result: Awaited<ReturnType<typeof userinfo>>, status: 400 | 401, error: 'invalid_request' | 'invalid_token') {
  assert.equal(result.status, status, JSON.stringify(result.body))
  assert.equal(result.body?.error, error)
  assert.match(result.body.error_description, descriptionCharset)
  assert.equal(result.body.sub, undefined)
  assert.equal(result.body.success, undefined, 'the ApiResponse envelope leaked into an oauth answer')
  assert.equal(result.headers.get('cache-control'), 'no-store')
  assert.equal(result.headers.get('www-authenticate'), `Bearer realm="ckauth", error="${error}", error_description="${result.body.error_description}"`)
}

type Forgery = {header?: Record<string, unknown>, claims?: Record<string, unknown>, drop?: string[], key?: CryptoKey}

// an access token as /token would sign it, then changed. claims set to undefined, or named in drop, are left out
async function forge(grant: Grant, {header = {}, claims = {}, drop = [], key}: Forgery = {}) {
  const signing = (await getSigningKeys()).ES256
  const now = Math.floor(Date.now() / 1000)
  const payload: Record<string, unknown> = {
    iss: ISSUER, sub: grant.subject, aud: ISSUER, client_id: grant.clientId, gid: grant.grantId, scope: 'openid profile email',
    iat: now, exp: now + 600, jti: crypto.randomUUID(), ...claims,
  }
  for(const name of drop) {
    delete payload[name]
  }
  return new jose.SignJWT(payload).setProtectedHeader({alg: 'ES256', kid: signing.kid, typ: 'at+jwt', ...header} as jose.JWTHeaderParameters).sign(key ?? signing.privateKey)
}

describe('the token is read from the Authorization header only (rfc 6750 §2)', () => {
  test('no token at all: 401 with a bare challenge, as rfc 6750 §3.1 asks', async () => {
    for(const method of ['GET', 'POST'] as const) {
      const result = await userinfo(null, {method})
      assert.equal(result.status, 401)
      assert.equal(result.body.error, 'invalid_token')
      assert.equal(result.headers.get('www-authenticate'), 'Bearer realm="ckauth"')
      assert.equal(result.headers.get('cache-control'), 'no-store')
    }
  })

  test('another scheme or a malformed bearer value is invalid_request', async () => {
    const grant = await signedInApp()
    for(const authorization of [`Basic ${grant.accessToken}`, 'Bearer', 'Bearer ', `Bearer ${grant.accessToken} extra`, `Bearer"${grant.accessToken}"`, `Bearer ${grant.accessToken}é`]) {
      // fetch itself refuses a header value it can't send; those can't reach the api anyway
      const result = await userinfo(null, {authorization}).catch(() => null)
      if(result) {
        assertRefused(result, 400, 'invalid_request')
      }
    }
  })

  test('the scheme is case-insensitive (rfc 9110 §11.1)', async () => {
    const grant = await signedInApp()
    assert.equal((await userinfo(null, {authorization: `bearer ${grant.accessToken}`})).status, 200)
    assert.equal((await userinfo(null, {authorization: `BEARER  ${grant.accessToken}`})).status, 200)
  })

  test('a token in the query string is refused, even beside a good header: urls end up in logs', async () => {
    const grant = await signedInApp()
    assertRefused(await userinfo(grant.accessToken, {query: `?access_token=${grant.accessToken}`}), 400, 'invalid_request')
    assertRefused(await userinfo(null, {query: `?access_token=${grant.accessToken}`}), 400, 'invalid_request')
  })
})

describe('only an access token ckauth signed for itself passes (rule 14)', () => {
  test('the id token is refused: its typ is JWT and its audience is the app', async () => {
    const grant = await signedInApp()
    assertRefused(await userinfo(grant.idToken), 401, 'invalid_token')
    // and each difference alone is enough
    assertRefused(await userinfo(await forge(grant, {header: {typ: 'JWT'}})), 401, 'invalid_token')
    assertRefused(await userinfo(await forge(grant, {claims: {aud: grant.clientId}})), 401, 'invalid_token')
  })

  test('a wrong issuer, a missing typ, or an audience list without ckauth is refused', async () => {
    const grant = await signedInApp()
    for(const forgery of [
      {claims: {iss: 'https://evil.example'}},
      {claims: {iss: `${ISSUER}/`}},
      {header: {typ: undefined}},
      {header: {typ: 'application/at+jwt+x'}},
      {claims: {aud: ['https://api.example']}},
    ] satisfies Forgery[]) {
      assertRefused(await userinfo(await forge(grant, forgery)), 401, 'invalid_token')
    }
  })

  test('expired, from the future, or older than an access token can live is refused', async () => {
    const grant = await signedInApp()
    const now = Math.floor(Date.now() / 1000)
    // the control: signed 9 minutes ago, still within an access token's life
    assert.equal((await userinfo(await forge(grant, {claims: {iat: now - 540, exp: now + 60}}))).status, 200)
    for(const claims of [
      {exp: now - 1},
      {iat: now + 120},
      {nbf: now + 120},
      // a valid exp, but signed 11 minutes ago: no access token lives that long (maxTokenAge)
      {iat: now - 660, exp: now + 600},
    ]) {
      assertRefused(await userinfo(await forge(grant, {claims})), 401, 'invalid_token')
    }
  })

  test('a required claim missing or malformed is refused', async () => {
    const grant = await signedInApp()
    for(const name of ['sub', 'client_id', 'gid', 'scope', 'iat', 'exp', 'jti']) {
      assertRefused(await userinfo(await forge(grant, {drop: [name]})), 401, `invalid_token`)
    }
    for(const claims of [
      {client_id: 'not-a-uuid'},
      {client_id: grant.clientId.toUpperCase()},
      {client_id: 42},
      // a list holding the right value reads like it once it's made text
      {client_id: [grant.clientId]},
      {gid: [grant.grantId]},
      {gid: 'not-a-uuid'},
      {gid: grant.grantId.toUpperCase()},
      {gid: 42},
      {sub: 42},
      {scope: ['openid']},
      {scope: 'profile email'},
      {scope: 'openid admin'},
      {scope: 'openid  email'},
    ]) {
      assertRefused(await userinfo(await forge(grant, {claims})), 401, 'invalid_token')
    }
  })

  test('another key, even with our kid, an unknown kid, or no kid is refused', async () => {
    const grant = await signedInApp()
    const other = await jose.generateKeyPair('ES256')
    assertRefused(await userinfo(await forge(grant, {key: other.privateKey})), 401, 'invalid_token')
    assertRefused(await userinfo(await forge(grant, {header: {kid: 'another-kid'}})), 401, 'invalid_token')
    assertRefused(await userinfo(await forge(grant, {header: {kid: undefined}})), 401, 'invalid_token')
  })

  test('a key the token points at (jwk, jku) is never used', async () => {
    const grant = await signedInApp()
    const attacker = await jose.generateKeyPair('ES256', {extractable: true})
    const jwk = await jose.exportJWK(attacker.publicKey)
    assertRefused(await userinfo(await forge(grant, {key: attacker.privateKey, header: {jwk}})), 401, 'invalid_token')
    assertRefused(await userinfo(await forge(grant, {key: attacker.privateKey, header: {jku: 'https://evil.example/jwks.json'}})), 401, 'invalid_token')
  })

  test('algorithm confusion: HS256 signed with the public key as the secret, and alg none, are refused', async () => {
    const grant = await signedInApp()
    const signing = (await getSigningKeys()).ES256
    const now = Math.floor(Date.now() / 1000)
    const claims = {iss: ISSUER, sub: grant.subject, aud: ISSUER, client_id: grant.clientId, gid: grant.grantId, scope: 'openid', iat: now, exp: now + 600, jti: crypto.randomUUID()}
    // the public key in every form a confused verifier might use as an hmac secret
    const publicPem = createPublicKey(process.env.OIDC_SIGNING_KEY!.replace(/\\n/g, '\n')).export({type: 'spki', format: 'pem'}) as string
    for(const secret of [JSON.stringify((await getPublishedJwks()).find(({alg}) => alg === 'ES256')), publicPem]) {
      const hs = await new jose.SignJWT(claims).setProtectedHeader({alg: 'HS256', kid: signing.kid, typ: 'at+jwt'}).sign(new TextEncoder().encode(secret))
      assertRefused(await userinfo(hs), 401, 'invalid_token')
    }
    const unsecured = new jose.UnsecuredJWT(claims).encode()
    assertRefused(await userinfo(unsecured), 401, 'invalid_token')
  })

  test('a changed payload breaks the signature; a garbage token is refused the same way', async () => {
    const grant = await signedInApp()
    const [header, , signature] = grant.accessToken.split('.')
    const payload = Buffer.from(JSON.stringify({...jose.decodeJwt(grant.accessToken), scope: 'openid profile email offline_access'})).toString('base64url')
    assertRefused(await userinfo(`${header}.${payload}.${signature}`), 401, 'invalid_token')
    for(const token of ['abc', 'a.b.c', `${header}.${payload}`, `${grant.accessToken}x`]) {
      assertRefused(await userinfo(token), 401, 'invalid_token')
    }
  })
})

describe('the answer (oidc core 5.3)', () => {
  test('GET and POST return the pairwise sub and the profile its scopes cover, never cached', async () => {
    const grant = await signedInApp()
    for(const method of ['GET', 'POST'] as const) {
      const result = await userinfo(grant.accessToken, {method})
      assert.equal(result.status, 200, JSON.stringify(result.body))
      assert.deepEqual(result.body, {sub: grant.subject, name: 'Asha', email: grant.user.email, email_verified: true})
      assert.equal(result.headers.get('cache-control'), 'no-store')
      assert.equal(result.headers.get('pragma'), 'no-cache')
      assert.match(result.headers.get('content-type') ?? '', /^application\/json/)
    }
    // oidc core 5.3.2: the same sub as the id token, which is never the internal user id
    assert.equal(jose.decodeJwt(grant.idToken).sub, grant.subject)
    assert.notEqual(grant.subject, grant.user.id)
  })

  test('claims follow the token\'s scopes, not the consent\'s (rule 20)', async () => {
    const app = await registerApp()
    const user = await createUser({firstName: 'Asha'})
    const cases: [string, Record<string, unknown>][] = [
      ['openid', {}],
      ['openid profile', {name: 'Asha'}],
      ['openid email', {email: user.email, email_verified: true}],
    ]
    for(const [scope, claims] of cases) {
      const grant = await signedInApp({clientId: app, user, scope})
      assert.deepEqual((await userinfo(grant.accessToken)).body, {sub: grant.subject, ...claims}, scope)
    }
  })

  test('the profile is read on every call, so a change shows at once', async () => {
    const grant = await signedInApp()
    await db.update(usersTable).set({firstName: 'Asha', lastName: 'Rao', email: 'asha.rao@ckauth.test'}).where(eq(usersTable.id, grant.user.id))
    const result = await userinfo(grant.accessToken)
    assert.equal(result.body.name, 'Asha Rao')
    assert.equal(result.body.email, 'asha.rao@ckauth.test')
  })
})

describe('the grant behind the token must still stand (rule 19)', () => {
  test('a withdrawn consent stops the token at once, and giving it again doesn\'t revive the old one', async () => {
    const grant = await signedInApp()
    const consent = and(eq(oauthConsentsTable.userId, grant.user.id), eq(oauthConsentsTable.clientId, grant.clientId))
    await db.delete(oauthConsentsTable).where(consent)
    assertRefused(await userinfo(grant.accessToken), 401, 'invalid_token')

    // the person allows the app again straight away, in the same second: a new grant, so the old token stays dead.
    // no pause on purpose: comparing by time would let the old token back in here
    const again = await signedInApp({clientId: grant.clientId, user: grant.user})
    assert.notEqual(again.grantId, grant.grantId)
    assertRefused(await userinfo(grant.accessToken), 401, 'invalid_token')
    assert.equal((await userinfo(again.accessToken)).status, 200)
  })

  test('the grant id is the consent\'s own; a made-up one, or another app\'s, finds nothing', async () => {
    const grant = await signedInApp({scope: 'openid email'})
    const [consent] = await db.select({grantId: oauthConsentsTable.grantId}).from(oauthConsentsTable)
      .where(and(eq(oauthConsentsTable.userId, grant.user.id), eq(oauthConsentsTable.clientId, grant.clientId)))
    assert.equal(grant.grantId, consent?.grantId)
    assertRefused(await userinfo(await forge(grant, {claims: {gid: crypto.randomUUID()}})), 401, 'invalid_token')
    // another app's grant for the same person doesn't fit this app either
    const blog = await signedInApp({
      clientId: await registerApp({name: 'Blog', redirectUris: ['https://blog.example/cb'], sector: 'blog.example'}),
      user: grant.user, redirectUri: 'https://blog.example/cb',
    })
    assertRefused(await userinfo(await forge(grant, {claims: {gid: blog.grantId}})), 401, 'invalid_token')
  })

  test('the database clock running ahead of the api\'s doesn\'t refuse a fresh token', async () => {
    const grant = await signedInApp()
    // as if postgres's clock were an hour ahead when the consent was saved: nothing compares times any more
    await db.update(oauthConsentsTable).set({createdAt: sql`now() + interval '1 hour'`}).where(eq(oauthConsentsTable.clientId, grant.clientId))
    assert.equal((await userinfo(grant.accessToken)).status, 200)
  })

  test('a consent narrowed below the token\'s scopes stops it; a wider one doesn\'t', async () => {
    const grant = await signedInApp({scope: 'openid email'})
    const consent = and(eq(oauthConsentsTable.userId, grant.user.id), eq(oauthConsentsTable.clientId, grant.clientId))
    await db.update(oauthConsentsTable).set({scopes: ['openid', 'email', 'profile']}).where(consent)
    assert.equal((await userinfo(grant.accessToken)).status, 200)
    await db.update(oauthConsentsTable).set({scopes: ['openid', 'profile']}).where(consent)
    assertRefused(await userinfo(grant.accessToken), 401, 'invalid_token')
  })

  test('a disabled app, or one no longer allowed the token\'s scopes, is refused at once', async () => {
    const grant = await signedInApp()
    await db.update(oauthClientsTable).set({allowedScopes: ['openid', 'profile']}).where(eq(oauthClientsTable.id, grant.clientId))
    assertRefused(await userinfo(grant.accessToken), 401, 'invalid_token')
    await db.update(oauthClientsTable).set({allowedScopes: [...ALL_SCOPES], status: 'disabled'}).where(eq(oauthClientsTable.id, grant.clientId))
    assertRefused(await userinfo(grant.accessToken), 401, 'invalid_token')
    await db.update(oauthClientsTable).set({status: 'active'}).where(eq(oauthClientsTable.id, grant.clientId))
    assert.equal((await userinfo(grant.accessToken)).status, 200)
  })

  test('an unverified or deleted account is refused (rule 21)', async () => {
    const grant = await signedInApp()
    await db.update(usersTable).set({emailVerified: false}).where(eq(usersTable.id, grant.user.id))
    assertRefused(await userinfo(grant.accessToken), 401, 'invalid_token')
    await db.update(usersTable).set({emailVerified: true}).where(eq(usersTable.id, grant.user.id))
    assert.equal((await userinfo(grant.accessToken)).status, 200)
    await db.delete(usersTable).where(eq(usersTable.id, grant.user.id))
    assertRefused(await userinfo(grant.accessToken), 401, 'invalid_token')
  })

  test('a sub from another app\'s sector, or an unknown app, finds no one', async () => {
    const shop = await signedInApp()
    // the same person has also allowed an app on another host, so only the sector join can tell the two subs apart
    const blog = await signedInApp({
      clientId: await registerApp({name: 'Blog', redirectUris: ['https://blog.example/cb'], sector: 'blog.example'}),
      user: shop.user, redirectUri: 'https://blog.example/cb',
    })
    assert.notEqual(shop.subject, blog.subject)
    assertRefused(await userinfo(await forge(blog, {claims: {sub: shop.subject}})), 401, 'invalid_token')
    assertRefused(await userinfo(await forge(shop, {claims: {client_id: crypto.randomUUID()}})), 401, 'invalid_token')
    assertRefused(await userinfo(await forge(shop, {claims: {sub: 'k7q2v9'}})), 401, 'invalid_token')
  })
})

describe('rate limits and faults', () => {
  test('per app and address every verified call counts; forged tokens naming the app don\'t; other apps keep theirs (rule 23)', async () => {
    const grant = await signedInApp()
    const other = await registerApp({name: 'Other', redirectUris: ['https://other.example/cb'], sector: 'other.example'})
    const stranger = await jose.generateKeyPair('ES256')
    for(let index = 0; index < 50; index++) {
      assertRefused(await userinfo(await forge(grant, {key: stranger.privateKey})), 401, 'invalid_token')
    }
    for(let index = 0; index < 1200; index++) {
      const result = await userinfo(grant.accessToken)
      assert.equal(result.status, 200, `call ${index}: ${JSON.stringify(result.body)}`)
    }
    const limited = await userinfo(grant.accessToken)
    assert.equal(limited.status, 429)
    assert.equal(limited.body.error, 'temporarily_unavailable')
    assert.equal(limited.headers.get('cache-control'), 'no-store')
    // the same app at another address, i.e. another person's browser, is not limited
    assert.equal((await userinfo(grant.accessToken, {ip: '10.252.0.1'})).status, 200)
    // a validly signed token naming another app has its own allowance: refused for having no grant, not limited
    assertRefused(await userinfo(await forge(grant, {claims: {client_id: other}})), 401, 'invalid_token')
  })

  test('without a signing key: 503', async () => {
    const grant = await signedInApp()
    const key = process.env.OIDC_SIGNING_KEY
    process.env.OIDC_SIGNING_KEY = ''
    resetSigningKeyForTests()
    try {
      const result = await userinfo(grant.accessToken)
      assert.equal(result.status, 503)
      assert.equal(result.body.error, 'temporarily_unavailable')
    } finally {
      process.env.OIDC_SIGNING_KEY = key
      resetSigningKeyForTests()
    }
    assert.equal((await userinfo(grant.accessToken)).status, 200)
  })

  test('a fault is a json 500 server_error, logged', () => {
    for(const fault of [new Error('boom'), 'not an Error']) {
      const sent: {status?: number, body?: any, headers: Record<string, string>, err?: Error} = {headers: {}}
      const res = {
        set(name: string, value: string) { sent.headers[name] = value },
        status(code: number) { sent.status = code; return this },
        json(body: unknown) { sent.body = body },
        set err(error: Error) { sent.err = error },
      }
      handleBearerFailure(fault, {} as any, res as any, () => {})
      assert.equal(sent.status, 500)
      assert.equal(sent.body.error, 'server_error')
      assert.equal(sent.headers['Cache-Control'], 'no-store')
      assert.equal(sent.headers['WWW-Authenticate'], undefined)
      assert.ok(sent.err)
    }
  })
})
