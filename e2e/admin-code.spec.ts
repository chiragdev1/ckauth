import type { Page } from '@playwright/test'
import { codeNow, enrol, forgetUsedCodes, manageUsers, query, type User } from './admin.ts'
import { expect, test } from './fixtures.ts'

// an admin's sign-in code in a real browser (docs/specs/06-admin-mfa.md): set up with the real server command, then typed

async function typePassword(page: Page, user: User) {
  await page.getByLabel('Email').fill(user.email)
  await page.getByLabel('Password', {exact: true}).fill(user.password)
  await page.getByRole('main').getByRole('button', {name: 'Sign in'}).click()
}

const codeBox = (page: Page) => page.getByLabel('Code from your authenticator app')
const signInButton = (page: Page) => page.getByRole('main').getByRole('button', {name: /^Sign/})
const sidewaysScroll = (page: Page) => page.evaluate<number>('document.documentElement.scrollWidth - document.documentElement.clientWidth')

test('an admin: closed without a code, set up on the server, then signs in with one and confirms with another', async ({page, verifiedUser}) => {
  await manageUsers(['role', verifiedUser.email, 'admin'])
  await page.goto('/sign-in')
  await typePassword(page, verifiedUser)
  // the dashboard itself, not only its address: leaving while it still loads interrupts it in firefox and webkit
  await expect(page.getByRole('heading', {name: `Hi, ${verifiedUser.firstName}`})).toBeVisible()

  // no second factor yet: the page says how, shows nobody's data and has nothing to press that would do it
  await page.goto('/admin')
  await expect(page.getByRole('heading', {name: 'Set up a sign-in code first'})).toBeVisible()
  await expect(page.getByText(`manage-users mfa ${verifiedUser.email}`)).toBeVisible()
  await expect(page.getByText('Total users')).toHaveCount(0)
  expect(await sidewaysScroll(page)).toBe(0)

  const secret = await enrol(verifiedUser)
  // that signed this browser out
  await page.goto('/admin')
  await expect(page).toHaveURL('/sign-in')
  await typePassword(page, verifiedUser)
  await expect(page.getByRole('heading', {name: 'Enter your code'})).toBeVisible()
  await expect(codeBox(page)).toBeFocused()
  expect(await sidewaysScroll(page)).toBe(0)

  // caught before it is sent
  await codeBox(page).fill('12')
  await signInButton(page).click()
  await expect(page.getByText('The code is 6 digits')).toBeVisible()

  // far enough away in time to be wrong
  await codeBox(page).fill(codeNow(secret, 50))
  await signInButton(page).click()
  await expect(page.getByRole('alert')).toContainText('wrong or was already used')
  await expect(codeBox(page)).toHaveValue('')
  await expect(codeBox(page)).toBeFocused()

  // row 15: pressed twice quickly, sent once
  await forgetUsedCodes(verifiedUser)
  let sent = 0
  page.on('request', (request) => { if(request.url().endsWith('/api/auth/sign-in')) sent += 1 })
  await codeBox(page).fill(codeNow(secret))
  await signInButton(page).dblclick()
  await expect(page).toHaveURL('/admin')
  await expect(page.getByText('Total users')).toBeVisible()
  expect(sent).toBe(1)

  // sudo mode asks for both, and the first refusal keeps the dialog open
  await page.getByRole('button', {name: 'Invite a user'}).click()
  await page.getByLabel('First name').fill('Nia')
  await page.getByLabel('Email', {exact: true}).fill(`invited-${verifiedUser.email}`)
  await page.getByRole('button', {name: 'Send invite'}).click()
  const dialog = page.getByRole('dialog')
  // cancel works on the first press, though the empty password box has the focus. pressed near its top edge: an error under
  // the box would push the button down from under the pointer
  await expect(dialog.getByLabel('Your password')).toBeFocused()
  await dialog.getByRole('button', {name: 'Cancel'}).click({position: {x: 20, y: 3}})
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('Nothing was changed')).toBeVisible()
  await page.getByRole('button', {name: 'Send invite'}).click()
  await dialog.getByLabel('Your password').fill(verifiedUser.password)
  await dialog.getByLabel('Code from your authenticator app').fill(codeNow(secret, 50))
  await dialog.getByRole('button', {name: 'Confirm'}).click()
  await expect(dialog.getByRole('alert')).toContainText('wrong or was already used')
  await forgetUsedCodes(verifiedUser)
  await dialog.getByLabel('Code from your authenticator app').fill(codeNow(secret))
  await dialog.getByRole('button', {name: 'Confirm'}).click()
  await expect(page.getByText('Invite sent to')).toBeVisible()
})

test('a session from before the code can only sign in again, and going back from the code asks for the password', async ({page, verifiedUser}) => {
  await manageUsers(['role', verifiedUser.email, 'admin'])
  const secret = await enrol(verifiedUser)
  await forgetUsedCodes(verifiedUser)
  await page.goto('/sign-in')
  await typePassword(page, verifiedUser)

  await page.getByRole('button', {name: 'Use a different account'}).click()
  await expect(page.getByRole('heading', {name: 'Welcome back'})).toBeVisible()
  await expect(page.getByLabel('Password', {exact: true})).toHaveValue('')
  await typePassword(page, verifiedUser)
  await codeBox(page).fill(codeNow(secret))
  await signInButton(page).click()
  await expect(page.getByRole('heading', {name: `Hi, ${verifiedUser.firstName}`})).toBeVisible()

  // as a session looks that the previous version of the api started
  await query('update sessions set mfa_verified_at = null where user_id = (select id from users where email = $1)', [verifiedUser.email])
  await page.goto('/admin')
  await expect(page.getByRole('heading', {name: 'Sign in with your code'})).toBeVisible()
  await expect(page.getByText('Total users')).toHaveCount(0)
  await page.getByRole('button', {name: 'Sign in again'}).click()
  await expect(page).toHaveURL('/sign-in')

  await forgetUsedCodes(verifiedUser)
  await typePassword(page, verifiedUser)
  await codeBox(page).fill(codeNow(secret))
  await signInButton(page).click()
  await expect(page).toHaveURL('/admin')
  await expect(page.getByText('Total users')).toBeVisible()
})
