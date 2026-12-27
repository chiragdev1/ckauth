import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import * as client from 'openid-client'

import { query } from './admin.ts'
import { expect, test as base } from './fixtures.ts'

// an app with a server of its own, written only with openid-client, a library that knows nothing about ckauth, in a real
// browser (docs/specs/07-proof.md, P3 and P4): the ordinary way, in a popup, with another account, and with two tabs open
const CKAUTH = 'http://localhost:4180'

type Tokens = client.TokenEndpointResponse & client.TokenEndpointResponseHelpers

// one sign-in for each browser session is what small apps keep, and what two tabs would break; this keeps each by its state,
// as the library's guide says. 127.0.0.1 is another site than localhost, so ckauth's cookies aren't sent to it
async function startShop() {
  const secret = randomBytes(32).toString('hex')
  let config: client.Configuration
  const flows = new Map<string, {verifier: string, nonce: string, popup: boolean}>()
  // every answer that reached the app, in order: the state of its request and the email it was told
  const people: {state: string, email: unknown}[] = []
  let tokens: Tokens | undefined
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', origin)
    const page = (body: string) => res.writeHead(200, {'content-type': 'text/html'}).end(`<!doctype html><title>Shop</title>${body}`)
    try {
      if(url.pathname === '/sign-in') {
        const verifier = client.randomPKCECodeVerifier(), nonce = client.randomNonce(), state = url.searchParams.get('state') ?? client.randomState()
        flows.set(state, {verifier, nonce, popup: url.searchParams.has('popup')})
        const prompt = url.searchParams.get('prompt')
        const location = client.buildAuthorizationUrl(config, {
          redirect_uri: `${origin}/callback`, scope: 'openid profile email offline_access', state, nonce, ...(prompt ? {prompt} : {}),
          code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
        })
        return res.writeHead(302, {location: location.href}).end()
      }
      if(url.pathname === '/callback') {
        const state = url.searchParams.get('state') ?? ''
        const flow = flows.get(state)
        if(!flow) return page('<h1>Unknown sign-in</h1>')
        flows.delete(state)
        if(url.searchParams.has('error')) return page(`<h1>Not signed in: ${url.searchParams.get('error')}</h1>`)
        tokens = await client.authorizationCodeGrant(config, url, {pkceCodeVerifier: flow.verifier, expectedState: state, expectedNonce: flow.nonce})
        const {email} = await client.fetchUserInfo(config, tokens.access_token, tokens.claims()!.sub)
        people.push({state, email})
        if(flow.popup) return page('<script>window.opener.postMessage("signed in", location.origin); window.close()</script>')
        return page(`<h1>Welcome ${email}</h1>`)
      }
      if(url.pathname === '/sign-out') {
        return res.writeHead(302, {location: client.buildEndSessionUrl(config, {id_token_hint: tokens!.id_token!, post_logout_redirect_uri: `${origin}/signed-out`, state: 'bye'}).href}).end()
      }
      if(url.pathname === '/signed-out') return page(`<h1>Goodbye${url.search}</h1>`)
      return page(`<h1>Shop</h1><button onclick="window.open('/sign-in?popup=1', 'ckauth', 'width=420,height=640')">Sign in with CKAuth</button><p id="out"></p>
        <script>onmessage = (event) => { if(event.origin === location.origin) document.querySelector('#out').textContent = event.data }</script>`)
    } catch (error) {
      return page(`<h1>Failed: ${(error as Error).message}</h1>`)
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const [app] = await query(
    `insert into oauth_clients (name, type, secret_hash, redirect_uris, post_logout_redirect_uris, allowed_scopes, sector)
     values ('Shop', 'confidential', $1, $2, $3, '{openid,profile,email,offline_access}', '127.0.0.1') returning id`,
    [createHash('sha256').update(secret).digest('hex'), [`${origin}/callback`], [`${origin}/signed-out`]],
  )
  config = await client.discovery(new URL(CKAUTH), app.id, undefined, client.ClientSecretBasic(secret), {execute: [client.allowInsecureRequests]})
  return {origin, people, clientId: app.id as string, config, tokens: () => tokens!, close: () => { server.closeAllConnections(); server.close() }}
}

const test = base.extend<{shop: Awaited<ReturnType<typeof startShop>>}>({
  shop: async ({}, use) => {
    const shop = await startShop()
    await use(shop)
    shop.close()
  },
})

async function signIn(page: Page, user: {email: string, password: string}) {
  await page.getByLabel('Email').fill(user.email)
  await page.getByLabel('Password', {exact: true}).fill(user.password)
  await page.getByRole('main').getByRole('button', {name: 'Sign in'}).click()
}

const allow = (page: Page) => page.getByRole('button', {name: 'Allow'}).click()
const welcomed = (page: Page, email: string) => expect(page.getByRole('heading', {name: `Welcome ${email}`})).toBeVisible()
const asks = (page: Page, email: string) => expect(page.getByText(`Signed in as ${email}`)).toBeVisible()

test('an app with a server, using a real library: sign in, profile, refresh, revoke, sign out', async ({page, verifiedUser, shop}) => {
  await page.goto(`${shop.origin}/sign-in`)
  await signIn(page, verifiedUser)
  await allow(page)
  await welcomed(page, verifiedUser.email)

  const first = shop.tokens()
  const renewed = await client.refreshTokenGrant(shop.config, first.refresh_token!)
  expect(renewed.refresh_token).not.toBe(first.refresh_token)
  expect(renewed.claims()!.sub).toBe(first.claims()!.sub)
  expect(await client.fetchUserInfo(shop.config, renewed.access_token, renewed.claims()!.sub)).toMatchObject({name: 'Grace', email: verifiedUser.email, email_verified: true})
  await client.tokenRevocation(shop.config, renewed.refresh_token!)
  await expect(client.refreshTokenGrant(shop.config, renewed.refresh_token!)).rejects.toMatchObject({error: 'invalid_grant'})

  await page.goto(`${shop.origin}/sign-out`)
  await page.getByRole('main').getByRole('button', {name: 'Sign out'}).click()
  await expect(page.getByRole('heading', {name: 'Goodbye?state=bye'})).toBeVisible()
  expect((await page.request.get('/api/auth/me')).status()).toBe(401)
})

test('in a popup: sign in, allow, and it closes with the app told; the second time only the question', async ({page, verifiedUser, shop}) => {
  for(const time of ['first', 'second']) {
    await page.goto(shop.origin)
    const opened = page.waitForEvent('popup')
    await page.getByRole('button', {name: 'Sign in with CKAuth'}).click()
    const popup = await opened
    if(time === 'first') await signIn(popup, verifiedUser)
    await asks(popup, verifiedUser.email)
    const closed = popup.waitForEvent('close')
    // the window closes itself while the click is still being answered
    await allow(popup).catch(() => {})
    await closed
    await expect(page.locator('#out')).toHaveText('signed in')
  }
  expect(shop.people.map(({email}) => email)).toEqual([verifiedUser.email, verifiedUser.email])
})

test('switch account on the consent screen: the app gets the second person, and nothing about the first', async ({page, verifiedUser, newUser, shop}) => {
  const other = await newUser('Ada')
  await page.goto(`${shop.origin}/sign-in`)
  await signIn(page, verifiedUser)
  await asks(page, verifiedUser.email)
  await page.getByRole('button', {name: 'Not you? Switch account'}).click()
  await expect(page).toHaveURL(/\/sign-in\?continue=/)
  await signIn(page, other)
  await asks(page, other.email)
  await allow(page)
  await welcomed(page, other.email)
  expect(shop.people.map(({email}) => email)).toEqual([other.email])
  expect(await query('select u.email from oauth_consents c join users u on u.id = c.user_id where c.client_id = $1', [shop.clientId])).toEqual([{email: other.email}])
})

test('two tabs, two sign-ins: each tab finishes its own, whichever is answered first', async ({page, context, verifiedUser, shop}) => {
  const second = await context.newPage()
  await page.goto(`${shop.origin}/sign-in?state=tab-one`)
  await second.goto(`${shop.origin}/sign-in?state=tab-two`)
  await signIn(second, verifiedUser)
  await asks(second, verifiedUser.email)
  // the first tab still shows its sign-in form, and works
  await signIn(page, verifiedUser)
  await asks(page, verifiedUser.email)
  await second.getByRole('button', {name: 'Cancel'}).click()
  await expect(second.getByRole('heading', {name: 'Not signed in: access_denied'})).toBeVisible()
  await allow(page)
  await welcomed(page, verifiedUser.email)
  expect(shop.people).toEqual([{state: 'tab-one', email: verifiedUser.email}])
})

test('two tabs: the account changes in one, so Allow in the other asks again instead of sharing someone it never showed', async ({page, context, verifiedUser, newUser, shop}) => {
  const other = await newUser('Ada')
  await page.goto(`${shop.origin}/sign-in`)
  await signIn(page, verifiedUser)
  await asks(page, verifiedUser.email)

  const second = await context.newPage()
  await second.goto(`${shop.origin}/sign-in`)
  await second.getByRole('button', {name: 'Not you? Switch account'}).click()
  await signIn(second, other)
  await asks(second, other.email)

  await asks(page, verifiedUser.email)
  await allow(page)
  await asks(page, other.email)
  expect(shop.people).toEqual([])
  await allow(page)
  await welcomed(page, other.email)
})

test('two tabs: signed out in one, Allow in the other signs in again first, and carries on', async ({page, context, verifiedUser, shop}) => {
  await page.goto(`${shop.origin}/sign-in`)
  await signIn(page, verifiedUser)
  await asks(page, verifiedUser.email)
  const second = await context.newPage()
  expect((await second.request.post('/api/auth/logout')).ok()).toBe(true)
  await allow(page)
  await expect(page).toHaveURL(/\/sign-in\?continue=/)
  expect(shop.people).toEqual([])
  await signIn(page, verifiedUser)
  await allow(page)
  await welcomed(page, verifiedUser.email)
})

test('two tabs: disconnected in one, the other is asked again rather than let in', async ({page, context, verifiedUser, shop}) => {
  await page.goto(`${shop.origin}/sign-in`)
  await signIn(page, verifiedUser)
  await allow(page)
  await welcomed(page, verifiedUser.email)
  const refreshToken = shop.tokens().refresh_token!

  const second = await context.newPage()
  await second.goto('/dashboard')
  const card = second.locator('#connected-apps')
  await card.getByRole('button', {name: /^Disconnect .*Shop/}).click()
  await card.getByRole('button', {name: 'Yes, disconnect'}).click()
  await expect(card.getByRole('status')).toContainText('is disconnected')
  await expect(client.refreshTokenGrant(shop.config, refreshToken)).rejects.toMatchObject({error: 'invalid_grant'})
  await page.goto(`${shop.origin}/sign-in`)
  await asks(page, verifiedUser.email)
})
