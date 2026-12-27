import { createHash, randomBytes } from 'node:crypto'
import pg from 'pg'
import { test, expect } from './fixtures.ts'
import { e2eDatabaseUrl } from './database-url.ts'
import type { Page } from '@playwright/test'

// the dashboard's connected apps in a real browser (docs/specs/05-connected-apps.md, rows 5 and 8). apps are registered as
// rows, and their pages answered by page.route, never a real site

type User = {email: string, password: string, firstName: string}
type App = {name: string, host: string, status?: 'active' | 'disabled', scopes?: string[]}

async function withDatabase<T>(work: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client({connectionString: e2eDatabaseUrl()})
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

const callbackOf = (host: string) => `https://${host}/callback`

const registerApp = ({name, host, status = 'active'}: App) => withDatabase(async (client) => {
  const {rows} = await client.query(
    `insert into oauth_clients (name, type, secret_hash, redirect_uris, allowed_scopes, sector, status)
     values ($1, 'confidential', $2, $3, '{openid,profile,email,offline_access}', $4, $5) returning id`,
    [name, createHash('sha256').update(randomBytes(32)).digest('hex'), [callbackOf(host)], host, status],
  )
  return rows[0].id as string
})

// already allowed, the first one longest ago
async function allowedApps(user: User, apps: App[]) {
  for(const [index, app] of apps.entries()) {
    const clientId = await registerApp(app)
    await withDatabase((client) => client.query(
      `insert into oauth_consents (user_id, client_id, scopes, created_at)
       select id, $2, $3, now() - make_interval(hours => $4) from users where email = $1`,
      [user.email, clientId, app.scopes ?? ['openid', 'profile', 'email', 'offline_access'], apps.length - index],
    ))
  }
}

const authorizePath = (clientId: string, host: string) => `/api/oauth/authorize?${new URLSearchParams({
  response_type: 'code', client_id: clientId, redirect_uri: callbackOf(host), scope: 'openid email offline_access', state: 's',
  code_challenge: createHash('sha256').update(randomBytes(32)).digest('base64url'), code_challenge_method: 'S256',
})}`

async function signIn(page: Page, user: User) {
  await page.goto('/sign-in')
  await page.getByLabel('Email').fill(user.email)
  await page.getByLabel('Password', {exact: true}).fill(user.password)
  await page.getByRole('main').getByRole('button', {name: 'Sign in'}).click()
  await expect(page.getByRole('heading', {name: `Hi, ${user.firstName}`})).toBeVisible()
}

const card = (page: Page) => page.locator('#connected-apps')
const rows = (page: Page) => card(page).locator('ul.divide-y > li')
// the name is wrapped in invisible direction marks, so it's matched as part of the label
const disconnectButton = (page: Page, name: string) => card(page).getByRole('button', {name: new RegExp(`^Disconnect .*${name}`)})
const sidewaysScroll = (page: Page) => page.evaluate<number>('document.documentElement.scrollWidth - document.documentElement.clientWidth')

test('allow an app, see it, disconnect it, and be asked again next time', async ({page, verifiedUser}) => {
  const host = 'shop.example'
  const clientId = await registerApp({name: 'Shop', host})
  await page.route(`${callbackOf(host)}**`, (route) => route.fulfill({status: 200, contentType: 'text/html', body: '<h1>Shop callback</h1>'}))
  await signIn(page, verifiedUser)
  await expect(card(page).getByText('No connected apps.')).toBeVisible()

  await page.goto(authorizePath(clientId, host))
  // the consent screen says how long, and where to take it back
  await expect(page.getByText('For up to 30 days, even after you close it')).toBeVisible()
  await expect(page.getByText(/You can disconnect \W*Shop\W* any time from Connected apps on your dashboard/)).toBeVisible()
  await page.getByRole('button', {name: 'Allow'}).click()
  await expect(page.getByRole('heading', {name: 'Shop callback'})).toBeVisible()

  await page.goto('/dashboard')
  await expect(rows(page)).toHaveCount(1)
  await expect(rows(page)).toContainText('shop.example')
  await expect(rows(page)).toContainText('You allowed: Your email address · Stay connected')
  await expect(card(page).getByText('Beta', {exact: true})).toBeVisible()

  await disconnectButton(page, 'Shop').click()
  await expect(card(page).getByText(/It keeps what it already received, and may keep you signed in there for a while/)).toBeVisible()
  await card(page).getByRole('button', {name: 'Yes, disconnect'}).click()
  await expect(card(page).getByRole('status')).toContainText('is disconnected')
  await expect(rows(page)).toHaveCount(0)
  await page.reload()
  await expect(card(page).getByText('No connected apps.')).toBeVisible()

  await page.goto(authorizePath(clientId, host))
  await expect(page).toHaveURL(/\/authorize\/consent\?request=/)
})

test('row 8, by keyboard: the question takes focus, Escape and Cancel give it back, and nothing is trapped', async ({page, verifiedUser}) => {
  await allowedApps(verifiedUser, [{name: 'Clinic', host: 'clinic.example'}, {name: 'Shop', host: 'shop.example'}])
  await signIn(page, verifiedUser)
  const shop = disconnectButton(page, 'Shop')
  const question = card(page).getByRole('group', {name: /^Disconnect .*Shop/})

  await shop.focus()
  await page.keyboard.press('Enter')
  await expect(question).toBeFocused()
  // a stray enter answers nothing
  await page.keyboard.press('Enter')
  await expect(rows(page)).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(question).toHaveCount(0)
  await expect(shop).toBeFocused()

  await page.keyboard.press('Enter')
  await expect(question).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(question.getByRole('button', {name: 'Yes, disconnect'})).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(question.getByRole('button', {name: 'Cancel'})).toBeFocused()
  await page.keyboard.press('Tab')
  // on to the next app, out of the question
  await expect(disconnectButton(page, 'Clinic')).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Enter')
  await expect(shop).toBeFocused()

  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(rows(page)).toHaveCount(1)
  await expect(page.locator(':focus')).toContainText('is disconnected')
  await page.keyboard.press('Tab')
  await expect(disconnectButton(page, 'Clinic')).toBeFocused()
})

test('row 8, at 320 px: empty, one app, and ten with the longest names all fit', async ({page, verifiedUser}) => {
  await page.setViewportSize({width: 320, height: 700})
  await signIn(page, verifiedUser)
  await expect(card(page).getByText('No connected apps.')).toBeVisible()
  expect(await sidewaysScroll(page)).toBe(0)

  await allowedApps(verifiedUser, [{name: 'Shop', host: 'shop.example'}])
  await page.reload()
  await expect(rows(page)).toHaveCount(1)
  expect(await sidewaysScroll(page)).toBe(0)

  // the database's limits: a name of 80 characters with no space, a host of 253
  const longest = (index: number): App => ({name: `${index}${'W'.repeat(79)}`, host: `${index}${'a'.repeat(62)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(53)}.example`, status: index % 2 ? 'disabled' : 'active'})
  await allowedApps(verifiedUser, Array.from({length: 9}, (_, index) => longest(index)))
  await page.reload()
  await expect(rows(page)).toHaveCount(10)
  await disconnectButton(page, '8W').click()
  await expect(card(page).getByRole('button', {name: 'Yes, disconnect'})).toBeVisible()
  expect(await sidewaysScroll(page)).toBe(0)
  // nothing sticks out of the card either, or is cut short
  const outside = await page.evaluate<number>(`(() => {
    const card = document.querySelector('#connected-apps')
    const edge = card.getBoundingClientRect()
    return [...card.querySelectorAll('*')].filter((child) => {
      const box = child.getBoundingClientRect()
      return box.width > 0 && (box.right > edge.right + 1 || box.left < edge.left - 1 || getComputedStyle(child).textOverflow === 'ellipsis')
    }).length
  })()`)
  expect(outside).toBe(0)
  await expect(card(page).getByText('Switched off', {exact: true})).toHaveCount(4)
})

test('a failed disconnect keeps the app and the question, and says so', async ({page, verifiedUser}) => {
  await allowedApps(verifiedUser, [{name: 'Shop', host: 'shop.example'}])
  await signIn(page, verifiedUser)
  await page.route('**/api/auth/apps/*', (route) => route.fulfill({status: 500, json: {success: false, message: 'x'}}))
  await disconnectButton(page, 'Shop').click()
  await card(page).getByRole('button', {name: 'Yes, disconnect'}).click()
  await expect(card(page).getByRole('alert')).toContainText('Something went wrong on our side')
  // there's still a way out
  await expect(card(page).getByText(/Changing your password.*disconnects every app/)).toBeVisible()
  await expect(rows(page)).toHaveCount(1)
  await page.unroute('**/api/auth/apps/*')
  await card(page).getByRole('button', {name: 'Yes, disconnect'}).click()
  await expect(rows(page)).toHaveCount(0)
})

test('changing the password empties the list, since it disconnects every app', async ({page, verifiedUser}) => {
  await allowedApps(verifiedUser, [{name: 'Shop', host: 'shop.example'}])
  await signIn(page, verifiedUser)
  await expect(rows(page)).toHaveCount(1)
  await page.getByRole('button', {name: 'Change password'}).click()
  await page.getByLabel('Current password', {exact: true}).fill(verifiedUser.password)
  await page.getByLabel('New password', {exact: true}).fill('Another-horse-battery-9')
  await page.getByLabel('Confirm new password', {exact: true}).fill('Another-horse-battery-9')
  await page.getByRole('button', {name: 'Update password'}).click()
  await expect(page.getByText(/apps you use with CKAuth will ask for your permission again/)).toBeVisible()
  await expect(rows(page)).toHaveCount(0)
})

test('with sign in with ckauth switched off the card is hidden, unless something can still be withdrawn', async ({page, verifiedUser}) => {
  const app = {clientId: '00000000-0000-4000-8000-000000000000', name: 'Shop', host: 'shop.example', status: 'active', scopes: ['openid'], allowedAt: new Date().toISOString(), changedAt: null}
  let answer: {status: number, json: unknown} = {status: 200, json: {success: true, message: '', data: {available: false, apps: []}}}
  await page.route('**/api/auth/apps', (route) => route.fulfill(answer))
  const reload = async () => {
    const loaded = page.waitForResponse('**/api/auth/apps')
    await page.reload()
    await loaded
    await expect(page.locator('#devices li').first()).toBeVisible()
    // a card that shouldn't be there needs a moment to appear, or its absence proves nothing
    await page.waitForTimeout(300)
  }
  await signIn(page, verifiedUser)
  await reload()
  await expect(card(page)).toHaveCount(0)

  answer = {status: 200, json: {success: true, message: '', data: {available: false, apps: [app]}}}
  await reload()
  await expect(rows(page)).toHaveCount(1)

  // an api from before this list, for the minutes between the two deploys
  answer = {status: 404, json: null}
  await reload()
  await expect(card(page)).toHaveCount(0)

  answer = {status: 500, json: {success: false, message: 'x'}}
  await reload()
  await expect(card(page).getByRole('alert')).toBeVisible()
  await expect(card(page).getByText(/Changing your password.*disconnects every app/)).toBeVisible()
  answer = {status: 200, json: {success: true, message: '', data: {available: true, apps: [app]}}}
  await card(page).getByRole('button', {name: 'Try again'}).click()
  await expect(rows(page)).toHaveCount(1)
  await expect(card(page).getByRole('alert')).toHaveCount(0)
})
