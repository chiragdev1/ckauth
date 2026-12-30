import { randomBytes } from 'node:crypto'
import * as client from 'openid-client'
import type { Page } from '@playwright/test'
import { codeNow, enrol, forgetUsedCodes, manageUsers, query, type User } from './admin.ts'
import { expect, test } from './fixtures.ts'

// registering and changing apps in a real browser (docs/specs/04-admin-apps.md)
const CKAUTH = 'http://localhost:4180'

// every browser runs these against one database
const newHost = () => `shop-${randomBytes(6).toString('hex')}.example`
const sidewaysScroll = (page: Page) => page.evaluate<number>('document.documentElement.scrollWidth - document.documentElement.clientWidth')

async function adminOnApps(page: Page, user: User) {
  await manageUsers(['role', user.email, 'admin'])
  const secret = await enrol(user)
  await forgetUsedCodes(user)
  await page.goto('/sign-in')
  await page.getByLabel('Email').fill(user.email)
  await page.getByLabel('Password', {exact: true}).fill(user.password)
  await page.getByRole('main').getByRole('button', {name: 'Sign in'}).click()
  await page.getByLabel('Code from your authenticator app').fill(codeNow(secret))
  await page.getByRole('main').getByRole('button', {name: /^Sign/}).click()
  await expect(page.getByRole('heading', {name: `Hi, ${user.firstName}`})).toBeVisible()
  // the way there, from the page admins know
  await page.goto('/admin')
  await page.getByRole('navigation', {name: 'Admin pages'}).getByRole('link', {name: 'Apps'}).click()
  await expect(page.getByRole('heading', {name: 'Apps', exact: true})).toBeVisible()
  await expect(page.getByText('Beta', {exact: true})).toBeVisible()
  return {
    secret,
    confirm: async () => {
      const dialog = page.getByRole('dialog')
      await forgetUsedCodes(user)
      await dialog.getByLabel('Your password').fill(user.password)
      await dialog.getByLabel('Code from your authenticator app').fill(codeNow(secret))
      await dialog.getByRole('button', {name: 'Confirm'}).click()
    },
  }
}

async function fillForm(page: Page, name: string, addresses: string) {
  await page.getByRole('button', {name: 'Register an app'}).click()
  await page.getByLabel('Name', {exact: true}).first().fill(name)
  await page.getByLabel('Redirect addresses').fill(addresses)
  await page.getByLabel('The Privacy Policy already names this app').check()
}

// webkit takes close to the usual 30 seconds for the longest of these
test.slow()

const register = (page: Page) => page.getByRole('button', {name: 'Register', exact: true})
const card = (page: Page, name: string) => page.getByRole('listitem').filter({has: page.getByRole('heading', {name})})
const codeUnder = (page: Page, label: string) => page.getByRole('dialog').locator('div', {has: page.getByText(label, {exact: true})}).last().locator('code')

test('row 10: register, copy the secret, sign in with a real client library, switch off: sign-in stops', async ({page, verifiedUser}) => {
  const host = newHost()
  const callback = `https://${host}/callback`
  const {confirm} = await adminOnApps(page, verifiedUser)
  await fillForm(page, host, callback)
  await page.getByLabel('Stay connected').check()
  await register(page).click()
  await confirm()

  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('this is the only time it\'s shown')).toBeVisible()
  const clientId = await codeUnder(page, 'Client ID').innerText()
  const clientSecret = await codeUnder(page, 'Client secret').innerText()
  expect(clientSecret).toMatch(/^ckauth_secret_[0-9a-f]{64}$/)
  // not closed by accident, and not without a question
  await page.keyboard.press('Escape')
  await dialog.getByRole('button', {name: 'Done'}).click()
  await expect(dialog.getByText('You haven\'t copied the secret')).toBeVisible()
  await dialog.getByRole('button', {name: 'Close without copying'}).click()
  await expect(dialog).toHaveCount(0)
  expect(await page.content()).not.toContain(clientSecret)
  // back where the form was opened, for someone using the keyboard
  await expect(page.getByRole('button', {name: 'Register an app'})).toBeFocused()
  await expect(card(page, host).getByText('0 people connected')).toBeVisible()

  // the app's server, which knows only what the page showed
  const config = await client.discovery(new URL(CKAUTH), clientId, undefined, client.ClientSecretBasic(clientSecret), {execute: [client.allowInsecureRequests]})
  const verifier = client.randomPKCECodeVerifier()
  const authorizeUrl = async () => client.buildAuthorizationUrl(config, {
    redirect_uri: callback, scope: 'openid email offline_access', state: 's', code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
  }).href
  await page.route(`https://${host}/**`, (route) => route.fulfill({contentType: 'text/html', body: '<h1>Signed in to the shop</h1>'}))
  await page.goto(await authorizeUrl())
  await expect(page.getByText(host).first()).toBeVisible()
  await page.getByRole('button', {name: 'Allow'}).click()
  await expect(page.getByRole('heading', {name: 'Signed in to the shop'})).toBeVisible()
  const tokens = await client.authorizationCodeGrant(config, new URL(page.url()), {pkceCodeVerifier: verifier, expectedState: 's'})
  expect(await client.fetchUserInfo(config, tokens.access_token, tokens.claims()!.sub)).toMatchObject({email: verifiedUser.email})

  await page.goto('/admin/apps')
  await expect(card(page, host).getByText('1 person connected')).toBeVisible()
  await card(page, host).getByRole('button', {name: /^Switch off/}).click()
  await page.getByRole('button', {name: 'Yes, switch off'}).click()
  await expect(card(page, host).getByText('Switched off', {exact: true})).toBeVisible()
  await expect(card(page, host).getByRole('button', {name: /^Switch on/})).toBeFocused()
  await page.goto(await authorizeUrl())
  await expect(page).toHaveURL(/\/authorize\/error\?error=invalid_client/)
  await expect(client.refreshTokenGrant(config, tokens.refresh_token!)).rejects.toThrow()

  // and the log says who did what
  await page.goto('/admin')
  await expect(page.getByText(`switched off the app ${host}`)).toBeVisible()
})

test('typing isn\'t lost: a cancelled password, a wrong address, a shared host, another admin\'s change; two presses make one app', async ({page, verifiedUser}) => {
  const host = newHost()
  const {confirm} = await adminOnApps(page, verifiedUser)
  await fillForm(page, host, `https://${host}\nhttps://${host}/ok\nhttp://${host}/cb`)
  const addresses = page.getByLabel('Redirect addresses')
  await register(page).click()
  await page.getByRole('dialog').getByRole('button', {name: 'Cancel'}).click()
  await expect(page.getByText('Nothing was changed')).toBeVisible()
  await expect(addresses).toHaveValue(`https://${host}\nhttps://${host}/ok\nhttp://${host}/cb`)

  await register(page).click()
  await confirm()
  // each wrong one by its number, with the form to copy
  await expect(page.getByText(`Address 1: Write it exactly like this: https://${host}/`)).toBeVisible()
  await expect(page.getByText('Address 3: Use https.')).toBeVisible()
  expect(await sidewaysScroll(page)).toBe(0)
  await addresses.fill(`https://${host}/ok`)

  await register(page).dblclick()
  await expect(codeUnder(page, 'Client secret')).toBeVisible()
  expect(await sidewaysScroll(page)).toBe(0)
  await page.getByRole('dialog').getByRole('button', {name: 'Done'}).click()
  await page.getByRole('button', {name: 'Close without copying'}).click()
  expect(await query('select name from oauth_clients where sector = $1', [host])).toEqual([{name: host}])
  expect(await sidewaysScroll(page)).toBe(0)

  // a second app on the same host is a decision
  await fillForm(page, `${host} two`, `https://${host}/two`)
  await register(page).click()
  await expect(page.getByText(`already uses ${host}`)).toBeVisible()
  await register(page).click()
  await expect(page.getByText(`already uses ${host}`)).toBeVisible()
  expect((await query('select 1 from oauth_clients where sector = $1', [host])).length).toBe(1)
  await page.getByLabel('Both apps may know each person by the same ID').check()
  await register(page).click()
  await page.getByRole('dialog').getByRole('button', {name: 'Done'}).click()
  await page.getByRole('button', {name: 'Close without copying'}).click()

  // another admin saves while this form is open
  const mine = card(page, `${host} two`)
  await mine.getByRole('button', {name: /^Edit/}).click()
  // Q13: the error under the empty box would push "Cancel" down from under the pointer, and the press would miss
  await mine.getByLabel('Name', {exact: true}).first().fill('')
  await mine.getByRole('button', {name: 'Cancel'}).click({position: {x: 20, y: 3}})
  await expect(mine.getByRole('button', {name: 'Save'})).toHaveCount(0)
  await mine.getByRole('button', {name: /^Edit/}).click()
  await mine.getByLabel('Name', {exact: true}).first().fill(`${host} three`)
  await query('update oauth_clients set updated_at = now() where name = $1', [`${host} two`])
  await mine.getByRole('button', {name: 'Save'}).click()
  await expect(mine.getByText('what you typed isn\'t saved')).toBeVisible()
  await expect(mine.getByLabel('Name', {exact: true}).first()).toHaveValue(`${host} three`)
  await mine.getByRole('button', {name: 'Load the latest version'}).click()
  await expect(mine.getByLabel('Name', {exact: true}).first()).toHaveValue(`${host} two`)
  await mine.getByLabel('Name', {exact: true}).first().fill(`${host} three`)
  await mine.getByRole('button', {name: 'Save'}).click()
  await expect(card(page, `${host} three`)).toBeVisible()
})

test('a lost answer: the page says to renew, warns about the older secret, and a public app has none', async ({page, verifiedUser}) => {
  const host = newHost()
  const {confirm} = await adminOnApps(page, verifiedUser)
  await fillForm(page, host, `https://${host}/cb`)
  await register(page).click()
  await confirm()
  await page.getByRole('dialog').getByRole('button', {name: 'Done'}).click()
  await page.getByRole('button', {name: 'Close without copying'}).click()

  // the server renews it, and the answer never arrives
  const mine = card(page, host)
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/admin/apps/*/secret', async (route) => { await route.fetch(); await held; await route.abort() }, {times: 1})
  await mine.getByRole('button', {name: /^New secret/}).click()
  await mine.getByRole('button', {name: 'Renew the secret'}).click()
  // back while it runs: they stay, since the answer may hold a secret
  await page.goBack()
  await expect(page).toHaveURL(/\/admin\/apps$/)
  release()
  await expect(mine.getByRole('alert')).toBeVisible()
  await expect(mine.getByText('Only two work at a time')).toBeVisible()
  await mine.getByLabel('Not at all').check()
  await mine.getByRole('button', {name: 'Renew the secret'}).click()
  await expect(codeUnder(page, 'Client secret')).toHaveText(/^ckauth_secret_/)
  // and that press isn't remembered: nobody is leaving now
  await expect(page.getByRole('dialog').getByRole('button', {name: 'Done'})).toBeVisible()
  await page.getByRole('dialog').getByRole('button', {name: 'Done'}).click()
  await page.getByRole('button', {name: 'Close without copying'}).click()
  await expect(mine.getByText('Old secret')).toHaveCount(0)

  const phoneApp = `Phone ${host}`
  await fillForm(page, phoneApp, 'com.example.app:/callback\nhttp://127.0.0.1/callback')
  await page.getByLabel('Runs in a browser, on a phone or on a computer').check()
  await register(page).click()
  await expect(page.getByRole('dialog').getByText('A public app has no secret')).toBeVisible()
  await page.getByRole('dialog').getByRole('button', {name: 'Done'}).click()
  await expect(card(page, phoneApp).getByText('com.example.app', {exact: true})).toBeVisible()
  await expect(card(page, phoneApp).getByRole('button', {name: /^New secret/})).toHaveCount(0)
  expect(await sidewaysScroll(page)).toBe(0)
})

test('spec 09, row 15: how ID tokens are signed is chosen, saved and seen on the card', async ({page, verifiedUser}) => {
  const host = newHost()
  const {confirm} = await adminOnApps(page, verifiedUser)
  await fillForm(page, host, `https://${host}/cb`)
  const choices = page.getByRole('group', {name: 'How its ID tokens are signed'})
  const rs256 = choices.getByRole('radio', {name: /^RS256/})
  const es256 = choices.getByRole('radio', {name: /^ES256/})
  await expect(rs256).toBeChecked()
  await es256.check()
  await register(page).click()
  await confirm()
  await page.getByRole('dialog').getByRole('button', {name: 'Done'}).click()
  await page.getByRole('button', {name: 'Close without copying'}).click()

  const mine = card(page, host)
  const stored = () => query('select id_token_alg from oauth_clients where sector = $1', [host])
  await expect(mine.getByText('Signed with ES256', {exact: true})).toBeVisible()
  expect(await stored()).toEqual([{id_token_alg: 'ES256'}])

  // the form opens on what the app has, not on the default
  await mine.getByRole('button', {name: /^Edit/}).click()
  await expect(es256).toBeChecked()
  await rs256.check()
  await mine.getByRole('button', {name: 'Save'}).click()
  await expect(mine.getByText('Signed with RS256', {exact: true})).toBeVisible()
  await expect(mine.getByRole('button', {name: 'Save'})).toHaveCount(0)
  expect(await stored()).toEqual([{id_token_alg: 'RS256'}])

  await page.reload()
  await expect(mine.getByText('Signed with RS256', {exact: true})).toBeVisible()
  await mine.getByRole('button', {name: /^Edit/}).click()
  await expect(rs256).toBeChecked()

  // and the log says what it was and what it is
  await page.goto('/admin')
  await expect(page.getByText(`changed the app ${host} (ID tokens now signed with RS256, was ES256)`)).toBeVisible()
})

test('only admins see the page', async ({page, verifiedUser}) => {
  await page.goto('/sign-in')
  await page.getByLabel('Email').fill(verifiedUser.email)
  await page.getByLabel('Password', {exact: true}).fill(verifiedUser.password)
  await page.getByRole('main').getByRole('button', {name: 'Sign in'}).click()
  await expect(page.getByRole('heading', {name: `Hi, ${verifiedUser.firstName}`})).toBeVisible()
  for(const path of ['/admin', '/admin/apps']) {
    await page.goto(path)
    await expect(page.getByRole('heading', {name: `Hi, ${verifiedUser.firstName}`})).toBeVisible()
    await expect(page).toHaveURL(/\/dashboard$/)
  }
})

test('a secret is not lost: the back button asks, and a second one waits for the first', async ({page, verifiedUser}) => {
  const host = newHost()
  const {confirm} = await adminOnApps(page, verifiedUser)
  const dialog = page.getByRole('dialog')
  const secret = codeUnder(page, 'Client secret')
  await fillForm(page, host, `https://${host}/cb`)
  await register(page).click()
  await confirm()
  await expect(secret).toBeVisible()
  const first = await secret.innerText()

  await page.goBack()
  await expect(dialog.getByText('You haven\'t copied the secret')).toBeVisible()
  await dialog.getByRole('button', {name: 'Keep it open'}).click()
  await expect(dialog.getByText('You haven\'t copied the secret')).toHaveCount(0)
  await expect(secret).toHaveText(first)
  await expect(page).toHaveURL(/\/admin\/apps$/)
  await dialog.getByRole('button', {name: 'Done'}).click()
  await dialog.getByRole('button', {name: 'Close without copying'}).click()
  await expect(dialog).toHaveCount(0)

  // a registration that takes its time, and a renewal answered before it
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/admin/apps', async (route) => {
    if(route.request().method() === 'POST') await held
    await route.continue()
  })
  const other = newHost()
  await fillForm(page, other, `https://${other}/cb`)
  await register(page).click()
  await card(page, host).getByRole('button', {name: /^New secret/}).click()
  await card(page, host).getByRole('button', {name: 'Renew the secret'}).click()
  await expect(page.getByRole('dialog', {name: host})).toBeVisible()
  const renewed = await secret.innerText()
  expect(renewed).not.toBe(first)
  const registered = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/api/admin/apps'))
  release()
  expect((await registered).status()).toBe(201)
  // the list has it, so the page has had its answer
  await expect(page.getByText(other, {exact: true}).first()).toBeAttached()
  await expect(secret).toHaveText(renewed)
  await dialog.getByRole('button', {name: 'Done'}).click()
  await dialog.getByRole('button', {name: 'Close without copying'}).click()
  await expect(page.getByRole('dialog', {name: other})).toBeVisible()
  await expect(secret).not.toHaveText(renewed)

  // the answer "close" also goes where the back button was going
  await page.goBack()
  await dialog.getByRole('button', {name: 'Close without copying'}).click()
  await expect(page.getByRole('heading', {name: 'Users', exact: true})).toBeVisible()
  await expect(page).toHaveURL(/\/admin$/)
})

test('an open form is left alone: by a reload, by the other form, and by one key', async ({page, verifiedUser}) => {
  const host = newHost()
  const {confirm} = await adminOnApps(page, verifiedUser)
  await fillForm(page, host, `https://${host}/a\nhttps://${host}/b`)
  await register(page).click()
  await confirm()
  await page.getByRole('dialog').getByRole('button', {name: 'Done'}).click()
  await page.getByRole('button', {name: 'Close without copying'}).click()

  const mine = card(page, host)
  const edit = mine.getByRole('button', {name: /^Edit/})
  const name = mine.getByLabel('Name', {exact: true}).first()
  await edit.click()
  await name.fill('typed here')
  // another admin's change arrives with the list
  await query('update oauth_clients set updated_at = now() where name = $1', [host])
  await page.getByRole('button', {name: 'Refresh'}).click()
  await expect(mine.getByText('what you typed isn\'t saved')).toBeVisible()
  await expect(name).toHaveValue('typed here')
  await mine.getByRole('button', {name: 'Load the latest version'}).click()
  await expect(name).toHaveValue(host)

  // both forms at once: a label is for the field in its own form
  await page.getByRole('button', {name: 'Register an app'}).click()
  await mine.locator('label', {hasText: 'Redirect addresses'}).click()
  await expect(mine.locator('textarea[name=redirectUris]')).toBeFocused()

  // a line pasted twice over another is a change, not the same list
  await mine.locator('textarea[name=redirectUris]').fill(`https://${host}/a\nhttps://${host}/a`)
  const sent = page.waitForRequest((request) => request.method() === 'PATCH')
  await mine.getByRole('button', {name: 'Save'}).click()
  expect((await sent).postDataJSON().redirectUris).toEqual([`https://${host}/a`, `https://${host}/a`])
  await expect(mine.getByText('Address 2: This address is already in the list')).toBeVisible()
  await mine.getByRole('button', {name: 'Cancel'}).click()

  // one key doesn't throw away what was typed
  await edit.click()
  await name.fill('typed again')
  await name.press('Escape')
  await expect(name).toHaveValue('typed again')
})

test('switching off when the answer is slow, then lost: the panel stays to say so, and never turns into "switch on"', async ({page, verifiedUser}) => {
  const host = newHost()
  const {confirm} = await adminOnApps(page, verifiedUser)
  await fillForm(page, host, `https://${host}/cb`)
  await register(page).click()
  await confirm()
  await page.getByRole('dialog').getByRole('button', {name: 'Done'}).click()
  await page.getByRole('button', {name: 'Close without copying'}).click()

  const mine = card(page, host)
  const panel = mine.getByRole('group').first()
  // enough apps for a second page, older than this one so that it stays on the first
  await query(`insert into oauth_clients (name, type, redirect_uris, allowed_scopes, sector, created_at)
    select 'Filler', 'public', '{http://127.0.0.1/cb}', '{openid}', 'filler.invalid', now() - interval '1 year' from generate_series(1, 21)`, [])
  await page.getByRole('button', {name: 'Refresh'}).click()
  await expect(page.getByRole('navigation', {name: 'Pages'}).getByRole('button', {name: 'Next'})).toBeEnabled()
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/admin/apps/*/disable', async (route) => { await route.fetch(); await held; await route.abort() }, {times: 1})
  await mine.getByRole('button', {name: /^Switch off/}).click()
  await mine.getByRole('button', {name: 'Yes, switch off'}).click()
  await expect(mine.getByRole('button', {name: 'One moment…'})).toBeVisible()
  await panel.press('Escape')
  // another page of the list doesn't take the panel away
  const pages = page.getByRole('navigation', {name: 'Pages'})
  await pages.getByRole('button', {name: 'Next'}).click()
  await expect(pages.getByText('Page 2 of')).toBeVisible()
  await expect(mine.getByRole('button', {name: 'One moment…'})).toBeVisible()
  await pages.getByRole('button', {name: 'Previous'}).click()
  await expect(pages.getByText('Page 1 of')).toBeVisible()
  // forced, since playwright waits for a button that says it's disabled
  await mine.getByRole('button', {name: /^Edit/}).click({force: true})
  await expect(mine.getByRole('button', {name: 'One moment…'})).toBeVisible()
  // the list, reloaded meanwhile, already knows
  await page.getByRole('button', {name: 'Refresh'}).click()
  await expect(mine.getByText('Switched off', {exact: true})).toBeVisible()
  await expect(panel).toContainText(`Switch ${host} off?`)
  release()
  await expect(panel).toContainText(`${host} is switched off now`)
  await expect(mine.getByRole('button', {name: 'Yes, switch on'})).toHaveCount(0)
  await panel.getByRole('button', {name: 'Close'}).click()
  await expect(panel).toHaveCount(0)
  // closed, it's only on its own page
  await pages.getByRole('button', {name: 'Next'}).click()
  await expect(pages.getByText('Page 2 of')).toBeVisible()
  await expect(mine).toHaveCount(0)
  expect(await query('select status from oauth_clients where sector = $1', [host])).toEqual([{status: 'disabled'}])
})

test('two changes at once: one confirmation is for both, and a secret on its way keeps the page', async ({page, verifiedUser}) => {
  const [host, other, third] = [newHost(), newHost(), newHost()]
  const {confirm} = await adminOnApps(page, verifiedUser)
  const dialog = page.getByRole('dialog')
  await fillForm(page, host, `https://${host}/cb`)
  await register(page).click()
  await confirm()
  await dialog.getByRole('button', {name: 'Done'}).click()
  await dialog.getByRole('button', {name: 'Close without copying'}).click()

  // the confirmation has run out, and both requests hear so at the same moment
  await query('update sessions set reauthenticated_at = null where user_id = (select id from users where email = $1)', [verifiedUser.email])
  let both = () => {}
  const together = new Promise<void>((resolve) => { both = resolve })
  await page.route('**/api/admin/apps/*/disable', async (route) => { await together; await route.continue() })
  await page.route('**/api/admin/apps', async (route) => {
    if(route.request().method() === 'POST') both()
    await route.continue()
  })
  await fillForm(page, other, `https://${other}/cb`)
  await card(page, host).getByRole('button', {name: /^Switch off/}).click()
  await card(page, host).getByRole('button', {name: 'Yes, switch off'}).click()
  const refused = page.waitForResponse((response) => response.url().endsWith('/disable') && response.status() === 403)
  await register(page).click()
  await refused
  await confirm()
  await expect(page.getByRole('dialog', {name: other})).toBeVisible()
  await expect.poll(() => query('select status from oauth_clients where sector = $1', [host])).toEqual([{status: 'disabled'}])
  await dialog.getByRole('button', {name: 'Done'}).click()
  await dialog.getByRole('button', {name: 'Close without copying'}).click()

  // back, from one secret's dialog, while another app's is still being made
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.unrouteAll()
  await page.route('**/api/admin/apps', async (route) => {
    if(route.request().method() === 'POST') await held
    await route.continue()
  })
  await fillForm(page, third, `https://${third}/cb`)
  await register(page).click()
  await card(page, other).getByRole('button', {name: /^New secret/}).click()
  await card(page, other).getByRole('button', {name: 'Renew the secret'}).click()
  await expect(page.getByRole('dialog', {name: other})).toBeVisible()
  await page.goBack()
  await dialog.getByRole('button', {name: 'Close without copying'}).click()
  await expect(dialog).toHaveCount(0)
  release()
  await expect(page.getByRole('dialog', {name: third})).toBeVisible()
  await expect(page).toHaveURL(/\/admin\/apps$/)
})
