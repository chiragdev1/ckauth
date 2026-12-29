import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import bcrypt from 'bcrypt'
import { eq } from 'drizzle-orm'
import jwt from 'jsonwebtoken'

import { knownBrowserCookieName } from '../src/app/auth/utils/known-browser.js'
import { rateLimits } from '../src/app/middlewares/rate-limit.js'
import { db } from '../src/db/index.js'
import { usersTable } from '../src/db/schema.js'
import { Client, createUser, lastMailTo, mailsTo, resetDatabase, sessionsOf, sha256, signIn, signUp, startApp, tokenFrom } from './helpers.js'

// guessing at an account is limited without letting a stranger lock its owner out (docs/API.md, "Rate limits")
const baseUrl = await startApp()

beforeEach(resetDatabase)
afterEach(() => mock.restoreAll())

const COOKIE = knownBrowserCookieName()
const USE_THE_NEWEST_EMAIL = 'Too many requests. Use the newest email we sent, or try again later'

// the counters live in this process and outlast a test, so every test makes its own accounts (createUser numbers them)
let unknownCount = 0
const unknownEmail = () => `nobody${unknownCount += 1}@limits.ckauth.test`

const attempt = (client: Client, email: string, password: string) => client.post('/auth/sign-in', {email, password})
const wrong = (client: Client, email: string) => attempt(client, email, 'not-the-password')

const refreshSecret = () => process.env.REFRESH_TOKEN_SECRET_KEY!
const derivedKey = () => Buffer.from(crypto.hkdfSync('sha256', refreshSecret(), '', 'ckauth known browser v1', 32))
const claims = (cookie: string) => jwt.decode(cookie) as jwt.JwtPayload
const storedHash = async (email: string) => (await db.select({password: usersTable.password}).from(usersTable).where(eq(usersTable.email, email)))[0]!.password!
const markOf = (hash: string) => crypto.createHmac('sha256', derivedKey()).update(`ckauth known browser password v1:${hash}`).digest('hex')

// an address the account has never been used from, holding this cookie or none
function visitor(cookie?: string) {
  const client = new Client(baseUrl)
  if(cookie !== undefined) {
    client.setCookie(COOKIE, cookie)
  }
  return client
}

// wrong passwords from as many addresses, none of which the account knows
async function guessFromManyAddresses(email: string, times: number) {
  for(let index = 0; index < times; index += 1) {
    assert.equal((await wrong(visitor(), email)).status, 401, `guess ${index + 1}`)
  }
}

// a browser that has been signed in to this account
async function knownTo(user: {email: string, password: string}) {
  const client = new Client(baseUrl)
  assert.equal((await attempt(client, user.email, user.password)).status, 200)
  assert.ok(client.cookie(COOKIE))
  return client
}

async function resetThrough(client: Client, email: string, newPassword: string) {
  await new Client(baseUrl).post('/auth/forgot-password', {email})
  assert.equal((await client.post(`/auth/reset-password/${tokenFrom(lastMailTo(email))}`, {newPassword})).status, 200)
}

describe('POST /auth/sign-in', () => {
  test('five wrong passwords from one address leave the owner signing in from another', async () => {
    const user = await createUser()
    const stranger = new Client(baseUrl)
    for(let index = 0; index < 5; index += 1) {
      assert.equal((await wrong(stranger, user.email)).status, 401)
    }

    assert.equal((await attempt(stranger, user.email, user.password)).status, 429)
    assert.equal((await attempt(visitor(), user.email, user.password)).status, 200)
  })

  test('twenty from many addresses stop unknown browsers, not a known one, and a reset lets a new one in', async () => {
    const user = await createUser()
    const known = await knownTo(user)
    await guessFromManyAddresses(user.email, 20)

    assert.equal((await attempt(visitor(), user.email, user.password)).status, 429)
    assert.equal((await attempt(known, user.email, user.password)).status, 200)

    const newLaptop = visitor()
    await resetThrough(newLaptop, user.email, 'the-new-password')
    assert.equal((await attempt(newLaptop, user.email, 'the-new-password')).status, 200)
  })

  test('the same counts for an address with no account', async () => {
    const email = unknownEmail()
    await guessFromManyAddresses(email, 20)

    const refused = await wrong(visitor(), email)

    assert.equal(refused.status, 429)
    assert.equal(refused.body.message, 'Too many requests, please try again later')
  })

  test('forty known browsers have twenty wrong passwords between them, apart from everyone else\'s', async () => {
    const user = await createUser()
    const browsers = []
    for(let index = 0; index < 40; index += 1) {
      browsers.push(await knownTo(user))
    }

    const answers = []
    for(const browser of browsers) {
      answers.push((await wrong(browser, user.email)).status)
    }

    assert.deepEqual(answers, [...Array(20).fill(401), ...Array(20).fill(429)])
    assert.equal((await attempt(visitor(), user.email, user.password)).status, 200)
  })

  for(const [which, limiter, fill] of [
    ['every unknown browser', rateLimits.signinPerEmail, async (user: {email: string, password: string}) => {
      const owner = visitor()
      await guessFromManyAddresses(user.email, 20)
      return owner
    }],
    ['the known browsers', rateLimits.signinPerEmailKnown, async (user: {email: string, password: string}) => {
      const owner = await knownTo(user)
      for(let index = 0; index < 4; index += 1) {
        const other = await knownTo(user)
        for(let guess = 0; guess < 5; guess += 1) {
          assert.equal((await wrong(other, user.email)).status, 401)
        }
      }
      return owner
    }],
  ] as const) {
    test(`what the count for ${which} refuses uses up nothing of the owner's own`, async () => {
      const user = await createUser()
      const owner = await fill(user)
      for(let index = 0; index < 5; index += 1) {
        assert.equal((await wrong(owner, user.email)).status, 429)
      }

      // as if that count's 15 minutes were over
      await limiter.resetKey(`email:${user.email}`)

      for(let index = 0; index < 5; index += 1) {
        assert.equal((await wrong(owner, user.email)).status, 401, `the owner's own try ${index + 1}`)
      }
    })
  }
})

describe('a browser is known only for the current password', () => {
  for(const [how, setNewPassword] of [
    ['a reset', async (owner: Client, user: {email: string}) => resetThrough(owner, user.email, 'the-new-password')],
    ['a change of password', async (owner: Client, user: {password: string}) => {
      assert.equal((await owner.post('/auth/change-password', {currentPassword: user.password, newPassword: 'the-new-password'})).status, 200)
    }],
  ] as const) {
    test(`after ${how}, earlier cookies count as new browsers, and the one that made it still signs in`, async () => {
      const user = await createUser()
      const owner = await knownTo(user)
      const earlier = []
      for(let index = 0; index < 4; index += 1) {
        earlier.push((await knownTo(user)).cookie(COOKIE)!)
      }

      await setNewPassword(owner, user)

      for(const cookie of earlier) {
        for(let guess = 0; guess < 5; guess += 1) {
          assert.equal((await wrong(visitor(cookie), user.email)).status, 401)
        }
      }
      // those twenty were the new browsers' twenty
      assert.equal((await wrong(visitor(), user.email)).status, 429)

      assert.equal((await attempt(owner, user.email, 'the-new-password')).status, 200)
    })
  }

  test('cookies from two earlier passwords are refused with every other new browser', async () => {
    const user = await createUser()
    const first = (await knownTo(user)).cookie(COOKIE)!
    await resetThrough(new Client(baseUrl), user.email, 'the-second-one')
    const second = (await knownTo({email: user.email, password: 'the-second-one'})).cookie(COOKIE)!
    await resetThrough(new Client(baseUrl), user.email, 'the-third-one')
    const current = (await knownTo({email: user.email, password: 'the-third-one'})).cookie(COOKIE)!
    await guessFromManyAddresses(user.email, 20)

    assert.equal((await wrong(visitor(first), user.email)).status, 429)
    assert.equal((await wrong(visitor(second), user.email)).status, 429)
    assert.equal((await wrong(visitor(current), user.email)).status, 401)
  })

  test('costs no read of the account without a good cookie, and one with it', async () => {
    const user = await createUser()
    const cookie = (await knownTo(user)).cookie(COOKIE)!
    const elsewhere = (await knownTo(await createUser())).cookie(COOKIE)!
    const selects = mock.method(db, 'select')
    // only the limiters ask for the password by itself
    const reads = () => (selects.mock.calls as {arguments: any[]}[]).filter(({arguments: [fields]}) => Object.keys(fields ?? {}).join() === 'password').length

    for(const without of [undefined, 'not-a-token', elsewhere]) {
      assert.equal((await wrong(visitor(without), user.email)).status, 401)
    }
    assert.equal(reads(), 0)

    assert.equal((await wrong(visitor(cookie), user.email)).status, 401)
    assert.equal(reads(), 1)
  })
})

describe('the known browser cookie', () => {
  test('carries a mark of the password it was given for, wherever it is set', async () => {
    const email = 'mark@limits.ckauth.test'
    const browser = new Client(baseUrl)
    const assertMarked = async (when: string) => assert.equal(claims(browser.cookie(COOKIE)!).p, markOf(await storedHash(email)), when)

    assert.equal((await browser.post(`/auth/verify-email/${await signUp(baseUrl, email)}`, {password: 'secret123'})).status, 200)
    await assertMarked('verifying an email')

    browser.setCookie(COOKIE, 'something-else')
    assert.equal((await attempt(browser, email, 'secret123')).status, 200)
    await assertMarked('signing in')

    browser.setCookie(COOKIE, 'something-else')
    assert.equal((await browser.post('/auth/refresh')).status, 200)
    await assertMarked('a refresh')

    assert.equal((await browser.post('/auth/change-password', {currentPassword: 'secret123', newPassword: 'the-second-one'})).status, 200)
    await assertMarked('changing the password')

    await resetThrough(browser, email, 'the-third-one')
    await assertMarked('resetting the password')
  })

  test('is httpOnly, lax, for 180 days, and names neither the address nor the account', async () => {
    const user = await createUser()
    const response = await attempt(new Client(baseUrl), user.email, user.password)

    const line = response.setCookies.find((cookie) => cookie.startsWith(`${COOKIE}=`))!
    assert.match(line, /; HttpOnly/)
    assert.match(line, /; SameSite=Lax/)
    assert.match(line, /; Path=\//)
    assert.match(line, /; Max-Age=15552000/)
    const payload = claims(line.slice(COOKIE.length + 1, line.indexOf(';')))
    assert.deepEqual(Object.keys(payload).sort(), ['exp', 'iat', 'jti', 'p', 'u'])
    assert.equal(payload.exp! - payload.iat!, 180 * 24 * 60 * 60)
    const text = JSON.stringify(payload)
    const hash = await storedHash(user.email)
    assert.equal([user.email, user.id, sha256(user.email), user.password, hash, sha256(hash)].some((value) => text.includes(value)), false)
    assert.equal(knownBrowserCookieName(true), '__Host-known_browser')
    assert.equal(knownBrowserCookieName(false), 'known_browser')
  })

  test('is not set by a sign-in that fails', async () => {
    const user = await createUser()
    for(const email of [user.email, unknownEmail()]) {
      assert.deepEqual((await wrong(new Client(baseUrl), email)).setCookies, [])
    }
  })

  test('has five wrong passwords of its own, wherever it is used from', async () => {
    const user = await createUser()
    const cookie = (await knownTo(user)).cookie(COOKIE)!
    for(let index = 0; index < 5; index += 1) {
      assert.equal((await wrong(visitor(cookie), user.email)).status, 401)
    }

    assert.equal((await attempt(visitor(cookie), user.email, user.password)).status, 429)
  })

  test('counts only when it is ours, unexpired, unchanged and for this account', async () => {
    const user = await createUser()
    const other = await createUser()
    const browser = await knownTo(user)
    const real = browser.cookie(COOKIE)!
    const elsewhere = (await knownTo(other)).cookie(COOKIE)!
    const {u, p, jti} = claims(real)
    const [head, body, signature] = real.split('.')
    await guessFromManyAddresses(user.email, 20)

    const useless = {
      'no cookie': undefined,
      'the same claims signed with the refresh secret itself': jwt.sign({u, p}, refreshSecret(), {expiresIn: '1d', jwtid: jti!}),
      'an expired one': jwt.sign({u, p}, derivedKey(), {expiresIn: '-1s', jwtid: jti!}),
      'one with no password mark': jwt.sign({u}, derivedKey(), {expiresIn: '1d', jwtid: jti!}),
      'one marked for another password': jwt.sign({u, p: markOf('an-earlier-hash')}, derivedKey(), {expiresIn: '1d', jwtid: jti!}),
      'a changed one': `${head}.${body}.${signature!.startsWith('A') ? 'B' : 'A'}${signature!.slice(1)}`,
      'another account\'s': elsewhere,
      'a refresh token': browser.cookie('refresh_token')!,
      'one shaped like a refresh token, with every claim of the cookie': jwt.sign({userId: user.id, sid: (await sessionsOf(user.id))[0]!.id, u, p}, refreshSecret(), {expiresIn: '1d', jwtid: jti!}),
      'rubbish': 'not-a-token',
    }
    for(const [what, cookie] of Object.entries(useless)) {
      assert.equal((await attempt(visitor(cookie), user.email, user.password)).status, 429, what)
    }
    // the control: the same key and claims the right way round do count
    assert.equal((await attempt(visitor(jwt.sign({u, p}, derivedKey(), {expiresIn: '1d', jwtid: jti!})), user.email, user.password)).status, 200)
  })

  test('is not a session: in the refresh or access cookie it does nothing', async () => {
    const user = await createUser()
    const cookie = (await knownTo(user)).cookie(COOKIE)!
    const client = new Client(baseUrl)
    client.setCookie('refresh_token', cookie)
    client.setCookie('access_token', cookie)

    assert.equal((await client.get('/auth/me')).status, 401)
    assert.equal((await client.post('/auth/refresh')).status, 401)
  })

  test('cannot sign a session: its key makes no refresh token', async () => {
    const user = await createUser()
    const browser = await signIn(baseUrl, user)
    const [session] = await sessionsOf(user.id)
    const client = new Client(baseUrl)
    client.setCookie('refresh_token', jwt.sign({userId: user.id, sid: session!.id}, derivedKey(), {expiresIn: '1d'}))

    const response = await client.post('/auth/refresh')

    assert.equal(response.status, 401)
    // SESSION_RENEWED would mean the signature was believed
    assert.equal(response.body.code, undefined)
    assert.equal((await browser.get('/auth/me')).status, 200)
  })

  test('is given at a refresh that finds none, or one for another address or password, and otherwise left alone', async () => {
    const user = await createUser()
    const client = await signIn(baseUrl, user)
    const given = (response: {setCookies: string[]}) => response.setCookies.some((line) => line.startsWith(`${COOKIE}=`))

    assert.equal(given(await client.post('/auth/refresh')), false)

    client.setCookie(COOKIE, 'something-else')
    assert.equal(given(await client.post('/auth/refresh')), true)

    await db.update(usersTable).set({email: 'renamed@limits.ckauth.test'}).where(eq(usersTable.id, user.id))
    assert.equal(given(await client.post('/auth/refresh')), true)
    assert.equal(given(await client.post('/auth/refresh')), false)

    // the same password under a new salt, which ends no session
    await db.update(usersTable).set({password: await bcrypt.hash(user.password, 4)}).where(eq(usersTable.id, user.id))
    assert.equal(given(await client.post('/auth/refresh')), true)
    assert.equal(claims(client.cookie(COOKIE)!).p, markOf(await storedHash('renamed@limits.ckauth.test')))
    assert.equal(given(await client.post('/auth/refresh')), false)
  })

  test('is given on verifying an email and on resetting a password, and kept through signing out', async () => {
    const verified = new Client(baseUrl)
    assert.equal((await verified.post(`/auth/verify-email/${await signUp(baseUrl, 'verify@limits.ckauth.test')}`, {password: 'secret123'})).status, 200)
    assert.ok(verified.cookie(COOKIE))

    const user = await createUser()
    const reset = new Client(baseUrl)
    await resetThrough(reset, user.email, 'the-new-password')
    const cookie = reset.cookie(COOKIE)
    assert.ok(cookie)

    assert.equal((await attempt(reset, user.email, 'the-new-password')).status, 200)
    assert.equal((await reset.post('/auth/logout')).status, 200)
    assert.ok(reset.cookie(COOKIE))
  })
})

// the two routes that send a mail
const MAILING = [
  {path: '/auth/forgot-password', verified: true, perEmailFrom: rateLimits.forgotPasswordPerEmailFrom, perEmail: rateLimits.forgotPasswordPerEmail},
  {path: '/auth/resend-verification', verified: false, perEmailFrom: rateLimits.resendVerificationPerEmailFrom, perEmail: rateLimits.resendVerificationPerEmail},
]

// a request whose answer never finishes, as when the visitor hangs up. over http the answer is too quick to beat, so the
// limiter gets a response of its own that closes before it ends
async function askAndHangUp(limiter: typeof rateLimits.forgotPasswordPerEmailFrom, ip: string, email: string) {
  const response = Object.assign(new EventEmitter(), {statusCode: 200, locals: {}, writableEnded: false, headersSent: false, setHeader() {}, append() {}})
  await new Promise<void>((resolve) => limiter({ip, body: {email}, headers: {}, app: {get: () => 1}} as any, response as any, () => resolve()))
  response.emit('close')
  // a count is given back on its own, after the event
  await new Promise(setImmediate)
}

for(const {path, verified, perEmailFrom, perEmail} of MAILING) {
  describe(`POST ${path}`, () => {
    const ask = (client: Client, email: string) => client.post(path, {email})
    const emails = async () => [(await createUser({verified})).email, unknownEmail()]

    for(const [what, from] of [['one address', () => { const client = new Client(baseUrl); return () => client }], ['many addresses', () => () => new Client(baseUrl)]] as const) {
      test(`three from ${what}, then a 429 that says to use the newest email, account or not`, async () => {
        for(const email of await emails()) {
          const next = from()
          for(let index = 0; index < 3; index += 1) {
            assert.equal((await ask(next(), email)).status, 200)
          }
          const refused = await ask(next(), email)
          assert.equal(refused.status, 429)
          assert.equal(refused.body.message, USE_THE_NEWEST_EMAIL)
        }
      })
    }

    test('one address stays at three after the count per email has started again', async () => {
      const [email] = await emails()
      const client = new Client(baseUrl)
      for(let index = 0; index < 3; index += 1) {
        await ask(client, email!)
      }

      // its window is an hour, four times the other's
      await perEmail.resetKey(`email:${email}`)

      assert.equal((await ask(client, email!)).status, 429)
      assert.equal((await ask(new Client(baseUrl), email!)).status, 200)
    })

    test('a request hung up on before its answer still counts', async () => {
      const [email] = await emails()
      const client = new Client(baseUrl)
      for(let index = 0; index < 3; index += 1) {
        await askAndHangUp(perEmailFrom, client.ip, email!)
      }

      assert.equal((await ask(client, email!)).status, 429)
    })

    test('what the count per email refuses uses up nothing of the owner\'s address', async () => {
      const [email] = await emails()
      for(let index = 0; index < 3; index += 1) {
        await ask(new Client(baseUrl), email!)
      }
      const owner = new Client(baseUrl)
      for(let index = 0; index < 5; index += 1) {
        assert.equal((await ask(owner, email!)).status, 429)
      }

      await perEmail.resetKey(`email:${email}`)

      for(let index = 0; index < 3; index += 1) {
        assert.equal((await ask(owner, email!)).status, 200, `the owner's request ${index + 1}`)
      }
    })
  })
}

describe('the newest link after a refusal', () => {
  test('resets the password', async () => {
    const user = await createUser()
    for(let index = 0; index < 3; index += 1) {
      await new Client(baseUrl).post('/auth/forgot-password', {email: user.email})
    }
    assert.equal((await new Client(baseUrl).post('/auth/forgot-password', {email: user.email})).status, 429)

    assert.equal((await new Client(baseUrl).post(`/auth/reset-password/${tokenFrom(lastMailTo(user.email))}`, {newPassword: 'the-new-password'})).status, 200)
  })

  test('verifies the email', async () => {
    await signUp(baseUrl, 'newest@limits.ckauth.test')
    for(let index = 0; index < 3; index += 1) {
      // past the minute between verification mails
      await db.update(usersTable).set({emailVerificationTokenExpiry: null}).where(eq(usersTable.email, 'newest@limits.ckauth.test'))
      await new Client(baseUrl).post('/auth/resend-verification', {email: 'newest@limits.ckauth.test'})
    }
    assert.equal((await new Client(baseUrl).post('/auth/resend-verification', {email: 'newest@limits.ckauth.test'})).status, 429)
    assert.equal(mailsTo('newest@limits.ckauth.test').length, 4)

    assert.equal((await new Client(baseUrl).post(`/auth/verify-email/${tokenFrom(lastMailTo('newest@limits.ckauth.test'))}`, {password: 'secret123'})).status, 200)
  })
})

describe('POST /auth/sign-up', () => {
  test('five an hour per address and email, so another address isn\'t held by them', async () => {
    const email = unknownEmail()
    const stranger = new Client(baseUrl)
    const signUpFrom = (client: Client) => client.post('/auth/sign-up', {firstName: 'Ada', email, password: 'secret123'})
    for(let index = 0; index < 5; index += 1) {
      assert.equal((await signUpFrom(stranger)).status, 201)
    }

    assert.equal((await signUpFrom(stranger)).status, 429)
    assert.equal((await signUpFrom(new Client(baseUrl))).status, 201)
  })
})
