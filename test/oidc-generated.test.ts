import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { before, describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import * as fc from 'fast-check'

import { db } from '../src/db/index.js'
import { oauthClientsTable, oauthCodesTable, oauthConsentsTable } from '../src/db/schema.js'
import { addressIssues } from '../src/app/oauth/app-addresses.js'
import { readIdTokenHint } from '../src/app/oauth/id-token-hint.js'
import { isRegisteredRedirectUri } from '../src/app/oauth/redirect-uri.js'
import { Client, resetDatabase, sha256, startApp } from './helpers.js'
import { ALL_SCOPES, insertApp, oidcApp, tokensFrom, type App } from './oidc-app.js'
import { countFrom, seed } from './random.js'

// thousands of generated values for everything a stranger can write (docs/specs/07-proof.md, P8): no crash, no 500, and no
// wrong accept. each property says for itself when a value may pass, without calling the code it checks. fast-check shrinks a
// failure to the smallest value that still fails, and prints it. FUZZ_CASES=10000 is the proof; replay with FUZZ_SEED=<n>.
// the shape of a whole /authorize request is in oauth-authorize-fuzz.test.ts, addresses typed by an admin in app-addresses.test.ts
const baseUrl = await startApp()
const CASES = countFrom('FUZZ_CASES', 200)
const {token, connect, person} = oidcApp(baseUrl)

const holds = <T>(property: Parameters<typeof fc.assert<T>>[0]) => fc.assert(property, {numRuns: CASES, seed})
// any text, every kind of character, short or far too long
const anyText = fc.oneof(fc.string({unit: 'binary', maxLength: 60}), fc.string({unit: 'binary-ascii', maxLength: 60}), fc.string({unit: 'grapheme-ascii', minLength: 500, maxLength: 530}))
const oddPieces = fc.constantFrom('', 'a', 'A', '0', '.', '-', '_', '~', '+', '/', '=', ':', '%', '%00', '%41', ' ', '\t', '\0', '?', '#', '@', '\\', '..', 'é', '\u202e', '‐')
// the right value with one thing wrong: a piece put in, taken out, swapped, or the case changed
const near = (right: string) => fc.tuple(fc.nat(right.length), oddPieces, fc.nat(3)).map(([at, piece, how]) => [
  right.slice(0, at) + piece + right.slice(at), right.slice(0, at) + right.slice(at + 1), right.slice(0, at) + piece + right.slice(at + 1),
  right.slice(0, at) + right.slice(at).toUpperCase(),
][how]!)
// mostly nearly right, since a wholly random value is refused at the first check; and sometimes exactly right, so "refuses
// everything" can't pass either
const around = (right: string) => fc.oneof({weight: 1, arbitrary: fc.constant(right)}, {weight: 6, arbitrary: near(right)}, {weight: 2, arbitrary: anyText})

let shop: App
let browserApp: App
let visitor: Awaited<ReturnType<typeof person>>
const ORIGIN = 'https://notes.example'

before(async () => {
  await resetDatabase()
  shop = await insertApp('Shop')
  browserApp = await insertApp('Notes', {type: 'public', redirectUris: [`${ORIGIN}/callback`], allowedOrigins: [ORIGIN]})
  visitor = await person()
  // already allowed, so /authorize answers with a code at once
  await db.insert(oauthConsentsTable).values([shop, browserApp].map(({id}) => ({userId: visitor.user.id, clientId: id, scopes: [...ALL_SCOPES]})))
})

// each case from its own address, so the limits never answer in place of the check
let visits = 0
const nextAddress = () => { visits += 1; return `10.${220 + (visits >> 16)}.${(visits >> 8) & 255}.${visits & 255}` }

describe(`${CASES} generated values each (FUZZ_SEED=${seed})`, () => {
  test('addresses: only the registered text itself, or a registered 127.0.0.1 address on another port', async () => {
    const registered = ['https://shop.example/callback', 'https://shop.example/cb?tenant=a%20b', 'http://127.0.0.1:3000/cb', 'http://127.0.0.1/cb', 'com.example.app:/cb']
    const sameButPort = /^(http:\/\/127\.0\.0\.1)(?::([1-9][0-9]{0,4}))?(\/[^#]*)?$/
    const parts = (uri: string) => {
      const [, host, port, rest] = sameButPort.exec(uri) ?? []
      return host === undefined || Number(port ?? 80) > 65535 ? null : `${host}${rest ?? ''}`
    }
    const asBrowsersWriteIt = fc.constantFrom('HTTPS://shop.example/callback', 'https://shop.example:443/callback', 'https://shop.example/x/../callback', 'https://shop.example/%63allback', 'https://shop.example./callback',
      'https://user@shop.example/callback', 'https://shop.example/callback/', 'https://shop.example/callback?', 'https://shop.example/callback#', 'http://127.1/cb', 'http://localhost:3000/cb', 'http://[::1]:3000/cb', 'https://127.0.0.1/cb', 'http://127.0.0.1:03000/cb', 'http://127.0.0.1:65536/cb')
    let accepted = 0
    await holds(fc.property(fc.oneof(...registered.map(around), asBrowsersWriteIt, fc.nat(70_000).map((port) => `http://127.0.0.1:${port}/cb`)), (uri) => {
      const expected = registered.includes(uri) || (parts(uri) !== null && registered.some((one) => parts(one) === parts(uri)))
      assert.equal(isRegisteredRedirectUri(registered, uri), expected)
      accepted += Number(expected)
      // and whatever an admin may register is text that no parser would change (rule 7)
      if(addressIssues({type: 'public', redirectUris: [uri], postLogoutRedirectUris: []}, 'ckauth.test').length === 0) {
        assert.equal(new URL(uri).href, uri)
        assert.ok(!/[\s#\\\0-\x1f\x7f-\uffff]/.test(uri))
      }
    }))
    assert.ok(accepted > CASES / 50, `only ${accepted} accepted`)
  })

  test('pkce: a code is redeemed by its own verifier and nothing else', async () => {
    let accepted = 0
    const grantId = sql`(select grant_id from oauth_consents where client_id = ${browserApp.id} and user_id = ${visitor.user.id})`
    // rfc 7636 appendix b's own example, and the longest one allowed
    const verifiers = ['dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'a'.repeat(128)]
    const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')
    await holds(fc.asyncProperty(fc.constantFrom(...verifiers).chain((right) => fc.tuple(fc.constant(right), fc.oneof(around(right), fc.constant(right), fc.constant(challengeOf(right))))), async ([right, sent]) => {
      const code = randomBytes(32).toString('hex')
      // the code as /authorize stores it; without offline access, so no refresh tokens pile up
      await db.insert(oauthCodesTable).values({codeHash: sha256(code), clientId: browserApp.id, userId: visitor.user.id, grantId, redirectUri: browserApp.redirectUri, codeChallenge: challengeOf(right), scopes: ['openid'], authTime: new Date(), expiresAt: sql`now() + interval '60 seconds'`})
      const result = await token(browserApp, {grant_type: 'authorization_code', code, redirect_uri: browserApp.redirectUri, code_verifier: sent})
      if(sent === right) {
        assert.equal(result.status, 200, JSON.stringify(result.body))
        accepted += 1
        return
      }
      assert.equal(result.status, 400, JSON.stringify(result.body))
      assert.ok(['invalid_grant', 'invalid_request'].includes(result.body.error))
      assert.equal(result.body.access_token, undefined)
    }))
    assert.ok(accepted > CASES / 50, `only ${accepted} accepted`)
  })

  test('the Basic header: only the app\'s own id and secret, in any spelling the standard allows', async () => {
    const right = `${shop.id}:${shop.secret}`
    const base64 = (text: string) => Buffer.from(text).toString('base64')
    const percent = (text: string) => [...Buffer.from(text)].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('')
    const credentials = fc.oneof(around(right), fc.constantFrom(`${percent(shop.id)}:${percent(shop.secret!)}`, `${shop.secret}:${shop.id}`, `${shop.id}:`, `:${shop.secret}`, `${shop.id}:${sha256(shop.secret!)}`, `${browserApp.id}:${shop.secret}`, `${browserApp.id}:`))
    const headers = fc.oneof({weight: 8, arbitrary: credentials.map((text) => `Basic ${base64(text)}`)}, {weight: 1, arbitrary: near(`Basic ${base64(right)}`)}, {weight: 1, arbitrary: anyText},
      {weight: 1, arbitrary: fc.constantFrom(`basic ${base64(right)}`, `BASIC   ${base64(right)}`, `Bearer ${base64(right)}`, `Basic ${right}`, 'Basic', 'Basic ====')})
      .filter((value) => /^[\x20-\x7e\x80-\xff]*$/.test(value))
    // what the header really says, worked out here on its own (rfc 6749 §2.3.1): form-decoded, split at the first colon
    const says = (header: string) => {
      const [, encoded] = /^basic +([A-Za-z0-9+/]+={0,2}) *$/i.exec(header) ?? []
      const [, id, secret] = /^([^:]*):([\s\S]*)$/.exec(Buffer.from(encoded ?? '', 'base64').toString()) ?? []
      try {
        return id === undefined ? null : [id, secret!].map((text) => new URLSearchParams(`x=${text.replaceAll('&', '%26').replace(/%(?![0-9a-f]{2})/gi, () => { throw new Error('malformed') })}`).get('x')!)
      } catch {
        return null
      }
    }
    let accepted = 0
    await holds(fc.asyncProperty(headers, async (header) => {
      // no grant_type: an app that proved itself hears about that (400), any other hears that it didn't (401)
      const response = await fetch(`${baseUrl}/oauth/token`, {method: 'POST', body: 'x=1', headers: {'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': nextAddress(), authorization: header}})
      const {error} = await response.json() as {error: string}
      const [id, secret] = says(header.trim()) ?? []
      const proved = id === shop.id && secret === shop.secret
      assert.deepEqual([response.status, error], proved ? [400, 'invalid_request'] : [401, 'invalid_client'])
      accepted += Number(proved)
    }))
    assert.ok(accepted > CASES / 50, `only ${accepted} accepted`)
  })

  test('scopes: a refresh gives what was asked, never more than was allowed', async () => {
    const reader = await insertApp('Reader', {type: 'public', allowedScopes: ['openid', 'email', 'offline_access']})
    let {refreshToken} = await connect(visitor.browser, reader, {scope: 'openid email offline_access'})
    const names = fc.constantFrom('openid', 'openid', 'email', 'offline_access', 'profile', 'admin', '', 'OPENID', 'openid\t', '*')
    const asked = fc.oneof({weight: 4, arbitrary: fc.array(names, {maxLength: 5}).map((list) => list.join(' '))}, {weight: 1, arbitrary: anyText})
    const held = ['openid', 'email', 'offline_access']
    let accepted = 0
    await holds(fc.asyncProperty(asked, async (scope) => {
      const result = await token(reader, {grant_type: 'refresh_token', refresh_token: refreshToken, scope})
      const list = scope === '' ? held : scope.split(' ')
      const allowed = list.includes('openid') && list.every((name) => held.includes(name))
      if(!allowed) {
        assert.deepEqual([result.status, result.body.error], [400, 'invalid_scope'])
        return
      }
      // a refusal left the token usable: this very one still works
      assert.equal(result.status, 200, JSON.stringify(result.body))
      assert.deepEqual(result.body.scope.split(' '), held.filter((name) => list.includes(name)))
      refreshToken = tokensFrom(result).refreshToken
      accepted += 1
    }))
    assert.ok(accepted > CASES / 50, `only ${accepted} accepted`)
  })

  test('state and nonce: back exactly as sent, or not at all', async () => {
    const [notes] = await db.update(oauthClientsTable).set({allowedScopes: ['openid']}).where(eq(oauthClientsTable.id, (await insertApp('Diary')).id)).returning()
    await db.insert(oauthConsentsTable).values({userId: visitor.user.id, clientId: notes!.id, scopes: ['openid']})
    const cookie = visitor.browser.cookie('refresh_token')!
    const printable = (value: string) => /^[\x20-\x7e]{1,512}$/.test(value)
    const value = fc.oneof(fc.string({unit: 'grapheme-ascii', minLength: 1, maxLength: 80}), fc.constantFrom('a&error=x', '%26code=evil', 'a=b#c', ' ', '', 'x'.repeat(512), 'x'.repeat(513)), anyText)
    let accepted = 0
    await holds(fc.asyncProperty(value, value, async (state, nonce) => {
      const browser = new Client(baseUrl, nextAddress())
      browser.setCookie('refresh_token', cookie)
      const query = new URLSearchParams({response_type: 'code', client_id: notes!.id, redirect_uri: notes!.redirectUris[0]!, scope: 'openid', state, nonce, code_challenge: createHash('sha256').update('x').digest('base64url'), code_challenge_method: 'S256'})
      const {status, location} = await browser.navigate(`/oauth/authorize?${query}`)
      assert.equal(status, 302)
      const answer = location!.searchParams
      assert.equal(`${location!.origin}${location!.pathname}`, notes!.redirectUris[0])
      assert.deepEqual(answer.getAll('state'), printable(state) ? [state] : [])
      const fine = [state, nonce].every((one) => one === '' || printable(one))
      assert.equal(answer.has('code'), fine)
      assert.equal(answer.get('error'), fine ? null : 'invalid_request')
      if(fine) {
        const [stored] = await db.delete(oauthCodesTable).where(eq(oauthCodesTable.codeHash, sha256(answer.get('code')!))).returning({nonce: oauthCodesTable.nonce})
        assert.equal(stored!.nonce, nonce === '' ? null : nonce)
        accepted += 1
      }
    }))
    assert.ok(accepted > CASES / 50, `only ${accepted} accepted`)
  })

  test('hints: only an ID token ckauth signed names anyone, and nothing a hint says redirects away', async () => {
    const answer = await token(shop, await (async () => {
      const {location, redeem} = await oidcApp(baseUrl).authorize(visitor.browser, shop, {scope: 'openid'})
      return redeem(location.searchParams.get('code')!)
    })())
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    const {id_token: genuine, access_token: other} = answer.body as Record<string, string>
    const [header, payload, signature] = genuine!.split('.') as [string, string, string]
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    const forged = fc.oneof(
      fc.dictionary(fc.constantFrom('sub', 'aud', 'iss', 'exp', 'iat', '__proto__'), fc.jsonValue({maxDepth: 1})).map((changes) => `${header}.${encode({...claims, ...changes})}.${signature}`),
      fc.constantFrom('none', 'HS256', 'ES384', 'es256', '').map((alg) => `${encode({alg, typ: 'JWT'})}.${payload}.${alg === 'none' ? '' : signature}`),
      fc.constantFrom(other!, `${header}.${payload}.`, `${header}.${payload}`, `${genuine}.x`, 'x'.repeat(5000)),
    )
    let accepted = 0
    await holds(fc.asyncProperty(fc.oneof(around(genuine!), fc.constant(genuine!), forged), async (hint) => {
      const found = await readIdTokenHint(hint)
      // the last character of a signature has bits nobody reads, so a few spellings of the same token are the same token
      const sameToken = hint.startsWith(`${header}.${payload}.`) && Buffer.from(hint.split('.')[2]!, 'base64url').equals(Buffer.from(signature, 'base64url')) && hint.split('.').length === 3
      assert.ok(found === null || sameToken, 'a changed hint was believed')
      assert.ok(found !== null || hint !== genuine, 'the real hint was refused')
      if(found !== null) {
        assert.deepEqual(found, {clientId: claims.aud, subject: claims.sub})
        accepted += 1
      }
      const {status, location} = await new Client(baseUrl, nextAddress()).navigate(`/oauth/logout?${new URLSearchParams({id_token_hint: hint, post_logout_redirect_uri: 'https://evil.example/'})}`)
      assert.equal(status, 302)
      assert.equal(location!.href, 'http://ckauth.test/authorize/logout')
    }))
    assert.ok(accepted > CASES / 50, `only ${accepted} accepted`)
  })

  test('origins: only the registered one may read an answer', async () => {
    // the right one on its own as well: inside around() alone it came up so rarely that a run could fail by chance
    const origins = fc.oneof(around(ORIGIN), fc.constant(ORIGIN), fc.webUrl(), fc.constantFrom('null', '*', 'http://notes.example', 'https://notes.example.', 'https://notes.example:443', 'https://NOTES.example', 'https://notes.example.evil.test', 'https://evil.test?https://notes.example', 'https://shop.example'))
      // what http lets a header hold; it also trims the ends, so what arrives is the trimmed text
      .filter((value) => /^[\x21-\x7e\x80-\xff](?:[\x20-\x7e\x80-\xff]*[\x21-\x7e\x80-\xff])?$/.test(value))
    let accepted = 0
    await holds(fc.asyncProperty(origins, fc.constantFrom('OPTIONS', 'POST'), fc.constantFrom('token', 'revoke', 'userinfo'), async (origin, method, route) => {
      const response = await fetch(`${baseUrl}/oauth/${route}`, {method, headers: {origin, 'x-forwarded-for': nextAddress(), 'content-type': 'application/x-www-form-urlencoded'}, ...(method === 'POST' && {body: 'x=1'})})
      await response.arrayBuffer()
      assert.ok(response.status < 500)
      assert.equal(response.headers.get('access-control-allow-origin'), origin === ORIGIN ? ORIGIN : null)
      assert.equal(response.headers.get('access-control-allow-credentials'), null)
      assert.match(response.headers.get('vary') ?? '', /\bOrigin\b/)
      accepted += Number(origin === ORIGIN)
    }))
    assert.ok(accepted > CASES / 50, `only ${accepted} accepted`)
  })
})
