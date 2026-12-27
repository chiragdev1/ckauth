import { createHash, randomBytes } from 'node:crypto'
import pg from 'pg'
import { test, expect } from './fixtures.ts'
import { e2eDatabaseUrl } from './database-url.ts'
import type { Page } from '@playwright/test'

// sign in with ckauth in a real browser (docs/OIDC.md, steps 2–5): an app sends the browser to /authorize, the person
// signs in and answers the consent screen, and the browser lands on the app's callback. the app is a registered row
// (there's no admin page for it yet), and its callback is answered by page.route, never a real site

const CALLBACK = 'https://shop.example/callback'

// the issuer is the web origin; vite preview sends /api/* to the api, as caddy will send /oauth/* (M5)
async function registerApp(name = 'Shop') {
  const client = new pg.Client({connectionString: e2eDatabaseUrl()})
  await client.connect()
  try {
    const {rows} = await client.query(
      `insert into oauth_clients (name, type, secret_hash, redirect_uris, allowed_scopes, sector)
       values ($1, 'confidential', $2, $3, '{openid,profile,email}', 'shop.example') returning id`,
      [name, createHash('sha256').update(randomBytes(32)).digest('hex'), [CALLBACK]],
    )
    return rows[0].id as string
  } finally {
    await client.end()
  }
}

function authorizePath(clientId: string, state: string) {
  const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url')
  return `/api/oauth/authorize?${new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, scope: 'openid profile email',
    state, code_challenge: challenge, code_challenge_method: 'S256',
  })}`
}

// the app's side: whatever reaches its callback is recorded, and the page shows a stub
async function watchCallback(page: Page) {
  const arrived: URL[] = []
  await page.route(`${CALLBACK}**`, async (route) => {
    arrived.push(new URL(route.request().url()))
    await route.fulfill({status: 200, contentType: 'text/html', body: '<h1>Shop callback</h1>'})
  })
  return arrived
}

async function signIn(page: Page, user: {email: string, password: string}) {
  await page.getByLabel('Email').fill(user.email)
  await page.getByLabel('Password', {exact: true}).fill(user.password)
  await page.getByRole('main').getByRole('button', {name: 'Sign in'}).click()
}

test('a first visit: sign in, allow, and back to the app with a code', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  const arrived = await watchCallback(page)

  await page.goto(authorizePath(clientId, 'first-visit'))
  await expect(page).toHaveURL(/\/sign-in\?continue=[0-9a-f-]{36}$/)
  // a step of sign in with ckauth: the beta label, and wording about the site, not the dashboard
  await expect(page.getByText('Sign in with CKAuth', {exact: true})).toBeVisible()
  await expect(page.getByText('Beta', {exact: true})).toBeVisible()
  await signIn(page, verifiedUser)

  await expect(page).toHaveURL(/\/authorize\/consent\?request=[0-9a-f-]{36}$/)
  await expect(page.getByRole('heading', {name: /^\W*Shop\W* wants to know who you are$/})).toBeVisible()
  await expect(page.getByText('shop.example', {exact: true})).toBeVisible()
  // the person's own values, not "your email"
  await expect(page.getByText(verifiedUser.email).first()).toBeVisible()
  await page.getByRole('button', {name: 'Allow'}).click()

  await expect(page.getByRole('heading', {name: 'Shop callback'})).toBeVisible()
  expect(arrived).toHaveLength(1)
  expect([...arrived[0]!.searchParams.keys()]).toEqual(['code', 'state', 'iss'])
  expect(arrived[0]!.searchParams.get('state')).toBe('first-visit')
  // the issuer is the web app's origin (FRONTEND_URL), never the api's own address
  expect(arrived[0]!.searchParams.get('iss')).toBe('http://localhost:4180')
})

// the same trick on a screen that has only just appeared. clicked from inside the page, 100 ms after the button first
// exists: from outside, a slow machine could be too late for the half second and prove nothing
test('a click in the first half second of the screen is not a yes', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  await watchCallback(page)
  const answers: string[] = []
  page.on('request', (request) => { if(request.url().endsWith('/consent') && request.method() === 'POST') answers.push(request.url()) })
  await page.addInitScript(() => {
    const scope = globalThis as any
    const allow = () => [...scope.document.querySelectorAll('button')].find((button: any) => button.textContent === 'Allow')
    const observer = new scope.MutationObserver(() => {
      if(!allow()) return
      observer.disconnect()
      // found again, as the page may have drawn it anew; counted only if there is a button to click
      setTimeout(() => {
        const button = allow()
        if(!button) return
        button.click()
        scope.clickedEarly = true
      }, 100)
    })
    observer.observe(scope.document, {subtree: true, childList: true})
  })
  await page.goto(authorizePath(clientId, 'too-soon'))
  await signIn(page, verifiedUser)

  await page.waitForFunction(() => (globalThis as any).clickedEarly)
  await expect(page.getByRole('button', {name: 'Allow'})).toBeEnabled()
  expect(answers).toEqual([])
})

// a hostile page can put a window of its own on top, ask for a double click and close it on the first one
test('a click the moment the screen appears or comes back to the front is not a yes', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  const arrived = await watchCallback(page)
  const answers: string[] = []
  page.on('request', (request) => { if(request.url().endsWith('/consent') && request.method() === 'POST') answers.push(request.url()) })
  await page.goto(authorizePath(clientId, 'steered'))
  await signIn(page, verifiedUser)
  const allow = page.getByRole('button', {name: 'Allow'})
  await expect(allow).toBeEnabled()

  // the window coming to the front, and its tab being switched to, which some browsers report only as the second
  for(const type of ['focus', 'visibilitychange']) {
    await allow.evaluate(async (button: any, type) => {
      const target = type === 'focus' ? globalThis as any : (globalThis as any).document
      target.dispatchEvent(new Event(type))
      await new Promise((resolve) => { setTimeout(resolve, 100) })
      button.click()
    }, type)
    await expect(allow).toBeEnabled()
    expect(answers).toEqual([])
  }

  await allow.click()
  await expect(page.getByRole('heading', {name: 'Shop callback'})).toBeVisible()
  expect(arrived[0]!.searchParams.get('code')).toBeTruthy()
})

test('cancel sends access_denied, and nothing is remembered', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  const arrived = await watchCallback(page)

  await page.goto(authorizePath(clientId, 'cancelled'))
  await signIn(page, verifiedUser)
  await page.getByRole('button', {name: 'Cancel'}).click()
  await expect(page.getByRole('heading', {name: 'Shop callback'})).toBeVisible()
  expect(arrived[0]!.searchParams.get('error')).toBe('access_denied')
  expect(arrived[0]!.searchParams.get('code')).toBeNull()

  // no consent was saved, so the next try asks again
  await page.goto(authorizePath(clientId, 'again'))
  await expect(page).toHaveURL(/\/authorize\/consent\?request=/)
})

test('a returning user who already allowed the app goes straight back (single sign-on)', async ({page, verifiedUser}) => {
  const clientId = await registerApp()
  const arrived = await watchCallback(page)

  await page.goto(authorizePath(clientId, 'one'))
  await signIn(page, verifiedUser)
  await page.getByRole('button', {name: 'Allow'}).click()
  await expect(page.getByRole('heading', {name: 'Shop callback'})).toBeVisible()

  // this time /authorize itself answers with a 302 to the app. page.route doesn't see the target of a server redirect,
  // so the request is watched instead; shop.example doesn't exist, so that navigation itself fails, which is expected
  const callback = page.waitForRequest((request) => request.url().startsWith(CALLBACK))
  await page.goto(authorizePath(clientId, 'two')).catch(() => {})
  const second = new URL((await callback).url())
  expect(second.searchParams.get('state')).toBe('two')
  expect(second.searchParams.get('code')).toBeTruthy()
  // the first answer came through the consent screen; whether page.route also saw the second differs by browser
  // (webkit routes a redirect's target, chromium doesn't), so only the first is checked there
  expect(arrived[0]?.searchParams.get('state')).toBe('one')
})

test('the error page explains a fixed code and never shows text from the url', async ({page}) => {
  await page.goto(authorizePath('00000000-0000-4000-8000-000000000000', 'x'))
  await expect(page).toHaveURL('/authorize/error?error=invalid_client')
  await expect(page.getByRole('heading', {name: 'This app can\'t use CKAuth'})).toBeVisible()
  await expect(page.getByText('Beta', {exact: true})).toBeVisible()

  await page.goto('/authorize/error?error=%3Cb%3EYour%20account%20is%20locked%3C%2Fb%3E')
  await expect(page.getByRole('heading', {name: 'This sign-in can\'t continue'})).toBeVisible()
  await expect(page.getByText('Your account is locked')).toHaveCount(0)
})

test('a consent link with an unknown request goes to the expired page', async ({page, verifiedUser}) => {
  await page.goto('/sign-in')
  await signIn(page, verifiedUser)
  await expect(page).toHaveURL('/dashboard')
  // signing in navigates to the dashboard twice (the page, and GuestOnly once the user loads); wait until it has settled,
  // or webkit lets the second one interrupt the goto below
  await expect(page.getByRole('heading', {name: `Hi, ${verifiedUser.firstName}`})).toBeVisible()
  await page.goto('/authorize/consent?request=00000000-0000-4000-8000-000000000000')
  await expect(page).toHaveURL('/authorize/error?error=request_expired')
  await expect(page.getByRole('heading', {name: 'This sign-in has expired'})).toBeVisible()
})
