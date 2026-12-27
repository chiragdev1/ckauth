import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, beforeEach, describe, test } from 'node:test'

import { db } from '../src/db/index.js'
import { oauthClientsTable } from '../src/db/schema.js'
import { addressIssues, originsOf, placeOf, placeOfApp, sectorOf, type AppType } from '../src/app/oauth/app-addresses.js'
import { isRegisteredRedirectUri } from '../src/app/oauth/redirect-uri.js'
import { resetDatabase } from './helpers.js'

// which addresses an admin may register (docs/specs/04-admin-apps.md, A2 to A10; row 1). each bad one breaks one rule only,
// next to a good one that differs from it in just that
after(() => db.$client.end())
beforeEach(resetDatabase)

const OWN_HOST = 'ckauth.test.example'
const problemWith = (uri: string, type: AppType = 'public') => addressIssues({type, redirectUris: [uri], postLogoutRedirectUris: []}, OWN_HOST)[0]?.message

const long = (length: number) => `https://shop.example/${'a'.repeat(length - 'https://shop.example/'.length)}`
const label = (length: number) => 'a'.repeat(length)
// 253 characters: the longest host name
const longestHost = `${[label(63), label(63), label(63), label(57)].join('.')}.com`

const good = [
  'https://shop.example/', 'https://shop.example/callback', 'https://shop.example/a/b.c/~d_e-f', 'https://shop.example/callback?tenant=1&x=y',
  'https://shop.example/callback?next=%2Fhome', 'https://shop.example/%E2%9C%93', 'https://shop.example/(a)*+,;=:@!$&', 'https://a.b.c.d.shop.example/cb',
  'https://xn--bcher-kva.example/cb', 'https://3d-shop.example/cb', 'https://ckauth.test.example.shop.example/cb', 'https://www.ckauth.test.example/cb',
  'https://localhost.example/cb', 'https://test.shop.example/cb', 'https://shop.example/callback?State=1', 'https://shop.example/callback?codes=1', 'https://shop.example/code',
  `https://${label(63)}.example/cb`, `https://${longestHost}/`, long(512),
  'http://127.0.0.1/callback', 'http://127.0.0.1:3000/callback', 'http://127.0.0.1:1/', 'http://127.0.0.1:65535/cb', 'http://127.0.0.1/cb?x=1',
  'com.example.app:/callback', 'com.example.app:/', 'com.example.my-app:/oauth/cb?x=1', 'org.example2.app+beta:/cb',
]

const canonical = /^Write it exactly like this: /
const full = /^Write a full address/
const publicHost = /^Use a public host name/
const noIp = /not an IP address$/
const useHttps = /^Use https\. Only http:\/\/127\.0\.0\.1/
const scheme = /^Start with https:/
const characters = /^Use only letters/
const adds = /CKAuth adds it itself$/
const bad: [string, RegExp][] = [
  ['', full], ['shop.example/callback', full], ['/callback', full], ['https://', full], ['https:///', full], ['https://shop example/cb', full], ['https://1.2.3.4.5/', full],
  // canonical form
  ['https://shop.example', canonical], ['https://Shop.example/cb', canonical], ['HTTPS://shop.example/cb', canonical], ['https://shop.example:443/cb', canonical],
  ['https://shop.example/a/../cb', canonical], ['https://shop.example/a/%2e%2e/cb', canonical], ['https://shop.example/./cb', canonical], ['https://shop.example\\cb', canonical],
  [' https://shop.example/cb', canonical], ['https://shop.example/cb ', canonical], ['https://shop.example/c\tb', canonical], ['https://shop.example/c b', canonical],
  ['https://shop.example/✓', canonical], ['https://bücher.example/cb', canonical], ['https://shop.example/cb?a="b"', canonical], ['https:/shop.example/cb', canonical],
  ['https://@shop.example/cb', canonical], ['http://127.0.0.1', canonical], ['http://127.1/cb', canonical], ['http://127.0.0.1:80/cb', canonical], ['http://0x7f.0.0.1/cb', canonical],
  ['http://127.0.0.1:03000/cb', canonical], ['com.Example.app:/callback', canonical], ['com.example.app:/a/../cb', canonical],
  // characters rfc 3986 doesn't allow, which the url parser leaves alone
  ['https://shop.example/a|b', characters], ['https://shop.example/[a]', characters], ['https://shop.example/100%', characters], ['https://shop.example/%zz', characters],
  ['https://shop.example/cb?a=[b]', characters], ['com.example.app:/a|b', characters],
  // the rest of A2
  [long(513), /^Use at most 512 characters$/], ['https://shop.example/cb#', /^Leave out the #/], ['https://shop.example/cb#top', /^Leave out the #/],
  ['https://user@shop.example/cb', /^Leave out the user name/], ['https://user:pass@shop.example/cb', /^Leave out the user name/], ['https://:pass@shop.example/cb', /^Leave out the user name/],
  // A3
  ['https://shop.example:8443/cb', /can't name a port/], ['https://203.0.113.7/cb', noIp], ['https://127.0.0.1/cb', noIp], ['https://[2001:db8::1]/cb', noIp],
  ['https://shop/cb', publicHost], ['https://localhost/cb', publicHost], ['https://app.localhost/cb', publicHost], ['https://shop.test/cb', publicHost], ['https://shop.invalid/cb', publicHost],
  ['https://printer.local/cb', publicHost], ['https://db.internal/cb', publicHost], ['https://shop.example./cb', publicHost], ['https://my_shop.example/cb', publicHost],
  ['https://-shop.example/cb', publicHost], ['https://shop-.example/cb', publicHost], [`https://${label(64)}.example/cb`, publicHost], [`https://${[label(63), label(63), label(63), label(58)].join('.')}.com/`, publicHost],
  [`https://${OWN_HOST}/cb`, /CKAuth's own address/],
  // A4
  ['http://shop.example/cb', useHttps], ['http://localhost:3000/cb', useHttps], ['http://127.0.0.2/cb', useHttps], ['http://[::1]/cb', useHttps], ['http://0.0.0.0/cb', useHttps],
  ['http://127.0.0.1:0/cb', /between 1 and 65535/], ['http://127.0.0.1:65536/cb', full],
  ['myapp:/callback', scheme], ['javascript:alert(1)', scheme], ['data:text/html,x', scheme], ['file:///etc/passwd', scheme], ['ftp://shop.example/cb', scheme], ['com.example_x.app:/cb', full],
  ['com.example.app://callback', /^Write one slash/], ['com..app:/cb', scheme], ['com.example.app:callback', characters],
  // A5
  ['https://shop.example/cb?code=1', adds], ['https://shop.example/cb?x=1&state=2', adds], ['https://shop.example/cb?iss=x', adds], ['https://shop.example/cb?error=x', adds],
  ['https://shop.example/cb?error_description=x', adds], ['https://shop.example/cb?error_uri=x', adds], ['https://shop.example/cb?%63ode=1', adds], ['https://shop.example/cb?state', adds],
  ['http://127.0.0.1:3000/cb?code=1', adds], ['com.example.app:/cb?state=1', adds],
]

describe('one address (A2 to A5)', () => {
  test('row 1: at least 60, each with the expected answer', () => {
    assert.ok(good.length + bad.length >= 60)
    for(const uri of good) {
      assert.equal(problemWith(uri), undefined, uri)
    }
    for(const [uri, message] of bad) {
      assert.match(problemWith(uri) ?? 'accepted', message, uri)
    }
  })

  test('the corrected form is one that passes, so copying it works', () => {
    const fixable = bad.filter(([, message]) => message === canonical).map(([uri]) => problemWith(uri)!.replace(canonical, ''))
    assert.ok(fixable.length > 10)
    for(const uri of fixable) {
      assert.equal(problemWith(uri), undefined, uri)
    }
  })

  test('a private scheme is for public apps only; 127.0.0.1 is for both', () => {
    assert.match(problemWith('com.example.app:/callback', 'confidential')!, /^Only a public app/)
    assert.equal(problemWith('http://127.0.0.1:3000/callback', 'confidential'), undefined)
  })

  test('a password typed into an address isn\'t quoted back', () => {
    for(const uri of ['https://user:hunter2@shop.example/cb', 'https://user:hunter2@Shop.example/../cb#x', 'http://user:hunter2@shop.example']) {
      assert.doesNotMatch(problemWith(uri)!, /hunter2/)
    }
  })

  test('the same rules for post-logout addresses, on their own path', () => {
    for(const [uri] of bad) {
      const issues = addressIssues({type: 'public', redirectUris: ['https://shop.example/callback'], postLogoutRedirectUris: ['https://shop.example/', uri]}, OWN_HOST)
      assert.deepEqual(issues.map(({path}) => path), [['postLogoutRedirectUris', 1]], uri)
    }
  })
})

describe('row 1: 10,000 generated addresses', () => {
  // a small seeded generator, so a failure can be run again
  let seed = 20261227
  const random = (below: number) => {
    seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x9e3779b9) | 0
    return ((seed ^ (seed >>> 13)) >>> 0) % below
  }
  const pick = <T>(items: readonly T[]) => items[random(items.length)]!
  const pieces = ['a', 'cb', '/', '/', '.', '..', '%2e', '%2F', '%', '%41', '%zz', '?', '&', '=', 'code', 'state=1', 'x=1', '#', '@', ':', ';', ',', '\'', '"', '\\', '|', '{', '}', '[', ']', '^', '`', ' ', '\t', '\n', '\0', 'é', '✓', '😀', '\u202e', '\ud800', '~', '-', '_', '+', '*', '$', '!', '(', ')', '<', '>', 'NULL', '{}']
  const starts = ['https://shop.example', 'https://shop.example/', 'https://shop.example/', 'https://Shop.example/', 'https://shop.example:443/', 'https://shop.example:8443/', 'https://', 'http://127.0.0.1/', 'http://127.0.0.1:3000/', 'http://127.0.0.1:', 'http://localhost/', 'com.example.app:/', 'com.example.app:/', 'com.example.app:', 'com.example.app://', 'javascript:', 'https:/', '']

  test('whatever is accepted is stored as typed, and /authorize recognises it exactly', async () => {
    const accepted = new Map<string, AppType>()
    for(let index = 0; index < 10_000; index++) {
      const uri = pick(starts) + Array.from({length: random(7)}, () => pick(pieces)).join('')
      if(problemWith(uri) === undefined) {
        accepted.set(uri, 'public')
      }
    }
    // enough of both, or the generator proves nothing
    assert.ok(accepted.size > 300 && accepted.size < 9000, `${accepted.size} accepted`)

    const uris = [...accepted.keys()]
    const apps = Array.from({length: Math.ceil(uris.length / 10)}, (_, index) => uris.slice(index * 10, index * 10 + 10))
    for(const redirectUris of apps) {
      const id = randomUUID()
      // the database's own checks are the second opinion: a refusal here is a mismatch too
      const [stored] = await db.insert(oauthClientsTable).values({id, name: 'Shop', type: 'public', redirectUris, postLogoutRedirectUris: redirectUris, allowedScopes: ['openid'], allowedOrigins: originsOf('public', redirectUris), sector: sectorOf(id, redirectUris)})
        .returning({redirectUris: oauthClientsTable.redirectUris, postLogoutRedirectUris: oauthClientsTable.postLogoutRedirectUris})
      assert.deepEqual(stored, {redirectUris, postLogoutRedirectUris: redirectUris})
      for(const uri of redirectUris) {
        // as it arrives at /authorize: through a query string, and as a browser would follow it
        const arrived = new URLSearchParams(new URLSearchParams({redirect_uri: uri}).toString()).get('redirect_uri')!
        assert.ok(isRegisteredRedirectUri(stored!.redirectUris, arrived), uri)
        assert.equal(new URL(uri).href, uri)
      }
    }
  })
})

describe('the lists together (A6, A9)', () => {
  const issues = (redirectUris: string[], postLogoutRedirectUris: string[] = [], host?: string | null) => addressIssues({type: 'public', redirectUris, postLogoutRedirectUris}, OWN_HOST, host)
    .map(({path, message}) => `${path.join('.')}: ${message}`)
  const [web, device, mobile] = ['https://shop.example/cb', 'http://127.0.0.1:3000/cb', 'com.example.app:/cb'] as const

  test('one site, or one device app', () => {
    assert.deepEqual(issues([web, 'https://shop.example/other'], ['https://shop.example/']), [])
    assert.deepEqual(issues([device, mobile, 'http://127.0.0.1/cb', 'com.example.app:/two'], ['com.example.app:/out', 'http://127.0.0.1/out']), [])
    for(const redirectUris of [[web, 'https://www.shop.example/cb'], [web, 'https://shop.example.evil.example/cb']]) {
      assert.match(issues(redirectUris).join(), /^redirectUris\.1: Every address must be on https:\/\/shop\.example\./)
    }
    assert.match(issues([web, device]).join(), /^redirectUris\.1: Every address must be on/)
    assert.match(issues([web, mobile]).join(), /^redirectUris\.1: Every address must be on/)
    assert.match(issues([device, web]).join(), /^redirectUris\.1: An app on a device/)
    assert.match(issues([mobile, web]).join(), /^redirectUris\.1: An app on a device/)
    assert.match(issues([mobile, 'com.example.other:/cb']).join(), /^redirectUris\.1: An app on a device/)
  })

  test('signing out goes where signing in goes', () => {
    for(const [redirectUri, logoutUri] of [[web, 'https://www.shop.example/'], [web, 'http://127.0.0.1/'], [web, mobile], [device, web], [device, mobile], [mobile, 'com.example.other:/'], [mobile, device]] as const) {
      assert.deepEqual(issues([redirectUri], [logoutUri]), ['postLogoutRedirectUris.0: Use the same host or scheme as the redirect addresses'], `${redirectUri} ${logoutUri}`)
    }
  })

  test('a scheme that spells a site\'s name is still not that site', () => {
    const site = 'https://com.example.app/cb'
    assert.match(issues([site, mobile]).join(), /^redirectUris\.1: Every address must be on/)
    assert.deepEqual(issues([site], [mobile]), ['postLogoutRedirectUris.0: Use the same host or scheme as the redirect addresses'])
  })

  test('twice in one list is once too many; the same one in both lists is fine', () => {
    assert.deepEqual(issues([web, web]), ['redirectUris.1: This address is already in the list'])
    assert.deepEqual(issues([web], [web, web]), ['postLogoutRedirectUris.1: This address is already in the list'])
    assert.deepEqual(issues([web], [web]), [])
  })

  test('an app that exists keeps its host, and never turns into the other kind', () => {
    assert.deepEqual(issues(['https://shop.example/new'], [], 'shop.example'), [])
    assert.match(issues(['https://new.example/cb'], [], 'shop.example').join(), /must be on https:\/\/shop\.example/)
    assert.match(issues([device], [], 'shop.example').join(), /must be on https:\/\/shop\.example/)
    assert.match(issues([web], [], null).join(), /An app on a device/)
    assert.deepEqual(issues(['com.example.new:/cb'], [], null), [])
  })

  test('no address at all has nothing to compare', () => {
    assert.deepEqual(issues([]), [])
  })
})

describe('what ckauth works out (A8, A10, A11)', () => {
  const id = '6f1f3a52-6a0e-4a57-9f43-2f1f0b0f7c11'

  test('the sector: the host, or a name of the app\'s own that can\'t exist', () => {
    assert.equal(sectorOf(id, ['https://shop.example/cb']), 'shop.example')
    assert.equal(sectorOf(id, ['http://127.0.0.1:3000/cb']), `${id}.invalid`)
    assert.equal(sectorOf(id, ['http://127.0.0.1/cb', 'com.example.app:/cb']), `${id}.invalid`)
  })

  test('the origins: a public app\'s pages, each once; none for a port-less 127.0.0.1, a private scheme or an app with a secret', () => {
    assert.deepEqual(originsOf('public', ['https://shop.example/cb', 'https://shop.example/two']), ['https://shop.example'])
    assert.deepEqual(originsOf('public', ['http://127.0.0.1/cb', 'http://127.0.0.1:3000/cb', 'http://127.0.0.1:4000/cb', 'com.example.app:/cb']), ['http://127.0.0.1:3000', 'http://127.0.0.1:4000'])
    assert.deepEqual(originsOf('confidential', ['https://shop.example/cb', 'http://127.0.0.1:3000/cb']), [])
  })

  test('the place shown: a host, a scheme, or this device', () => {
    assert.deepEqual(placeOf('https://shop.example/cb'), {kind: 'web', host: 'shop.example'})
    assert.deepEqual(placeOf('http://127.0.0.1:3000/cb'), {kind: 'device', host: '127.0.0.1'})
    assert.deepEqual(placeOf('com.example.app:/cb'), {kind: 'mobile', host: 'com.example.app'})
    assert.deepEqual(placeOfApp(['http://127.0.0.1/cb', 'com.example.app:/cb']), {kind: 'mobile', host: 'com.example.app'})
    assert.deepEqual(placeOfApp(['http://127.0.0.1/cb']), {kind: 'device', host: '127.0.0.1'})
  })
})
