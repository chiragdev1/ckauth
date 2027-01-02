import { createHash, randomBytes } from 'node:crypto'
import pg from 'pg'
import { test, expect } from './fixtures.ts'
import { e2eDatabaseUrl } from './database-url.ts'
import type { Page } from '@playwright/test'

// signing out at ckauth on an app's request, in a real browser (docs/specs/01-logout.md, row 10). the app's pages are
// answered by page.route, never a real site
const SIGNED_OUT = 'http://shop.example/signed-out'

async function registerApp(name = 'Shop', host = 'shop.example', signedOut = httpsSignedOut) {
  const client = new pg.Client({connectionString: e2eDatabaseUrl()})
  await client.connect()
  try {
    // the table takes only https (and loopback) addresses, so what the browser meets is the https spelling
    const {rows} = await client.query(
      `insert into oauth_clients (name, type, secret_hash, redirect_uris, post_logout_redirect_uris, allowed_scopes, sector)
       values ($1, 'confidential', $2, $3, $4, '{openid}', $5) returning id`,
      [name, createHash('sha256').update(randomBytes(32)).digest('hex'), ['https://shop.example/callback'], [signedOut], host],
    )
    return rows[0].id as string
  } finally {
    await client.end()
  }
}

const httpsSignedOut = SIGNED_OUT.replace('http:', 'https:')
const logoutPath = (clientId: string, state = 'bye') => `/api/oauth/logout?${new URLSearchParams({client_id: clientId, post_logout_redirect_uri: httpsSignedOut, state})}`

async function watchReturn(page: Page) {
  const arrived: URL[] = []
  await page.route(`${httpsSignedOut}**`, async (route) => {
    arrived.push(new URL(route.request().url()))
    await route.fulfill({status: 200, contentType: 'text/html', body: '<h1>Shop, signed out</h1>'})
  })
  return arrived
}

async function signIn(page: Page, user: {email: string, password: string, firstName: string}) {
  await page.goto('/sign-in')
  await page.getByLabel('Email').fill(user.email)
  await page.getByLabel('Password', {exact: true}).fill(user.password)
  await page.getByRole('main').getByRole('button', {name: 'Sign in'}).click()
  await expect(page.getByRole('heading', {name: `Hi, ${user.firstName}`})).toBeVisible()
}

const signedIn = async (page: Page) => (await page.request.get('/api/auth/me')).ok()
const question = (page: Page) => page.getByRole('heading', {name: 'Sign out of CKAuth too?'})

test('sign out: asked first, then back at the app with its state, and signed out', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  const arrived = await watchReturn(page)
  await signIn(page, verifiedUser)

  await page.goto(logoutPath(clientId))
  await expect(question(page)).toBeVisible()
  await expect(page.getByText('shop.example')).toBeVisible()
  await expect(page.getByText(verifiedUser.email, {exact: true})).toBeVisible()
  await expect(page.getByText('Beta', {exact: true})).toBeVisible()
  await expect(page.getByText(`You're signed in to CKAuth as ${verifiedUser.email}.`)).toBeVisible()
  expect(await signedIn(page)).toBe(true)

  await page.getByRole('main').getByRole('button', {name: 'Sign out'}).click()
  await expect(page.getByRole('heading', {name: 'Shop, signed out'})).toBeVisible()
  expect(arrived.map(String)).toEqual([`${httpsSignedOut}?state=bye`])
  expect(await signedIn(page)).toBe(false)
})

test('stay signed in, by keyboard: back at the app, still signed in', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  await watchReturn(page)
  await signIn(page, verifiedUser)
  await page.goto(logoutPath(clientId))

  await page.getByRole('button', {name: 'Stay signed in'}).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', {name: 'Shop, signed out'})).toBeVisible()
  expect(await signedIn(page)).toBe(true)
})

test('an address the app never registered: the question still works and the browser stays on CKAuth', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  await signIn(page, verifiedUser)
  // straight at the page too, as a crafted link would
  await page.goto(`/authorize/logout?${new URLSearchParams({client_id: clientId, post_logout_redirect_uri: 'https://evil.example/'})}`)
  await expect(question(page)).toBeVisible()
  await expect(page.getByText('evil.example')).toHaveCount(0)
  await page.getByRole('main').getByRole('button', {name: 'Sign out'}).click()
  await expect(page.getByRole('heading', {name: 'You\'re signed out of CKAuth'})).toBeVisible()
  await expect(page).toHaveURL('/authorize/logout')
  await expect(page.getByRole('link', {name: 'Go to the CKAuth home page'})).toHaveAttribute('href', '/')
  expect(await signedIn(page)).toBe(false)
})

test('nobody signed in: says so, with a button back to the app', async ({page}) => {
  const clientId = await registerApp()
  await watchReturn(page)
  await page.goto(logoutPath(clientId))
  await expect(page.getByRole('heading', {name: 'You\'re signed out of CKAuth'})).toBeVisible()
  await page.getByRole('button', {name: /^Back to \W*Shop\W*$/}).click()
  await expect(page.getByRole('heading', {name: 'Shop, signed out'})).toBeVisible()
})

test('a session being renewed as the page opens is never called signed out', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  await signIn(page, verifiedUser)
  // no access token, as after 15 minutes, and a slow renewal: long enough for a question asked too early to lose the race
  await page.context().clearCookies({name: 'access_token'})
  await page.route('**/api/oauth/logout/request**', async (route) => {
    // hold an early question until the renewal has replaced the cookie it carries
    await new Promise((resolve) => setTimeout(resolve, 600))
    await route.continue()
  })
  await page.route('**/api/auth/refresh', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300))
    await route.continue()
  })
  const order: string[] = []
  page.on('request', (request) => { if(/logout\/request/.test(request.url())) order.push('question') })
  page.on('response', (response) => { if(/auth\/refresh/.test(response.url())) order.push('renewed') })
  await page.goto(logoutPath(clientId))
  await expect(question(page)).toBeVisible()
  expect(order).toEqual(['renewed', 'question'])
})

test('an app with its own link type: the tab stays open, so it says signed out and its buttons work', async ({page, verifiedUser}) => {
  const native = 'com.example.shop:/signed-out'
  const clientId = await registerApp('Shop', 'shop.example', native)
  await signIn(page, verifiedUser)
  // engines differ on a link no program handles (nothing happens, or an error page), so the api's real answer is checked
  // here and then swapped for a same-page address, which leaves the tab open just as a handed-over link does
  await page.route('**/api/oauth/logout/confirm', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    expect(body.data.redirectTo).toBe(native)
    await route.fulfill({response, json: {...body, data: {redirectTo: '#handed-over'}}})
  })
  await page.goto(`/authorize/logout?${new URLSearchParams({client_id: clientId, post_logout_redirect_uri: native})}`)
  await page.getByRole('button', {name: 'Stay signed in'}).click()
  await expect(page).toHaveURL(/#handed-over$/)
  await expect(page.getByRole('button', {name: 'Stay signed in'})).toBeEnabled()

  await page.getByRole('main').getByRole('button', {name: 'Sign out'}).click()
  await expect(page.getByRole('heading', {name: 'You\'re signed out of CKAuth'})).toBeVisible()
  await expect(page.getByText(verifiedUser.email)).toHaveCount(0)
  await expect(page.getByRole('button', {name: /^Back to/})).toBeEnabled()
  // the header agrees
  await expect(page.getByRole('banner').getByRole('link', {name: 'Sign in'})).toBeVisible()
})

test('a failed answer says the person may still be signed in, and can be tried again', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  await watchReturn(page)
  await signIn(page, verifiedUser)
  await page.goto(logoutPath(clientId))
  await page.route('**/api/oauth/logout/confirm', (route) => route.abort(), {times: 1})
  await page.getByRole('main').getByRole('button', {name: 'Sign out'}).click()
  await expect(page.getByRole('alert')).toContainText('you may still be signed in')
  await page.getByRole('main').getByRole('button', {name: 'Sign out'}).click()
  await expect(page.getByRole('heading', {name: 'Shop, signed out'})).toBeVisible()
})

test('an app\'s form post from another site finds the session, and opens in a popup that keeps its opener', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  await signIn(page, verifiedUser)
  const fields = {client_id: clientId, post_logout_redirect_uri: httpsSignedOut}
  // plain http, like the test server: an https page posting to http is something browsers warn about
  await page.route('http://shop.example/', (route) => route.fulfill({contentType: 'text/html', body: `
    <script>window.name = 'shop'</script>
    <form method="post" target="ckauth" action="http://localhost:4180/api/oauth/logout" onsubmit="window.open('', 'ckauth', 'width=400,height=600')">
      ${Object.entries(fields).map(([name, value]) => `<input type="hidden" name="${name}" value="${value}">`).join('')}<button>Sign out</button>
    </form>`}))
  await page.goto('http://shop.example/')
  const opened = page.waitForEvent('popup')
  await page.getByRole('button', {name: 'Sign out'}).click()
  const popup = await opened
  await expect(question(popup)).toBeVisible()
  await expect(popup.getByText(verifiedUser.email, {exact: true})).toBeVisible()
  expect(await popup.evaluate('window.opener !== null')).toBe(true)
})

test('fits a 320 px screen with the longest names, light and dark', async ({page, verifiedUser}) => {
  const host = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.example`
  const clientId = await registerApp('W'.repeat(80), host)
  await page.setViewportSize({width: 320, height: 800})
  const fits = () => page.evaluate(`document.documentElement.scrollWidth <= window.innerWidth
    && [...document.querySelectorAll('main button, main a')].every(element => element.scrollWidth <= element.clientWidth + 1)`)
  await page.goto(logoutPath(clientId))
  await expect(page.getByRole('button', {name: /^Back to/})).toBeVisible()
  expect(await fits()).toBe(true)
  await signIn(page, verifiedUser)
  for(const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({colorScheme})
    await page.goto(logoutPath(clientId))
    await expect(question(page)).toBeVisible()
    expect(await fits()).toBe(true)
  }
})

test('restored from the browser\'s memory after signing out, it asks again instead of showing the old account', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  await signIn(page, verifiedUser)
  await page.goto(logoutPath(clientId))
  await expect(question(page)).toBeVisible()
  await page.context().clearCookies()
  // playwright turns the back/forward cache off, so this sends the event a restored page gets
  await page.evaluate(`window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}))`)
  await expect(page.getByRole('heading', {name: 'You\'re signed out of CKAuth'})).toBeVisible()
  await expect(page.getByText(verifiedUser.email)).toHaveCount(0)
})

test('a sign-out request that can\'t be read gets its own message', async ({page}) => {
  await page.goto('/authorize/error?error=invalid_logout')
  await expect(page.getByRole('heading', {name: 'This sign-out link doesn\'t work'})).toBeVisible()
})

test('two tabs opening after the access token expired take turns to renew, and both stay signed in', async ({page, context, verifiedUser}) => {
  await signIn(page, verifiedUser)
  await context.clearCookies({name: 'access_token'})
  // the first renewal is held until both tabs have been refused, so the other tab needs one while it is under way
  const codes: (string | undefined)[] = []
  let renewals = 0
  let letGo = () => {}
  const released = new Promise<void>((resolve) => { letGo = resolve })
  await context.route('**/api/auth/refresh', async (route) => {
    if(++renewals === 1) await released
    const response = await route.fetch()
    codes.push((await response.json()).code)
    await route.fulfill({response})
  })
  const other = await context.newPage()
  const refused = [page, other].map((tab) => tab.waitForResponse((response) => response.url().endsWith('/api/auth/me') && response.status() === 401))
  await Promise.all([page.goto('/dashboard'), other.goto('/dashboard'), ...refused])
  // time for a second renewal to be sent, if it weren't waiting
  await page.waitForTimeout(500)
  expect(renewals).toBe(1)
  letGo()

  for(const tab of [page, other]) {
    await expect(tab.getByRole('heading', {name: `Hi, ${verifiedUser.firstName}`})).toBeVisible()
  }
  // the second one carried the first one's new cookie
  expect(codes).toEqual([undefined, undefined])
  expect(await signedIn(page)).toBe(true)
})

test('two tabs opening after the access token expired, in a browser without web locks: both renew at once, nobody clicked, so both stay signed in', async ({page, context, verifiedUser}) => {
  await context.addInitScript(`Object.defineProperty(Navigator.prototype, 'locks', {configurable: true, value: undefined})`)
  await signIn(page, verifiedUser)
  await context.clearCookies({name: 'access_token'})
  // hold both renewals until each tab has sent one, so they carry the same refresh token, and the winner's answer until the
  // loser has been refused: the worst order, where the loser still holds the old cookie
  const signOuts: string[] = []
  const codes: (string | undefined)[] = []
  let waiting = 0
  let bothSent = () => {}
  const together = new Promise<void>((resolve) => { bothSent = resolve })
  let loserTold = () => {}
  const refused = new Promise<void>((resolve) => { loserTold = resolve })
  await context.route('**/api/auth/refresh', async (route) => {
    if(waiting >= 2) return route.continue()
    if(++waiting === 2) bothSent()
    await together
    const response = await route.fetch()
    const {code} = await response.json()
    codes.push(code)
    if(response.ok()) await refused
    await route.fulfill({response})
    if(!response.ok()) loserTold()
  })
  context.on('request', (request) => { if(/logout/.test(new URL(request.url()).pathname)) signOuts.push(request.url()) })
  const other = await context.newPage()
  await Promise.all([page.goto('/dashboard'), other.goto('/dashboard')])

  for(const tab of [page, other]) {
    await expect(tab.getByRole('heading', {name: `Hi, ${verifiedUser.firstName}`})).toBeVisible()
  }
  expect(codes.sort()).toEqual(['SESSION_RENEWED', undefined])
  expect(signOuts).toEqual([])
  expect(await signedIn(page)).toBe(true)
})

test('when the check fails, signing out is still offered and says so once done', async ({page, verifiedUser}) => {
  await signIn(page, verifiedUser)
  await page.route('**/api/oauth/logout/request**', (route) => route.fulfill({status: 429, json: {success: false, message: 'Too many requests'}}))
  await page.goto('/authorize/logout')
  await expect(page.getByRole('heading', {name: 'We couldn\'t check your sign-in'})).toBeVisible()
  await page.route('**/api/oauth/logout/confirm', (route) => route.abort(), {times: 1})
  await page.getByRole('main').getByRole('button', {name: 'Sign out'}).click()
  await expect(page.getByRole('alert')).toContainText('you may still be signed in')
  await page.getByRole('main').getByRole('button', {name: 'Sign out'}).click()
  await expect(page.getByRole('heading', {name: 'You\'re signed out of CKAuth'})).toBeVisible()
  expect(await signedIn(page)).toBe(false)
})

test('an address naming two apps: the page names none, so the answer goes to none', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  await signIn(page, verifiedUser)
  await page.goto(`/authorize/logout?${new URLSearchParams([['client_id', clientId], ['client_id', clientId], ['post_logout_redirect_uri', httpsSignedOut]])}`)
  await expect(question(page)).toBeVisible()
  await expect(page.getByText('shop.example')).toHaveCount(0)
  await page.getByRole('button', {name: 'Stay signed in'}).click()
  // no app and no address: the dashboard, not the app
  await expect(page).toHaveURL('/dashboard')
})
