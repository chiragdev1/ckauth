import { randomUUID } from 'node:crypto'
import { test, expect } from './fixtures.ts'
import type { Page } from '@playwright/test'

// a forgotten password, from asking for the link to signing in with the new one

// random, so no rule about leaked or guessable passwords can ever refuse it; the prefix guarantees a letter
const freshPassword = () => `pw-${randomUUID()}`

async function ask(page: Page, email: string) {
  await page.goto('/forgot-password')
  await page.getByLabel('Email').fill(email)
  await page.getByRole('button', {name: 'Send reset link'}).click()
}

// on the sign-in page already, so the notice a reset leaves there isn't lost
async function signIn(page: Page, email: string, password: string) {
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password', {exact: true}).fill(password)
  await page.getByRole('main').getByRole('button', {name: 'Sign in'}).click()
}

async function choosePassword(page: Page, password: string) {
  await page.getByLabel('New password', {exact: true}).fill(password)
  await page.getByLabel('Confirm new password', {exact: true}).fill(password)
  await page.getByRole('button', {name: 'Update password'}).click()
}

test('reset a forgotten password with the emailed link, which then works only once', async ({page, newUser, inbox}) => {
  const oldPassword = freshPassword()
  const newPassword = freshPassword()
  const user = await newUser('Grace', oldPassword)

  await ask(page, user.email)
  await expect(page.getByRole('heading', {name: 'Check your inbox'})).toBeVisible()

  // the sign-up's own mails went to this address first, and the api answers before the reset mail is sent
  let mail: Awaited<ReturnType<typeof inbox.latest>> | undefined
  await expect.poll(async () => {
    mail = await inbox.latest(user.email)
    return mail.subject
  }).toBe('Reset your password')
  const link = inbox.linkIn(mail!)

  await page.goto(link)
  await expect(page.getByRole('heading', {name: 'Choose a new password'})).toBeVisible()
  await choosePassword(page, newPassword)

  await expect(page.getByText('Password updated. Sign in with your new password.')).toBeVisible()
  await expect(page).toHaveURL('/sign-in')

  await signIn(page, user.email, oldPassword)
  await expect(page.getByRole('alert')).toContainText('That email and password don\'t match')

  await signIn(page, user.email, newPassword)
  await expect(page).toHaveURL('/dashboard')
  await expect(page.getByRole('heading', {name: `Hi, ${user.firstName}`})).toBeVisible()

  // the page can't know the link is spent until it's tried
  await page.goto(link)
  await choosePassword(page, freshPassword())
  await expect(page.getByRole('alert')).toContainText('Invalid or expired reset password token')
})

// CLAUDE.md's "no account enumeration" rule: asking for a link must not say who has an account
test('asking for a reset link looks the same for an unknown address', async ({page, newUser}) => {
  const user = await newUser('Grace', freshPassword())

  // what an attacker can see: the api's status and body, and what the page then shows
  const askFor = async (email: string) => {
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/auth/forgot-password')),
      ask(page, email),
    ])
    await expect(page.getByRole('heading', {name: 'Check your inbox'})).toBeVisible()
    await expect(page.getByRole('status')).toContainText('If an account exists for that email, a reset link is on its way.')
    return {status: response.status(), body: await response.json(), shown: await page.getByRole('main').innerText()}
  }

  const known = await askFor(user.email)
  const unknown = await askFor(`nobody-${user.email}`)

  expect(known.status).toBe(200)
  expect(unknown).toEqual(known)
})
