import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import pg from 'pg'
import { eq } from 'drizzle-orm'

import { adminRouter } from '../src/app/admin/routes.js'
import { createExpressApplication } from '../src/app/index.js'
import { requestLogger } from '../src/app/middlewares/request-logger.js'
import { enrolSecondFactor } from '../src/app/auth/utils/enrol-second-factor.js'
import { createTotpSecret, stepAt } from '../src/app/auth/utils/totp.js'
import { loadTotpKey, resetTotpKeyForTests, sealTotpSecret } from '../src/app/auth/utils/totp-secret.js'
import { db } from '../src/db/index.js'
import { auditEventsTable, sessionsTable, userTotpTable, usersTable } from '../src/db/schema.js'
import { logger } from '../src/utils/logger.js'
import { captureLogs, Client, codeFrom, createAdmin, createUser, freshCode, giveSecondFactor, lastMailTo, mailsTo, resetDatabase, sessionsOf, signIn, startApp, tokenFrom } from './helpers.js'

// a code from an authenticator app at an admin's sign-in, through the real api (docs/specs/06-admin-mfa.md; "row" is its
// "Pass or fail" table). rows 5 and 13 are in second-factor-redis-down.test.ts, the set-up command in manage-users.test.ts

const baseUrl = await startApp()

beforeEach(resetDatabase)

type Admin = Awaited<ReturnType<typeof createAdmin>>

const attempt = (client: Client, {email, password}: {email: string, password: string}, code?: string) => client.post('/auth/sign-in', {email, password, ...(code !== undefined && {code})})
const factorOf = async (userId: string) => (await db.select().from(userTotpTable).where(eq(userTotpTable.userId, userId)))[0]
const eventsNamed = (action: string) => db.select().from(auditEventsTable).where(eq(auditEventsTable.action, action))

// six digits that are right for no step anywhere near now, so only the code is wrong and it stays wrong
function wrongCode(secret: Buffer, nth = 0) {
  const right = new Set([-3, -2, -1, 0, 1, 2, 3].map((away) => codeFrom(secret, away)))
  const wrong = Array.from({length: 20}, (_, index) => String(111111 + index)).filter((code) => !right.has(code))
  return wrong[nth]!
}

describe('signing in with a second factor', () => {
  test('row 2: the right password without a code gives no cookie, no session and no failed sign-in', async () => {
    const admin = await createAdmin()
    const log = captureLogs(requestLogger.logger)
    const response = await attempt(new Client(baseUrl), admin)
    log.restore()

    assert.equal(response.status, 403)
    assert.deepEqual(log.entries().filter(({msg}) => msg === 'mfa code asked').map(({userId}) => userId), [admin.id])
    assert.equal(response.body.code, 'MFA_REQUIRED')
    assert.deepEqual(response.setCookies, [])
    assert.deepEqual(await sessionsOf(admin.id), [])
    assert.deepEqual(await db.select().from(auditEventsTable), [])
    assert.equal(mailsTo(admin.email).length, 0)
    assert.equal((await factorOf(admin.id))?.failedAttempts, 0)
  })

  test('with the code, spaces and all, it signs in and marks the session', async () => {
    const admin = await createAdmin()
    const client = new Client(baseUrl)
    const code = await freshCode(admin)
    const response = await attempt(client, admin, ` ${code.slice(0, 3)} ${code.slice(3)} `)

    assert.equal(response.status, 200)
    const [session] = await sessionsOf(admin.id)
    assert.ok(Date.now() - session!.mfaVerifiedAt!.getTime() < 60_000)
    assert.equal((await client.get('/admin/stats')).status, 200)
  })

  test('a wrong code: no cookie, no session, counted and recorded, and neither code nor secret is kept anywhere', async () => {
    const admin = await createAdmin()
    const code = wrongCode(admin.secret)
    const log = captureLogs(requestLogger.logger)
    const response = await attempt(new Client(baseUrl), admin, code)
    log.restore()

    assert.equal(response.status, 403)
    assert.equal(response.body.code, 'MFA_INVALID')
    assert.deepEqual(response.setCookies, [])
    assert.deepEqual(await sessionsOf(admin.id), [])
    assert.equal((await factorOf(admin.id))?.failedAttempts, 1)

    const recorded = await db.select().from(auditEventsTable)
    assert.deepEqual(recorded.map(({action, actorId, targetId, details}) => ({action, actorId, targetId, details})), [{action: 'mfa_failed', actorId: null, targetId: admin.id, details: {where: 'sign_in'}}])
    assert.equal(JSON.stringify(recorded).includes(code), false)
    assert.equal(log.lines.join('').includes(code), false)
  })

  test('a code that isn\'t six digits is a 400 and uses no try', async () => {
    for(const code of ['', '12345', '1234567', 'abcdef', '12345x', '１２３４５６', '1'.repeat(21)]) {
      const admin = await createAdmin()
      const response = await attempt(new Client(baseUrl), admin, code)
      assert.equal(response.status, 400, code)
      assert.match(response.body.message, /^Invalid input fields: code: /)
      assert.equal((await factorOf(admin.id))?.failedAttempts, 0)
    }
  })

  test('row 3: the same code a second time is refused, and costs no try', async () => {
    const admin = await createAdmin()
    const code = await freshCode(admin)
    assert.equal((await attempt(new Client(baseUrl), admin, code)).status, 200)

    const second = await attempt(new Client(baseUrl), admin, code)
    assert.equal(second.status, 403)
    assert.equal(second.body.code, 'MFA_INVALID')
    assert.deepEqual(second.setCookies, [])
    assert.equal((await sessionsOf(admin.id)).length, 1)
    assert.equal((await factorOf(admin.id))?.failedAttempts, 0)
    assert.equal((await eventsNamed('mfa_failed')).length, 0)
  })

  test('rows 3 and 15: the same code twice at once signs in exactly once and counts no wrong try, every time', async () => {
    const admin = await createAdmin()
    for(let round = 0; round < 25; round++) {
      await db.delete(sessionsTable)
      const code = await freshCode(admin)
      const answers = await Promise.all([attempt(new Client(baseUrl), admin, code), attempt(new Client(baseUrl), admin, code)])

      assert.deepEqual(answers.map(({status}) => status).sort(), [200, 403], `round ${round}`)
      assert.equal((await sessionsOf(admin.id)).length, 1)
      const factor = await factorOf(admin.id)
      assert.equal(factor?.failedAttempts, 0)
      assert.equal(factor?.lockedUntil, null)
    }
    assert.equal((await eventsNamed('mfa_failed')).length, 0)
  })

  test('an older code than the last one used is refused, though it was never used itself', async () => {
    const admin = await createAdmin()
    assert.equal((await attempt(new Client(baseUrl), admin, codeFrom(admin.secret, 1))).status, 200)
    assert.equal((await attempt(new Client(baseUrl), admin, codeFrom(admin.secret, 0))).body.code, 'MFA_INVALID')
  })

  test('row 7: a wrong password answers the same with and without a second factor, and with and without a code', async () => {
    const admin = await createAdmin()
    const user = await createUser()
    const wrong = {password: 'not-the-password'}
    const answers = await Promise.all([
      attempt(new Client(baseUrl), {...user, ...wrong}),
      attempt(new Client(baseUrl), {...user, ...wrong}, '123456'),
      attempt(new Client(baseUrl), {...admin, ...wrong}),
      attempt(new Client(baseUrl), {...admin, ...wrong}, await freshCode(admin)),
      attempt(new Client(baseUrl), {email: 'nobody@ckauth.test', ...wrong}, '123456'),
    ])
    const seen = ({status, body, setCookies, headers}: typeof answers[number]) => ({status, body, setCookies, headers: [...headers.keys()].sort()})
    for(const answer of answers) {
      assert.deepEqual(seen(answer), seen(answers[0]!))
    }
    assert.deepEqual(answers[0]!.body, {success: false, message: 'Invalid email or password'})
    // the right code with a wrong password used nothing up
    assert.equal((await factorOf(admin.id))?.lastUsedStep, 0)
  })

  test('someone without a second factor signs in as always, and a code they send is ignored', async () => {
    const user = await createUser()
    const client = new Client(baseUrl)
    assert.equal((await attempt(client, user, '123456')).status, 200)
    assert.equal((await sessionsOf(user.id))[0]?.mfaVerifiedAt, null)
  })

  test('row 12: seven correct sign-ins in 15 minutes, each asked for its code first, are not taken for failures', async () => {
    const admin = await createAdmin()
    for(let round = 0; round < 7; round++) {
      const client = new Client(baseUrl)
      assert.equal((await attempt(client, admin)).body.code, 'MFA_REQUIRED', `round ${round}`)
      assert.equal((await attempt(client, admin, await freshCode(admin))).status, 200, `round ${round}`)
    }
  })

  test('wrong passwords still stop at five', async () => {
    const admin = await createAdmin()
    const client = new Client(baseUrl)
    for(let round = 0; round < 5; round++) {
      assert.equal((await attempt(client, {...admin, password: 'not-the-password'})).status, 401)
    }
    const sixth = await attempt(client, admin, await freshCode(admin))
    assert.equal(sixth.status, 429)
    assert.equal(sixth.body.code, undefined)
  })

  test('row 10: a password reset keeps the second factor', async () => {
    const admin = await createAdmin()
    await new Client(baseUrl).post('/auth/forgot-password', {email: admin.email})
    assert.equal((await new Client(baseUrl).post(`/auth/reset-password/${tokenFrom(lastMailTo(admin.email))}`, {newPassword: 'another-password'})).status, 200)

    const renewed = {...admin, password: 'another-password'}
    assert.equal((await attempt(new Client(baseUrl), renewed)).body.code, 'MFA_REQUIRED')
    assert.equal((await attempt(new Client(baseUrl), renewed, await freshCode(admin))).status, 200)
  })

  test('deleting the account deletes the second factor', async () => {
    const admin = await createAdmin()
    await db.delete(usersTable).where(eq(usersTable.id, admin.id))
    assert.equal(await factorOf(admin.id), undefined)
  })
})

describe('five wrong codes', () => {
  async function fiveWrong(admin: Admin) {
    const answers = []
    for(let nth = 0; nth < 5; nth++) {
      answers.push(await attempt(new Client(baseUrl), admin, wrongCode(admin.secret, nth)))
    }
    return answers
  }

  test('lock codes for 15 minutes, say so, and tell the owner once', async () => {
    const admin = await createAdmin()
    const answers = await fiveWrong(admin)
    assert.deepEqual(answers.map(({status, body}) => [status, body.code]), [...Array(4).fill([403, 'MFA_INVALID']), [429, 'MFA_LOCKED']])
    assert.match(answers[4]!.body.message, /Try again in 15 minutes\..*on the server/)
    const wait = Number(answers[4]!.headers.get('retry-after'))
    assert.ok(wait > 890 && wait <= 900, String(wait))

    // right, and still refused
    const sixth = await attempt(new Client(baseUrl), admin, await freshCode(admin))
    assert.equal(sixth.body.code, 'MFA_LOCKED')
    assert.deepEqual(sixth.setCookies, [])
    assert.equal((await eventsNamed('mfa_failed')).length, 5)
    assert.equal((await eventsNamed('mfa_locked')).length, 1)
    assert.equal(mailsTo(admin.email).length, 1)
    const mail = lastMailTo(admin.email)
    assert.match(mail.subject, /wrong sign-in codes/)
    assert.match(mail.text, /\/forgot-password/)
  })

  test('the wait shown is what is left, and once it is over there are five new tries and one new email', async () => {
    const admin = await createAdmin()
    await fiveWrong(admin)
    await db.update(userTotpTable).set({lockedUntil: new Date(Date.now() + 50_000)}).where(eq(userTotpTable.userId, admin.id))
    assert.match((await attempt(new Client(baseUrl), admin, await freshCode(admin))).body.message, /in 1 minute\./)

    await db.update(userTotpTable).set({lockedUntil: new Date(Date.now() - 1000)}).where(eq(userTotpTable.userId, admin.id))
    const again = await fiveWrong(admin)
    assert.deepEqual(again.map(({body}) => body.code), [...Array(4).fill('MFA_INVALID'), 'MFA_LOCKED'])
    assert.equal(mailsTo(admin.email).length, 2)
  })

  test('a right code starts the count again', async () => {
    const admin = await createAdmin()
    for(let round = 0; round < 2; round++) {
      for(let nth = 0; nth < 4; nth++) {
        assert.equal((await attempt(new Client(baseUrl), admin, wrongCode(admin.secret, nth))).body.code, 'MFA_INVALID')
      }
      assert.equal((await attempt(new Client(baseUrl), admin, await freshCode(admin))).status, 200)
    }
  })

  test('the fifth try can be the right one, and a fifth try with a used code does not lock', async () => {
    const admin = await createAdmin()
    await db.update(userTotpTable).set({failedAttempts: 4}).where(eq(userTotpTable.userId, admin.id))
    const code = await freshCode(admin)
    assert.equal((await attempt(new Client(baseUrl), admin, code)).status, 200)

    await db.update(userTotpTable).set({failedAttempts: 4}).where(eq(userTotpTable.userId, admin.id))
    assert.equal((await attempt(new Client(baseUrl), admin, code)).body.code, 'MFA_INVALID')
    const factor = await factorOf(admin.id)
    assert.equal(factor?.failedAttempts, 4)
    assert.equal(factor?.lockedUntil, null)
  })

  test('belong to one account: another admin is not held up', async () => {
    const [locked, other] = [await createAdmin(), await createAdmin()]
    await fiveWrong(locked)
    await signIn(baseUrl, other)
  })

  test('a stranger without the password cannot use them up', async () => {
    const admin = await createAdmin()
    for(let nth = 0; nth < 3; nth++) {
      assert.equal((await attempt(new Client(baseUrl), {...admin, password: 'not-the-password'}, wrongCode(admin.secret, nth))).status, 401)
    }
    assert.equal((await factorOf(admin.id))?.failedAttempts, 0)
  })

  test('a failed email does not change the answer', async () => {
    const admin = await createAdmin({email: 'boss@mail-fails.test'})
    assert.equal((await fiveWrong(admin))[4]!.body.code, 'MFA_LOCKED')
  })
})

describe('everything under /admin', () => {
  // read from the router, so a route added later is covered without anyone remembering this list
  const routes = adminRouter.stack.flatMap(({route}) => route ? route.stack.map(({method}) => `${method.toUpperCase()} ${route.path}`) : [])
  const everyRoute = (client: Client, admin: Admin) => Promise.all([...new Set(routes), 'GET /not-a-route'].map((route) => {
    const [method, path] = route.split(' ') as [string, string]
    // a body every one of them would accept, so nothing but the missing second factor is wrong
    const body = method === 'GET' ? undefined : {password: admin.password, code: codeFrom(admin.secret)}
    return client.request(method, `/admin${path.replace(':id', '00000000-0000-4000-8000-000000000000')}`, path === '/users' && body ? {firstName: 'New', email: 'new@ckauth.test'} : body)
  }))

  test('the list above is really read', () => {
    for(const known of ['GET /stats', 'GET /users', 'GET /activity', 'POST /reauth', 'POST /users', 'DELETE /users/:id']) {
      assert.ok(routes.includes(known), known)
    }
  })

  test('row 6: an admin without a second factor gets nothing, not even a read', async () => {
    const admin = await createUser({role: 'admin'})
    const client = await signIn(baseUrl, admin)
    for(const response of await everyRoute(client, {...admin, secret: createTotpSecret()})) {
      assert.equal(response.status, 403)
      assert.equal(response.body.code, 'MFA_ENROLL_REQUIRED')
      assert.equal(response.body.data, undefined)
    }
    // the rest of the site carries on
    assert.equal((await client.get('/auth/me')).status, 200)
  })

  test('row 6: nor does a session from before, however new it is', async () => {
    const admin = await createUser({role: 'admin'})
    const client = await signIn(baseUrl, admin)
    const secret = await giveSecondFactor(admin.id)
    for(const response of await everyRoute(client, {...admin, secret})) {
      assert.equal(response.status, 403)
      assert.equal(response.body.code, 'MFA_REQUIRED')
      assert.equal(response.body.data, undefined)
    }
  })

  test('a mark whose second factor is gone opens nothing: demoted, then made an admin again', async () => {
    const admin = await createAdmin()
    const client = await signIn(baseUrl, admin)
    await db.delete(userTotpTable).where(eq(userTotpTable.userId, admin.id))
    assert.equal((await client.get('/admin/stats')).body.code, 'MFA_ENROLL_REQUIRED')
  })

  test('renewing a session keeps its mark', async () => {
    const client = await signIn(baseUrl, await createAdmin())
    assert.equal((await client.post('/auth/refresh')).status, 200)
    assert.equal((await client.get('/admin/stats')).status, 200)
  })

  test('row 11: after a password change, /admin works on that device and nowhere else', async () => {
    const admin = await createAdmin()
    const [here, elsewhere] = [await signIn(baseUrl, admin), await signIn(baseUrl, admin)]
    assert.equal((await here.post('/auth/change-password', {currentPassword: admin.password, newPassword: 'another-password'})).status, 200)

    assert.equal((await here.get('/admin/stats')).status, 200)
    assert.equal((await elsewhere.get('/admin/stats')).status, 401)
    assert.equal((await sessionsOf(admin.id)).length, 1)
  })

  test('a password change never makes a mark that wasn\'t there', async () => {
    const admin = await createUser({role: 'admin'})
    const client = await signIn(baseUrl, admin)
    // another device's mark is not this one's
    await db.insert(sessionsTable).values({userId: admin.id, refreshTokenHash: 'x', expiresAt: new Date(Date.now() + 60_000), mfaVerifiedAt: new Date()})
    assert.equal((await client.post('/auth/change-password', {currentPassword: admin.password, newPassword: 'another-password'})).status, 200)
    assert.equal((await sessionsOf(admin.id))[0]?.mfaVerifiedAt, null)
  })
})

describe('sudo mode', () => {
  const reauth = (client: Client, password: string, code?: string) => client.post('/admin/reauth', {password, ...(code !== undefined && {code})})
  const canWrite = async (client: Client) => (await client.delete('/admin/users/00000000-0000-4000-8000-000000000000')).status === 404

  test('needs the password and a code: neither alone opens it', async () => {
    const admin = await createAdmin()
    const client = await signIn(baseUrl, admin)

    assert.equal((await reauth(client, admin.password)).status, 400)
    assert.equal((await reauth(client, 'not-the-password', await freshCode(admin))).status, 400)
    const wrong = await reauth(client, admin.password, wrongCode(admin.secret))
    assert.equal(wrong.status, 403)
    assert.equal(wrong.body.code, 'MFA_INVALID')
    assert.equal(await canWrite(client), false)

    assert.equal((await reauth(client, admin.password, await freshCode(admin))).status, 200)
    assert.equal(await canWrite(client), true)
  })

  test('the code just used to sign in is refused, and costs no try', async () => {
    const admin = await createAdmin()
    const client = new Client(baseUrl)
    const code = codeFrom(admin.secret)
    assert.equal((await attempt(client, admin, code)).status, 200)
    const response = await reauth(client, admin.password, code)
    assert.equal(response.body.code, 'MFA_INVALID')
    assert.match(response.body.message, /already used/)
    assert.equal(await canWrite(client), false)
    assert.equal((await factorOf(admin.id))?.failedAttempts, 0)
  })

  test('shares its tries with sign-in, and records who typed', async () => {
    const admin = await createAdmin()
    const client = await signIn(baseUrl, admin)
    for(let nth = 0; nth < 3; nth++) {
      await reauth(client, admin.password, wrongCode(admin.secret, nth))
    }
    for(let nth = 3; nth < 5; nth++) {
      await attempt(new Client(baseUrl), admin, wrongCode(admin.secret, nth))
    }
    assert.equal((await reauth(client, admin.password, await freshCode(admin))).body.code, 'MFA_LOCKED')
    assert.equal(await canWrite(client), false)
    const failed = await eventsNamed('mfa_failed')
    assert.deepEqual(failed.map(({actorId, details}) => `${actorId === admin.id} ${details?.where}`).sort(), ['false sign_in', 'false sign_in', 'true sudo', 'true sudo', 'true sudo'])
  })
})

describe('TOTP_ENCRYPTION_KEY', () => {
  const realKey = process.env.TOTP_ENCRYPTION_KEY!
  const useKey = (value: string | undefined) => {
    if(value === undefined) {
      delete process.env.TOTP_ENCRYPTION_KEY
    } else {
      process.env.TOTP_ENCRYPTION_KEY = value
    }
    resetTotpKeyForTests()
  }
  afterEach(() => useKey(realKey))

  test('rows 8 and 14: wrong, missing, short or malformed, the api starts, others sign in, and admins with a second factor can\'t', async () => {
    const admin = await createAdmin()
    const user = await createUser()
    for(const value of [randomBytes(32).toString('hex'), undefined, 'ab12', 'z'.repeat(64)]) {
      useKey(value)
      const log = captureLogs(logger)
      try {
        createExpressApplication()
        // a key that can't be one is reported at start. a well-formed but different one shows only when a secret doesn't open
        assert.equal(log.lines.filter((line) => line.includes('TOTP_ENCRYPTION_KEY')).length, value?.length === 64 && value[0] !== 'z' ? 0 : 1)
        await signIn(baseUrl, user)
        const response = await attempt(new Client(baseUrl), admin, await freshCode(admin))
        assert.equal(response.status, 503)
        assert.equal(response.body.code, 'MFA_UNAVAILABLE')
        assert.deepEqual(response.setCookies, [])
      } finally {
        log.restore()
      }
      assert.deepEqual(await sessionsOf(admin.id), [])
      assert.equal((await factorOf(admin.id))?.failedAttempts, 0, 'no try is used up')
      assert.equal(log.lines.filter((line) => line.includes('TOTP_ENCRYPTION_KEY')).length, 1)
      if(value) {
        assert.equal(log.lines.join('').includes(value), false)
      }
    }
  })
})

describe('setting it up while other things happen', () => {
  // what enrolSecondFactor does, on a connection that hasn't committed yet
  async function whileEnrolling(userId: string, meanwhile: () => Promise<{status: number, body: any, setCookies: string[]}>) {
    const other = new pg.Client({connectionString: process.env.DATABASE_URL})
    await other.connect()
    try {
      await other.query('begin')
      await other.query('select 1 from users where id = $1 for update', [userId])
      await other.query('insert into user_totp (user_id, secret, last_used_step) values ($1, $2, 0)', [userId, sealTotpSecret(loadTotpKey()!, userId, createTotpSecret())])
      const running = meanwhile()
      await new Promise((resolve) => setTimeout(resolve, 300))
      await other.query('delete from sessions where user_id = $1', [userId])
      await other.query('commit')
      return await running
    } finally {
      await other.end()
    }
  }

  test('a sign-in that found no second factor a moment earlier gets no session', async () => {
    const admin = await createUser({role: 'admin'})
    const response = await whileEnrolling(admin.id, () => attempt(new Client(baseUrl), admin))
    assert.equal(response.status, 403)
    assert.equal(response.body.code, 'MFA_REQUIRED')
    assert.deepEqual(response.setCookies, [])
    assert.deepEqual(await sessionsOf(admin.id), [])
  })

  test('a sign-in that was first finishes, and setting up then ends its session', async () => {
    const admin = await createUser({role: 'admin'})
    const other = new pg.Client({connectionString: process.env.DATABASE_URL})
    await other.connect()
    try {
      // what a sign-in without a code does, stopped just before its commit
      await other.query('begin')
      await other.query('select 1 from users where id = $1 for key share', [admin.id])
      await other.query("insert into sessions (user_id, refresh_token_hash, expires_at) values ($1, $2, now() + interval '1 day')", [admin.id, 'a'.repeat(64)])
      const enrolling = enrolSecondFactor(loadTotpKey()!, admin.id, createTotpSecret(), stepAt(Date.now()))
      await new Promise((resolve) => setTimeout(resolve, 300))
      await other.query('commit')
      assert.equal((await enrolling).sessionsEnded, 1)
    } finally {
      await other.end()
    }
    assert.deepEqual(await sessionsOf(admin.id), [])
  })

  test('nor does a password change, which would start one without the mark', async () => {
    const admin = await createUser({role: 'admin'})
    const client = await signIn(baseUrl, admin)
    const response = await whileEnrolling(admin.id, () => client.post('/auth/change-password', {currentPassword: admin.password, newPassword: 'another-password'}))
    assert.equal(response.status, 403)
    assert.deepEqual(await sessionsOf(admin.id), [])
  })

  test('a code checked against a secret that is then replaced is refused', async () => {
    const admin = await createAdmin()
    const code = await freshCode(admin)
    const transaction = db.transaction.bind(db)
    // the replacement lands between the check and the sign-in's own transaction, the first one of that request
    const swapped = mock.method(db, 'transaction', async (work: Parameters<typeof transaction>[0]) => {
      swapped.mock.restore()
      await enrolSecondFactor(loadTotpKey()!, admin.id, createTotpSecret(), stepAt(Date.now()) - 5)
      return transaction(work)
    })
    const response = await attempt(new Client(baseUrl), admin, code)
    assert.equal(swapped.mock.callCount(), 1)
    assert.equal(response.body.code, 'MFA_INVALID')
    assert.deepEqual(await sessionsOf(admin.id), [])
    // and the new secret's count is untouched by it
    assert.equal((await factorOf(admin.id))?.failedAttempts, 0)
  })

  test('when the sign-in itself fails, the code is not used up and the try is given back', async () => {
    const admin = await createAdmin()
    const code = await freshCode(admin)
    const broken = mock.method(db, 'transaction', async () => { throw new Error('the database went away') })
    assert.equal((await attempt(new Client(baseUrl), admin, code)).status, 500)
    broken.mock.restore()
    assert.equal((await factorOf(admin.id))?.failedAttempts, 0)
    assert.equal((await attempt(new Client(baseUrl), admin, code)).status, 200)
  })
})
