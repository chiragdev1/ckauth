import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { beforeEach, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'

import { base32, stepAt, totpCode } from '../src/app/auth/utils/totp.js'
import { openTotpSecret } from '../src/app/auth/utils/totp-secret.js'
import { db } from '../src/db/index.js'
import { auditEventsTable, failedEmailsTable, userTotpTable, usersTable } from '../src/db/schema.js'
import { emails } from '../src/utils/emails.js'
import { renderEmailText } from '../src/utils/email-layout.js'
import { Client, createAdmin, createUser, findUser, freshCode, lastMailTo, resetDatabase, sessionsOf, signIn, startApp, tokenFrom } from './helpers.js'

// the server's own command, run as its own process with a keyboard made of a pipe (docs/specs/06-admin-mfa.md, M1, M10, M11)

const baseUrl = await startApp()

beforeEach(resetDatabase)

type Result = {exitCode: number | null, output: string}

// answer sees everything printed so far each time a code is asked for, and says what to type, at once or later; null closes the keyboard
function manageUsers(args: string[], {answer, env = {}}: {answer?: (output: string, nth: number) => string | null | Promise<string | null>, env?: Record<string, string>} = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/scripts/manage-users.ts', ...args], {env: {...process.env, ...env}})
    let output = ''
    let asked = 0
    const read = (chunk: Buffer) => {
      output += chunk
      while(output.split('Code from the app: ').length - 1 > asked) {
        const typing = Promise.resolve(answer?.(output, asked) ?? null)
        asked += 1
        typing.then((typed) => typed === null ? child.stdin.end() : child.stdin.write(`${typed}\n`)).catch(reject)
      }
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.on('error', reject)
    child.on('close', (exitCode) => resolve({exitCode, output}))
  })
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

// what an authenticator app does with the address
function secretIn(output: string) {
  const encoded = output.match(/otpauth:\/\/totp\/\S+[?&]secret=([A-Z2-7]{32})&/)?.[1]
  assert.ok(encoded, `no otpauth address in: ${output}`)
  const bits = [...encoded].map((character) => BASE32.indexOf(character).toString(2).padStart(5, '0')).join('')
  return Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)))
}

const codeNow = (output: string, stepsAway = 0) => totpCode(secretIn(output), stepAt(Date.now()) + stepsAway)
const factorOf = async (userId: string) => (await db.select().from(userTotpTable).where(eq(userTotpTable.userId, userId)))[0]
const eventsNamed = (action: string) => db.select().from(auditEventsTable).where(eq(auditEventsTable.action, action))

describe('manage-users mfa', () => {
  test('sets up a second factor: saves it encrypted, ends every session, records it and shows how to go on', async () => {
    const admin = await createUser({role: 'admin'})
    const [one, two] = [await signIn(baseUrl, admin), await signIn(baseUrl, admin)]

    const {exitCode, output} = await manageUsers(['mfa', admin.email.toUpperCase()], {answer: (seen) => codeNow(seen)})
    assert.equal(exitCode, 0, output)
    assert.match(output, /second factor set up for .*2 signed-in device\(s\) were signed out/)

    const secret = secretIn(output)
    assert.ok(output.includes(base32(secret).match(/.{4}/g)!.join(' ')), 'the key to type in by hand')
    const factor = await factorOf(admin.id)
    assert.deepEqual(openTotpSecret(admin.id, factor!.secret), secret)

    for(const client of [one, two]) {
      assert.equal((await client.get('/auth/me')).status, 401)
    }
    const [event] = await eventsNamed('mfa_enrolled')
    assert.deepEqual({actorId: event?.actorId, targetId: event?.targetId, source: event?.source, details: event?.details}, {actorId: null, targetId: admin.id, source: 'cli', details: {replaced: false, sessionsEnded: 2}})

    // the code typed during set-up counts as used (M5); the next one gets in
    assert.ok(Math.abs(stepAt(Date.now()) - factor!.lastUsedStep) <= 3, 'the step of the code just typed')
    const used = totpCode(secret, factor!.lastUsedStep)
    assert.equal((await new Client(baseUrl).post('/auth/sign-in', {email: admin.email, password: admin.password, code: used})).status, 403)
    const client = await signIn(baseUrl, {...admin, secret})
    assert.equal((await client.get('/admin/stats')).status, 200)
  })

  test('run again it replaces the old one, which unlocks a locked admin and stops the old phone', async () => {
    const admin = await createAdmin()
    await signIn(baseUrl, admin)
    await db.update(userTotpTable).set({failedAttempts: 5, lockedUntil: new Date(Date.now() + 600_000)}).where(eq(userTotpTable.userId, admin.id))

    const {exitCode, output} = await manageUsers(['mfa', admin.email], {answer: (seen) => codeNow(seen)})
    assert.equal(exitCode, 0, output)
    assert.match(output, /second factor replaced/)
    assert.deepEqual(await sessionsOf(admin.id), [])
    assert.equal((await eventsNamed('mfa_enrolled'))[0]?.details?.replaced, true)

    const old = await new Client(baseUrl).post('/auth/sign-in', {email: admin.email, password: admin.password, code: await freshCode(admin)})
    assert.equal(old.body.code, 'MFA_INVALID')
    await signIn(baseUrl, {...admin, secret: secretIn(output)})
  })

  test('cancels a change of email that is waiting', async () => {
    const admin = await createUser({role: 'admin'})
    const browser = await signIn(baseUrl, admin)
    assert.equal((await browser.post('/auth/change-email', {newEmail: 'moved@ckauth.test', password: admin.password})).status, 200)
    const link = tokenFrom(lastMailTo('moved@ckauth.test'))

    const {exitCode, output} = await manageUsers(['mfa', admin.email], {answer: (seen) => codeNow(seen)})
    assert.equal(exitCode, 0, output)

    assert.equal((await new Client(baseUrl).post(`/auth/confirm-email/${link}`)).status, 404)
    const stored = await findUser(admin.email)
    assert.deepEqual([stored?.pendingEmail, stored?.emailChangeToken, stored?.emailChangeTokenExpiry], [null, null, null])
  })

  test('saves nothing if the account\'s email changed while the code was typed', async () => {
    const admin = await createUser({role: 'admin'})
    const client = await signIn(baseUrl, admin)
    const {exitCode, output} = await manageUsers(['mfa', admin.email], {answer: async (seen) => {
      await db.update(usersTable).set({email: 'moved@ckauth.test'}).where(eq(usersTable.id, admin.id))
      return codeNow(seen)
    }})

    assert.equal(exitCode, 1, output)
    assert.match(output, /email has changed, so nothing was saved/)
    assert.equal(await factorOf(admin.id), undefined)
    assert.equal((await client.get('/auth/me')).status, 200)
    assert.equal((await eventsNamed('mfa_enrolled')).length, 0)
  })

  test('asks again after a wrong code', async () => {
    const admin = await createUser({role: 'admin'})
    const {exitCode, output} = await manageUsers(['mfa', admin.email], {answer: (seen, nth) => nth === 0 ? 'nonsense' : nth === 1 ? codeNow(seen, 5) : codeNow(seen)})
    assert.equal(exitCode, 0, output)
    assert.equal(output.split('doesn\'t match').length - 1, 2)
  })

  test('saves nothing without a right code: five wrong ones, or no keyboard', async () => {
    const admin = await createAdmin()
    const client = await signIn(baseUrl, admin)
    const before = await factorOf(admin.id)

    const wrong = await manageUsers(['mfa', admin.email], {answer: (seen) => codeNow(seen, 5)})
    assert.equal(wrong.exitCode, 1)
    assert.match(wrong.output, /no right code, so nothing was saved/)
    const closed = await manageUsers(['mfa', admin.email], {answer: () => null})
    assert.equal(closed.exitCode, 1)
    assert.match(closed.output, /docker exec -it/)

    assert.deepEqual(await factorOf(admin.id), before)
    assert.equal((await client.get('/admin/stats')).status, 200)
    assert.equal((await eventsNamed('mfa_enrolled')).length, 0)
  })

  test('refuses an ordinary user, an unverified admin, an unknown email and a missing key, before showing any secret', async () => {
    const user = await createUser()
    const unverified = await createUser({role: 'admin', verified: false})
    const admin = await createUser({role: 'admin'})
    for(const [args, env, reason] of [
      [['mfa', user.email], {}, /is not an admin/],
      [['mfa', unverified.email], {}, /not verified its email/],
      [['mfa', 'nobody@ckauth.test'], {}, /no user with email/],
      [['mfa'], {}, /error: /],
      [['mfa', admin.email], {TOTP_ENCRYPTION_KEY: ''}, /TOTP_ENCRYPTION_KEY is missing/],
      [['mfa', admin.email], {TOTP_ENCRYPTION_KEY: 'too-short'}, /is not 64 hexadecimal/],
    ] as [string[], Record<string, string>, RegExp][]) {
      const {exitCode, output} = await manageUsers(args, {env, answer: (seen) => codeNow(seen)})
      assert.equal(exitCode, 1, output)
      assert.match(output, reason)
      assert.doesNotMatch(output, /otpauth|too-short/)
    }
    assert.deepEqual(await db.select().from(userTotpTable), [])
  })

  test('someone demoted while the code is typed gets no second factor', async () => {
    const admin = await createUser({role: 'admin'})
    const {exitCode, output} = await manageUsers(['mfa', admin.email], {answer: async (seen) => {
      assert.equal((await manageUsers(['role', admin.email, 'user'])).exitCode, 0)
      return codeNow(seen)
    }})
    assert.notEqual(exitCode, 0)
    assert.match(output, /not an admin any more, so nothing was saved/)
    assert.equal(await factorOf(admin.id), undefined)
    assert.equal((await eventsNamed('mfa_enrolled')).length, 0)
  })

  test('tells the admin by email, without the code or the secret, and a failed email changes nothing', async () => {
    const admin = await createUser({role: 'admin', email: 'boss@mail-fails.test'})
    const {exitCode, output} = await manageUsers(['mfa', admin.email], {answer: (seen) => codeNow(seen)})
    assert.equal(exitCode, 0, output)
    assert.match(output, /could not email them about it\. the api tries again/)
    assert.ok(await factorOf(admin.id))
    // saved by the command, for the api to send (T18)
    const [saved] = await db.select().from(failedEmailsTable)
    assert.deepEqual([saved?.kind, saved?.toEmail, saved?.userId, saved?.status, saved?.details], ['mfa-enrolled', admin.email, admin.id, 'retrying', {firstName: 'Test', replaced: false}])
    assert.doesNotMatch(JSON.stringify(saved), /otpauth|secret/)

    for(const replaced of [false, true]) {
      const {subject, content} = emails.mfaEnrolled('Ada', replaced, 'https://ckauth.test/privacy', new Date())
      assert.match(subject, replaced ? /replaced/ : /set up/)
      assert.match(renderEmailText(content, new Date()), /Every device was signed out/)
    }
  })
})

describe('manage-users role and admins', () => {
  test('an admin made an ordinary user loses the second factor, and signs in with the password alone', async () => {
    const admin = await createAdmin()
    assert.equal((await manageUsers(['role', admin.email, 'user'])).exitCode, 0)
    assert.equal(await factorOf(admin.id), undefined)
    assert.deepEqual((await eventsNamed('role_changed'))[0]?.details, {role: 'user', secondFactorRemoved: true})
    await signIn(baseUrl, {email: admin.email, password: admin.password})
  })

  test('making an admin again keeps it, and says what comes next', async () => {
    const admin = await createAdmin()
    const {output} = await manageUsers(['role', admin.email, 'admin'])
    assert.match(output, new RegExp(`mfa ${admin.email}`))
    assert.ok(await factorOf(admin.id))
    assert.deepEqual((await eventsNamed('role_changed'))[0]?.details, {role: 'admin'})
    assert.equal((await findUser(admin.email))?.role, 'admin')
  })

  test('the list says who has one', async () => {
    const [withOne, without] = [await createAdmin(), await createUser({role: 'admin'})]
    const {output} = await manageUsers(['admins'])
    assert.match(output, new RegExp(`${withOne.email} \\(Test\\), second factor: yes`))
    assert.match(output, new RegExp(`${without.email} \\(Test\\), second factor: no`))
  })
})
