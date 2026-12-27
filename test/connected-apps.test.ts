import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { beforeEach, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { auditEventsTable, oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable, oauthSubjectsTable, sessionsTable, usersTable } from '../src/db/schema.js'
import { Client, createUser, resetDatabase, sha256, signIn, startApp } from './helpers.js'

// GET /auth/apps and DELETE /auth/apps/:clientId (docs/specs/05-connected-apps.md; docs/OIDC.md, rules 18, 19, 24, 30).
// "row n" is the spec's pass-or-fail table. the forced races hold a row lock of their own and wait until postgres says the
// request is blocked on it, so the bad order happens every time, not by luck
const baseUrl = await startApp()

beforeEach(resetDatabase)

const SECRET = 'shop-secret'
const ALL_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const

type Person = Awaited<ReturnType<typeof createUser>>
type App = {id: string, redirectUri: string}

async function registerApp(name = 'Shop', values: Partial<typeof oauthClientsTable.$inferInsert> = {}): Promise<App> {
  const host = `${name.toLowerCase()}.example`
  const redirectUri = `https://${host}/callback`
  const [app] = await db.insert(oauthClientsTable).values({
    name, type: 'confidential', secretHash: sha256(SECRET), redirectUris: [redirectUri], allowedScopes: [...ALL_SCOPES], sector: host, ...values,
  }).returning({id: oauthClientsTable.id})
  assert.ok(app)
  return {id: app.id, redirectUri}
}

let ipCount = 0

// an app's server posting to /oauth/token, each time from its own address, so refusals never add up to the per-ip limit
async function token(app: App, form: Record<string, string>) {
  ipCount += 1
  const response = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: {'x-forwarded-for': `10.211.${ipCount >> 8}.${ipCount & 255}`, 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`${app.id}:${SECRET}`).toString('base64')}`},
    body: new URLSearchParams(form).toString(),
  })
  return {status: response.status, body: await response.json() as any}
}

const refresh = (app: App, refreshToken: string) => token(app, {grant_type: 'refresh_token', refresh_token: refreshToken})
const userinfo = async (accessToken: string) => (await fetch(`${baseUrl}/oauth/userinfo`, {headers: {authorization: `Bearer ${accessToken}`}})).status

// where /authorize sends this browser: back to the app with a code, or to the consent screen with a request
async function authorize(browser: Client, app: App, scopes: readonly string[] = ALL_SCOPES) {
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    response_type: 'code', client_id: app.id, redirect_uri: app.redirectUri, scope: scopes.join(' '), state: 's',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })
  const {location} = await browser.navigate(`/oauth/authorize?${query}`)
  assert.ok(location)
  const redeem = (code: string) => ({grant_type: 'authorization_code', code, redirect_uri: app.redirectUri, code_verifier: verifier})
  return {location, request: location.searchParams.get('request'), code: location.searchParams.get('code'), redeem}
}

const allow = (browser: Client, request: string) => browser.post(`/oauth/requests/${request}/consent`, {allow: true})

// the whole first visit, through the consent screen, ending in tokens
async function connect(browser: Client, app: App) {
  const visit = await authorize(browser, app)
  assert.ok(visit.request, 'the consent screen did not show')
  const allowed = await allow(browser, visit.request)
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body))
  const code = new URL(allowed.body.data.redirectTo).searchParams.get('code')
  assert.ok(code)
  return tokensFrom(await token(app, visit.redeem(code)))
}

function tokensFrom(result: Awaited<ReturnType<typeof token>>) {
  assert.equal(result.status, 200, JSON.stringify(result.body))
  const {sub} = JSON.parse(Buffer.from(result.body.id_token.split('.')[1], 'base64url').toString())
  return {accessToken: result.body.access_token as string, refreshToken: result.body.refresh_token as string, sub: sub as string}
}

// a code the app hasn't redeemed yet, for a person who already allowed it
async function unusedCode(browser: Client, app: App) {
  const visit = await authorize(browser, app)
  assert.ok(visit.code, 'no code')
  return visit.redeem(visit.code)
}

async function person() {
  const user = await createUser({firstName: 'Asha'})
  return {user, browser: await signIn(baseUrl, user)}
}

const listOf = async (browser: Client) => {
  const result = await browser.get('/auth/apps')
  assert.equal(result.status, 200, JSON.stringify(result.body))
  return result.body.data as {available: boolean, apps: any[]}
}
const disconnect = (browser: Client, clientId: string) => browser.delete(`/auth/apps/${clientId}`)
const rowsOf = async (user: Person, app: App) => ({
  consents: await db.select().from(oauthConsentsTable).where(and(eq(oauthConsentsTable.userId, user.id), eq(oauthConsentsTable.clientId, app.id))),
  codes: await db.select().from(oauthCodesTable).where(and(eq(oauthCodesTable.userId, user.id), eq(oauthCodesTable.clientId, app.id))),
  tokens: await db.select().from(oauthRefreshTokensTable).where(and(eq(oauthRefreshTokensTable.userId, user.id), eq(oauthRefreshTokensTable.clientId, app.id))),
})
const revokedEvents = () => db.select().from(auditEventsTable).where(eq(auditEventsTable.action, 'consent_revoked'))

function assertDisconnected(result: Awaited<ReturnType<typeof disconnect>>, clientId: string) {
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.deepEqual(result.body, {success: true, message: 'App disconnected successfully', data: {clientId}})
}

function assertRefused(result: Awaited<ReturnType<typeof token>>) {
  assert.equal(result.status, 400, JSON.stringify(result.body))
  assert.equal(result.body.error, 'invalid_grant')
}

// resolves once this many of the app's queries are waiting for a lock someone holds
async function untilBlocked(count: number) {
  for(const deadline = Date.now() + 5000; Date.now() < deadline;) {
    const {rows} = await db.execute<{waiting: number}>(sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)
    if(Number(rows[0]?.waiting) >= count) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`never saw ${count} blocked queries`)
}

describe('GET /auth/apps', () => {
  test('the person\'s own apps, newest first, with exactly the fields the page needs (C1, C9)', async () => {
    const {user, browser} = await person()
    const [older, newer, off] = [await registerApp('Older'), await registerApp('Newer'), await registerApp('Off', {status: 'disabled'})]
    const at = (day: number) => new Date(Date.UTC(2026, 11, day))
    await db.insert(oauthConsentsTable).values([
      {userId: user.id, clientId: older.id, scopes: ['openid', 'email'], createdAt: at(1), updatedAt: at(20)},
      {userId: user.id, clientId: newer.id, scopes: [...ALL_SCOPES], createdAt: at(3), updatedAt: null},
      {userId: user.id, clientId: off.id, scopes: ['openid'], createdAt: at(2), updatedAt: null},
    ])
    assert.deepEqual(await listOf(browser), {available: true, apps: [
      {clientId: newer.id, name: 'Newer', host: 'newer.example', kind: 'web', status: 'active', scopes: [...ALL_SCOPES], allowedAt: at(3).toISOString(), changedAt: null},
      {clientId: off.id, name: 'Off', host: 'off.example', kind: 'web', status: 'disabled', scopes: ['openid'], allowedAt: at(2).toISOString(), changedAt: null},
      {clientId: older.id, name: 'Older', host: 'older.example', kind: 'web', status: 'active', scopes: ['openid', 'email'], allowedAt: at(1).toISOString(), changedAt: at(20).toISOString()},
    ]})
  })

  test('a new permission has never changed; allowing the app more gives it a date, and keeps the first one', async () => {
    const {browser} = await person()
    const app = await registerApp('Shop', {allowedScopes: ['openid', 'email', 'offline_access']})
    const narrow = await authorize(browser, app, ['openid'])
    await allow(browser, narrow.request!)
    const [first] = (await listOf(browser)).apps
    assert.deepEqual([first.scopes, first.changedAt], [['openid'], null])

    const wider = await authorize(browser, app, ['openid', 'email'])
    await allow(browser, wider.request!)
    const [second] = (await listOf(browser)).apps
    assert.deepEqual([second.scopes, second.allowedAt], [['openid', 'email'], first.allowedAt])
    assert.ok(new Date(second.changedAt) > new Date(second.allowedAt))
  })

  test('nobody sees anyone else\'s, an admin included (rule 30)', async () => {
    const {user} = await person()
    const app = await registerApp()
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId: app.id, scopes: ['openid']})
    for(const role of ['user', 'admin'] as const) {
      const other = await signIn(baseUrl, await createUser({role}))
      assert.deepEqual((await listOf(other)).apps, [], role)
      assert.deepEqual((await other.get(`/auth/apps?userId=${user.id}`)).body.data.apps, [], role)
    }
    assert.equal((await new Client(baseUrl).get('/auth/apps')).status, 401)
  })

  test('with the feature switched off: said so, and a permission given earlier can still be seen and withdrawn', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId: app.id, scopes: ['openid']})
    const saved = process.env.OIDC_ENABLED
    process.env.OIDC_ENABLED = 'false'
    try {
      const {available, apps} = await listOf(browser)
      assert.equal(available, false)
      assert.equal(apps.length, 1)
      assertDisconnected(await disconnect(browser, app.id), app.id)
      assert.deepEqual(await listOf(browser), {available: false, apps: []})
    } finally {
      process.env.OIDC_ENABLED = saved
    }
  })
})

describe('DELETE /auth/apps/:clientId', () => {
  test('row 1: at once, refresh, /userinfo and an unused code are refused; one event says who and why', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    const phone = await connect(browser, app)
    const laptop = tokensFrom(await token(app, await unusedCode(browser, app)))
    const unused = await unusedCode(browser, app)
    assert.equal(await userinfo(phone.accessToken), 200)

    assertDisconnected(await disconnect(browser, app.id), app.id)

    // looked at first: a refused refresh would clean up a token left behind, and hide that it was
    const left = await rowsOf(user, app)
    assert.equal(left.consents.length, 0)
    assert.equal(left.tokens.length, 0)
    // the two used codes stay for a day, to recognise a copied one
    assert.deepEqual(left.codes.map((code) => code.usedAt !== null), [true, true])

    for(const tokens of [phone, laptop]) {
      assertRefused(await refresh(app, tokens.refreshToken))
      assert.equal(await userinfo(tokens.accessToken), 401)
    }
    assertRefused(await token(app, unused))
    assert.deepEqual((await listOf(browser)).apps, [])

    const events = await revokedEvents()
    assert.equal(events.length, 1)
    assert.equal(events[0]?.actorId, user.id)
    assert.equal(events[0]?.targetId, user.id)
    assert.deepEqual(events[0]?.details, {clientId: app.id, reason: 'user'})
    // it was a choice, not a theft
    assert.equal((await db.select().from(auditEventsTable).where(eq(auditEventsTable.action, 'token_reuse_detected'))).length, 0)
  })

  test('row 2: another person\'s consent to the app, this person\'s other apps and the ckauth session keep working', async () => {
    const {user, browser} = await person()
    const [shop, clinic] = [await registerApp('Shop'), await registerApp('Clinic')]
    await connect(browser, shop)
    const kept = await connect(browser, clinic)
    const keptCode = await unusedCode(browser, clinic)
    const someone = await person()
    const theirs = await connect(someone.browser, shop)
    const theirCode = await unusedCode(someone.browser, shop)

    assertDisconnected(await disconnect(browser, shop.id), shop.id)

    for(const [app, tokens, code] of [[clinic, kept, keptCode], [shop, theirs, theirCode]] as const) {
      assert.equal(await userinfo(tokens.accessToken), 200)
      assert.equal((await refresh(app, tokens.refreshToken)).status, 200)
      assert.equal((await token(app, code)).status, 200)
    }
    assert.deepEqual((await listOf(browser)).apps.map((app) => app.clientId), [clinic.id])
    assert.equal((await db.select().from(sessionsTable).where(eq(sessionsTable.userId, user.id))).length, 1)
    assert.equal((await browser.get('/auth/me')).status, 200)
  })

  test('row 5: connecting again asks again, finds the same sub, and nothing from before comes back to life', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    const before = await connect(browser, app)
    assertDisconnected(await disconnect(browser, app.id), app.id)
    assert.equal((await db.select().from(oauthSubjectsTable).where(eq(oauthSubjectsTable.userId, user.id))).length, 1)

    // connect() fails unless the consent screen shows
    const after = await connect(browser, app)
    assert.equal(after.sub, before.sub)
    assert.equal(await userinfo(after.accessToken), 200)
    assert.equal(await userinfo(before.accessToken), 401)
    assertRefused(await refresh(app, before.refreshToken))
    assert.equal((await refresh(app, after.refreshToken)).status, 200)
  })

  test('row 5: a silent sign-in (prompt=none) is told consent_required', async () => {
    const {browser} = await person()
    const app = await registerApp()
    await connect(browser, app)
    assertDisconnected(await disconnect(browser, app.id), app.id)
    const challenge = createHash('sha256').update('x').digest('base64url')
    const query = new URLSearchParams({response_type: 'code', client_id: app.id, redirect_uri: app.redirectUri, scope: 'openid', state: 's', code_challenge: challenge, code_challenge_method: 'S256', prompt: 'none'})
    assert.equal((await browser.navigate(`/oauth/authorize?${query}`)).location?.searchParams.get('error'), 'consent_required')
  })

  test('row 6: from a sibling site, or signed out: refused, and nothing is removed', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    const tokens = await connect(browser, app)
    const foreignPages: Record<string, string>[] = [{'sec-fetch-site': 'same-site'}, {'sec-fetch-site': 'cross-site'}, {origin: 'https://sibling.chiragdev.com'}]
    for(const headers of foreignPages) {
      const sibling = browser.clone()
      sibling.browserHeaders = headers
      assert.equal((await disconnect(sibling, app.id)).status, 403, JSON.stringify(headers))
    }
    assert.equal((await disconnect(new Client(baseUrl), app.id)).status, 401)
    const signedOut = browser.clone()
    await browser.post('/auth/logout')
    assert.equal((await disconnect(signedOut, app.id)).status, 401)

    assert.equal((await rowsOf(user, app)).consents.length, 1)
    assert.equal(await userinfo(tokens.accessToken), 200)
    assert.equal((await revokedEvents()).length, 0)
  })

  test('row 7: an unknown app and one never allowed give the same success and no event; a malformed id is a 400', async () => {
    const {user, browser} = await person()
    const allowedBySomeoneElse = await registerApp()
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId: allowedBySomeoneElse.id, scopes: ['openid']})
    // an admin has no more say over someone else's apps than anyone
    const admin = await signIn(baseUrl, await createUser({role: 'admin'}))
    const unknown = randomUUID()
    for(const other of [admin, await signIn(baseUrl, await createUser())]) {
      assertDisconnected(await disconnect(other, unknown), unknown)
      assertDisconnected(await disconnect(other, allowedBySomeoneElse.id), allowedBySomeoneElse.id)
    }
    assert.equal((await rowsOf(user, allowedBySomeoneElse)).consents.length, 1)
    for(const bad of ['shop', '123', `${unknown}x`, '%27%20or%201=1', '%00']) {
      const result = await disconnect(browser, bad)
      assert.equal(result.status, 400, bad)
      assert.match(result.body.message, /^Invalid input fields: clientId: /)
    }
    assert.equal((await revokedEvents()).length, 0)
  })

  test('an app ckauth switched off can be disconnected too (C9), and stays disconnected when it is switched on again', async () => {
    const {browser} = await person()
    const app = await registerApp()
    const tokens = await connect(browser, app)
    await db.update(oauthClientsTable).set({status: 'disabled'}).where(eq(oauthClientsTable.id, app.id))
    assertDisconnected(await disconnect(browser, app.id), app.id)
    await db.update(oauthClientsTable).set({status: 'active'}).where(eq(oauthClientsTable.id, app.id))
    assert.equal(await userinfo(tokens.accessToken), 401)
    assertRefused(await refresh(app, tokens.refreshToken))
    assert.equal((await revokedEvents()).length, 1)
  })

  test('the event and the removal stand or fall together', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    await connect(browser, app)
    await db.execute(sql`alter table audit_events add constraint refuse_all check (action <> 'consent_revoked') not valid`)
    try {
      assert.equal((await disconnect(browser, app.id)).status, 500)
    } finally {
      await db.execute(sql`alter table audit_events drop constraint refuse_all`)
    }
    const left = await rowsOf(user, app)
    assert.equal(left.consents.length, 1)
    assert.equal(left.tokens.length, 1)
  })

  test('another site can\'t use up the limit: it\'s refused before it counts', async () => {
    const {browser} = await person()
    const app = await registerApp()
    await connect(browser, app)
    const sibling = browser.clone()
    sibling.browserHeaders = {'sec-fetch-site': 'same-site'}
    for(let index = 0; index < 31; index++) {
      assert.equal((await disconnect(sibling, app.id)).status, 403)
    }
    assertDisconnected(await disconnect(browser, app.id), app.id)
  })

  test('30 per hour, per person', async () => {
    const {browser} = await person()
    for(let index = 0; index < 30; index++) {
      assert.equal((await disconnect(browser, randomUUID())).status, 200, `request ${index + 1}`)
    }
    assert.equal((await disconnect(browser, randomUUID())).status, 429)
    // reading the list never runs out, and nobody else is affected
    assert.equal((await browser.get('/auth/apps')).status, 200)
    assert.equal((await disconnect((await person()).browser, randomUUID())).status, 200)
  })
})

describe('disconnecting races', () => {
  test('row 3: refreshes running while the app is disconnected, 50 rounds, leave no working token', async () => {
    const app = await registerApp()
    for(let round = 0; round < 50; round++) {
      const {user, browser} = await person()
      const tokens = await connect(browser, app)
      const [removed, renewed] = await Promise.all([disconnect(browser, app.id), refresh(app, tokens.refreshToken)])
      assertDisconnected(removed, app.id)
      assert.equal((await rowsOf(user, app)).tokens.length, 0, `round ${round + 1}: a token was left`)
      assert.ok(renewed.status === 200 || renewed.status === 400, JSON.stringify(renewed.body))
      const held = [tokens]
      if(renewed.status === 200) {
        held.push(tokensFrom(renewed))
      }
      for(const each of held) {
        assertRefused(await refresh(app, each.refreshToken))
        assert.equal(await userinfo(each.accessToken), 401)
      }
    }
    assert.equal((await revokedEvents()).length, 50)
  })

  test('row 3, forced: a refresh that commits during the disconnect leaves no token behind', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    await connect(browser, app)
    const [current] = (await rowsOf(user, app)).tokens
    let removing: ReturnType<typeof disconnect> | undefined
    // what a refresh does, held open: the old token is spent and its successor added, not yet committed
    await db.transaction(async (tx) => {
      await tx.update(oauthRefreshTokensTable).set({usedAt: sql`now()`}).where(eq(oauthRefreshTokensTable.id, current!.id))
      await tx.execute(sql`insert into oauth_refresh_tokens (token_hash, family_id, client_id, user_id, grant_id, scopes, auth_time, expires_at, idle_expires_at)
        select ${sha256('successor')}, family_id, client_id, user_id, grant_id, scopes, auth_time, expires_at, idle_expires_at from oauth_refresh_tokens where id = ${current!.id}`)
      removing = disconnect(browser, app.id)
      await untilBlocked(1)
    })
    assertDisconnected(await removing!, app.id)
    assert.equal((await rowsOf(user, app)).tokens.length, 0, 'the new token survived')
  })

  test('a code being redeemed during the disconnect: its tokens don\'t work, and none is left', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    await connect(browser, app)
    const code = await unusedCode(browser, app)
    let redeeming: ReturnType<typeof token> | undefined
    let removing: ReturnType<typeof disconnect> | undefined
    await db.transaction(async (tx) => {
      // the redemption waits here with its code, and the disconnect joins the queue behind it
      await tx.select().from(oauthCodesTable).where(eq(oauthCodesTable.codeHash, sha256(code.code))).for('update')
      redeeming = token(app, code)
      await untilBlocked(1)
      removing = disconnect(browser, app.id)
      await untilBlocked(2)
    })
    assertDisconnected(await removing!, app.id)
    const redeemed = await redeeming!
    assert.equal((await rowsOf(user, app)).tokens.length, 0)
    if(redeemed.status === 200) {
      const tokens = tokensFrom(redeemed)
      assert.equal(await userinfo(tokens.accessToken), 401)
      assertRefused(await refresh(app, tokens.refreshToken))
    } else {
      assertRefused(redeemed)
    }
  })

  test('row 4: two at once both succeed, with one event', async () => {
    const {browser} = await person()
    const app = await registerApp()
    await connect(browser, app)
    const secondTab = browser.clone()
    let both: ReturnType<typeof disconnect>[] = []
    await db.transaction(async (tx) => {
      // both have started, and wait for the same consent
      await tx.select().from(oauthConsentsTable).where(eq(oauthConsentsTable.clientId, app.id)).for('update')
      both = [disconnect(browser, app.id), disconnect(secondTab, app.id)]
      await untilBlocked(2)
    })
    for(const result of await Promise.all(both)) {
      assertDisconnected(result, app.id)
    }
    assert.equal((await revokedEvents()).length, 1)
  })

  test('an Allow running in another tab is waited for, so what it saved goes too', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    await connect(browser, app)
    let removing: ReturnType<typeof disconnect> | undefined
    // what an Allow does, held open: the consent's row, then a new code
    const [consent] = (await rowsOf(user, app)).consents
    await db.transaction(async (tx) => {
      await tx.select().from(oauthConsentsTable).where(eq(oauthConsentsTable.grantId, consent!.grantId)).for('update')
      removing = disconnect(browser, app.id)
      await untilBlocked(1)
      await tx.insert(oauthCodesTable).values({
        codeHash: sha256('late'), clientId: app.id, userId: user.id, grantId: consent!.grantId, redirectUri: app.redirectUri,
        codeChallenge: 'a'.repeat(43), scopes: ['openid'], authTime: new Date(), expiresAt: sql`now() + interval '60 seconds'`,
      })
    })
    assertDisconnected(await removing!, app.id)
    assert.equal((await rowsOf(user, app)).codes.filter((code) => code.usedAt === null).length, 0)
  })

  test('a consent screen left open in another tab can still be answered: a new permission, not the old one back', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    const before = await connect(browser, app)
    // open in another tab since before the disconnect
    await db.update(oauthConsentsTable).set({scopes: ['openid']}).where(eq(oauthConsentsTable.userId, user.id))
    const waiting = await authorize(browser, app)
    assert.ok(waiting.request)
    assertDisconnected(await disconnect(browser, app.id), app.id)
    // neither looking at the screen again nor continuing after a sign-in connects anything: only Allow does
    assert.equal((await browser.get(`/oauth/requests/${waiting.request}`)).status, 200)
    const next = await browser.post(`/oauth/requests/${waiting.request}/continue`)
    assert.match(next.body.data.redirectTo, /\/authorize\/consent\?request=/)
    assert.deepEqual((await listOf(browser)).apps, [])

    assert.equal((await allow(browser, waiting.request)).status, 200)
    assert.equal(await userinfo(before.accessToken), 401)
    assert.equal((await listOf(browser)).apps.length, 1)
  })

  test('a sign-in already on its way when the app is disconnected asks, instead of going through on the old permission', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    await connect(browser, app)
    // signed out here, the app sends the person to sign in; the permission still stands
    await browser.post('/auth/logout')
    const waiting = await authorize(browser, app)
    const id = waiting.location.searchParams.get('continue')
    assert.ok(id)
    const phone = await signIn(baseUrl, user)
    assertDisconnected(await disconnect(phone, app.id), app.id)

    assert.equal((await browser.post('/auth/sign-in', {email: user.email, password: user.password})).status, 200)
    const next = await browser.post(`/oauth/requests/${id}/continue`)
    assert.match(next.body.data.redirectTo, /\/authorize\/consent\?request=/)
    assert.deepEqual((await listOf(browser)).apps, [])
  })

  test('deleting the account at the same moment: they take turns instead of blocking each other', async () => {
    const {user, browser} = await person()
    const app = await registerApp()
    await connect(browser, app)
    const code = await unusedCode(browser, app)
    let deleting: ReturnType<Client['delete']> | undefined
    let removing: ReturnType<typeof disconnect> | undefined
    await db.transaction(async (tx) => {
      // the account's delete removes codes before consents, and waits here with the consent still to come
      await tx.select().from(oauthCodesTable).where(eq(oauthCodesTable.codeHash, sha256(code.code))).for('update')
      deleting = browser.clone().delete('/auth/me', {password: user.password})
      await untilBlocked(1)
      removing = disconnect(browser, app.id)
      await untilBlocked(2)
    })
    assert.equal((await deleting!).status, 200, JSON.stringify((await deleting!).body))
    assertDisconnected(await removing!, app.id)
    assert.equal((await db.select().from(usersTable).where(eq(usersTable.id, user.id))).length, 0)
  })
})
