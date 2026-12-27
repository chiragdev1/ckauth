import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { beforeEach, describe, test } from 'node:test'

import { db } from '../src/db/index.js'
import { oauthClientsTable, oauthCodesTable, oauthConsentsTable } from '../src/db/schema.js'
import { parseAuthorizeParams, promptValues } from '../src/app/oauth/authorize-params.js'
import { isRegisteredRedirectUri } from '../src/app/oauth/redirect-uri.js'
import { oidcScopes } from '../src/app/oidc/constants.js'
import { Client, createUser, resetDatabase, sha256, signIn, startApp } from './helpers.js'

// property tests for /oauth/authorize: many random inputs, each checked against rules that must hold for every one of
// them. seeded, so a failure names the seed and replays exactly (FUZZ_SEED=… pnpm test:only oauth-authorize-fuzz)
const baseUrl = await startApp()

const seed = Number(process.env.FUZZ_SEED ?? Date.now() % 2 ** 31)

// mulberry32: a tiny, fast, seedable generator (Math.random can't be seeded)
function generator(start: number) {
  let state = start >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const int = (max: number) => Math.floor(next() * max)
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!
  // the characters that break parsers: controls, delimiters, percent signs, non-ascii, bidi overrides, surrogates
  const alphabet = ['a', 'Z', '0', ' ', '  ', '+', '%', '%2', '%zz', '&', '=', '?', '#', '/', '.', '..', ':', '@', '"', '\\', '\'', '<', '>',
    '\u0000', '\n', '\r', '\t', '\u007f', 'é', '中', '😀', '‮', '​', '\ud800', '[', ']', '-', '_', '~']
  const garbage = (maxLength = 20) => Array.from({length: int(maxLength) + 1}, () => pick(alphabet)).join('')
  return {next, int, pick, garbage}
}

const CHALLENGE = createHash('sha256').update('fuzz-verifier').digest('base64url')
const ALLOWED = ['openid', 'profile', 'email'] as const
const descriptionChars = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/
// the oauth_requests.prompt check: if the parser ever let another shape through, saving the request would be a 500
const promptColumn = /^(none|(login|consent|select_account)( (login|consent|select_account))*)$/
const errorCodes = ['invalid_request', 'unsupported_response_type', 'invalid_scope', 'request_not_supported', 'request_uri_not_supported', 'registration_not_supported']

// a valid query, then a few random changes: a parameter dropped, repeated, replaced by garbage or by a near-miss value
function randomQuery(random: ReturnType<typeof generator>) {
  const query: Record<string, string | string[]> = {
    response_type: 'code', scope: 'openid email', state: 'xyz', nonce: 'abc', code_challenge: CHALLENGE, code_challenge_method: 'S256',
  }
  // the paths that matter most start valid: half the requests name a prompt before any change is made
  if(random.int(2) === 0) {
    query.prompt = random.pick(['none', 'login', 'consent', 'select_account'])
  }
  const names = ['response_type', 'response_mode', 'scope', 'state', 'nonce', 'code_challenge', 'code_challenge_method', 'prompt', 'max_age',
    'request', 'request_uri', 'registration', 'ui_locales', 'claims', random.garbage(6)]
  const nearMiss: Record<string, string[]> = {
    response_type: ['code', 'token', 'code id_token', 'CODE', 'code ', ''],
    response_mode: ['query', 'fragment', 'form_post', ''],
    scope: ['openid', 'openid profile email', 'email openid', 'openid offline_access', 'openid  email', ' openid', 'openid admin', ''],
    code_challenge: [CHALLENGE, CHALLENGE.slice(1), `${CHALLENGE}A`, CHALLENGE.replace(/./, '+'), ''],
    code_challenge_method: ['S256', 'plain', 's256', ''],
    prompt: [...promptValues, 'none login', 'login consent', 'consent consent', 'login  consent', 'bogus', ''],
    max_age: ['0', '1', '300', '999999999', '1000000000', '-1', '1.5', '01', '1e3', ''],
    state: ['s'.repeat(512), 's'.repeat(513), ''],
    nonce: ['n'.repeat(512), 'n'.repeat(513), ''],
  }
  for(let changes = random.int(4); changes >= 0; changes--) {
    const name = random.pick(names)
    const choice = random.int(4)
    if(choice === 0) {
      delete query[name]
    } else if(choice === 1) {
      query[name] = [String(query[name] ?? 'x'), random.garbage()]
    } else if(choice === 2 && nearMiss[name]) {
      query[name] = random.pick(nearMiss[name])
    } else {
      query[name] = random.garbage()
    }
  }
  return query
}

describe(`parseAuthorizeParams, 20,000 random queries (FUZZ_SEED=${seed})`, () => {
  test('never throws, and every answer keeps its promises', () => {
    const random = generator(seed)
    for(let run = 0; run < 20_000; run++) {
      const query = randomQuery(random)
      const context = `run ${run}: ${JSON.stringify(query)}`
      const result = parseAuthorizeParams(query, ALLOWED)
      if(result.ok) {
        const {params} = result
        // pkce s256 only, so the challenge column's own check can never be the first line of defence
        assert.match(params.codeChallenge, /^[A-Za-z0-9_-]{43}$/, context)
        assert.equal(query.code_challenge_method, 'S256', context)
        assert.equal(query.response_type, 'code', context)
        assert.ok(!query.response_mode || query.response_mode === 'query', context)
        // scopes: openid always, only allowed ones, no repeats, the fixed order
        assert.ok(params.scopes.includes('openid'), context)
        assert.ok(params.scopes.every((scope) => (ALLOWED as readonly string[]).includes(scope)), context)
        assert.deepEqual(params.scopes, oidcScopes.filter((scope) => params.scopes.includes(scope)), context)
        for(const value of [params.state, params.nonce]) {
          assert.ok(value === undefined || /^[\x20-\x7e]{1,512}$/.test(value), context)
        }
        assert.ok(params.prompt.length === 0 || promptColumn.test(params.prompt.join(' ')), context)
        assert.ok(params.maxAge === undefined || (Number.isInteger(params.maxAge) && params.maxAge >= 0 && params.maxAge <= 999_999_999), context)
        for(const name of ['request', 'request_uri', 'registration']) {
          assert.ok(query[name] === undefined || query[name] === '', context)
        }
        assert.ok(Object.values(query).every((value) => typeof value === 'string'), context)
      } else {
        assert.ok(errorCodes.includes(result.error), context)
        assert.match(result.description, descriptionChars, context)
        // a reflected state is always one the app could have sent: one value, printable, within the limit
        assert.ok(result.state === undefined || (result.state === query.state && /^[\x20-\x7e]{1,512}$/.test(result.state)), context)
      }
    }
  })
})

describe(`isRegisteredRedirectUri, random near misses (FUZZ_SEED=${seed})`, () => {
  // one character added, removed or changed anywhere in the uri
  function mutate(random: ReturnType<typeof generator>, uri: string) {
    const at = random.int(uri.length + 1)
    const insert = random.pick(['a', '/', '.', ':', '1', '?', '#', '%', 'A', '@', '-', '0', ' '])
    switch(random.int(3)) {
      case 0: return uri.slice(0, at) + insert + uri.slice(at)
      case 1: return uri.slice(0, at) + uri.slice(at + 1)
      default: return uri.slice(0, at) + insert + uri.slice(at + 1)
    }
  }

  test('a one-character change to an https or private-use redirect never matches', () => {
    const random = generator(seed + 1)
    for(const registered of ['https://shop.example/callback', 'https://shop.example/cb?tenant=a', 'com.example.app:/callback']) {
      for(let run = 0; run < 5_000; run++) {
        const uri = mutate(random, registered)
        assert.equal(isRegisteredRedirectUri([registered], uri), uri === registered, `${registered} vs ${JSON.stringify(uri)}`)
      }
    }
  })

  test('a changed loopback redirect matches only when what changed is the port', () => {
    const random = generator(seed + 2)
    const registered = 'http://127.0.0.1/callback'
    for(let run = 0; run < 5_000; run++) {
      const port = random.int(70_000)
      const uri = random.int(2) === 0 ? `http://127.0.0.1:${port}/callback` : mutate(random, registered)
      const portOnly = /^http:\/\/127\.0\.0\.1(:([1-9][0-9]{0,4}))?\/callback$/.exec(uri)
      const expected = portOnly !== null && Number(portOnly[2] ?? 80) <= 65535
      assert.equal(isRegisteredRedirectUri([registered], uri), expected, JSON.stringify(uri))
    }
  })
})

describe(`GET /oauth/authorize over http, 400 random requests (FUZZ_SEED=${seed})`, () => {
  beforeEach(resetDatabase)

  test('never a 5xx, never an unregistered address, never a code without a session', async () => {
    const random = generator(seed + 3)
    const redirectUri = 'https://shop.example/callback'
    const [app] = await db.insert(oauthClientsTable).values({
      name: 'Shop', type: 'confidential', secretHash: sha256('secret'), redirectUris: [redirectUri],
      allowedScopes: [...ALLOWED], sector: 'shop.example',
    }).returning({id: oauthClientsTable.id})
    assert.ok(app)
    const user = await createUser()
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId: app.id, scopes: ['openid', 'email']})
    const signedIn = await signIn(baseUrl, user)
    const ckauthPages = new Set(['/authorize/error', '/sign-in', '/authorize/consent'])

    for(let run = 0; run < 400; run++) {
      const query = randomQuery(random)
      // mostly the real client and redirect, sometimes broken ones
      query.client_id = random.int(8) === 0 ? random.pick([random.garbage(), crypto.randomUUID(), [app.id, app.id]]) : app.id
      query.redirect_uri = random.int(8) === 0 ? random.pick([random.garbage(), `${redirectUri}/`, 'https://evil.test/callback']) : redirectUri
      const search = new URLSearchParams()
      for(const [name, value] of Object.entries(query)) {
        for(const one of [value].flat()) search.append(name, one)
      }
      const withSession = random.int(2) === 0
      // a fresh address each time, so the per-ip limit never answers instead of the code under test
      const browser = new Client(baseUrl)
      if(withSession) {
        browser.setCookie('refresh_token', signedIn.cookie('refresh_token')!)
      }
      const before = (await db.select({codeHash: oauthCodesTable.codeHash}).from(oauthCodesTable)).length
      const result = await browser.navigate(`/oauth/authorize?${search}`)
      const context = `run ${run} (session: ${withSession}): ${search}`

      assert.equal(result.status, 302, `${context} → ${result.status} ${JSON.stringify(result.body)}`)
      const location = result.location!
      assert.equal(result.headers.get('cache-control'), 'no-store', context)
      if(location.origin === 'http://ckauth.test' && ckauthPages.has(location.pathname)) {
        // ckauth's own pages get only an id or a fixed code, never request text
        assert.ok([...location.searchParams.keys()].length === 1, context)
        // the consent screen is for someone signed in; prompt=none shows nothing but the error page (rule 22)
        assert.ok(withSession || location.pathname !== '/authorize/consent', `signed out, sent to consent: ${context}`)
        assert.ok(query.prompt !== 'none' || location.pathname === '/authorize/error', `prompt=none showed a page: ${context}`)
        continue
      }
      assert.equal(`${location.origin}${location.pathname}`, redirectUri, `${context} → ${location}`)
      assert.equal(location.searchParams.get('iss'), 'http://ckauth.test', context)
      const after = (await db.select({codeHash: oauthCodesTable.codeHash}).from(oauthCodesTable)).length
      if(location.searchParams.has('code')) {
        assert.ok(withSession, `a code without a session: ${context}`)
        assert.equal(after, before + 1, context)
        assert.equal(location.searchParams.has('error'), false, context)
      } else {
        assert.equal(after, before, context)
        assert.match(location.searchParams.get('error_description') ?? location.searchParams.get('error') ?? '', /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/, context)
      }
    }
  })
})
