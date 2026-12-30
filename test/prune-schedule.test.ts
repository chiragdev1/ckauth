import assert from 'node:assert/strict'
import http from 'node:http'
import { after, mock, test } from 'node:test'

// src/index.ts itself, with its server not listening and its timers driven by the test: when each prune runs, and what it
// says at start. started as production is, with no REDIS_URL (test/env.ts sets it empty)
process.env.NODE_ENV = 'production'

const { captureLogs } = await import('./helpers.js')
const { logger } = await import('../src/utils/logger.js')
const { db } = await import('../src/db/index.js')
const { failedEmailsTable, pendingPhotoDeletionsTable } = await import('../src/db/schema.js')

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE

const DAILY = 'old audit events pruned'
const HOURLY = ['expired oauth requests pruned', 'expired oauth grants pruned', 'expired sessions pruned', 'expired email changes cleared', 'old unsent emails pruned']

mock.method(http, 'createServer', () => ({listen: (_port: number, listening: () => void) => listening()}))
mock.timers.enable({apis: ['setTimeout', 'setInterval']})
const log = captureLogs(logger)

after(async () => {
  mock.timers.reset()
  log.restore()
  await db.$client.end()
})

const messages = () => log.entries().map(({msg}) => msg as string)
const runs = (message: string) => messages().filter((msg) => msg === message).length

// real time, since setTimeout is the test's: for the queries a prune makes to answer
async function wait(until: () => boolean, ms: number) {
  for(const deadline = Date.now() + ms; Date.now() < deadline && !until();) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

// what has run, after giving anything that shouldn't have the time to
async function counts(expected: {daily: number, hourly: number}) {
  const enough = () => runs(DAILY) >= expected.daily && HOURLY.every((message) => runs(message) >= expected.hourly)
  await wait(enough, expected.daily || expected.hourly ? 5000 : 0)
  await wait(() => false, 200)
  assert.deepEqual([runs(DAILY), ...HOURLY.map(runs)], [expected.daily, ...HOURLY.map(() => expected.hourly)], messages().join(', '))
}

test('every prune runs a minute after start, not at once, then on its own interval', async () => {
  await import('../src/index.js')
  await counts({daily: 0, hourly: 0})
  mock.timers.tick(MINUTE - 1)
  await counts({daily: 0, hourly: 0})
  mock.timers.tick(1)
  await counts({daily: 1, hourly: 1})
  mock.timers.tick(HOUR - 1)
  await counts({daily: 1, hourly: 1})
  mock.timers.tick(1)
  await counts({daily: 1, hourly: 2})
  // an hour at a time, so each run's queries finish before the next one's timers
  for(let hour = 3; hour <= 24; hour++) {
    mock.timers.tick(HOUR)
    await counts({daily: 1, hourly: hour})
  }
  mock.timers.tick(HOUR - 1)
  await counts({daily: 1, hourly: 24})
  mock.timers.tick(1)
  await counts({daily: 2, hourly: 25})
  assert.deepEqual(messages().filter((msg) => /failed/.test(msg)), [])
})

test('at start, production without REDIS_URL says its rate limits are counted in memory, once', () => {
  assert.equal(runs('rate limits counted in memory'), 1)
})

test('photos waiting to be deleted are tried every 5 minutes', async () => {
  const tried = () => runs('photo deletion delayed')
  // imagekit has no key here (test/env.ts), so a try is a warning. each file is new: one that failed waits an hour
  const waitingPhoto = (fileId: string) => db.insert(pendingPhotoDeletionsTable).values({fileId, nextTryAt: new Date(Date.now() - 1000)})
  await db.delete(pendingPhotoDeletionsTable)
  try {
    await waitingPhoto('one')
    mock.timers.tick(5 * MINUTE)
    await wait(() => tried() === 1, 5000)
    assert.equal(tried(), 1)
    // the run looks once more before it ends, and would take the next one too early
    await wait(() => false, 200)
    await waitingPhoto('two')
    mock.timers.tick(5 * MINUTE - 1)
    await wait(() => tried() === 2, 200)
    assert.equal(tried(), 1)
    mock.timers.tick(1)
    await wait(() => tried() === 2, 5000)
    assert.equal(tried(), 2)
  } finally {
    await db.delete(pendingPhotoDeletionsTable)
  }
})

test('emails waiting to be tried again are tried every minute', async () => {
  const given = () => runs('security notice not delivered')
  // too old to be sent, so a try only gives it up, which says that the worker ran
  const waitingEmail = () => db.insert(failedEmailsTable).values({
    kind: 'account-deleted', toEmail: 'gone@ckauth.test', details: {}, status: 'retrying', reason: 'unreachable', idempotencyKey: crypto.randomUUID(),
    occurredAt: new Date(0), firstTryAt: new Date(0), nextTryAt: new Date(Date.now() - 1000),
  })
  await db.delete(failedEmailsTable)
  try {
    await waitingEmail()
    mock.timers.tick(MINUTE)
    await wait(() => given() === 1, 5000)
    assert.equal(given(), 1)
    // the run looks once more before it ends, and would take the next one too early
    await wait(() => false, 200)
    await waitingEmail()
    mock.timers.tick(MINUTE - 1)
    await wait(() => given() === 2, 200)
    assert.equal(given(), 1)
    mock.timers.tick(1)
    await wait(() => given() === 2, 5000)
    assert.equal(given(), 2)
  } finally {
    await db.delete(failedEmailsTable)
  }
})
