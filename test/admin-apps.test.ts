import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, test } from 'node:test'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as jose from 'jose'

import { db } from '../src/db/index.js'
import { auditEventsTable, oauthClientsTable, oauthConsentsTable, oauthRefreshTokensTable, oauthRequestsTable } from '../src/db/schema.js'
import { adminRouter } from '../src/app/admin/routes.js'
import { logger } from '../src/utils/logger.js'
import { outbox } from '../src/utils/mail.js'
import { captureLogs, Client, createAdmin, createUser, freshCode, mailsTo, resetDatabase, sha256, signIn, startApp } from './helpers.js'
import { ALL_SCOPES, assertRefused, heldBy, insertApp, oidcApp, tokensFrom, untilBlocked, type App } from './oidc-app.js'

// registering and changing apps under /admin/apps (docs/specs/04-admin-apps.md). "row n" is the spec's pass-or-fail table.
// the address rules are in app-addresses.test.ts, the forced races of A19 in oauth-app-locks.test.ts. how an app's id tokens
// are signed is docs/specs/09-rs256.md, at the end
const baseUrl = await startApp()
const {token, refresh, userinfo, authorize, allow, connect, unusedCode, person, assertDead} = oidcApp(baseUrl)

beforeEach(resetDatabase)

const CALLBACK = 'https://shop.example/callback'

// signed in with a code, and confirmed a moment ago
async function sudoAdmin(options: Parameters<typeof createAdmin>[0] = {}) {
  const user = await createAdmin(options)
  const browser = await signIn(baseUrl, user)
  assert.equal((await browser.post('/admin/reauth', {password: user.password, code: await freshCode(user)})).status, 200)
  return {user, browser}
}

const shop = (values: Record<string, unknown> = {}) => ({
  clientId: randomUUID(), name: 'Shop', type: 'confidential', redirectUris: [CALLBACK], scopes: [...ALL_SCOPES], ...values,
})

async function register(browser: Client, values: Record<string, unknown> = {}) {
  const result = await browser.post('/admin/apps', shop(values))
  assert.equal(result.status, 201, JSON.stringify(result.body))
  const {app, clientSecret} = result.body.data
  return {app, use: {id: app.clientId, redirectUri: app.redirectUris[0], secret: clientSecret ?? null} as App}
}

const appEvents = () => db.select().from(auditEventsTable)
  .where(inArray(auditEventsTable.action, ['app_registered', 'app_updated', 'app_secret_rotated', 'app_disabled', 'app_enabled'])).orderBy(auditEventsTable.createdAt)
const storedApp = async (id: string) => (await db.select().from(oauthClientsTable).where(eq(oauthClientsTable.id, id)))[0]!
const ok = <T extends {status: number, body: any}>(result: T) => {
  assert.equal(result.status, 200, JSON.stringify(result.body))
  return result.body.data
}
const forget = () => { outbox.length = 0 }
// mails go out after the answer, so give them a moment
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

describe('POST /admin/apps', () => {
  test('a confidential app: one secret, a sector, an event, and it signs people in', async () => {
    const {user, browser} = await sudoAdmin()
    const id = randomUUID()
    const result = await browser.post('/admin/apps', shop({clientId: id, name: '  Corner Shop ', postLogoutRedirectUris: ['https://shop.example/'], scopes: ['email', 'openid', 'email', 'offline_access']}))
    assert.equal(result.status, 201, JSON.stringify(result.body))
    assert.equal(result.headers.get('cache-control'), 'no-store')
    const {app, clientSecret} = result.body.data
    assert.match(clientSecret, /^ckauth_secret_[0-9a-f]{64}$/)
    const stored = await storedApp(id)
    assert.deepEqual(app, {
      clientId: id, name: 'Corner Shop', type: 'confidential', status: 'active', redirectUris: [CALLBACK], postLogoutRedirectUris: ['https://shop.example/'],
      allowedOrigins: [], scopes: ['openid', 'email', 'offline_access'], idTokenAlg: 'RS256', createdAt: stored.createdAt.toISOString(), updatedAt: null, people: 0,
      previousSecretEndsAt: null, kind: 'web', host: 'shop.example', version: stored.createdAt.toISOString(),
    })
    assert.equal(stored.secretHash, sha256(clientSecret))
    assert.deepEqual([stored.sector, stored.registeredBy, stored.previousSecretHash], ['shop.example', user.id, null])

    const events = await appEvents()
    assert.equal(events.length, 1)
    assert.deepEqual([events[0]!.action, events[0]!.actorId, events[0]!.targetId, events[0]!.source], ['app_registered', user.id, null, 'api'])
    assert.deepEqual(events[0]!.details, {clientId: id, name: 'Corner Shop', type: 'confidential', scopes: 'openid email offline_access', idTokenAlg: 'RS256', redirectUrisAdded: CALLBACK, postLogoutRedirectUrisAdded: 'https://shop.example/'})

    const visitor = await person()
    const tokens = await connect(visitor.browser, {id, redirectUri: CALLBACK, secret: clientSecret}, {scope: 'openid email'})
    assert.equal(await userinfo(tokens.accessToken), 200)
    assert.equal(ok(await browser.get(`/admin/apps/${id}`)).people, 1)
  })

  test('a public app gets no secret, and its origins from its addresses (A10)', async () => {
    const {browser} = await sudoAdmin()
    const {app, use} = await register(browser, {type: 'public', redirectUris: ['http://127.0.0.1:3000/cb', 'http://127.0.0.1/cb', 'com.example.app:/cb']})
    assert.equal(use.secret, null)
    assert.deepEqual(app.allowedOrigins, ['http://127.0.0.1:3000'])
    assert.deepEqual([app.kind, app.host], ['mobile', 'com.example.app'])
    assert.equal((await storedApp(app.clientId)).sector, `${app.clientId}.invalid`)
  })

  test('what an admin may not enter: refused, with the reason on its field, and nothing written (A1, A2, A7)', async () => {
    // 30 writes in 15 minutes each, and the list is longer than that
    const admins = [await sudoAdmin(), await sudoAdmin()]
    const cases: [Record<string, unknown>, RegExp][] = [
      [{trusted: true}, /Unrecognized key/], [{sector: 'x.example'}, /Unrecognized key/], [{allowedOrigins: []}, /Unrecognized key/], [{status: 'active'}, /Unrecognized key/],
      [{clientId: 'shop'}, /^Invalid input fields: clientId: /], [{clientId: randomUUID().toUpperCase()}, /^Invalid input fields: clientId: /],
      [{name: ' '}, /name: Enter the app's name/], [{name: 'x'.repeat(81)}, /name: Use at most 80/], [{type: 'internal'}, /type: /],
      [{scopes: ['email']}, /scopes: openid is always needed/], [{scopes: ['openid', 'admin']}, /scopes\.1: /], [{scopes: []}, /scopes: /],
      [{redirectUris: []}, /redirectUris: Enter at least one/], [{redirectUris: CALLBACK}, /redirectUris: /],
      [{redirectUris: Array.from({length: 11}, (_, index) => `${CALLBACK}/${index}`)}, /redirectUris: Use at most 10/],
      [{postLogoutRedirectUris: Array.from({length: 11}, (_, index) => `${CALLBACK}/${index}`)}, /postLogoutRedirectUris: Use at most 10/],
      [{redirectUris: ['https://Shop.example/cb']}, /^Invalid input fields: redirectUris\.0: Write it exactly like this: https:\/\/shop\.example\/cb$/],
      [{redirectUris: [CALLBACK, 'https://other.example/cb'], name: 'Shop'}, /redirectUris\.1: Every address must be on/],
      [{postLogoutRedirectUris: ['https://other.example/']}, /postLogoutRedirectUris\.0: Use the same host/],
      [{redirectUris: ['http://ckauth.test/cb']}, /redirectUris\.0: Use https/], [{redirectUris: ['com.example.app:/cb']}, /redirectUris\.0: Only a public app/],
    ]
    // a name that could pass for another, or for nothing: zero-width, bidi override, soft hyphen, arabic letter mark, hangul filler, a tag, nul
    for(const character of ['\u200b', '\u202e', '\u2066', '\ufeff', '\u00ad', '\u061c', '\u3164', '\u{e0041}', '\0', '\n', '\ud800']) {
      cases.push([{name: `Sh${character}op`}, /name: Leave out invisible characters/])
    }
    for(const [index, [values, message]] of cases.entries()) {
      const result = await admins[index % 2]!.browser.post('/admin/apps', shop(values))
      assert.equal(result.status, 400, JSON.stringify([values, result.body]))
      assert.match(result.body.message, message)
    }
    assert.equal((await db.select().from(oauthClientsTable)).length, 0)
    assert.equal((await appEvents()).length, 0)
  })

  test('ckauth\'s own host is refused', async () => {
    const saved = process.env.FRONTEND_URL
    process.env.FRONTEND_URL = 'https://ckauth.example'
    try {
      const {browser} = await sudoAdmin()
      const result = await browser.post('/admin/apps', shop({redirectUris: ['https://ckauth.example/dashboard']}))
      assert.match(result.body.message, /redirectUris\.0: This is CKAuth's own address/)
    } finally {
      process.env.FRONTEND_URL = saved
    }
  })

  test('row 12: pressed twice at once: one app, one secret, and the other press is told what to do', async () => {
    const {browser} = await sudoAdmin()
    const body = shop()
    const answers = await Promise.all([browser.post('/admin/apps', body), browser.clone().post('/admin/apps', body)])
    assert.deepEqual(answers.map(({status}) => status).sort(), [201, 409])
    const [first, second] = answers[0]!.status === 201 ? answers : [answers[1], answers[0]]
    assert.equal(second!.body.code, 'ALREADY_REGISTERED')
    assert.match(second!.body.message, /renew it/)
    const apps = await db.select().from(oauthClientsTable)
    assert.equal(apps.length, 1)
    assert.equal(apps[0]!.secretHash, sha256(first!.body.data.clientSecret))
    assert.equal((await appEvents()).length, 1)
  })

  test('another app on the same host: said before saving; confirmed, both know a person by the same sub (A12)', async () => {
    const {browser} = await sudoAdmin()
    const first = await register(browser, {name: 'Shop'})
    const body = shop({name: 'Shop admin', redirectUris: ['https://shop.example/admin/callback']})
    const warned = await browser.post('/admin/apps', body)
    assert.deepEqual([warned.status, warned.body.code], [409, 'HOST_IN_USE'])
    assert.match(warned.body.message, /"Shop" already uses shop\.example/)
    assert.equal((await db.select().from(oauthClientsTable)).length, 1)

    const confirmed = await browser.post('/admin/apps', {...body, sharesHost: true})
    assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body))
    const visitor = await person()
    const [one, two] = [await connect(visitor.browser, first.use), await connect(visitor.browser, {id: body.clientId, redirectUri: 'https://shop.example/admin/callback', secret: confirmed.body.data.clientSecret})]
    assert.equal(one.sub, two.sub)
  })

  test('two apps on one host, registered at the same moment: one of them is told about the other', async () => {
    const {browser} = await sudoAdmin()
    let answers: ReturnType<Client['post']>[] = []
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('shop.example', 0))`)
      answers = [browser.post('/admin/apps', shop()), browser.post('/admin/apps', shop())]
      await untilBlocked(2)
    })
    const results = await Promise.all(answers)
    assert.deepEqual(results.map(({status}) => status).sort(), [201, 409])
    assert.equal(results.find(({status}) => status === 409)!.body.code, 'HOST_IN_USE')
    assert.equal((await db.select().from(oauthClientsTable)).length, 1)
  })

  test('row 3: two local apps know the same person by different subs, with no warning', async () => {
    const {browser} = await sudoAdmin()
    const visitor = await person()
    const subs = []
    for(const name of ['Notes', 'Tasks']) {
      const {use} = await register(browser, {name, type: 'public', redirectUris: ['http://127.0.0.1/callback']})
      subs.push((await connect(visitor.browser, use)).sub)
    }
    assert.notEqual(subs[0], subs[1])
  })
})

describe('who may do any of this (row 2)', () => {
  const writes: [string, (id: string) => [method: 'POST' | 'PATCH', path: string, body: unknown]][] = [
    ['register', () => ['POST', '/admin/apps', shop({redirectUris: ['https://new.example/cb']})]],
    ['update', (id) => ['PATCH', `/admin/apps/${id}`, {version: new Date().toISOString(), name: 'Other'}]],
    ['renew the secret', (id) => ['POST', `/admin/apps/${id}/secret`, {version: new Date().toISOString()}]],
    ['switch off', (id) => ['POST', `/admin/apps/${id}/disable`, undefined]],
    ['switch on', (id) => ['POST', `/admin/apps/${id}/enable`, undefined]],
  ]

  test('signed out, not an admin, no second factor, no sudo mode, or from a sibling site: refused, nothing written, no event', async () => {
    const app = await insertApp()
    const before = await storedApp(app.id)
    const sudo = await sudoAdmin()
    const sibling = sudo.browser.clone()
    sibling.browserHeaders = {'sec-fetch-site': 'same-site'}
    const callers: [string, Client, number, string | undefined][] = [
      ['signed out', new Client(baseUrl), 401, undefined],
      ['a user', (await person()).browser, 403, undefined],
      ['an admin without a second factor', await signIn(baseUrl, await createUser({role: 'admin'})), 403, 'MFA_ENROLL_REQUIRED'],
      ['an admin who hasn\'t confirmed', await signIn(baseUrl, await createAdmin()), 403, 'REAUTH_REQUIRED'],
      ['a sibling site', sibling, 403, undefined],
    ]
    // the sign-ins above sent mails of their own
    await settle()
    forget()
    for(const [caller, client, status, code] of callers) {
      for(const [what, request] of writes) {
        const result = await client.request(...request(app.id))
        assert.deepEqual([result.status, result.body.code], [status, code], `${caller}: ${what}`)
      }
    }
    assert.deepEqual(await db.select().from(oauthClientsTable), [before])
    assert.equal((await appEvents()).length, 0)
    await settle()
    assert.equal(outbox.length, 0)
  })

  // an admin decides which apps exist, never what someone allows: a new endpoint here has to be added on purpose, and none of
  // these makes a consent, a code or a token
  test('rule 28: every admin endpoint is one of these, and none acts for someone', () => {
    const routes = adminRouter.stack.flatMap(({route}) => route ? [`${route.stack[0]!.method.toUpperCase()} ${route.path}`] : [])
    assert.deepEqual(routes, [
      'GET /stats', 'GET /users', 'GET /activity', 'POST /reauth', 'POST /users', 'DELETE /users/:id',
      'GET /apps', 'GET /apps/:id', 'POST /apps', 'PATCH /apps/:id', 'POST /apps/:id/secret', 'POST /apps/:id/disable', 'POST /apps/:id/enable',
    ])
  })

  test('reading needs the second factor too, but not sudo mode', async () => {
    const app = await insertApp()
    const admin = await signIn(baseUrl, await createAdmin())
    for(const path of ['/admin/apps', `/admin/apps/${app.id}`]) {
      assert.equal((await admin.get(path)).status, 200)
      assert.equal((await (await person()).browser.get(path)).status, 403)
      assert.equal((await new Client(baseUrl).get(path)).status, 401)
    }
  })

  test('the writes share one limit, 30 in 15 minutes', async () => {
    const {browser} = await sudoAdmin()
    const app = await insertApp()
    for(let index = 0; index < 30; index++) {
      assert.equal((await browser.post(`/admin/apps/${app.id}/enable`)).status, 200, `request ${index + 1}`)
    }
    for(const [what, request] of writes) {
      assert.equal((await browser.request(...request(app.id))).status, 429, what)
    }
  })

  test('an unknown app is a 404, a malformed id a 400', async () => {
    const {browser} = await sudoAdmin()
    for(const [id, status] of [[randomUUID(), 404], ['shop', 400], ['%00', 400]] as const) {
      assert.equal((await browser.get(`/admin/apps/${id}`)).status, status)
      for(const [what, request] of writes.slice(1)) {
        assert.equal((await browser.request(...request(id))).status, status, `${what} ${id}`)
      }
    }
  })
})

describe('GET /admin/apps', () => {
  test('newest first, paged, with numbers and never names of people (A23)', async () => {
    const admin = await signIn(baseUrl, await createAdmin())
    const at = (day: number) => new Date(Date.UTC(2026, 11, day))
    const older = await insertApp('Older', {createdAt: at(1), updatedAt: at(5)})
    await insertApp('Newer', {createdAt: at(2), status: 'disabled'})
    const visitor = await person()
    await connect(visitor.browser, older)

    const first = ok(await admin.get('/admin/apps?limit=1'))
    assert.deepEqual([first.available, first.pagination, first.apps[0].name, first.apps[0].status, first.apps[0].people], [true, {page: 1, limit: 1, total: 2}, 'Newer', 'disabled', 0])
    const second = await admin.get('/admin/apps?limit=1&page=2')
    assert.deepEqual([ok(second).apps[0].name, ok(second).apps[0].people, ok(second).apps[0].version], ['Older', 1, at(5).toISOString()])
    assert.doesNotMatch(JSON.stringify(second.body), new RegExp(`${visitor.user.id}|${visitor.user.email}|[0-9a-f]{64}`))
  })

  test('works while sign in with ckauth is off, and says so', async () => {
    const {browser} = await sudoAdmin()
    const {app} = await register(browser)
    const saved = process.env.OIDC_ENABLED
    process.env.OIDC_ENABLED = 'false'
    try {
      assert.equal(ok(await browser.get('/admin/apps')).available, false)
      assert.equal(ok(await browser.post(`/admin/apps/${app.clientId}/disable`)).status, 'disabled')
    } finally {
      process.env.OIDC_ENABLED = saved
    }
  })
})

describe('PATCH /admin/apps/:id', () => {
  test('one field at a time, each with an event that says what changed; the same again records nothing (A21)', async () => {
    const {user, browser} = await sudoAdmin()
    let {app} = await register(browser, {postLogoutRedirectUris: ['https://shop.example/out'], scopes: ['openid', 'email']})
    const steps: [Record<string, unknown>, Record<string, string>][] = [
      [{name: 'Corner Shop'}, {name: 'Corner Shop', previousName: 'Shop'}],
      [{redirectUris: [CALLBACK, 'https://shop.example/two']}, {name: 'Corner Shop', redirectUrisAdded: 'https://shop.example/two'}],
      [{redirectUris: ['https://shop.example/two']}, {name: 'Corner Shop', redirectUrisRemoved: CALLBACK}],
      [{postLogoutRedirectUris: ['https://shop.example/bye']}, {name: 'Corner Shop', postLogoutRedirectUrisAdded: 'https://shop.example/bye', postLogoutRedirectUrisRemoved: 'https://shop.example/out'}],
      [{scopes: ['openid', 'profile']}, {name: 'Corner Shop', scopesAdded: 'profile', scopesRemoved: 'email'}],
    ]
    for(const [index, [change, details]] of steps.entries()) {
      const next = ok(await browser.patch(`/admin/apps/${app.clientId}`, {version: app.version, ...change}))
      assert.partialDeepStrictEqual(next, change)
      assert.ok(next.version > app.version)
      const events = await appEvents()
      assert.equal(events.length, index + 2)
      assert.deepEqual([events.at(-1)!.action, events.at(-1)!.actorId, events.at(-1)!.details], ['app_updated', user.id, {clientId: app.clientId, ...details}])
      // saved again as it is
      const same = ok(await browser.patch(`/admin/apps/${app.clientId}`, {version: next.version, ...change}))
      assert.deepEqual(same, next)
      assert.equal((await appEvents()).length, index + 2)
      app = next
    }
    // the same addresses in another order, and no field at all
    const two = ok(await browser.patch(`/admin/apps/${app.clientId}`, {version: app.version, redirectUris: [CALLBACK, 'https://shop.example/two']}))
    for(const change of [{redirectUris: ['https://shop.example/two', CALLBACK]}, {}]) {
      assert.deepEqual(ok(await browser.patch(`/admin/apps/${app.clientId}`, {version: two.version, ...change})), two)
    }
    assert.equal((await appEvents()).length, steps.length + 2)
  })

  test('refused: a type, sector or unknown field, another host, the other kind of app, no version (A1, A9)', async () => {
    const {browser} = await sudoAdmin()
    const {app} = await register(browser)
    const local = await register(browser, {name: 'Local', redirectUris: ['http://127.0.0.1/cb']})
    const before = await db.select().from(oauthClientsTable)
    const cases: [any, Record<string, unknown>, RegExp][] = [
      [app, {type: 'public'}, /Unrecognized key/], [app, {sector: 'x.example'}, /Unrecognized key/], [app, {sharesHost: true}, /Unrecognized key/],
      [app, {redirectUris: ['https://new.example/cb']}, /redirectUris\.0: Every address must be on https:\/\/shop\.example/],
      [app, {redirectUris: ['http://127.0.0.1/cb']}, /redirectUris\.0: Every address/],
      [app, {postLogoutRedirectUris: ['https://new.example/']}, /postLogoutRedirectUris\.0: Use the same host/],
      [local.app, {redirectUris: [CALLBACK]}, /redirectUris\.0: An app on a device/], [app, {scopes: ['email']}, /openid is always needed/],
      [app, {version: 'yesterday'}, /version: /], [app, {version: undefined}, /version: /],
    ]
    for(const [target, change, message] of cases) {
      const result = await browser.patch(`/admin/apps/${target.clientId}`, {version: target.version, ...change})
      assert.equal(result.status, 400, JSON.stringify([change, result.body]))
      assert.match(result.body.message, message)
    }
    assert.deepEqual(await db.select().from(oauthClientsTable), before)
  })

  test('row 9: two admins with the same copy: the second is told, and changes nothing', async () => {
    const [one, two] = [await sudoAdmin(), await sudoAdmin()]
    const {app} = await register(one.browser)
    const path = `/admin/apps/${app.clientId}`
    const answers = await Promise.all([
      one.browser.patch(path, {version: app.version, redirectUris: [CALLBACK, 'https://shop.example/one']}),
      two.browser.patch(path, {version: app.version, redirectUris: [CALLBACK, 'https://shop.example/two']}),
    ])
    assert.deepEqual(answers.map(({status}) => status).sort(), [200, 409])
    const [won, lost] = answers[0]!.status === 200 ? answers : [answers[1]!, answers[0]!]
    assert.equal(lost!.body.code, 'APP_CHANGED')
    assert.deepEqual((await storedApp(app.clientId)).redirectUris, won!.body.data.redirectUris)
    // also for a secret, and after the app was switched off and on
    assert.equal((await two.browser.post(`${path}/secret`, {version: app.version})).body.code, 'APP_CHANGED')
    const {version} = won!.body.data
    ok(await one.browser.post(`${path}/disable`))
    assert.equal((await two.browser.patch(path, {version, name: 'Other'})).body.code, 'APP_CHANGED')
    assert.equal((await appEvents()).length, 3)
  })

  test('row 4: a scope removed and added back: everyone who had it is asked again, their tokens are dead, and their date stays (A16)', async () => {
    const {browser} = await sudoAdmin()
    const {app, use} = await register(browser)
    const [withEmail, without] = [await person(), await person()]
    const before = await connect(withEmail.browser, use)
    const code = await unusedCode(withEmail.browser, use)
    const kept = await connect(without.browser, use, {scope: 'openid profile offline_access'})
    const keptCode = await authorize(without.browser, use, {scope: 'openid profile offline_access'})
    assert.ok(keptCode.code)
    const waiting = await authorize((await person()).browser, use)
    assert.ok(waiting.request)
    const at = new Date(Date.UTC(2026, 10, 5))
    await db.update(oauthConsentsTable).set({updatedAt: at})

    const narrowed = ok(await browser.patch(`/admin/apps/${app.clientId}`, {version: app.version, scopes: ['openid', 'profile', 'offline_access']}))
    const held = await heldBy(use)
    const consentOf = (userId: string) => held.consents.find((consent) => consent.userId === userId)!
    assert.deepEqual(consentOf(withEmail.user.id).scopes, ['openid', 'profile', 'offline_access'])
    assert.deepEqual(held.consents.map(({updatedAt}) => updatedAt), [at, at])
    assert.deepEqual([held.requests.length, held.unusedCodes.length, held.tokens.length], [0, 1, 1])
    assert.equal(held.unusedCodes[0]!.userId, without.user.id)
    assert.equal(await userinfo(kept.accessToken), 200)

    ok(await browser.patch(`/admin/apps/${app.clientId}`, {version: narrowed.version, scopes: [...ALL_SCOPES]}))
    await assertDead(use, before)
    assertRefused(await token(use, code))
    assert.equal((await refresh(use, kept.refreshToken)).status, 200)
    tokensFrom(await token(use, keptCode.redeem(keptCode.code)))
    // connect() fails unless the consent screen shows
    const again = await connect(withEmail.browser, use)
    assert.equal(again.sub, before.sub)
    assert.equal(await userinfo(again.accessToken), 200)
    // one event on the app each time, none per person
    assert.equal((await db.select().from(auditEventsTable).where(eq(auditEventsTable.action, 'consent_revoked'))).length, 0)
    assert.equal((await appEvents()).length, 3)
  })

  test('an address removed: waiting sign-ins and unused codes for it go; others and tokens stay (A17)', async () => {
    const {browser} = await sudoAdmin()
    const {app, use} = await register(browser, {type: 'public', redirectUris: ['http://127.0.0.1/one', 'http://127.0.0.1/two']})
    const visitor = await person()
    const tokens = await connect(visitor.browser, {...use, redirectUri: 'http://127.0.0.1:5001/one'})
    // as the app asks, with a port of its own
    const one = await authorize(visitor.browser, {...use, redirectUri: 'http://127.0.0.1:5001/one'})
    const two = await authorize(visitor.browser, {...use, redirectUri: 'http://127.0.0.1:5002/two'})
    const [codeOne, codeTwo] = [await authorize(visitor.browser, {...use, redirectUri: 'http://127.0.0.1:5001/one'}), await authorize(visitor.browser, {...use, redirectUri: 'http://127.0.0.1:5002/two'})]
    const redeem = async (visit: typeof codeOne) => new URL((await allow(visitor.browser, visit.request!)).body.data.redirectTo).searchParams.get('code')!
    const [first, second] = [await redeem(codeOne), await redeem(codeTwo)]

    ok(await browser.patch(`/admin/apps/${app.clientId}`, {version: app.version, redirectUris: ['http://127.0.0.1/two']}))
    assert.deepEqual((await db.select({id: oauthRequestsTable.id}).from(oauthRequestsTable)).map(({id}) => id), [two.request])
    assert.equal((await visitor.browser.get(`/oauth/requests/${one.request}`)).status, 404)
    assertRefused(await token(use, codeOne.redeem(first)))
    assert.equal((await token(use, codeTwo.redeem(second))).status, 200)
    assert.equal(await userinfo(tokens.accessToken), 200)
    assert.equal((await authorize(visitor.browser, {...use, redirectUri: 'http://127.0.0.1:5001/one'})).error, 'invalid_redirect_uri')
  })

  test('row 11: a browser app\'s addresses decide at once which pages may call /oauth/token, and switching it off stops all', async () => {
    const {browser} = await sudoAdmin()
    const {app, use} = await register(browser, {type: 'public', redirectUris: ['http://127.0.0.1:3000/cb']})
    const visitor = await person()
    let current = (await connect(visitor.browser, use)).refreshToken
    const from = async (origin: string) => {
      const result = await token(use, {grant_type: 'refresh_token', refresh_token: current}, {origin})
      current = result.body.refresh_token ?? current
      return [result.status, result.headers.get('access-control-allow-origin')]
    }
    const [old, next] = ['http://127.0.0.1:3000', 'http://127.0.0.1:4000']
    assert.deepEqual(await from(old), [200, old])
    assert.deepEqual(await from(next), [400, null])
    const moved = ok(await browser.patch(`/admin/apps/${app.clientId}`, {version: app.version, redirectUris: ['http://127.0.0.1:4000/cb']}))
    assert.deepEqual(moved.allowedOrigins, [next])
    assert.deepEqual(await from(old), [400, null])
    assert.deepEqual(await from(next), [200, next])
    ok(await browser.post(`/admin/apps/${app.clientId}/disable`))
    for(const origin of [old, next]) {
      const [status, allowed] = await from(origin)
      assert.deepEqual([status, allowed], [401, null])
    }
  })
})

describe('POST /admin/apps/:id/secret', () => {
  const works = async (use: App, secret: string) => (await token({...use, secret}, {grant_type: 'refresh_token', refresh_token: 'x'})).body.error === 'invalid_grant'

  test('row 6: the old secret works for as long as chosen, 24 hours unless said otherwise', async () => {
    const {user, browser} = await sudoAdmin()
    const {app, use} = await register(browser)
    const path = `/admin/apps/${app.clientId}/secret`
    const renewed = await browser.post(path, {version: app.version})
    assert.equal(renewed.headers.get('cache-control'), 'no-store')
    const {app: after, clientSecret: second} = ok(renewed)
    assert.match(second, /^ckauth_secret_[0-9a-f]{64}$/)
    assert.deepEqual([await works(use, use.secret!), await works(use, second)], [true, true])
    const hoursLeft = (new Date(after.previousSecretEndsAt).getTime() - Date.now()) / 3_600_000
    assert.ok(hoursLeft > 23.9 && hoursLeft <= 24.01, String(hoursLeft))

    // time passes: a minute before the end, then a minute after
    const pass = (minutes: number) => db.update(oauthClientsTable).set({previousSecretExpiresAt: sql`previous_secret_expires_at - make_interval(mins => ${minutes})`, updatedAt: new Date(after.version)})
    await pass(23 * 60 + 59)
    assert.equal(await works(use, use.secret!), true)
    await pass(2)
    assert.deepEqual([await works(use, use.secret!), await works(use, second)], [false, true])
    assert.equal(ok(await browser.get(`/admin/apps/${app.clientId}`)).previousSecretEndsAt, null)

    const week = ok(await browser.post(path, {version: after.version, overlapHours: 168}))
    assert.ok(new Date(week.app.previousSecretEndsAt).getTime() - Date.now() > 167.9 * 3_600_000)
    assert.deepEqual([await works(use, second), await works(use, week.clientSecret)], [true, true])
    // a second renewal during the overlap drops the oldest
    const third = ok(await browser.post(path, {version: week.app.version}))
    assert.deepEqual([await works(use, second), await works(use, week.clientSecret), await works(use, third.clientSecret)], [false, true, true])
    // 0 hours: at once
    const last = ok(await browser.post(path, {version: third.app.version, overlapHours: 0}))
    assert.equal(last.app.previousSecretEndsAt, null)
    assert.deepEqual([await works(use, week.clientSecret), await works(use, third.clientSecret), await works(use, last.clientSecret)], [false, false, true])

    const events = (await appEvents()).filter(({action}) => action === 'app_secret_rotated')
    assert.deepEqual(events.map(({details}) => details), [24, 168, 24, 0].map((overlapHours) => ({clientId: app.clientId, name: 'Shop', overlapHours})))
    assert.ok(events.every(({actorId}) => actorId === user.id))
  })

  test('pressed twice at once: one new secret, and the one the app is using still works', async () => {
    const {browser} = await sudoAdmin()
    const {app, use} = await register(browser)
    const answers = await Promise.all([browser, browser.clone()].map((tab) => tab.post(`/admin/apps/${app.clientId}/secret`, {version: app.version})))
    assert.deepEqual(answers.map(({status}) => status).sort(), [200, 409])
    assert.equal(await works(use, use.secret!), true)
  })

  test('refused for a public app and for other hours; allowed while the app is off (A15)', async () => {
    const {browser} = await sudoAdmin()
    const open = await register(browser, {type: 'public', name: 'Open', redirectUris: ['http://127.0.0.1/cb']})
    const refused = await browser.post(`/admin/apps/${open.app.clientId}/secret`, {version: open.app.version})
    assert.deepEqual([refused.status, refused.body.message], [400, 'A public app has no secret'])
    const {app, use} = await register(browser)
    for(const overlapHours of [1, -24, 169, '24', null]) {
      assert.equal((await browser.post(`/admin/apps/${app.clientId}/secret`, {version: app.version, overlapHours})).status, 400, String(overlapHours))
    }
    const off = ok(await browser.post(`/admin/apps/${app.clientId}/disable`))
    const {clientSecret} = ok(await browser.post(`/admin/apps/${app.clientId}/secret`, {version: off.version, overlapHours: 0}))
    assert.equal(await works(use, clientSecret), false)
    ok(await browser.post(`/admin/apps/${app.clientId}/enable`))
    assert.deepEqual([await works(use, clientSecret), await works(use, use.secret!)], [true, false])
  })
})

describe('switching an app off and on', () => {
  test('nothing issued before works, also after switching on; people stay allowed and see it (A18)', async () => {
    const {browser} = await sudoAdmin()
    const {app, use} = await register(browser)
    const visitor = await person()
    const tokens = await connect(visitor.browser, use)
    const code = await unusedCode(visitor.browser, use)
    const waiting = await authorize((await person()).browser, use)
    assert.ok(waiting.request)
    const listed = async () => ok(await visitor.browser.get('/auth/apps')).apps[0]
    const before = await listed()

    const off = ok(await browser.post(`/admin/apps/${app.clientId}/disable`))
    assert.deepEqual([off.status, off.people], ['disabled', 1])
    const held = await heldBy(use)
    assert.deepEqual([held.requests.length, held.unusedCodes.length, held.consents.length, held.tokens.length], [0, 0, 1, 0])
    assert.deepEqual(await listed(), {...before, status: 'disabled'})
    assert.equal(before.changedAt, null)
    assert.equal((await authorize(visitor.browser, use)).error, 'invalid_client')
    assert.equal(await userinfo(tokens.accessToken), 401)

    ok(await browser.post(`/admin/apps/${app.clientId}/enable`))
    await assertDead(use, tokens)
    assertRefused(await token(use, code))
    // not asked again
    assert.equal((await token(use, await unusedCode(visitor.browser, use))).status, 200)
    assert.deepEqual(await listed(), before)
  })

  test('twice is a success with one event', async () => {
    const {browser} = await sudoAdmin()
    const {app} = await register(browser)
    for(const [path, status] of [['disable', 'disabled'], ['enable', 'active']]) {
      const [one, two] = await Promise.all([browser, browser.clone()].map((tab) => tab.post(`/admin/apps/${app.clientId}/${path}`)))
      assert.deepEqual([ok(one!).status, ok(two!).status], [status, status])
    }
    assert.deepEqual((await appEvents()).map(({action}) => action), ['app_registered', 'app_disabled', 'app_enabled'])
  })

  test('row 5: 20 Allows, 20 refreshes, disconnects and deletions running while it is switched off: nothing survives, nothing deadlocks', async () => {
    const {browser} = await sudoAdmin()
    const {app, use} = await register(browser)
    const log = captureLogs(logger)
    try {
      const allowing = await Promise.all(Array.from({length: 20}, async () => {
        const {browser: visitor} = await person()
        const visit = await authorize(visitor, use)
        return {visitor, visit}
      }))
      const refreshing = await Promise.all(Array.from({length: 20}, async () => connect((await person()).browser, use)))
      const leaving = await Promise.all(Array.from({length: 10}, async () => {
        const someone = await person()
        return {...someone, tokens: await connect(someone.browser, use), code: await unusedCode(someone.browser, use)}
      }))

      const work: Promise<{status: number, body: any}>[] = []
      const allowed = allowing.map(({visitor, visit}) => allow(visitor, visit.request!))
      const renewed = refreshing.map((tokens) => refresh(use, tokens.refreshToken))
      const redeemed = leaving.map(({code}) => token(use, code))
      const left = leaving.map(({browser: visitor, user}, index) => index % 2 === 0 ? visitor.delete(`/auth/apps/${use.id}`) : visitor.delete('/auth/me', {password: user.password}))
      work.push(...allowed, ...renewed, ...redeemed, ...left, browser.post(`/admin/apps/${app.clientId}/disable`))
      for(const {status, body} of await Promise.all(work)) {
        assert.ok(status < 500, JSON.stringify(body))
      }
      const held = await heldBy(use)
      assert.deepEqual([held.unusedCodes.length, held.tokens.length], [0, 0])
      ok(await browser.post(`/admin/apps/${app.clientId}/enable`))

      const issued = [...refreshing, ...leaving.map(({tokens}) => tokens)]
      for(const result of [...await Promise.all(renewed), ...await Promise.all(redeemed)]) {
        if(result.status === 200) {
          issued.push(tokensFrom(result))
        }
      }
      for(const tokens of issued) {
        await assertDead(use, tokens)
      }
      for(const [index, result] of (await Promise.all(allowed)).entries()) {
        if(result.status === 200) {
          assertRefused(await token(use, allowing[index]!.visit.redeem(new URL(result.body.data.redirectTo).searchParams.get('code')!)))
        }
      }
      assert.doesNotMatch(log.lines.join('\n'), /deadlock/)
    } finally {
      log.restore()
    }
  })

  test('a refresh in progress is waited for, through the real endpoint', async () => {
    const {browser} = await sudoAdmin()
    const {app, use} = await register(browser)
    const tokens = await connect((await person()).browser, use)
    let renewed: ReturnType<typeof refresh> | undefined
    let off: ReturnType<Client['post']> | undefined
    await db.transaction(async (tx) => {
      await tx.select().from(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.clientId, use.id)).for('update')
      renewed = refresh(use, tokens.refreshToken)
      await untilBlocked(1)
      off = browser.post(`/admin/apps/${app.clientId}/disable`)
      await untilBlocked(2)
    })
    ok(await off!)
    const result = await renewed!
    ok(await browser.post(`/admin/apps/${app.clientId}/enable`))
    if(result.status === 200) {
      await assertDead(use, tokensFrom(result))
    } else {
      assertRefused(result)
    }
    assert.equal((await heldBy(use)).tokens.length, 0)
  })
})

describe('being seen', () => {
  test('row 7: a secret appears in one answer, and never in logs, events, emails, the database or a later answer', async () => {
    const log = captureLogs(logger)
    try {
      const {browser} = await sudoAdmin()
      const registered = await browser.post('/admin/apps', shop())
      const {app, clientSecret: first} = registered.body.data
      const renewed = await browser.post(`/admin/apps/${app.clientId}/secret`, {version: app.version})
      const second = ok(renewed).clientSecret
      const answers = [
        await browser.post('/admin/apps', shop({clientId: app.clientId})), await browser.get('/admin/apps'), await browser.get(`/admin/apps/${app.clientId}`),
        await browser.patch(`/admin/apps/${app.clientId}`, {version: ok(renewed).app.version, name: 'Other'}), await browser.post(`/admin/apps/${app.clientId}/disable`),
        await browser.post(`/admin/apps/${app.clientId}/enable`), await browser.get('/admin/activity?limit=100'),
      ]
      await settle()
      const places = {
        answers: JSON.stringify(answers.map(({body, headers}) => [body, [...headers]])), logs: log.lines.join('\n'), emails: JSON.stringify(outbox),
        events: JSON.stringify(await db.select().from(auditEventsTable)),
      }
      for(const [place, text] of Object.entries(places)) {
        assert.ok(text.length > 100, `${place} is empty`)
        for(const value of [first, second, first.slice(14), second.slice(14), sha256(first), sha256(second)]) {
          assert.ok(!text.includes(value), `found in ${place}`)
        }
      }
      const stored = JSON.stringify(await db.select().from(oauthClientsTable))
      assert.ok(!stored.includes(first.slice(14)) && !stored.includes(second.slice(14)))
      assert.equal(JSON.stringify(registered.body).split(first).length, 2)
      assert.equal(JSON.stringify(renewed.body).split(second).length, 2)
      assert.ok(!JSON.stringify(renewed.body).includes(first))
    } finally {
      log.restore()
    }
  })

  test('row 8: when the event can\'t be written, the change is undone, and nobody is mailed', async () => {
    const {browser} = await sudoAdmin()
    const {app, use} = await register(browser)
    const visitor = await person()
    const tokens = await connect(visitor.browser, use)
    const off = await insertApp('Off', {status: 'disabled'})
    await settle()
    forget()
    const before = {apps: await db.select().from(oauthClientsTable).orderBy(oauthClientsTable.id), held: await heldBy(use)}
    await db.execute(sql`alter table audit_events add constraint refuse_apps check (action not like 'app\\_%') not valid`)
    try {
      const path = `/admin/apps/${app.clientId}`
      const attempts = [
        browser.post('/admin/apps', shop({redirectUris: ['https://new.example/cb']})), browser.patch(path, {version: app.version, name: 'Other', scopes: ['openid']}),
        browser.post(`${path}/secret`, {version: app.version, overlapHours: 0}), browser.post(`${path}/disable`), browser.post(`/admin/apps/${off.id}/enable`),
      ]
      for(const attempt of await Promise.all(attempts)) {
        assert.equal(attempt.status, 500)
      }
    } finally {
      await db.execute(sql`alter table audit_events drop constraint refuse_apps`)
    }
    assert.deepEqual({apps: await db.select().from(oauthClientsTable).orderBy(oauthClientsTable.id), held: await heldBy(use)}, before)
    assert.equal((await refresh(use, tokens.refreshToken)).status, 200)
    await settle()
    assert.equal(outbox.length, 0)
  })

  test('row 8, the other way round: when the change can\'t be saved, no event is left behind', async () => {
    const {browser} = await sudoAdmin()
    const {app} = await register(browser)
    const off = await insertApp('Off', {status: 'disabled'})
    await settle()
    forget()
    const before = await appEvents()
    // refuses at the commit, when everything in the transaction has already been written
    await db.execute(sql`create function refuse_app_change() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$`)
    await db.execute(sql`create constraint trigger refuse_app_change after insert or update on oauth_clients deferrable initially deferred for each row execute function refuse_app_change()`)
    try {
      const path = `/admin/apps/${app.clientId}`
      const attempts = [
        browser.post('/admin/apps', shop({redirectUris: ['https://new.example/cb']})), browser.patch(path, {version: app.version, name: 'Other'}),
        browser.post(`${path}/secret`, {version: app.version}), browser.post(`${path}/disable`), browser.post(`/admin/apps/${off.id}/enable`),
      ]
      for(const attempt of await Promise.all(attempts)) {
        assert.equal(attempt.status, 500)
      }
    } finally {
      await db.execute(sql`drop function refuse_app_change() cascade`)
    }
    assert.deepEqual(await appEvents(), before)
    await settle()
    assert.equal(outbox.length, 0)
  })

  test('every verified admin is told when an app is given more, and only then (A22)', async () => {
    const {user, browser} = await sudoAdmin()
    const other = await createAdmin()
    await createUser({role: 'admin', verified: false, email: 'unconfirmed@ckauth.test'})
    await createUser({email: 'ordinary@ckauth.test'})
    // a mail that fails never fails the request, or the next admin's mail
    await createUser({role: 'admin', email: 'broken@mail-fails.test'})
    const told = async (change: Promise<{status: number, body: any}>, message: RegExp | null) => {
      forget()
      const {status, body} = await change
      assert.ok(status < 300, JSON.stringify(body))
      await settle()
      if(message === null) {
        assert.equal(outbox.length, 0)
      } else {
        assert.deepEqual(outbox.map(({to}) => to).sort(), [user.email, other.email].sort())
        assert.match(mailsTo(other.email)[0]!.text, message)
        assert.match(mailsTo(other.email)[0]!.text, new RegExp(user.email.replaceAll('.', '\\.')))
      }
      return body.data.app ?? body.data
    }
    let app = await told(browser.post('/admin/apps', shop()), /"Shop" was registered[\s\S]*https:\/\/shop\.example\/callback/)
    const path = `/admin/apps/${app.clientId}`
    const patch = (change: Record<string, unknown>) => browser.patch(path, {version: app.version, ...change})
    app = await told(patch({name: 'Corner Shop'}), null)
    // how its id tokens are signed gives an app nothing more (spec 09, A4)
    app = await told(patch({idTokenAlg: 'ES256'}), null)
    assert.equal(app.idTokenAlg, 'ES256')
    app = await told(patch({scopes: ['openid']}), null)
    app = await told(patch({scopes: ['openid', 'email']}), /new address or permission[\s\S]*Added: email/)
    app = await told(patch({redirectUris: [CALLBACK, 'https://shop.example/two']}), /Added: https:\/\/shop\.example\/two/)
    app = await told(patch({postLogoutRedirectUris: ['https://shop.example/bye']}), /Added: https:\/\/shop\.example\/bye/)
    app = await told(patch({redirectUris: [CALLBACK]}), null)
    app = await told(browser.post(`${path}/secret`, {version: app.version}), /"Corner Shop" got a new secret/)
    app = await told(browser.post(`${path}/disable`), null)
    app = await told(browser.post(`${path}/enable`), /"Corner Shop" was switched on/)
    await told(browser.post(`${path}/enable`), null)
  })
})

describe('where an app is, on the pages people see (A11)', () => {
  test('the consent screen shows the address the code goes to; the dashboard and the sign-out page never a made-up sector', async () => {
    const {browser} = await sudoAdmin()
    const {use} = await register(browser, {type: 'public', redirectUris: ['http://127.0.0.1/cb', 'com.example.app:/cb'], postLogoutRedirectUris: ['com.example.app:/bye']})
    const visitor = await person()
    const shown = async (redirectUri: string) => {
      const {request} = await authorize(visitor.browser, {...use, redirectUri})
      return ok(await visitor.browser.get(`/oauth/requests/${request}`)).app
    }
    assert.deepEqual(await shown('http://127.0.0.1:4321/cb'), {name: 'Shop', kind: 'device', host: '127.0.0.1'})
    assert.deepEqual(await shown('com.example.app:/cb'), {name: 'Shop', kind: 'mobile', host: 'com.example.app'})
    await connect(visitor.browser, use)
    const [connected] = ok(await visitor.browser.get('/auth/apps')).apps
    assert.deepEqual([connected.kind, connected.host], ['mobile', 'com.example.app'])
    const leaving = await visitor.browser.get(`/oauth/logout/request?${new URLSearchParams({client_id: use.id, post_logout_redirect_uri: 'com.example.app:/bye'})}`)
    assert.deepEqual(ok(leaving).app, {name: 'Shop', kind: 'mobile', host: 'com.example.app'})
  })
})

test('the event of a change made by hand in the same millisecond still moves the version on', async () => {
  const {browser} = await sudoAdmin()
  const future = new Date(Date.now() + 60_000)
  const app = await insertApp('Shop', {updatedAt: future})
  const changed = ok(await browser.patch(`/admin/apps/${app.id}`, {version: future.toISOString(), name: 'Other'}))
  assert.ok(changed.version > future.toISOString())
  assert.equal((await db.select().from(auditEventsTable).where(and(eq(auditEventsTable.action, 'app_updated')))).length, 1)
})

describe('spec 09: which algorithm signs an app\'s ID tokens', () => {
  const algOf = (token: string) => jose.decodeProtectedHeader(token).alg

  test('row 3: an app\'s ID token algorithm is ES256 in a row without one, and RS256 registered without one', async () => {
    const inserted = await insertApp('Old')
    assert.equal((await storedApp(inserted.id)).idTokenAlg, 'ES256')
    const {browser} = await sudoAdmin()
    const {app} = await register(browser)
    assert.equal(app.idTokenAlg, 'RS256')
    assert.equal((await storedApp(app.clientId)).idTokenAlg, 'RS256')
  })

  test('row 12: registered with either algorithm and changed: one event with both values, and the next refresh follows', async () => {
    const {user, browser} = await sudoAdmin()
    const {app: other} = await register(browser, {name: 'Other', redirectUris: ['https://other.example/callback'], idTokenAlg: 'RS256'})
    assert.equal(other.idTokenAlg, 'RS256')
    const {app, use} = await register(browser, {idTokenAlg: 'ES256'})
    assert.equal(app.idTokenAlg, 'ES256')
    assert.deepEqual((await appEvents()).map(({details}) => details!.idTokenAlg), ['RS256', 'ES256'])

    const visitor = await person()
    const first = await connect(visitor.browser, use)
    const [stored] = await db.select().from(oauthRefreshTokensTable)

    let {version} = app
    let refreshToken = first.refreshToken
    for(const [idTokenAlg, previousIdTokenAlg] of [['RS256', 'ES256'], ['ES256', 'RS256']] as const) {
      const next = ok(await browser.patch(`/admin/apps/${app.clientId}`, {version, idTokenAlg}))
      assert.equal(next.idTokenAlg, idTokenAlg)
      assert.ok(next.version > version)
      const events = await appEvents()
      assert.deepEqual([events.at(-1)!.action, events.at(-1)!.actorId, events.at(-1)!.details], ['app_updated', user.id, {clientId: app.clientId, name: 'Shop', idTokenAlg, previousIdTokenAlg}])
      // nothing is ended: the same refresh token family, now answered with the other algorithm
      const answer = await refresh(use, refreshToken)
      assert.equal(answer.status, 200, JSON.stringify(answer.body))
      assert.deepEqual([algOf(answer.body.id_token), algOf(answer.body.access_token)], [idTokenAlg, 'ES256'])
      refreshToken = answer.body.refresh_token
      // saved again as it is: no change, no event
      assert.deepEqual(ok(await browser.patch(`/admin/apps/${app.clientId}`, {version: next.version, idTokenAlg})), next)
      assert.equal((await appEvents()).length, events.length)
      // the copy from before the change is refused
      const late = await browser.patch(`/admin/apps/${app.clientId}`, {version, idTokenAlg: previousIdTokenAlg})
      assert.deepEqual([late.status, late.body.code], [409, 'APP_CHANGED'])
      version = next.version
    }
    const families = new Set((await db.select().from(oauthRefreshTokensTable)).map(({familyId}) => familyId))
    assert.deepEqual([...families], [stored!.familyId])
  })

  test('row 12: a code from before the change is redeemed after it, for an ID token signed the new way', async () => {
    const {browser} = await sudoAdmin()
    const {app, use} = await register(browser)
    const visitor = await person()
    await connect(visitor.browser, use)
    const code = await unusedCode(visitor.browser, use)
    ok(await browser.patch(`/admin/apps/${app.clientId}`, {version: app.version, idTokenAlg: 'ES256'}))
    const answer = await token(use, code)
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.equal(algOf(answer.body.id_token), 'ES256')
  })

  test('row 12: another value is refused, and so is a change without sudo mode', async () => {
    const {browser} = await sudoAdmin()
    const {app} = await register(browser)
    const before = await storedApp(app.clientId)
    for(const idTokenAlg of ['PS256', 'HS256', 'none', 'rs256', '', null]) {
      for(const refused of [await browser.patch(`/admin/apps/${app.clientId}`, {version: app.version, idTokenAlg}), await browser.post('/admin/apps', shop({redirectUris: ['https://new.example/cb'], idTokenAlg}))]) {
        assert.equal(refused.status, 400, String(idTokenAlg))
        assert.match(refused.body.message, /^Invalid input fields: idTokenAlg: /)
      }
    }
    const unconfirmed = await signIn(baseUrl, await createAdmin())
    const result = await unconfirmed.patch(`/admin/apps/${app.clientId}`, {version: app.version, idTokenAlg: 'ES256'})
    assert.deepEqual([result.status, result.body.code], [403, 'REAUTH_REQUIRED'])
    assert.deepEqual(await storedApp(app.clientId), before)
    assert.equal((await appEvents()).length, 1)
  })
})
