import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { beforeEach, describe, test } from 'node:test'
import pg from 'pg'
import { eq, sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { auditEventsTable, oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRequestsTable, sessionsTable } from '../src/db/schema.js'
import { sessionOf } from '../src/app/oauth/browser.js'
import { holdApp, issueCode } from '../src/app/oauth/grant.js'
import { allowRequest, Client, createAdmin, createUser, freshCode, resetDatabase, sha256, signIn, startApp } from './helpers.js'

// the pending /authorize request after sign-in: GET /oauth/requests/:id, POST …/continue and POST …/consent
// (docs/OIDC.md, steps 3–5, rules 10, 11, 20–22, 24, 29). the negative cases come first, and each checks what was left
// behind as well as the answer: a refused call must leave the request, and issue no code or consent
const baseUrl = await startApp()

beforeEach(resetDatabase)

const ISSUER = 'http://ckauth.test'
const REDIRECT_URI = 'https://shop.example/callback'
const CHALLENGE = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url')
const NOT_FOUND = 'This sign-in request has expired or was started in another browser'

async function registerApp(values: Partial<typeof oauthClientsTable.$inferInsert> = {}) {
  const [app] = await db.insert(oauthClientsTable).values({
    name: 'Shop', type: 'confidential', secretHash: sha256('shop-secret'), redirectUris: [REDIRECT_URI],
    allowedScopes: ['openid', 'profile', 'email', 'offline_access'], sector: 'shop.example', ...values,
  }).returning({id: oauthClientsTable.id})
  assert.ok(app)
  return app.id
}

function authorizePath(clientId: string, extra: Record<string, string> = {}) {
  return `/oauth/authorize?${new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT_URI, scope: 'openid email',
    state: 'af0ifjsldkj', nonce: 'n-0S6_WzA2Mj', code_challenge: CHALLENGE, code_challenge_method: 'S256', ...extra,
  })}`
}

// a signed-out browser starts at the app, is sent to sign-in with the request's id, and signs in: the usual first visit
async function signedOutStart(extra: Record<string, string> = {}) {
  const clientId = await registerApp()
  const user = await createUser({firstName: 'Asha'})
  const browser = new Client(baseUrl)
  const started = await browser.navigate(authorizePath(clientId, extra))
  assert.equal(started.location?.pathname, '/sign-in')
  const id = started.location!.searchParams.get('continue')!
  const signedIn = await browser.post('/auth/sign-in', {email: user.email, password: user.password})
  assert.equal(signedIn.status, 200)
  return {clientId, user, browser, id}
}

// a browser that is already signed in, sent straight to the consent page
async function consentStart(extra: Record<string, string> = {}, clientId?: string) {
  const app = clientId ?? await registerApp()
  const user = await createUser({firstName: 'Asha'})
  const browser = await signIn(baseUrl, user)
  const started = await browser.navigate(authorizePath(app, extra))
  assert.equal(started.location?.pathname, '/authorize/consent')
  return {clientId: app, user, browser, id: started.location!.searchParams.get('request')!}
}

async function rows() {
  const [requests, codes, consents, events] = await Promise.all([
    db.select().from(oauthRequestsTable), db.select().from(oauthCodesTable), db.select().from(oauthConsentsTable),
    db.select().from(auditEventsTable).where(eq(auditEventsTable.action, 'consent_granted')),
  ])
  return {requests, codes, consents, events}
}

// refused, and nothing changed: the request still waits, and no code, consent or event exists
async function assertRefused(result: {status: number, body: any}, status: number, pendingLeft = 1) {
  assert.equal(result.status, status, JSON.stringify(result.body))
  assert.equal(result.body?.data?.redirectTo, undefined)
  const {requests, codes, consents, events} = await rows()
  assert.equal(requests.length, pendingLeft, 'the pending request changed')
  assert.equal(codes.length, 0, 'a code was issued')
  assert.equal(consents.length, 0, 'a consent was saved')
  assert.equal(events.length, 0, 'an event was recorded')
}

function redirectOf(result: {body: any}) {
  return new URL(result.body.data.redirectTo)
}

describe('the pending request belongs to this browser, this session and this moment (rule 10)', () => {
  test('signed out: 401 on all three, and the request still waits', async () => {
    const {id} = await consentStart()
    const stranger = new Client(baseUrl)
    await assertRefused(await stranger.get(`/oauth/requests/${id}`), 401)
    await assertRefused(await stranger.post(`/oauth/requests/${id}/continue`), 401)
    await assertRefused(await allowRequest(stranger, id), 401)
  })

  test('a malformed, unknown or empty id is a 404 with the same message', async () => {
    const {browser} = await consentStart()
    for(const id of ['not-a-uuid', crypto.randomUUID(), 'ABCDEF00-0000-4000-8000-000000000000', `${crypto.randomUUID()}x`]) {
      for(const result of [await browser.get(`/oauth/requests/${id}`), await allowRequest(browser, id), await browser.post(`/oauth/requests/${id}/continue`)]) {
        assert.equal(result.body?.message, NOT_FOUND, id)
        await assertRefused(result, 404)
      }
    }
  })

  test('another browser signed in to the same account can\'t read or answer it', async () => {
    const {id, user, clientId} = await consentStart()
    // the same person on a second device: a valid session, but not the browser that started the request. it has a request of
    // its own, so what refuses it is its binding cookie being another one, not having none
    const otherDevice = await signIn(baseUrl, user)
    await otherDevice.navigate(authorizePath(clientId))
    assert.ok(otherDevice.cookie('oauth_binding'))
    await assertRefused(await otherDevice.get(`/oauth/requests/${id}`), 404, 2)
    await assertRefused(await allowRequest(otherDevice, id), 404, 2)
    await assertRefused(await otherDevice.post(`/oauth/requests/${id}/continue`), 404, 2)
  })

  test('an attacker\'s request can\'t be answered by a victim: the victim\'s binding cookie differs', async () => {
    const clientId = await registerApp()
    // the attacker starts a request in their own browser and sends the victim the consent link
    const attacker = new Client(baseUrl)
    const id = (await attacker.navigate(authorizePath(clientId))).location!.searchParams.get('continue')!
    const victim = await signIn(baseUrl, await createUser())
    await victim.navigate(authorizePath(clientId, {state: 'victim'}))
    assert.notEqual(victim.cookie('oauth_binding'), attacker.cookie('oauth_binding'))
    await assertRefused(await allowRequest(victim, id), 404, 2)
  })

  test('a forged or missing binding cookie is a 404', async () => {
    const {browser, id} = await consentStart()
    browser.setCookie('oauth_binding', 'f'.repeat(64))
    await assertRefused(await allowRequest(browser, id), 404)
    browser.setCookie('oauth_binding', 'not hex')
    await assertRefused(await browser.get(`/oauth/requests/${id}`), 404)
  })

  test('an expired request is a 404, even a second before the prune', async () => {
    const {browser, id} = await consentStart()
    await db.update(oauthRequestsTable).set({createdAt: sql`now() - interval '10 minutes'`, expiresAt: sql`now() - interval '1 second'`})
    await assertRefused(await browser.get(`/oauth/requests/${id}`), 404)
    await assertRefused(await allowRequest(browser, id), 404)
    await assertRefused(await browser.post(`/oauth/requests/${id}/continue`), 404)
  })

  test('a request for an app disabled since it started is a 404', async () => {
    const {browser, id, clientId} = await consentStart()
    await db.update(oauthClientsTable).set({status: 'disabled'}).where(eq(oauthClientsTable.id, clientId))
    await assertRefused(await browser.get(`/oauth/requests/${id}`), 404)
    await assertRefused(await allowRequest(browser, id), 404)
    await assertRefused(await browser.post(`/oauth/requests/${id}/continue`), 404)
  })

  test('a session row gone between authenticateToken and the auth_time read is the same 401', async () => {
    const user = await createUser()
    await assert.rejects(sessionOf(user.id, crypto.randomUUID()), {statusCode: 401, message: 'Session has ended'})
    // and another user's session never counts as this user's
    const other = await createUser()
    await signIn(baseUrl, other)
    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, other.id))
    await assert.rejects(sessionOf(user.id, session!.id), {statusCode: 401})
  })

  test('a device signed out since it loaded the screen is refused', async () => {
    const {browser, id, user} = await consentStart()
    await db.delete(sessionsTable).where(eq(sessionsTable.userId, user.id))
    await assertRefused(await allowRequest(browser, id), 401)
  })
})

describe('allow is a same-origin json post (rule 11)', () => {
  test('a cross-site or same-site (sibling subdomain) post is refused before anything runs', async () => {
    const {browser, id} = await consentStart()
    for(const headers of [{'sec-fetch-site': 'same-site'}, {'sec-fetch-site': 'cross-site'}, {origin: 'https://evil.chiragdev.com'}]) {
      browser.browserHeaders = headers
      await assertRefused(await allowRequest(browser, id), 403)
      await assertRefused(await browser.post(`/oauth/requests/${id}/continue`), 403)
    }
    browser.browserHeaders = {'sec-fetch-site': 'same-origin'}
    assert.equal((await allowRequest(browser, id)).status, 200)
  })

  test('a form body is not parsed, so an html form on another site can\'t answer', async () => {
    const {browser, id} = await consentStart()
    const response = await fetch(`${baseUrl}/oauth/requests/${id}/consent`, {
      method: 'POST', body: 'allow=true',
      headers: {'content-type': 'application/x-www-form-urlencoded', cookie: `access_token=${browser.cookie('access_token')}; oauth_binding=${browser.cookie('oauth_binding')}`},
    })
    await assertRefused({status: response.status, body: await response.json()}, 400)
  })

  test('the answer is allow and the account shown: nothing else can ride along', async () => {
    const {browser, id, user} = await consentStart()
    for(const body of [undefined, {}, {allow: 'true'}, {allow: 1}, {allow: null}, {allow: true}, {allow: true, account: user.id, scopes: ['openid', 'profile']},
      {allow: true, account: user.id, redirectUri: 'https://evil.test/cb'}, {allow: true, account: user.id, userId: user.id}, [true]]) {
      await assertRefused(await browser.post(`/oauth/requests/${id}/consent`, body), 400)
    }
  })
})

describe('the yes is for the person the screen showed', () => {
  test('another account signed in since: the screen again, and nothing saved, shared or used up', async () => {
    const {browser, id, user} = await consentStart()
    const other = await createUser({firstName: 'Ravi'})
    assert.equal((await browser.post('/auth/sign-in', {email: other.email, password: other.password})).status, 200)
    const again = await browser.post(`/oauth/requests/${id}/consent`, {allow: true, account: user.id})
    assert.equal(again.status, 200)
    assert.equal(again.body.data.redirectTo, `${ISSUER}/authorize/consent?request=${id}`)
    const {requests, codes, consents, events} = await rows()
    assert.deepEqual([requests.length, codes.length, consents.length, events.length], [1, 0, 0, 0])
    // shown to the second person, it's theirs to allow
    const allowed = await browser.post(`/oauth/requests/${id}/consent`, {allow: true, account: other.id})
    assert.ok(redirectOf(allowed).searchParams.get('code'))
    assert.deepEqual((await rows()).consents.map(({userId}) => userId), [other.id])
  })

  test('cancelling needs no such check, and an account that isn\'t an id is a 400', async () => {
    const {browser, id} = await consentStart()
    await assertRefused(await browser.post(`/oauth/requests/${id}/consent`, {allow: true, account: 'someone'}), 400)
    const cancelled = await browser.post(`/oauth/requests/${id}/consent`, {allow: false, account: crypto.randomUUID()})
    assert.equal(redirectOf(cancelled).searchParams.get('error'), 'access_denied')
  })
})

describe('GET /oauth/requests/:id: what the consent screen shows', () => {
  test('the app\'s name and host (rule 12), and the scopes in their fixed order, never cached', async () => {
    const {browser, id} = await consentStart({scope: 'email offline_access openid profile'})
    const result = await browser.get(`/oauth/requests/${id}`)
    assert.equal(result.status, 200)
    assert.deepEqual(result.body.data, {app: {name: 'Shop', kind: 'web', host: 'shop.example'}, scopes: ['openid', 'profile', 'email', 'offline_access']})
    assert.equal(result.headers.get('cache-control'), 'no-store')
    // reading it uses nothing up
    assert.equal((await rows()).requests.length, 1)
  })
})

describe('POST /oauth/requests/:id/consent', () => {
  test('allow: one code for the request as /authorize stored it, the consent saved, an event, and the request used up', async () => {
    const {browser, id, user, clientId} = await consentStart({scope: 'openid email profile'})
    const result = await allowRequest(browser, id)
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('cache-control'), 'no-store')

    const to = redirectOf(result)
    assert.equal(`${to.origin}${to.pathname}`, REDIRECT_URI)
    assert.deepEqual([...to.searchParams.keys()], ['code', 'state', 'iss'])
    assert.equal(to.searchParams.get('state'), 'af0ifjsldkj')
    assert.equal(to.searchParams.get('iss'), ISSUER)

    const {requests, codes, consents, events} = await rows()
    assert.equal(requests.length, 0)
    assert.equal(codes.length, 1)
    const [code] = codes
    // stored only as its hash (security rules), with what /token will check again
    assert.equal(code?.codeHash, sha256(to.searchParams.get('code')!))
    assert.equal(code?.clientId, clientId)
    assert.equal(code?.userId, user.id)
    assert.equal(code?.redirectUri, REDIRECT_URI)
    assert.equal(code?.codeChallenge, CHALLENGE)
    assert.equal(code?.nonce, 'n-0S6_WzA2Mj')
    assert.deepEqual(code?.scopes, ['openid', 'profile', 'email'])
    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, user.id))
    assert.equal(code?.authTime.getTime(), session?.createdAt.getTime())
    assert.equal(code!.expiresAt.getTime() - code!.createdAt.getTime(), 60 * 1000)

    assert.deepEqual(consents.map(({userId, clientId: app, scopes}) => ({userId, app, scopes})), [{userId: user.id, app: clientId, scopes: ['openid', 'profile', 'email']}])
    assert.equal(events.length, 1)
    assert.equal(events[0]?.actorId, user.id)
    assert.equal(events[0]?.targetId, user.id)
    assert.deepEqual(events[0]?.details, {clientId, scopes: 'openid profile email'})
  })

  test('a request opened before an admin confirmed is allowed after it, and auth_time is that moment', async () => {
    const admin = await createAdmin()
    const browser = await signIn(baseUrl, admin)
    const [before] = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, admin.id))
    const started = await browser.navigate(authorizePath(await registerApp()))
    const id = started.location!.searchParams.get('request')!

    assert.equal((await browser.post('/admin/reauth', {password: admin.password, code: await freshCode(admin)})).status, 200)
    assert.equal((await allowRequest(browser, id)).status, 200)

    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, admin.id))
    assert.notEqual(session!.id, before!.id)
    // both are set by the confirmation, milliseconds apart
    const later = Math.max(session!.createdAt.getTime(), session!.reauthenticatedAt!.getTime())
    assert.equal((await rows()).codes[0]?.authTime.getTime(), later)
  })

  test('works once: a second answer, either way, finds nothing', async () => {
    const {browser, id, user} = await consentStart()
    assert.equal((await allowRequest(browser, id)).status, 200)
    for(const allow of [true, false]) {
      const again = await browser.post(`/oauth/requests/${id}/consent`, {allow, account: user.id})
      assert.equal(again.status, 404)
    }
    assert.equal((await rows()).codes.length, 1)
  })

  test('two answers racing for the same request: exactly one wins', async () => {
    const {browser, id} = await consentStart()
    const results = await Promise.all(Array.from({length: 8}, () => allowRequest(browser.clone(), id)))
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 404, 404, 404, 404, 404, 404, 404])
    const {codes, consents, events} = await rows()
    assert.equal(codes.length, 1)
    assert.equal(consents.length, 1)
    assert.equal(events.length, 1)
  })

  test('cancel: access_denied back to the app with state and iss, and nothing granted', async () => {
    const {browser, id} = await consentStart()
    const result = await browser.post(`/oauth/requests/${id}/consent`, {allow: false})
    assert.equal(result.status, 200)
    const to = redirectOf(result)
    assert.equal(`${to.origin}${to.pathname}`, REDIRECT_URI)
    assert.equal(to.searchParams.get('error'), 'access_denied')
    assert.match(to.searchParams.get('error_description') ?? '', /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/)
    assert.equal(to.searchParams.get('state'), 'af0ifjsldkj')
    assert.equal(to.searchParams.get('iss'), ISSUER)
    assert.equal(to.searchParams.get('code'), null)
    const {requests, codes, consents, events} = await rows()
    assert.deepEqual([requests.length, codes.length, consents.length, events.length], [0, 0, 0, 0])
  })

  test('no nonce from the app: the code stores none', async () => {
    const clientId = await registerApp()
    const browser = await signIn(baseUrl, await createUser())
    const id = (await browser.navigate(authorizePath(clientId).replace('&nonce=n-0S6_WzA2Mj', ''))).location!.searchParams.get('request')!
    await allowRequest(browser, id)
    assert.equal((await rows()).codes[0]?.nonce, null)
  })

  test('no state from the app: none comes back', async () => {
    const clientId = await registerApp()
    const browser = await signIn(baseUrl, await createUser())
    const path = authorizePath(clientId).replace('&state=af0ifjsldkj', '')
    const id = (await browser.navigate(path)).location!.searchParams.get('request')!
    const to = redirectOf(await allowRequest(browser, id))
    assert.deepEqual([...to.searchParams.keys()], ['code', 'iss'])
  })

  test('a redirect uri with its own query keeps it, and the answer is appended', async () => {
    const uri = 'https://shop.example/callback?tenant=a%20b'
    const clientId = await registerApp({redirectUris: [uri]})
    const browser = await signIn(baseUrl, await createUser())
    const id = (await browser.navigate(authorizePath(clientId, {redirect_uri: uri}))).location!.searchParams.get('request')!
    const result = await browser.post(`/oauth/requests/${id}/consent`, {allow: false})
    assert.match(result.body.data.redirectTo, /^https:\/\/shop\.example\/callback\?tenant=a%20b&error=access_denied&/)
  })

  test('a wider request adds to the stored consent (rule 29), recorded once', async () => {
    const clientId = await registerApp()
    const {browser, id, user} = await consentStart({scope: 'openid email'}, clientId)
    const [stored] = await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: ['openid', 'profile']}).returning()
    await allowRequest(browser, id)
    const {consents, events} = await rows()
    assert.deepEqual(consents[0]?.scopes, ['openid', 'profile', 'email'])
    assert.ok(consents[0]?.updatedAt)
    // the same grant, only wider: tokens issued under the narrower consent keep working (rule 19)
    assert.equal(consents[0]?.grantId, stored?.grantId)
    assert.deepEqual(events.map((event) => event.details), [{clientId, scopes: 'openid profile email'}])
  })

  test('prompt=consent for scopes already allowed: a code, but no change and so no event', async () => {
    const clientId = await registerApp()
    const user = await createUser()
    const [stored] = await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: ['openid', 'profile', 'email']}).returning()
    const browser = await signIn(baseUrl, user)
    const id = (await browser.navigate(authorizePath(clientId, {prompt: 'consent'}))).location!.searchParams.get('request')!
    const result = await allowRequest(browser, id)
    assert.ok(redirectOf(result).searchParams.get('code'))
    const {consents, events} = await rows()
    assert.deepEqual(consents[0]?.scopes, ['openid', 'profile', 'email'])
    // the update didn't run at all
    assert.equal(consents[0]?.updatedAt?.getTime(), stored?.updatedAt?.getTime())
    assert.equal(events.length, 0)
  })

  test('allow on a screen left open past the fresh sign-in the app asked for goes back to sign-in; cancel still works', async () => {
    const {browser, id} = await consentStart({max_age: '60'})
    // the sign-in that made the session happened before the request, and is now older than max_age
    await db.update(sessionsTable).set({createdAt: sql`now() - interval '2 hours'`})
    await db.update(oauthRequestsTable).set({createdAt: sql`now() - interval '1 minute'`, expiresAt: sql`now() + interval '5 minutes'`})
    const allow = await allowRequest(browser, id)
    assert.equal(allow.status, 200)
    assert.equal(allow.body.data.redirectTo, `${ISSUER}/sign-in?continue=${id}`)
    const {requests, codes, consents} = await rows()
    assert.deepEqual([requests.length, codes.length, consents.length], [1, 0, 0])
    const cancel = await browser.post(`/oauth/requests/${id}/consent`, {allow: false})
    assert.equal(redirectOf(cancel).searchParams.get('error'), 'access_denied')
  })
})

describe('allow while something else locks the person first', () => {
  // setting up an admin's second factor and deleting the account lock the person, then end the sessions. an allow that held
  // its session before asking for the person would block the first of those for good, and postgres would fail one of them
  test('the two take turns: the sessions go, and the allow is told so', async () => {
    const {browser, user, id} = await consentStart()
    const other = new pg.Client({connectionString: process.env.DATABASE_URL})
    await other.connect()
    try {
      await other.query('begin')
      await other.query('select 1 from users where id = $1 for update', [user.id])
      const allowing = allowRequest(browser, id)
      await new Promise((resolve) => setTimeout(resolve, 300))
      await other.query('delete from sessions where user_id = $1', [user.id])
      await other.query('commit')
      // the request belonged to that session, so it went with it
      await assertRefused(await allowing, 401, (await rows()).requests.length)
    } finally {
      await other.end()
    }
  })
})

describe('POST /oauth/requests/:id/continue: the server decides what follows sign-in', () => {
  test('a first visit: sign-in, then the consent page', async () => {
    const {browser, id} = await signedOutStart()
    const result = await browser.post(`/oauth/requests/${id}/continue`)
    assert.equal(result.status, 200)
    assert.equal(result.body.data.redirectTo, `${ISSUER}/authorize/consent?request=${id}`)
    assert.equal(result.headers.get('cache-control'), 'no-store')
    // nothing used up: the consent page still needs it
    const {requests, codes} = await rows()
    assert.equal(requests.length, 1)
    assert.equal(codes.length, 0)
  })

  test('an app already allowed: straight back with a code, and the request used up', async () => {
    const {browser, id, user, clientId} = await signedOutStart()
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: ['openid', 'email']})
    const to = redirectOf(await browser.post(`/oauth/requests/${id}/continue`))
    assert.equal(`${to.origin}${to.pathname}`, REDIRECT_URI)
    assert.deepEqual([...to.searchParams.keys()], ['code', 'state', 'iss'])
    const {requests, codes, events} = await rows()
    assert.equal(requests.length, 0)
    assert.equal(codes[0]?.codeHash, sha256(to.searchParams.get('code')!))
    // no new consent, so nothing to record
    assert.equal(events.length, 0)
    assert.equal((await browser.post(`/oauth/requests/${id}/continue`)).status, 404)
  })

  test('a consent that doesn\'t cover every scope asked for goes to the consent page (rule 29)', async () => {
    const {browser, id, user, clientId} = await signedOutStart({scope: 'openid email profile'})
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: ['openid', 'email']})
    assert.equal(redirectOf(await browser.post(`/oauth/requests/${id}/continue`)).pathname, '/authorize/consent')
  })

  test('prompt=login with an older session: sign in again; after that sign-in it goes on, with no loop (rule 22)', async () => {
    const clientId = await registerApp()
    const user = await createUser()
    const browser = await signIn(baseUrl, user)
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: ['openid', 'email']})
    const started = await browser.navigate(authorizePath(clientId, {prompt: 'login'}))
    const id = started.location!.searchParams.get('continue')!
    assert.equal(started.location?.pathname, '/sign-in')

    // the old session is not the fresh sign-in the app asked for
    assert.equal((await browser.post(`/oauth/requests/${id}/continue`)).body.data.redirectTo, `${ISSUER}/sign-in?continue=${id}`)
    assert.equal((await rows()).codes.length, 0)

    await browser.post('/auth/sign-in', {email: user.email, password: user.password})
    const to = redirectOf(await browser.post(`/oauth/requests/${id}/continue`))
    assert.ok(to.searchParams.get('code'))
  })

  test('max_age=0 counts the sign-in made after the request started, instead of asking forever', async () => {
    const {browser, id, user, clientId} = await signedOutStart({max_age: '0'})
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: ['openid', 'email']})
    const to = redirectOf(await browser.post(`/oauth/requests/${id}/continue`))
    assert.ok(to.searchParams.get('code'))
    // and auth_time is that sign-in, which the id token will carry
    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, user.id))
    assert.equal((await rows()).codes[0]?.authTime.getTime(), session?.createdAt.getTime())
  })

  test('switching account mid-way: the new account answers, with its own consent', async () => {
    const {browser, id, clientId} = await signedOutStart()
    await browser.post('/auth/logout')
    const other = await createUser()
    await browser.post('/auth/sign-in', {email: other.email, password: other.password})
    assert.equal(redirectOf(await browser.post(`/oauth/requests/${id}/continue`)).pathname, '/authorize/consent')
    await allowRequest(browser, id)
    const {consents, codes} = await rows()
    assert.deepEqual(consents.map((consent) => [consent.userId, consent.clientId]), [[other.id, clientId]])
    assert.equal(codes[0]?.userId, other.id)
  })
})

describe('rate limit', () => {
  test('60 per 15 minutes per user, across all three calls', async () => {
    const {browser, id} = await consentStart()
    for(let attempt = 0; attempt < 60; attempt++) {
      const result = await browser.get(`/oauth/requests/${id}`)
      assert.equal(result.status, 200, `call ${attempt + 1} was refused`)
    }
    const over = await allowRequest(browser, id)
    assert.equal(over.status, 429)
    assert.ok(over.headers.get('ratelimit-policy'))
    assert.equal((await rows()).codes.length, 0)
  })
})

describe('a code always names a consent that covers it (rule 19)', () => {
  // every caller checks the consent first; this is the guard for one withdrawn or narrowed in between, which no request
  // can time on purpose, so issueCode is called directly
  test('no consent, or one narrower than the request: no code is made', async () => {
    const clientId = await registerApp()
    const user = await createUser()
    const session = {userId: user.id, sessionId: crypto.randomUUID(), authTime: new Date()}
    const request = {
      clientId, redirectUri: 'https://shop.example/callback', scopes: ['openid', 'email'] as ('openid' | 'email')[], state: undefined,
      nonce: undefined, codeChallenge: createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url'), prompt: [], maxAge: undefined,
    }
    await assert.rejects(issueCode(db, session, await holdApp(db, request)), (error: any) => /null value in column "grant_id"/.test(String(error?.cause?.message)))
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId, scopes: ['openid', 'profile']})
    await assert.rejects(issueCode(db, session, await holdApp(db, request)), (error: any) => /null value in column "grant_id"/.test(String(error?.cause?.message)))
    assert.equal((await db.select().from(oauthCodesTable)).length, 0)
    // and once the consent covers it, the code names that consent
    await db.update(oauthConsentsTable).set({scopes: ['openid', 'profile', 'email']}).where(eq(oauthConsentsTable.userId, user.id))
    assert.match(await issueCode(db, session, await holdApp(db, request)), /[?&]code=/)
    const [[code], [consent]] = await Promise.all([db.select().from(oauthCodesTable), db.select().from(oauthConsentsTable)])
    assert.equal(code?.grantId, consent?.grantId)
  })
})
