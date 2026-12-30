import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import bcrypt from 'bcrypt'
import { eq, sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { auditEventsTable, sessionsTable, userTotpTable, usersTable } from '../src/db/schema.js'
import { logger } from '../src/utils/logger.js'
import { captureLogs, Client, createAdmin, createUser, findUser, freshCode, lastMailTo, mailsTo, resetDatabase, sessionsOf, sha256, signIn, startApp, tokenFrom } from './helpers.js'
import { untilBlocked } from './oidc-app.js'
import { countFrom, randomFrom, seed } from './random.js'

// a reset or a change of password arriving while another request is in flight, and what either one cancels
const baseUrl = await startApp()

beforeEach(resetDatabase)
afterEach(() => mock.restoreAll())

const eventsNamed = (action: string) => db.select().from(auditEventsTable).where(eq(auditEventsTable.action, action))
const userById = async (id: string) => (await db.select().from(usersTable).where(eq(usersTable.id, id)))[0]!
const signInWith = (email: string, password: string, client = new Client(baseUrl)) => client.post('/auth/sign-in', {email, password})

// a reset link for the account, straight into the database, then used through the api
async function resetLink(userId: string) {
  const token = randomBytes(32).toString('hex')
  await db.update(usersTable).set({resetPasswordToken: sha256(token), resetPasswordTokenExpiry: new Date(Date.now() + 60_000)}).where(eq(usersTable.id, userId))
  return token
}

const RESET_PASSWORD = 'the-password-from-the-reset'

async function reset(userId: string) {
  const token = await resetLink(userId)
  const response = await new Client(baseUrl).post(`/auth/reset-password/${token}`, {newPassword: RESET_PASSWORD})
  assert.equal(response.status, 200, JSON.stringify(response.body))
}

// runs meanwhile between the next request's password compare and whatever that request does with the answer
function afterCompare(meanwhile: () => Promise<unknown>) {
  const compare = bcrypt.compare.bind(bcrypt) as (data: string, hash: string) => Promise<boolean>
  const held = mock.method(bcrypt, 'compare', (async (data: string, hash: string) => {
    held.mock.restore()
    const matches = await compare(data, hash)
    assert.equal(matches, true, 'the held request should have had the right password')
    await meanwhile()
    return matches
  }) as any)
  return held
}

async function requestEmailChange(browser: Client, newEmail: string, password: string) {
  const response = await browser.post('/auth/change-email', {newEmail, password})
  assert.equal(response.status, 200, JSON.stringify(response.body))
  return tokenFrom(lastMailTo(newEmail))
}

describe('nothing asked for before a new password is left waiting', () => {
  test('a reset cancels a change of email that is waiting', async () => {
    const user = await createUser()
    const link = await requestEmailChange(await signIn(baseUrl, user), 'elsewhere@ckauth.test', user.password)

    await reset(user.id)

    assert.equal((await new Client(baseUrl).post(`/auth/confirm-email/${link}`)).status, 404)
    const after = await userById(user.id)
    assert.equal(after.email, user.email)
    assert.deepEqual([after.pendingEmail, after.emailChangeToken, after.emailChangeTokenExpiry], [null, null, null])
  })

  test('changing the password cancels a change of email and a reset link that are waiting', async () => {
    const user = await createUser()
    const browser = await signIn(baseUrl, user)
    const emailLink = await requestEmailChange(browser, 'elsewhere@ckauth.test', user.password)
    const passwordLink = await resetLink(user.id)

    assert.equal((await browser.post('/auth/change-password', {currentPassword: user.password, newPassword: 'another-secret-9'})).status, 200)

    assert.equal((await new Client(baseUrl).post(`/auth/confirm-email/${emailLink}`)).status, 404)
    assert.equal((await new Client(baseUrl).post(`/auth/reset-password/${passwordLink}`, {newPassword: 'brand-new-password'})).status, 404)
    const after = await userById(user.id)
    assert.equal(after.email, user.email)
    assert.deepEqual([after.pendingEmail, after.emailChangeToken, after.emailChangeTokenExpiry, after.resetPasswordToken, after.resetPasswordTokenExpiry], [null, null, null, null, null])
  })
})

describe('a reset that lands after the password was compared', () => {
  test('refuses the sign-in exactly like a wrong password', async () => {
    const user = await createUser()
    const wrong = await signInWith(user.email, 'not-the-password')

    afterCompare(() => reset(user.id))
    const response = await signInWith(user.email, user.password)

    assert.equal(response.status, 401)
    assert.deepEqual(response.body, wrong.body)
    assert.deepEqual(response.setCookies, [])
    assert.deepEqual(await sessionsOf(user.id), [])
    assert.equal((await eventsNamed('sign_in')).length, 0)
    assert.equal((await eventsNamed('sign_in_failed')).length, 2)
    assert.equal(mailsTo(user.email).some(({subject}) => /new sign-in/i.test(subject)), false)
  })

  test('at an account with a second factor, takes no code and counts as a failure', async () => {
    const admin = await createAdmin()
    const client = new Client(baseUrl)
    // the same password under a new salt: to the sign-in in flight, the hash it compared is gone
    const rehash = async () => {
      await db.update(usersTable).set({password: await bcrypt.hash(admin.password, 4)}).where(eq(usersTable.id, admin.id))
    }

    for(let attempt = 0; attempt < 5; attempt += 1) {
      const code = await freshCode(admin)
      afterCompare(rehash)
      const response = await client.post('/auth/sign-in', {email: admin.email, password: admin.password, code})
      assert.equal(response.status, 401)

      const [factor] = await db.select().from(userTotpTable).where(eq(userTotpTable.userId, admin.id))
      assert.equal(factor!.lastUsedStep, 0, 'the code was used up')
      assert.equal(factor!.failedAttempts, 0, 'the try was not given back')
    }

    assert.equal((await client.post('/auth/sign-in', {email: admin.email, password: admin.password, code: await freshCode(admin)})).status, 429)
  })

  test('leaves an unverified sign-in without a verification link on the now verified account', async () => {
    const user = await createUser({verified: false})

    afterCompare(() => reset(user.id))
    const response = await signInWith(user.email, user.password)

    assert.equal(response.status, 403)
    const after = await userById(user.id)
    assert.equal(after.emailVerified, true)
    assert.deepEqual([after.emailVerificationToken, after.emailVerificationTokenExpiry], [null, null])
    assert.equal(mailsTo(user.email).some(({subject}) => /verify/i.test(subject)), false)
  })

  for(const [what, path, body] of [
    ['email', '/auth/change-email', (password: string) => ({newEmail: 'elsewhere@ckauth.test', password})],
    ['password', '/auth/change-password', (password: string) => ({currentPassword: password, newPassword: 'another-secret-9'})],
  ] as const) {
    test(`refuses a change of ${what} with a right code, and leaves the code unused`, async () => {
      const admin = await createAdmin()
      const browser = await signIn(baseUrl, admin)
      const code = await freshCode(admin)

      afterCompare(() => reset(admin.id))
      const response = await browser.post(path, {...body(admin.password), code})

      assert.equal(response.status, 401)
      assert.equal(response.body.message, 'Session has ended')
      assert.deepEqual(response.setCookies, [])
      assert.equal((await userById(admin.id)).pendingEmail, null)
      assert.equal((await eventsNamed('password_changed')).length + (await eventsNamed('email_change_requested')).length, 0)
      const [factor] = await db.select().from(userTotpTable).where(eq(userTotpTable.userId, admin.id))
      assert.equal(factor!.lastUsedStep, 0, 'the code was used up')
      assert.equal(factor!.failedAttempts, 0, 'the try was not given back')
    })
  }

  test('refuses a password change', async () => {
    const user = await createUser()
    const browser = await signIn(baseUrl, user)

    afterCompare(() => reset(user.id))
    const response = await browser.post('/auth/change-password', {currentPassword: user.password, newPassword: 'another-secret-9'})

    assert.equal(response.status, 401)
    assert.deepEqual(response.setCookies, [])
    assert.deepEqual(await sessionsOf(user.id), [])
    // only the reset's own event and mail
    assert.equal((await eventsNamed('password_changed')).length, 0)
    assert.equal(mailsTo(user.email).filter(({subject}) => /password/i.test(subject)).length, 1)
    assert.equal((await signInWith(user.email, RESET_PASSWORD)).status, 200)
  })

  for(const [what, taken] of [['a free address', false], ['an address that has an account', true]] as const) {
    test(`refuses a change of email to ${what}`, async () => {
      const user = await createUser()
      const newEmail = taken ? (await createUser()).email : 'elsewhere@ckauth.test'
      const browser = await signIn(baseUrl, user)

      afterCompare(() => reset(user.id))
      const response = await browser.post('/auth/change-email', {newEmail, password: user.password})

      assert.equal(response.status, 401)
      assert.equal((await userById(user.id)).pendingEmail, null)
      assert.equal((await eventsNamed('email_change_requested')).length, 0)
      assert.equal(mailsTo(newEmail).length, 0)
    })
  }

  test('refuses to delete the account', async () => {
    const user = await createUser()
    const browser = await signIn(baseUrl, user)

    afterCompare(() => reset(user.id))
    const response = await browser.delete('/auth/me', {password: user.password})

    assert.equal(response.status, 401)
    assert.ok(await findUser(user.email), 'the account was deleted')
    assert.equal((await eventsNamed('account_deleted')).length, 0)
  })

  test('refuses an admin\'s password confirmation', async () => {
    const admin = await createAdmin()
    const browser = await signIn(baseUrl, admin)
    const code = await freshCode(admin)

    afterCompare(() => reset(admin.id))
    const response = await browser.post('/admin/reauth', {password: admin.password, code})

    assert.equal(response.status, 400)
    assert.equal(response.body.message, 'Incorrect password')
    assert.equal((await eventsNamed('admin_reauth')).length, 0)
    assert.equal((await eventsNamed('admin_reauth_failed')).length, 1)
    const [factor] = await db.select().from(userTotpTable).where(eq(userTotpTable.userId, admin.id))
    assert.equal(factor!.lastUsedStep, 0, 'the code was used up')
  })

  test('counts an admin\'s refused confirmation as a wrong password', async () => {
    const admin = await createAdmin()
    const browser = await signIn(baseUrl, admin)

    for(let attempt = 0; attempt < 5; attempt += 1) {
      const code = await freshCode(admin)
      // the same password under a new salt, which ends no session
      afterCompare(async () => {
        await db.update(usersTable).set({password: await bcrypt.hash(admin.password, 4)}).where(eq(usersTable.id, admin.id))
      })
      assert.equal((await browser.post('/admin/reauth', {password: admin.password, code})).status, 400)
    }

    assert.equal((await browser.post('/admin/reauth', {password: admin.password, code: await freshCode(admin)})).status, 429)
  })

  test('answers a deletion that lost to a promotion as a matter of role', async () => {
    const user = await createUser()
    const browser = await signIn(baseUrl, user)

    afterCompare(() => db.update(usersTable).set({role: 'admin'}).where(eq(usersTable.id, user.id)))
    const response = await browser.delete('/auth/me', {password: user.password})

    assert.equal(response.status, 403)
    assert.ok(await findUser(user.email), 'the account was deleted')
  })

  // needs no check of its own: the reset clears the verification token, which the write matches on
  test('refuses to verify the email with the old password', async () => {
    const user = await createUser({verified: false})
    const token = randomBytes(32).toString('hex')
    await db.update(usersTable).set({emailVerificationToken: sha256(token), emailVerificationTokenExpiry: new Date(Date.now() + 60_000)}).where(eq(usersTable.id, user.id))

    afterCompare(() => reset(user.id))
    const response = await new Client(baseUrl).post(`/auth/verify-email/${token}`, {password: user.password})

    assert.equal(response.status, 404)
    assert.deepEqual(response.setCookies, [])
    assert.deepEqual(await sessionsOf(user.id), [])
  })
})

describe('a change of email confirmed after the password was compared', () => {
  async function confirmedMeanwhile(ask: (user: {email: string}) => string) {
    const user = await createUser()
    const browser = await signIn(baseUrl, user)
    const link = await requestEmailChange(browser, 'first@ckauth.test', user.password)
    const earlierMails = mailsTo(user.email).length

    afterCompare(async () => {
      assert.equal((await new Client(baseUrl).post(`/auth/confirm-email/${link}`)).status, 200)
    })
    const response = await browser.post('/auth/change-email', {newEmail: ask(user), password: user.password})
    // the old address hears that it was replaced, and nothing after that
    return {user, response, laterMails: mailsTo(user.email).slice(earlierMails)}
  }

  test('warns the address the account has now, not the one it had', async () => {
    const {response, laterMails} = await confirmedMeanwhile(() => 'second@ckauth.test')

    assert.equal(response.status, 200)
    assert.equal(laterMails.length, 1)
    assert.match(lastMailTo('first@ckauth.test').text, /change its email to second@ckauth\.test/)
  })

  test('compares the new address with the one the account has now', async () => {
    const {response} = await confirmedMeanwhile(() => 'first@ckauth.test')

    assert.equal(response.status, 400)
    assert.equal(response.body.message, 'That is already your email')
  })
})

describe('a change of email confirmed while a new password is being checked', () => {
  test('the notice of the new password goes to the address the account has now', async () => {
    const user = await createUser()
    const browser = await signIn(baseUrl, user)
    const link = await requestEmailChange(browser, 'first@ckauth.test', user.password)

    afterCompare(async () => {
      assert.equal((await new Client(baseUrl).post(`/auth/confirm-email/${link}`)).status, 200)
    })
    const response = await browser.post('/auth/change-password', {currentPassword: user.password, newPassword: 'another-secret-9'})

    assert.equal(response.status, 200)
    assert.match(lastMailTo('first@ckauth.test').subject, /password/i)
    assert.equal(mailsTo(user.email).some(({subject}) => /password/i.test(subject)), false)
  })
})

describe('the database decides which of the two came first', () => {
  const waiting = async () => (await db.execute<{query: string}>(sql`select query from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows.map(({query}) => query)

  test('a reset waits for a sign-in that holds the password, then ends the session it started', async () => {
    const user = await createUser()
    const browser = await signIn(baseUrl, user)
    const token = await resetLink(user.id)
    const [first] = await sessionsOf(user.id)

    let signingIn: ReturnType<typeof signInWith> | undefined
    let resetting: ReturnType<Client['post']> | undefined
    await db.transaction(async (tx) => {
      // the sign-in replaces this browser's session, so it stops here, after it has locked the account
      await tx.select().from(sessionsTable).where(eq(sessionsTable.id, first!.id)).for('update')
      signingIn = signInWith(user.email, user.password, browser)
      await untilBlocked(1)
      resetting = new Client(baseUrl).post(`/auth/reset-password/${token}`, {newPassword: RESET_PASSWORD})
      await untilBlocked(2)
      assert.ok((await waiting()).some((query) => query.startsWith('update "users"')), 'the reset got past the sign-in\'s lock on the account')
    })

    assert.equal((await signingIn!).status, 200)
    assert.equal((await resetting!).status, 200)
    assert.deepEqual(await sessionsOf(user.id), [])
  })

  test('an email change confirmed while a reset is being saved is refused', async () => {
    const user = await createUser()
    const browser = await signIn(baseUrl, user)
    const link = await requestEmailChange(browser, 'elsewhere@ckauth.test', user.password)
    const token = await resetLink(user.id)
    const [first] = await sessionsOf(user.id)

    let resetting: ReturnType<Client['post']> | undefined
    let confirming: ReturnType<Client['post']> | undefined
    await db.transaction(async (tx) => {
      // the reset ends the session, so it stops here, with the account updated and not yet committed
      await tx.select().from(sessionsTable).where(eq(sessionsTable.id, first!.id)).for('update')
      resetting = new Client(baseUrl).post(`/auth/reset-password/${token}`, {newPassword: RESET_PASSWORD})
      await untilBlocked(1)
      // still reads the link as waiting
      confirming = new Client(baseUrl).post(`/auth/confirm-email/${link}`)
      await untilBlocked(2)
    })

    assert.equal((await resetting!).status, 200)
    assert.equal((await confirming!).status, 404)
    assert.equal((await userById(user.id)).email, user.email)
    assert.equal((await eventsNamed('email_changed')).length, 0)
  })

  test('a sign-in that compared the old password waits for the reset, and is refused', async () => {
    const user = await createUser()
    const hash = await bcrypt.hash(RESET_PASSWORD, 4)

    let signingIn: ReturnType<typeof signInWith> | undefined
    await db.transaction(async (tx) => {
      await tx.update(usersTable).set({password: hash}).where(eq(usersTable.id, user.id))
      signingIn = signInWith(user.email, user.password)
      await untilBlocked(1)
    })

    assert.equal((await signingIn!).status, 401)
    assert.deepEqual(await sessionsOf(user.id), [])
  })

  test('a reset racing a sign-in, a profile edit or a deletion never leaves a session made with the old password', async () => {
    const random = randomFrom(seed)
    const rounds = countFrom('RACE_ROUNDS', 50)
    const log = captureLogs(logger)
    const lateSignIns: number[] = []

    for(let round = 0; round < rounds; round += 1) {
      const user = await createUser()
      const browser = await signIn(baseUrl, user)
      const token = await resetLink(user.id)
      const later = async <T>(request: () => Promise<T>) => {
        await sleep(Math.floor(random() * 80))
        return request()
      }

      const [signedIn, wasReset, third] = await Promise.all([
        later(() => signInWith(user.email, user.password)),
        later(() => new Client(baseUrl).post(`/auth/reset-password/${token}`, {newPassword: RESET_PASSWORD})),
        round % 3 === 1 ? later(() => browser.patch('/auth/me', {firstName: 'Grace'}))
          : round % 3 === 2 ? later(() => browser.delete('/auth/me', {password: user.password}))
            : null,
      ])

      for(const answer of [signedIn, wasReset, third]) {
        assert.ok(!answer || answer.status < 500, `round ${round}: ${JSON.stringify(answer?.body)}`)
      }
      assert.deepEqual(await sessionsOf(user.id), [], `round ${round}`)
      lateSignIns.push(signedIn.status)
    }

    log.restore()
    assert.equal(log.lines.some((line) => /deadlock/i.test(line)), false)
    // both orders happened, or the race proved nothing
    assert.ok(lateSignIns.includes(200) && lateSignIns.includes(401), `every round went the same way: ${[...new Set(lateSignIns)].join(', ')}`)
  })

})
