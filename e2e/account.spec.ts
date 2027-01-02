import { randomUUID } from 'node:crypto'
import { test, expect } from './fixtures.ts'
import type { Page } from '@playwright/test'

// what a signed-in person does to their own account from the dashboard

// random, so no rule about leaked or guessable passwords can ever refuse it; the prefix guarantees a letter
const freshPassword = () => `pw-${randomUUID()}`

async function signIn(page: Page, email: string, password: string) {
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password', {exact: true}).fill(password)
  await page.getByRole('main').getByRole('button', {name: 'Sign in'}).click()
}

test('change the password: this device stays signed in, the other is signed out', async ({page, browser, extraHTTPHeaders, newUser}) => {
  const oldPassword = freshPassword()
  const newPassword = freshPassword()
  const user = await newUser('Grace', oldPassword)
  const greeting = {name: `Hi, ${user.firstName}`}

  // a second device, with its own cookies. the headers keep it under this test's own address for the rate limits
  const otherDevice = await browser.newContext(extraHTTPHeaders ? {extraHTTPHeaders} : {})
  const other = await otherDevice.newPage()
  for(const device of [page, other]) {
    await device.goto('/sign-in')
    await signIn(device, user.email, oldPassword)
    await expect(device.getByRole('heading', greeting)).toBeVisible()
  }

  await page.getByRole('button', {name: 'Change password'}).click()
  await page.getByLabel('Current password', {exact: true}).fill(oldPassword)
  await page.getByLabel('New password', {exact: true}).fill(newPassword)
  await page.getByLabel('Confirm new password', {exact: true}).fill(newPassword)
  await page.getByRole('button', {name: 'Update password'}).click()
  await expect(page.getByText('Password changed. Every other device has been signed out')).toBeVisible()

  // a reload asks the api again, so the greeting can't be left over from before
  await page.reload()
  await expect(page.getByRole('heading', greeting)).toBeVisible()

  await other.reload()
  await expect(other.getByText('You\'ve been signed out on this device.')).toBeVisible()
  await expect(other).toHaveURL('/sign-in')

  await signIn(other, user.email, oldPassword)
  await expect(other.getByRole('alert')).toContainText('That email and password don\'t match')

  await signIn(other, user.email, newPassword)
  await expect(other).toHaveURL('/dashboard')
  await expect(other.getByRole('heading', greeting)).toBeVisible()

  await otherDevice.close()
})
