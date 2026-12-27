import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable, oauthRequestsTable } from '../src/db/schema.js'
import { Client, createUser, sha256, signIn } from './helpers.js'

// an app that signs people in through ckauth, as its server and its visitors' browsers would, for the tests about changing
// apps. secret null is a public app
export type App = {id: string, redirectUri: string, secret: string | null}
export type Tokens = {accessToken: string, refreshToken: string, sub: string}

export const ALL_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const
const SECRET = 'shop-secret'

// straight into the database, for a test that isn't about registering
export async function insertApp(name = 'Shop', values: Partial<typeof oauthClientsTable.$inferInsert> = {}): Promise<App> {
  const host = `${name.toLowerCase()}.example`
  const redirectUri = values.redirectUris?.[0] ?? `https://${host}/callback`
  const secret = values.type === 'public' ? null : SECRET
  const [app] = await db.insert(oauthClientsTable).values({
    name, type: 'confidential', secretHash: secret && sha256(secret), redirectUris: [redirectUri], allowedScopes: [...ALL_SCOPES], sector: host, ...values,
  }).returning({id: oauthClientsTable.id})
  assert.ok(app)
  return {id: app.id, redirectUri, secret}
}

let ipCount = 0

export function oidcApp(baseUrl: string) {
  // each call from its own address, so refusals never add up to the per-ip limit
  async function token(app: App, form: Record<string, string>, headers: Record<string, string> = {}) {
    ipCount += 1
    const identity: Record<string, string> = app.secret === null ? {} : {authorization: `Basic ${Buffer.from(`${app.id}:${app.secret}`).toString('base64')}`}
    const response = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: {'x-forwarded-for': `10.${212 + (ipCount >> 16)}.${(ipCount >> 8) & 255}.${ipCount & 255}`, 'content-type': 'application/x-www-form-urlencoded', ...identity, ...headers},
      body: new URLSearchParams(app.secret === null ? {client_id: app.id, ...form} : form).toString(),
    })
    return {status: response.status, body: await response.json() as any, headers: response.headers}
  }

  const refresh = (app: App, refreshToken: string) => token(app, {grant_type: 'refresh_token', refresh_token: refreshToken})
  const userinfo = async (accessToken: string) => (await fetch(`${baseUrl}/oauth/userinfo`, {headers: {authorization: `Bearer ${accessToken}`}})).status

  // where /authorize sends this browser: back to the app with a code, to a page of ckauth's, or to the error page
  async function authorize(browser: Client, app: App, extra: Record<string, string> = {}) {
    const verifier = randomBytes(32).toString('base64url')
    const query = new URLSearchParams({
      response_type: 'code', client_id: app.id, redirect_uri: app.redirectUri, scope: ALL_SCOPES.join(' '), state: 's',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', ...extra,
    })
    const {location} = await browser.navigate(`/oauth/authorize?${query}`)
    assert.ok(location)
    const redeem = (code: string) => ({grant_type: 'authorization_code', code, redirect_uri: query.get('redirect_uri')!, code_verifier: verifier})
    return {location, request: location.searchParams.get('request'), code: location.searchParams.get('code'), error: location.searchParams.get('error'), redeem}
  }

  const allow = (browser: Client, request: string) => browser.post(`/oauth/requests/${request}/consent`, {allow: true})

  // the whole first visit, through the consent screen, ending in tokens
  async function connect(browser: Client, app: App, extra: Record<string, string> = {}) {
    const visit = await authorize(browser, app, extra)
    assert.ok(visit.request, `the consent screen did not show: ${visit.location}`)
    const allowed = await allow(browser, visit.request)
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body))
    const code = new URL(allowed.body.data.redirectTo).searchParams.get('code')
    assert.ok(code)
    return tokensFrom(await token(app, visit.redeem(code)))
  }

  // a code the app hasn't redeemed yet, for a person who already allowed it
  async function unusedCode(browser: Client, app: App) {
    const visit = await authorize(browser, app)
    assert.ok(visit.code, `no code: ${visit.location}`)
    return visit.redeem(visit.code)
  }

  async function person() {
    const user = await createUser({firstName: 'Asha'})
    return {user, browser: await signIn(baseUrl, user)}
  }

  // nothing this app holds works: neither token, looked at from outside
  async function assertDead(app: App, tokens: Tokens) {
    assert.equal(await userinfo(tokens.accessToken), 401)
    assertRefused(await refresh(app, tokens.refreshToken))
  }

  return {token, refresh, userinfo, authorize, allow, connect, unusedCode, person, assertDead}
}

type TokenAnswer = {status: number, body: any}

export function tokensFrom(result: TokenAnswer): Tokens {
  assert.equal(result.status, 200, JSON.stringify(result.body))
  const {sub} = JSON.parse(Buffer.from(result.body.id_token.split('.')[1], 'base64url').toString())
  return {accessToken: result.body.access_token, refreshToken: result.body.refresh_token, sub}
}

export function assertRefused(result: TokenAnswer) {
  assert.equal(result.status, 400, JSON.stringify(result.body))
  assert.equal(result.body.error, 'invalid_grant')
}

// what the database holds for one app
export async function heldBy(app: App) {
  return {
    requests: await db.select().from(oauthRequestsTable).where(eq(oauthRequestsTable.clientId, app.id)),
    unusedCodes: await db.select().from(oauthCodesTable).where(and(eq(oauthCodesTable.clientId, app.id), sql`used_at is null`)),
    consents: await db.select().from(oauthConsentsTable).where(eq(oauthConsentsTable.clientId, app.id)),
    tokens: await db.select().from(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.clientId, app.id)),
  }
}

// resolves once this many of the app's queries are waiting for a lock someone holds
export async function untilBlocked(count: number) {
  for(const deadline = Date.now() + 5000; Date.now() < deadline;) {
    const {rows} = await db.execute<{waiting: number}>(sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)
    if(Number(rows[0]?.waiting) >= count) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`never saw ${count} blocked queries`)
}
