import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'

import { deliver, forgetWaitingLinks } from '../src/app/mail/deliver.js'
import { pruneFailedEmails } from '../src/app/mail/failed-emails.js'
import { kindOf } from '../src/app/mail/kinds.js'
import { retryEmails } from '../src/app/mail/retry.js'
import { db } from '../src/db/index.js'
import { failedEmailsTable, usersTable } from '../src/db/schema.js'
import { settled } from '../src/utils/background.js'
import { logger } from '../src/utils/logger.js'
import { captureLogs, Client, createAdmin, createUser, findUser, freshCode, lastMailTo, resetDatabase, sha256, signIn, startApp, tokenFrom } from './helpers.js'
import { resend, useFakeResend } from './resend.js'

// emails that fail are saved, tried again, and given up out loud (src/app/mail). the real resend client, on a network of ours
const baseUrl = await startApp()
useFakeResend()

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const ADDRESS = 'ada@ckauth.test'

let log = captureLogs(logger)
beforeEach(async () => {
  resend.reset()
  await resetDatabase()
  log = captureLogs(logger)
})
afterEach(async () => {
  resend.reset()
  await settled()
  log.restore()
  mock.timers.reset()
})

type Mail = Parameters<typeof deliver>[1]
const firstName = 'Ada'
const TOKEN = 'c'.repeat(64)
const link = {url: `http://ckauth.test/x?token=${TOKEN}`, tokenHash: sha256(TOKEN)}

// one of each kind
const every = (userId: string): Mail[] => {
  const about = {to: ADDRESS, userId}
  const where = {firstName, device: 'Chrome on Windows', ipAddress: '203.0.113.7'}
  return [
    {...about, kind: 'verification', details: {}, link},
    {...about, kind: 'reset-password', details: {firstName}, link},
    {...about, kind: 'confirm-email-change', details: {firstName}, link},
    {...about, kind: 'invite', details: {firstName}, link},
    {...about, kind: 'new-sign-in', details: where},
    {...about, kind: 'session-reuse', details: where},
    {...about, kind: 'password-changed', details: {firstName, how: 'changed', appsDisconnected: 0}},
    {...about, kind: 'mfa-locked', details: {firstName, lockedMinutes: 15}},
    {...about, kind: 'mfa-enrolled', details: {firstName, replaced: false}},
    {...about, kind: 'app-changed', details: {firstName, appName: 'Shop', change: 'was registered', added: [], changedBy: 'grace@ckauth.test'}},
    {...about, kind: 'email-change-requested', details: {firstName, newEmail: 'new@ckauth.test'}},
    {...about, kind: 'email-changed', details: {firstName, newEmail: 'new@ckauth.test'}},
    {...about, kind: 'account-deleted', details: {firstName, deletedBy: 'user'}},
    {...about, kind: 'welcome', details: {firstName}},
    {...about, kind: 'account-exists', details: {firstName}},
    {to: ADDRESS, userId: null, kind: 'email-taken', details: {}},
  ]
}
const LINKS = ['verification', 'reset-password', 'confirm-email-change', 'invite']
const NOTICES = ['new-sign-in', 'session-reuse', 'password-changed', 'mfa-locked', 'mfa-enrolled', 'app-changed', 'email-change-requested', 'email-changed', 'account-deleted']
const NOBODY = '00000000-0000-4000-8000-000000000001'
const notice: Mail = {kind: 'password-changed', to: ADDRESS, userId: NOBODY, details: {firstName, how: 'changed', appsDisconnected: 0}}
const courtesy: Mail = {kind: 'email-taken', to: ADDRESS, userId: null, details: {}}

const send = async (mail: Mail) => {
  const accepted = await deliver(logger, mail)
  await settled()
  return accepted
}
const rows = () => db.select().from(failedEmailsTable).orderBy(failedEmailsTable.createdAt)
const onlyRow = async () => {
  const all = await rows()
  assert.equal(all.length, 1)
  return all[0]!
}
const makeDue = () => db.update(failedEmailsTable).set({nextTryAt: new Date(Date.now() - 1)}).where(eq(failedEmailsTable.status, 'retrying'))
const times = (message: string) => log.entries().filter(({msg}) => msg === message).length
const runDue = async () => {
  await makeDue()
  await retryEmails(logger)
}
const at = (time: string | number) => mock.timers.enable({apis: ['Date'], now: new Date(time)})
const down = () => resend.fail(500, 'internal_server_error')
const untilWaiting = async () => {
  while(resend.waiting.length === 0) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}
// the app's name is in every email, so this changes each text
const renamed = async (run: () => Promise<void>) => {
  const name = process.env.APP_NAME
  process.env.APP_NAME = 'Renamed'
  try {
    await run()
  } finally {
    if(name === undefined) {
      delete process.env.APP_NAME
    } else {
      process.env.APP_NAME = name
    }
  }
}

describe('the first try', () => {
  test('a sent email leaves nothing; each kind that fails is saved as itself (T1)', async () => {
    assert.equal(await send(notice), true)
    assert.equal((await rows()).length, 0)

    down()
    const mails = every(NOBODY)
    for(const mail of mails) {
      assert.equal(await send(mail), false)
    }
    const saved = await rows()
    assert.deepEqual(saved.map(({kind}) => kind).sort(), mails.map(({kind}) => kind).sort())
    for(const row of saved) {
      const mail = mails.find(({kind}) => kind === row.kind)!
      assert.deepEqual([row.toEmail, row.userId, row.status, row.reason, row.attempts, row.details], [ADDRESS, mail.userId, 'retrying', 'unreachable', 1, mail.details])
      assert.equal(kindOf(row.kind)?.class, LINKS.includes(row.kind) ? 'link' : NOTICES.includes(row.kind) ? 'notice' : 'courtesy', row.kind)
    }
    assert.equal(times('mail failed'), 16)
  })

  test('no row and no log line holds a token, a link, a text or resend\'s words, and no line the address (T2)', async () => {
    down()
    for(const mail of every(NOBODY)) {
      await send(mail)
    }
    await runDue()
    const saved = JSON.stringify(await rows())
    const logged = log.lines.join('')
    assert.ok(logged.includes('mail retry failed'))
    for(const secret of [TOKEN, sha256(TOKEN), 'token=', '<html', 'automated message', 'quoted.test']) {
      assert.ok(!saved.includes(secret), `a row holds ${secret}`)
      assert.ok(!logged.includes(secret), `a line holds ${secret}`)
    }
    assert.ok(!logged.includes(ADDRESS))
  })

  test('the reason comes from resend\'s name first, then the status (B5)', async () => {
    const cases: [number, string | undefined, string][] = [
      [500, 'internal_server_error', 'unreachable'], [408, 'validation_error', 'unreachable'], [409, 'concurrent_idempotent_requests', 'unreachable'],
      [404, 'application_error', 'unreachable'], [422, 'a_new_name', 'unreachable'], [422, undefined, 'unreachable'],
      [429, 'rate_limit_exceeded', 'busy'], [429, undefined, 'busy'],
      [429, 'daily_quota_exceeded', 'quota'], [429, 'monthly_quota_exceeded', 'quota'], [403, 'some_quota', 'quota'],
      [422, 'invalid_from_address', 'settings'], [401, 'missing_api_key', 'settings'], [400, 'suspended_api_key', 'settings'], [403, 'validation_error', 'settings'], [401, 'whatever', 'settings'],
      [422, 'validation_error', 'refused'], [400, 'validation_error', 'refused'], [422, 'missing_required_field', 'refused'], [404, 'not_found', 'refused'],
    ]
    for(const [status, name, reason] of cases) {
      await db.delete(failedEmailsTable)
      resend.fail(status, name)
      await send(courtesy)
      const row = await onlyRow()
      assert.deepEqual([row.reason, row.status], [reason, reason === 'refused' ? 'failed' : 'retrying'], `${status} ${name}`)
    }
    // the status missing from the json, a page that isn't json, and a 200 that names no mail
    for(const [mode, reason] of [
      [{status: 422, body: '{"name": "validation_error"}'}, 'unreachable'], [{status: 429, body: '<html>'}, 'busy'],
      [{status: 404, body: '<html>'}, 'unreachable'], [{status: 200, body: '{}'}, 'unreachable'], [{status: 502, body: 'null'}, 'unreachable'],
    ] as const) {
      await db.delete(failedEmailsTable)
      resend.mode = mode
      await send(courtesy)
      assert.equal((await onlyRow()).reason, reason, JSON.stringify(mode))
    }
  })

  test('no answer for 20 seconds is a failure, and no transaction is open meanwhile (B2, T7)', async () => {
    mock.timers.enable({apis: ['setTimeout']})
    const openTransactions = async () => (await db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'`)).rows.length
    resend.mode = 'hang'
    let ended = false
    const sending = deliver(logger, notice).finally(() => { ended = true })
    assert.equal(await openTransactions(), 0)
    mock.timers.tick(20 * SECOND - 1)
    await openTransactions()
    assert.equal(ended, false)
    mock.timers.tick(1)
    assert.equal(await sending, false)
    assert.equal((await onlyRow()).reason, 'unreachable')

    await makeDue()
    const run = retryEmails(logger)
    while(resend.requests.length < 2) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(await openTransactions(), 0)
    mock.timers.tick(20 * SECOND)
    await run
    assert.equal((await onlyRow()).attempts, 2)
  })

  test('a row that can\'t be saved is an error of its own, and fails nothing (B4)', async () => {
    down()
    await db.execute(sql`alter table failed_emails rename to failed_emails_away`)
    try {
      const signedUp = await new Client(baseUrl).post('/auth/sign-up', {firstName, email: ADDRESS, password: 'secret123'})
      assert.equal(signedUp.status, 201)
    } finally {
      await db.execute(sql`alter table failed_emails_away rename to failed_emails`)
    }
    assert.equal(times('failed email not saved'), 1)
    assert.ok(!log.lines.join('').includes(ADDRESS))
  })
})

describe('notices and courtesy emails, from the table', () => {
  test('resend recovers: sent once, with the same key and the same body (T3)', async () => {
    down()
    await send(notice)
    await retryEmails(logger)
    assert.equal(resend.requests.length, 1, 'not due yet')
    resend.mode = 'ok'
    await runDue()
    await retryEmails(logger)
    const [first, second] = resend.requests
    assert.equal(resend.requests.length, 2)
    assert.equal(second!.key, first!.key)
    assert.equal(second!.body, first!.body)
    assert.equal(resend.delivered.length, 1)
    assert.equal((await rows()).length, 0)
  })

  test('accepted but the answer lost: the person gets exactly one (T3)', async () => {
    resend.mode = 'lost'
    await send(notice)
    assert.equal((await rows()).length, 1)
    resend.mode = 'ok'
    await runDue()
    assert.equal(resend.delivered.length, 1)
    assert.equal((await rows()).length, 0)
  })

  // the times of every try after the first, driven by the clock, until it is given up
  async function scheduleOf(mail: Mail, start: string, name = 'internal_server_error', status = 500) {
    at(start)
    resend.fail(status, name)
    await send(mail)
    const tries: number[] = []
    for(let row = await onlyRow(); row.nextTryAt; row = await onlyRow()) {
      assert.ok(tries.length < 20, 'it never ends')
      mock.timers.setTime(row.nextTryAt.getTime() - 1)
      const before = resend.requests.length
      await retryEmails(logger)
      assert.equal(resend.requests.length, before, 'tried before its time')
      mock.timers.setTime(row.nextTryAt.getTime())
      await retryEmails(logger)
      assert.equal(resend.requests.length, before + 1)
      tries.push((row.nextTryAt.getTime() - new Date(start).getTime()) / MINUTE)
    }
    assert.equal((await onlyRow()).status, 'failed')
    return tries
  }
  const NOTICE_TRIES = [1, 6, 20, 80, 4 * 60, 10 * 60, 22 * 60]

  test('a notice is tried for 22 hours, then given up out loud (C3, C5)', async () => {
    assert.deepEqual(await scheduleOf(notice, '2027-01-05T10:00:00Z'), NOTICE_TRIES)
    assert.equal(new Set(resend.requests.map(({key}) => key)).size, 1)
    assert.deepEqual([times('mail failed'), times('mail retry failed'), times('security notice not delivered')], [1, 7, 1])
    const lost = log.entries().find(({msg}) => msg === 'security notice not delivered')
    assert.deepEqual([lost.level, lost.mail, lost.userId], ['error', 'password-changed', NOBODY])
  })

  test('a courtesy email is tried for 20 minutes, and given up quietly', async () => {
    assert.deepEqual(await scheduleOf(courtesy, '2027-01-05T10:00:00Z'), [1, 6, 20])
    assert.equal(times('security notice not delivered'), 0)
  })

  test('a quota used up after midnight: the next midnight is tried too, with a new key (C3a)', async () => {
    assert.deepEqual(await scheduleOf(notice, '2027-01-05T00:05:00Z', 'daily_quota_exceeded', 429), [...NOTICE_TRIES, 24 * 60])
    assert.equal(new Set(resend.requests.map(({key}) => key)).size, 2)
    assert.notEqual(resend.requests.at(-1)!.key, resend.requests[0]!.key)
  })

  test('a quota in the morning: midnight is tried, and the last try is still the last', async () => {
    // 14 hours and 5 minutes after 10:00
    assert.deepEqual(await scheduleOf(notice, '2027-01-05T10:00:00Z', 'daily_quota_exceeded', 429), [1, 6, 20, 80, 240, 600, 14 * 60 + 5, 22 * 60])
    assert.equal(times('security notice not delivered'), 1)
  })

  test('a quota doesn\'t keep a courtesy email past its 20 minutes', async () => {
    assert.deepEqual(await scheduleOf(courtesy, '2027-01-05T00:05:00Z', 'daily_quota_exceeded', 429), [1, 6, 20])
  })

  test('nothing is sent more than 25 hours after the first try (C4)', async () => {
    down()
    await send(notice)
    resend.mode = 'ok'
    await db.update(failedEmailsTable).set({firstTryAt: new Date(Date.now() - 25 * HOUR - MINUTE)})
    await runDue()
    assert.equal(resend.requests.length, 1)
    assert.equal((await onlyRow()).status, 'failed')
    assert.equal(times('security notice not delivered'), 1)
  })

  test('refused is never tried again, at the first try or a later one', async () => {
    resend.fail(422, 'validation_error')
    await send(notice)
    assert.equal((await onlyRow()).status, 'failed')
    assert.equal(times('security notice not delivered'), 1)
    await retryEmails(logger)
    assert.equal(resend.requests.length, 1)

    await db.delete(failedEmailsTable)
    down()
    await send(notice)
    resend.fail(422, 'validation_error')
    await runDue()
    assert.deepEqual([(await onlyRow()).status, (await onlyRow()).reason], ['failed', 'refused'])
    assert.equal(times('security notice not delivered'), 2)
  })

  test('giving up is an alert for the nine security notices and nothing else (T4a)', async () => {
    resend.fail(422, 'validation_error')
    for(const mail of every(NOBODY)) {
      await send(mail)
    }
    const lost = log.entries().filter(({msg}) => msg === 'security notice not delivered').map(({mail}) => mail)
    assert.deepEqual(lost.sort(), [...NOTICES].sort())
  })

  test('a text that changed in between goes out at once with a new key, on the last try too, and only once (B6, T5)', async () => {
    resend.mode = 'lost'
    await send(notice)
    // the last try: 22 hours after the first
    await db.update(failedEmailsTable).set({firstTryAt: new Date(Date.now() - 22 * HOUR)})
    await renamed(async () => {
      await runDue()
      assert.equal(resend.requests.length, 3)
      assert.notEqual(resend.requests[2]!.key, resend.requests[1]!.key)
      assert.equal(resend.delivered.length, 2)
      // the new key was saved before it was used
      assert.equal((await onlyRow()).idempotencyKey, resend.requests[2]!.key)

      // accepted without an answer, and tried again: resend knows the new key
      await db.update(failedEmailsTable).set({status: 'retrying', nextTryAt: new Date(), firstTryAt: new Date()})
      resend.mode = 'ok'
      await runDue()
      assert.equal(resend.delivered.length, 2)
      assert.equal((await rows()).length, 0)
    })
  })

  test('tried again across new year, the body is still the same (T5)', async () => {
    at('2026-12-31T23:59:50Z')
    down()
    for(const mail of [notice, courtesy]) {
      await send(mail)
    }
    mock.timers.setTime(Date.parse('2027-01-01T00:01:00Z'))
    resend.mode = 'ok'
    await retryEmails(logger)
    assert.deepEqual(resend.requests.slice(2).map(({body}) => body).sort(), resend.requests.slice(0, 2).map(({body}) => body).sort())
    assert.match(resend.requests[2]!.text, /© 2026/)
  })

  test('two runs at once send a row once, and a run whose lease ran out changes nothing (T6)', async () => {
    // a second copy of the worker, as a second process would be: its own "running"
    const other: typeof import('../src/app/mail/retry.js') = await import(`../src/app/mail/retry.js${'?second'}`)
    assert.notEqual(other.retryEmails, retryEmails)
    for(const [answer, newKey] of [[200, false], [500, false], [200, true], [500, true]] as const) {
      await resetDatabase()
      resend.reset()
      down()
      await send(notice)
      await makeDue()
      resend.mode = 'hang'
      const slow = retryEmails(logger)
      await untilWaiting()
      const {attempts} = await onlyRow()
      await other.retryEmails(logger)
      assert.equal(resend.requests.length, 2, 'the row is taken')

      // the lease runs out, and the other run takes the row and fails
      down()
      await makeDue()
      await other.retryEmails(logger)
      assert.equal(resend.requests.length, 3)
      if(newKey) {
        // the count alone doesn't say whose the row is: it could have started again
        await db.update(failedEmailsTable).set({attempts, idempotencyKey: crypto.randomUUID()})
      }
      const held = await onlyRow()
      // now the slow one hears whether its email was accepted: the row isn't its to delete or to plan
      resend.release(answer)
      await slow
      assert.deepEqual(await onlyRow(), held)
    }
  })

  test('a row another process is just taking is passed over, not waited for (C1)', async () => {
    down()
    await send(notice)
    await send(courtesy)
    await makeDue()
    resend.mode = 'ok'
    const holder = await db.$client.connect()
    let run
    try {
      await holder.query('begin')
      await holder.query('select from failed_emails where kind = $1 for update', [notice.kind])
      run = retryEmails(logger)
      assert.equal(await Promise.race([run.then(() => 'done'), new Promise((resolve) => setTimeout(resolve, 5000, 'waiting'))]), 'done')
    } finally {
      await holder.query('rollback')
      holder.release()
      await run
    }
    assert.equal((await onlyRow()).kind, notice.kind)
  })

  test('a run stops after 50 seconds, so the next minute\'s can start (C1)', async () => {
    at('2026-12-30T12:00:00Z')
    down()
    for(let nth = 0; nth < 3; nth++) {
      await send(notice)
    }
    mock.timers.setTime(Date.parse('2026-12-30T12:02:00Z'))
    resend.mode = 'hang'
    const run = retryEmails(logger)
    await untilWaiting()
    mock.timers.setTime(Date.parse('2026-12-30T12:02:49Z'))
    resend.release(429)
    await untilWaiting()
    mock.timers.setTime(Date.parse('2026-12-30T12:02:50Z'))
    // were there a third, it would be answered at once and counted
    resend.fail(429, 'rate_limit_exceeded')
    resend.release(429)
    await run
    assert.equal(resend.requests.length, 3 + 2)
  })

  test('three in a row without an answer end the run; other failures don\'t', async () => {
    down()
    for(let nth = 0; nth < 5; nth++) {
      await send(notice)
    }
    await runDue()
    assert.equal(resend.requests.length, 5 + 3)
    resend.fail(429, 'rate_limit_exceeded')
    await runDue()
    assert.equal(resend.requests.length, 8 + 5)
  })

  test('a row from a newer version, of a kind this one doesn\'t know, is given up without stopping the others', async () => {
    down()
    await send(notice)
    await send(courtesy)
    await db.update(failedEmailsTable).set({kind: 'constructor', nextTryAt: new Date(0)}).where(eq(failedEmailsTable.kind, notice.kind))
    resend.mode = 'ok'
    await db.update(failedEmailsTable).set({nextTryAt: new Date(1)}).where(eq(failedEmailsTable.kind, courtesy.kind))
    await retryEmails(logger)
    assert.deepEqual([(await onlyRow()).kind, (await onlyRow()).status], ['constructor', 'failed'])
    assert.equal(resend.delivered.length, 1)
  })
})

describe('link emails, from memory', () => {
  // each link kind, asked for through the api while resend is down: where it goes, and that its link works
  const asks: Record<string, () => Promise<{to: string, works: (token: string) => Promise<{status: number}>}>> = {
    'verification': async () => {
      await new Client(baseUrl).post('/auth/sign-up', {firstName, email: ADDRESS, password: 'secret123'})
      return {to: ADDRESS, works: (token) => new Client(baseUrl).post(`/auth/verify-email/${token}`, {password: 'secret123'})}
    },
    'reset-password': async () => {
      await createUser({email: ADDRESS})
      await new Client(baseUrl).post('/auth/forgot-password', {email: ADDRESS})
      return {to: ADDRESS, works: (token) => new Client(baseUrl).post(`/auth/reset-password/${token}`, {newPassword: 'brand-new-password'})}
    },
    'confirm-email-change': async () => {
      const user = await createUser({email: ADDRESS})
      resend.mode = 'ok'
      const browser = await signIn(baseUrl, user)
      down()
      await browser.post('/auth/change-email', {newEmail: 'new@ckauth.test', password: user.password})
      return {to: 'new@ckauth.test', works: (token) => new Client(baseUrl).post(`/auth/confirm-email/${token}`)}
    },
    'invite': async () => {
      await invite()
      return {to: ADDRESS, works: (token) => new Client(baseUrl).post(`/auth/reset-password/${token}`, {newPassword: 'brand-new-password'})}
    },
  }
  // its own address each time: forgot password is limited per address
  async function invite(email = ADDRESS) {
    resend.mode = 'ok'
    const admin = await createAdmin()
    const browser = await signIn(baseUrl, admin)
    assert.equal((await browser.post('/admin/reauth', {password: admin.password, code: await freshCode(admin)})).status, 200)
    down()
    assert.equal((await browser.post('/admin/users', {firstName, email})).status, 201)
  }
  const rowOf = async (kind: string) => (await rows()).find((row) => row.kind === kind)
  // timers and clock together, so the tries' times are exact
  const clock = () => {
    const realClear = globalThis.clearTimeout
    mock.timers.enable({apis: ['setTimeout', 'Date'], now: Date.now()})
    // the database client may still hold a timer from an earlier test's mock clock. clearing it on this one takes another
    // timer out of node's queue instead (seen in node 24.22), and that try would never come. reset() undoes this too
    const {setTimeout: set, clearTimeout: clear} = globalThis
    const own = new WeakSet<object>()
    globalThis.setTimeout = ((...args: Parameters<typeof set>) => {
      const timer = set(...args)
      own.add(timer)
      return timer
    }) as typeof set
    globalThis.clearTimeout = ((timer: NodeJS.Timeout | undefined) => {
      (timer && own.has(timer) ? clear : realClear)(timer)
    }) as typeof clear
  }
  const pass = async (ms: number) => {
    mock.timers.tick(ms)
    await settled()
  }

  for(const [kind, ask] of Object.entries(asks)) {
    test(`${kind}: fails twice, then the same link arrives and works (C6, T8)`, async () => {
      clock()
      down()
      const {to, works} = await ask()
      const tries = () => resend.requests.filter((sent) => sent.to === to && sent.text.includes('token='))
      assert.equal(tries().length, 1)
      assert.equal((await rowOf(kind))?.status, 'retrying')
      await pass(10 * SECOND - 1)
      assert.equal(tries().length, 1)
      await pass(1)
      assert.equal(tries().length, 2)
      resend.mode = 'ok'
      await pass(30 * SECOND)
      assert.equal(tries().length, 3)
      assert.equal(new Set(tries().map(({key, body}) => key + body)).size, 1)
      assert.equal(await rowOf(kind), undefined)
      assert.equal((await works(tokenFrom(lastMailTo(to)))).status, 200)
    })
  }

  test('the third failure is the last: failed, and no try after it', async () => {
    clock()
    down()
    await asks['verification']!()
    await pass(10 * SECOND)
    await pass(30 * SECOND)
    assert.equal((await onlyRow()).status, 'retrying')
    await pass(120 * SECOND)
    const row = await onlyRow()
    assert.deepEqual([row.status, row.attempts, resend.requests.length], ['failed', 4, 4])
    await pass(DAY)
    assert.equal(resend.requests.length, 4)
    assert.deepEqual([times('mail failed'), times('mail retry failed')], [1, 3])
  })

  test('the database is away during one try: the next one still comes (C6)', async () => {
    clock()
    down()
    const {to} = await asks['verification']!()
    const broken = mock.method(db, 'select', () => {
      throw new Error('no database')
    })
    await pass(10 * SECOND)
    broken.mock.restore()
    assert.equal(resend.requests.length, 1)
    resend.mode = 'ok'
    await pass(30 * SECOND)
    assert.deepEqual(resend.delivered.map((sent) => sent.to), [to])
    assert.equal((await rows()).length, 0)
  })

  test('the database goes away after a try failed: the next one still comes (C6)', async () => {
    clock()
    down()
    const {to} = await asks['verification']!()
    const update = db.update.bind(db)
    let updates = 0
    // the first counts the try, the second writes how it went
    const broken = mock.method(db, 'update', ((table: typeof failedEmailsTable) => {
      updates += 1
      if(updates > 1) {
        throw new Error('no database')
      }
      return update(table)
    }) as never)
    await pass(10 * SECOND)
    broken.mock.restore()
    assert.deepEqual([updates, resend.requests.length, times('failed email not saved')], [2, 2, 1])
    resend.mode = 'ok'
    await pass(30 * SECOND)
    assert.deepEqual(resend.delivered.map((sent) => sent.to), [to])
    assert.equal((await rows()).length, 0)
  })

  test('a text that changed in between goes out with a new key, saved before it is used (B6)', async () => {
    clock()
    resend.mode = 'lost'
    await asks['verification']!()
    await renamed(async () => {
      await pass(10 * SECOND)
      assert.deepEqual([resend.requests.length, resend.delivered.length], [3, 2])
      // accepted without an answer again: resend knows the new key
      resend.mode = 'ok'
      await pass(30 * SECOND)
      assert.deepEqual([resend.requests.length, resend.delivered.length], [4, 2])
      assert.equal((await rows()).length, 0)
    })
  })

  test('refused is final at once, and later too', async () => {
    clock()
    resend.fail(422, 'validation_error')
    await asks['verification']!()
    assert.equal((await onlyRow()).status, 'failed')
    await pass(DAY)
    assert.equal(resend.requests.length, 1)

    await resetDatabase()
    down()
    await asks['verification']!()
    resend.fail(422, 'validation_error')
    await pass(10 * SECOND)
    assert.deepEqual([(await onlyRow()).status, (await onlyRow()).reason], ['failed', 'refused'])
  })

  test('a newer link was asked for: the old one is never sent', async () => {
    clock()
    down()
    await asks['reset-password']!()
    resend.mode = 'ok'
    await new Client(baseUrl).post('/auth/forgot-password', {email: ADDRESS})
    await pass(10 * SECOND)
    await pass(DAY)
    assert.equal(resend.requests.length, 2)
    assert.equal(resend.delivered.length, 1)
    assert.equal((await rows()).length, 0)
  })

  test('an invite whose token forgot password replaced stays for the admin, unless it is settled', async () => {
    clock()
    down()
    const first = 'invited0@ckauth.test'
    await invite(first)
    resend.mode = 'ok'
    await new Client(baseUrl).post('/auth/forgot-password', {email: first})
    const sent = resend.requests.length
    await pass(10 * SECOND)
    assert.equal(resend.requests.length, sent)
    assert.deepEqual([(await onlyRow()).kind, (await onlyRow()).status], ['invite', 'failed'])

    const settlings: ((to: string) => Promise<unknown>)[] = [
      (to) => new Client(baseUrl).post(`/auth/reset-password/${tokenFrom(lastMailTo(to))}`, {newPassword: 'brand-new-password'}),
      (to) => db.delete(usersTable).where(eq(usersTable.email, to)),
      (to) => db.update(usersTable).set({email: 'moved@ckauth.test', resetPasswordToken: null}).where(eq(usersTable.email, to)),
    ]
    for(const [nth, settle] of settlings.entries()) {
      const to = `invited${nth + 1}@ckauth.test`
      await resetDatabase()
      await invite(to)
      resend.mode = 'ok'
      await new Client(baseUrl).post('/auth/forgot-password', {email: to})
      await settle(to)
      await pass(10 * SECOND)
      assert.equal((await rows()).length, 0)
    }
  })

  test('the process died: the worker marks the row failed, and sends nothing (C7)', async () => {
    down()
    for(const mail of every(NOBODY).filter(({kind}) => LINKS.includes(kind))) {
      await send(mail)
    }
    forgetWaitingLinks()
    const due = (await rows()).map(({nextTryAt}) => nextTryAt!.getTime() - Date.now())
    assert.ok(due.every((ms) => ms > 4 * MINUTE && ms <= 5 * MINUTE), 'after the last try from memory')
    resend.mode = 'ok'
    await runDue()
    assert.deepEqual((await rows()).map(({status}) => status), LINKS.map(() => 'failed'))
    assert.equal(resend.requests.length, 4)
  })

  test('the worker took the row meanwhile: the try from memory sends nothing', async () => {
    clock()
    down()
    await asks['verification']!()
    await db.update(failedEmailsTable).set({status: 'failed', nextTryAt: null})
    await pass(10 * SECOND)
    assert.equal(resend.requests.length, 1)
    assert.equal((await onlyRow()).status, 'failed')
  })

  test('at most 500 links wait in memory', async () => {
    clock()
    down()
    const mail = every(NOBODY)[0]!
    await Promise.all(Array.from({length: 501}, () => deliver(logger, mail)))
    const byStatus = await db.select({status: failedEmailsTable.status, count: sql<number>`count(*)::int`}).from(failedEmailsTable).groupBy(failedEmailsTable.status)
    assert.deepEqual(Object.fromEntries(byStatus.map(({status, count}) => [status, count])), {retrying: 500, failed: 1})

    // nobody has these links any more, so the next try drops them, and there is room again
    await pass(10 * SECOND)
    assert.equal((await onlyRow()).status, 'failed')
    await send(mail)
    assert.deepEqual((await rows()).map(({status}) => status).sort(), ['failed', 'retrying'])
  })
})

describe('who still gets it, and what it says', () => {
  test('a notice goes to the address it was for, after the account moved or was deleted (D1, D4, T9)', async () => {
    const user = await createUser({email: ADDRESS})
    const browser = await signIn(baseUrl, user)
    down()
    assert.equal((await browser.post('/auth/change-password', {currentPassword: user.password, newPassword: 'brand-new-password'})).status, 200)
    await db.update(usersTable).set({email: 'thief@ckauth.test'}).where(eq(usersTable.id, user.id))
    resend.mode = 'ok'
    await runDue()
    assert.deepEqual(resend.delivered.at(-1)!.to, ADDRESS)
    assert.match(resend.delivered.at(-1)!.subject, /password was changed/)

    await db.update(usersTable).set({email: ADDRESS}).where(eq(usersTable.id, user.id))
    down()
    assert.equal((await browser.delete('/auth/me', {password: 'brand-new-password'})).status, 200)
    assert.equal(await findUser(ADDRESS), undefined)
    resend.mode = 'ok'
    await runDue()
    assert.match(resend.delivered.at(-1)!.subject, /account was deleted/)
  })

  test('app-changed only for an admin with that address; welcome and account-exists only while the account has it (D3)', async () => {
    const outcome = async (kind: string, change: (id: string) => Promise<unknown>) => {
      await resetDatabase()
      const admin = await createUser({email: ADDRESS, role: 'admin'})
      down()
      await send(every(admin.id).find((mail) => mail.kind === kind)!)
      await change(admin.id)
      resend.mode = 'ok'
      const before = resend.delivered.length
      await runDue()
      assert.equal((await rows()).length, 0, 'sent or untrue, the row goes')
      return resend.delivered.length > before
    }
    const nothing = async () => {}
    const demoted = (id: string) => db.update(usersTable).set({role: 'user'}).where(eq(usersTable.id, id))
    const moved = (id: string) => db.update(usersTable).set({email: 'moved@ckauth.test'}).where(eq(usersTable.id, id))
    const gone = (id: string) => db.delete(usersTable).where(eq(usersTable.id, id))
    assert.deepEqual([await outcome('app-changed', nothing), await outcome('app-changed', demoted), await outcome('app-changed', moved), await outcome('app-changed', gone)], [true, false, false, false])
    for(const kind of ['welcome', 'account-exists']) {
      assert.deepEqual([await outcome(kind, nothing), await outcome(kind, demoted), await outcome(kind, moved), await outcome(kind, gone)], [true, true, false, false], kind)
    }
  })

  test('every notice says when it happened, in words that hold later (D2, T10)', async () => {
    at('2027-01-05T10:00:00Z')
    down()
    for(const mail of every(NOBODY).filter(({kind}) => NOTICES.includes(kind) || kind === 'account-exists' || kind === 'email-taken')) {
      await send(mail)
    }
    // not worth checking who they are for here
    await db.delete(failedEmailsTable).where(eq(failedEmailsTable.kind, 'app-changed'))
    await db.delete(failedEmailsTable).where(eq(failedEmailsTable.kind, 'account-exists'))
    mock.timers.setTime(Date.parse('2027-01-05T10:20:00Z'))
    resend.mode = 'ok'
    await retryEmails(logger)
    assert.equal(resend.delivered.length, 9)
    for(const {subject, text, html} of resend.requests) {
      assert.match(text, /Tue, 05 Jan 2027 10:00:00 GMT/, subject)
      assert.doesNotMatch(text + html, /10:20:00|\bjust\b|for the next|email is now|last account email/, subject)
    }
    assert.ok(resend.requests.some(({text}) => /codes were refused for 15 minutes from then/.test(text)))
    assert.ok(resend.requests.some(({text}) => /If the email has already changed[^\n]*contact us/.test(text)))
  })

  test('the admins can\'t be read: the lost notice is logged', async () => {
    const admin = await createAdmin()
    const browser = await signIn(baseUrl, admin)
    await browser.post('/admin/reauth', {password: admin.password, code: await freshCode(admin)})
    const select = db.select.bind(db)
    // only the query for the admins to tell: id, email and first name, nothing else
    const broken = mock.method(db, 'select', ((fields: Record<string, unknown>) => {
      if(fields && Object.keys(fields).join() === 'id,email,firstName') {
        throw new Error('no database')
      }
      return select(fields as never)
    }) as never)
    try {
      const answer = await browser.post('/admin/apps', {clientId: crypto.randomUUID(), name: 'Shop', type: 'confidential', redirectUris: ['https://shop.example/callback'], postLogoutRedirectUris: [], scopes: ['openid']})
      assert.equal(answer.status, 201, JSON.stringify(answer.body))
    } finally {
      broken.mock.restore()
    }
    assert.deepEqual([times('mail failed'), times('security notice not delivered')], [1, 1])
  })
})

describe('nothing public says that an email failed (B7, T11)', () => {
  // raw requests: the test client waits for background work, which would hide an answer that waits for it. one that does
  // takes 20 seconds, so 10 is too long
  const changing = ['date', 'x-request-id', 'set-cookie']
  const ask = async (path: string, body: unknown, cookie = '') => {
    const response = await fetch(`${baseUrl}${path}`, {method: 'POST', headers: {'content-type': 'application/json', cookie, 'x-forwarded-for': `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`}, body: JSON.stringify(body), signal: AbortSignal.timeout(10 * SECOND)})
    const headers = [...response.headers].map(([name, value]) => changing.includes(name) || name.startsWith('ratelimit') ? [name] : [name, value])
    return {status: response.status, body: await response.text(), headers}
  }
  let round = 0
  const everyAnswer = async (beforeAsking = async () => {}) => {
    await resetDatabase()
    round += 1
    const verified = `verified${round}@ckauth.test`
    const unverified = `unverified${round}@ckauth.test`
    const user = await createUser({email: verified})
    await createUser({email: unverified, verified: false})
    await createUser({email: 'taken@ckauth.test'})
    const {mode} = resend
    resend.mode = 'ok'
    const browser = await signIn(baseUrl, user)
    resend.mode = mode
    const cookie = ['access_token', 'refresh_token'].map((name) => `${name}=${browser.cookie(name)}`).join('; ')
    await beforeAsking()
    const signUp = (email: string) => ask('/auth/sign-up', {firstName, email, password: 'secret123'})
    return [
      await signUp('new@ckauth.test'), await signUp(unverified), await signUp(verified),
      await ask('/auth/forgot-password', {email: verified}), await ask('/auth/resend-verification', {email: unverified}),
      await ask('/auth/change-email', {newEmail: 'other@ckauth.test', password: user.password}, cookie),
      await ask('/auth/change-email', {newEmail: 'taken@ckauth.test', password: user.password}, cookie),
    ]
  }

  test('the same answers whether the email works, fails, or hangs', async () => {
    const working = await everyAnswer()
    assert.deepEqual(working.map(({status}) => status), [201, 201, 201, 200, 200, 200, 200])
    down()
    assert.deepEqual(await everyAnswer(), working)
    await settled()
    // the row for someone else's address doesn't say who asked
    assert.equal((await rows()).find(({kind}) => kind === 'email-taken')?.userId, null)
    resend.mode = 'hang'
    assert.deepEqual(await everyAnswer(), working)
    assert.ok(resend.waiting.length > 0, 'they answered while the emails were still being sent')
    resend.release(500)
  })

  test('the same answers while the failed emails can\'t be saved for now', async () => {
    const working = await everyAnswer()
    down()
    await everyAnswer()
    await settled()
    const saved = (await rows()).map(({kind}) => kind).sort()
    const holder = await db.$client.connect()
    try {
      assert.deepEqual(await everyAnswer(async () => {
        await holder.query('begin; lock table failed_emails in access exclusive mode')
      }), working)
    } finally {
      await holder.query('rollback')
      holder.release()
    }
    await settled()
    assert.deepEqual((await rows()).map(({kind}) => kind).sort(), saved)
  })
})

describe('the table', () => {
  const values = {kind: 'welcome', toEmail: ADDRESS, details: {}, status: 'failed' as const, reason: 'refused' as const, idempotencyKey: NOBODY, occurredAt: new Date(), firstTryAt: new Date()}

  test('failed rows go after 7 days, any row after 7 and a half (T16)', async () => {
    const ago = (ms: number) => new Date(Date.now() - ms)
    await db.insert(failedEmailsTable).values([
      {...values, kind: 'failed-old', createdAt: ago(7 * DAY + MINUTE)},
      {...values, kind: 'failed-young', createdAt: ago(7 * DAY - MINUTE)},
      {...values, kind: 'retrying-old', status: 'retrying', nextTryAt: new Date(), createdAt: ago(7.5 * DAY + MINUTE)},
      {...values, kind: 'retrying-young', status: 'retrying', nextTryAt: new Date(), createdAt: ago(7.5 * DAY - MINUTE)},
    ])
    assert.equal(await pruneFailedEmails(), 2)
    assert.deepEqual((await rows()).map(({kind}) => kind).sort(), ['failed-young', 'retrying-young'])
  })

  test('the api\'s own database role can do all of it (T19)', async () => {
    // as migrate does on every deploy
    await db.execute(sql`select ensure_api_role()`)
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local role ckauth_api`)
      await tx.insert(failedEmailsTable).values(values)
      await tx.select().from(failedEmailsTable).for('update', {skipLocked: true})
      await tx.update(failedEmailsTable).set({attempts: 2})
      await tx.delete(failedEmailsTable)
    })
  })

  test('the database refuses a row that makes no sense (T19)', async () => {
    const refused = (change: Record<string, unknown>, constraint: string) => assert.rejects(db.insert(failedEmailsTable).values({...values, ...change} as typeof values),
      (error: Error) => (error.cause as {constraint?: string}).constraint === constraint, constraint)
    await refused({status: 'sent'}, 'failed_emails_status')
    await refused({reason: 'Resend said no'}, 'failed_emails_reason')
    await refused({status: 'retrying'}, 'failed_emails_next_try')
    await refused({nextTryAt: new Date()}, 'failed_emails_next_try')
  })
})
