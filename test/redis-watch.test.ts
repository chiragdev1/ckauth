import assert from 'node:assert/strict'
import { after, mock, test } from 'node:test'

import { startRedisProxy } from './redis.js'

// a redis that is connected and frozen raises no error, so it is asked every 30 s. the app's connection goes through a
// proxy that can stop passing things on, or go away. timers are driven by the test; waiting for the sockets is real time
const realSetTimeout = setTimeout
const pause = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms))

const proxy = await startRedisProxy()
process.env.REDIS_URL = proxy.url
const { captureLogs } = await import('./helpers.js')
const { logger } = await import('../src/utils/logger.js')
const { closeRateLimitStore, watchRedis } = await import('../src/app/middlewares/rate-limit.js')

const unhandled: unknown[] = []
process.on('unhandledRejection', (reason) => unhandled.push(reason))
const log = captureLogs(logger)
// connected before the timers are taken over
await pause(300)

mock.timers.enable({apis: ['setTimeout', 'setInterval']})
const environment = process.env.NODE_ENV
process.env.NODE_ENV = 'production'
watchRedis()
process.env.NODE_ENV = environment

after(async () => {
  mock.timers.reset()
  log.restore()
  closeRateLimitStore()
})

const lines = () => log.entries().filter(({msg}) => msg === 'redis not answering')

async function tick(ms: number) {
  mock.timers.tick(ms)
  await pause(50)
}

const EVERY = 30_000
const ANSWER = 5_000

test('with REDIS_URL, production says nothing about counting in memory', () => {
  assert.equal(log.entries().filter(({msg}) => msg === 'rate limits counted in memory').length, 0)
})

test('a redis that answers: one ping every 30 s, and no line', async () => {
  await tick(EVERY - 1)
  assert.equal(proxy.pings(), 0)
  await tick(1)
  assert.equal(proxy.pings(), 1)
  await tick(ANSWER)
  assert.equal(lines().length, 0)
})

test('frozen: a line 5 s after each check, or at once while one ping is still out, and only one ping', async () => {
  proxy.freeze()
  await tick(EVERY - ANSWER)
  assert.equal(proxy.pings(), 2)
  await tick(ANSWER - 1)
  assert.equal(lines().length, 0)
  await tick(1)
  assert.equal(lines().length, 1)
  assert.equal(lines()[0].level, 'error')
  await tick(EVERY - ANSWER)
  assert.equal(lines().length, 2)
  await tick(EVERY)
  assert.equal(lines().length, 3)
  assert.equal(proxy.pings(), 2, 'another ping was queued behind the unanswered one')
})

test('thawed: the lines stop', async () => {
  proxy.thaw()
  await pause(50)
  await tick(EVERY)
  assert.equal(proxy.pings(), 3)
  await tick(ANSWER)
  await tick(EVERY - ANSWER)
  await tick(ANSWER)
  assert.equal(lines().length, 3)
})

test('stopped: one line for each check', async () => {
  // the last test ended 5 s after a check
  await proxy.stop()
  await pause(50)
  const before = lines().length
  await tick(EVERY - ANSWER)
  assert.equal(lines().length, before + 1)
  await tick(ANSWER)
  assert.equal(lines().length, before + 1)
  await tick(EVERY - ANSWER)
  assert.equal(lines().length, before + 2)
})

// the client reconnects by itself, on timers the test drives: tick until a check goes by with no line
async function answering() {
  for(let tries = 0; tries < 10; tries++) {
    const before = lines().length
    const pings = proxy.pings()
    await tick(EVERY)
    await tick(ANSWER)
    if(lines().length === before && proxy.pings() > pings) {
      return
    }
  }
  assert.fail('redis is back, and checks still say it is not answering')
}

test('the connection drops with a ping unanswered: one line, and the process lives', async () => {
  await proxy.start()
  await answering()
  proxy.freeze()
  const pings = proxy.pings()
  const before = lines().length
  // answering() left 5 s of this interval used
  await tick(EVERY - ANSWER)
  assert.equal(proxy.pings(), pings + 1)
  await proxy.stop()
  await pause(50)
  assert.equal(lines().length, before + 1)
  // that check has had its line
  await tick(ANSWER)
  assert.equal(lines().length, before + 1)
  proxy.thaw()
  assert.deepEqual(unhandled, [])
})

test('the connection drops after a ping is already late: still one line for that check', async () => {
  await proxy.start()
  await answering()
  proxy.freeze()
  const before = lines().length
  await tick(EVERY - ANSWER)
  await tick(ANSWER)
  assert.equal(lines().length, before + 1)
  await proxy.stop()
  await pause(50)
  assert.equal(lines().length, before + 1)
  proxy.thaw()
  assert.deepEqual(unhandled, [])
})
