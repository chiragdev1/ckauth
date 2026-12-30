import assert from 'node:assert/strict'
import { after, mock, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import bcrypt from 'bcrypt'

import { countInRedis, startRedisProxy } from './redis.js'

// the rate limits and a redis that comes and goes. the app is imported while redis is down, and never restarted: the tests
// run in order, each from the state the last one left
const proxy = await startRedisProxy()
await proxy.stop()
const redis = await countInRedis(proxy.url)
const printed = [mock.method(console, 'error', () => {}), mock.method(console, 'warn', () => {})]

const { captureLogs, Client, createUser, resetDatabase, startApp } = await import('./helpers.js')
const { logger } = await import('../src/utils/logger.js')
const { closeRateLimitStore } = await import('../src/app/middlewares/rate-limit.js')

const baseUrl = await startApp()
after(closeRateLimitStore)

// 60 a minute for each address, and without a cookie it only answers 401
const LIMIT = 60
const visitor = new Client(baseUrl)
const ask = async (client = visitor) => {
  const response = await client.post('/auth/refresh')
  const left = response.headers.get('ratelimit')?.match(/r=(\d+)/)?.[1]
  return {status: response.status, left: left === undefined ? null : Number(left)}
}

// asks until a request is counted, each time from a new address so the visitor's count stays its own
async function countsAgain() {
  for(const deadline = Date.now() + 10_000; Date.now() < deadline;) {
    if((await ask(new Client(baseUrl))).left !== null) {
      return
    }
    await sleep(50)
  }
  assert.fail('redis is back, and requests are still not counted')
}

async function assertOpen() {
  await resetDatabase()
  const user = await createUser()
  const log = captureLogs(logger)
  const started = Date.now()
  const response = await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: user.password})
  const elapsed = Date.now() - started
  log.restore()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('ratelimit'), null, 'this request was counted, so redis was not away')
  assert.ok(elapsed < 1000, `sign-in took ${elapsed} ms`)
  const names = log.entries().filter(({msg}) => msg === 'rate limit not counted').map(({limiter}) => limiter)
  assert.ok(names.includes('signin-ip') && names.includes('signin-email'), `logged only for: ${names}`)
}

test('redis down when the api starts: requests go through at once, and each limit says so in the log', async () => {
  await assertOpen()
})

test('redis up later: requests are counted, in redis, and refused past the limit, without a restart', async () => {
  await proxy.start()
  await countsAgain()
  for(let left = LIMIT - 1; left >= 0; left--) {
    assert.deepEqual(await ask(), {status: 401, left})
  }
  assert.equal((await ask()).status, 429)
  assert.ok((await redis.keys()).some((key) => key.includes(`rl:refresh-ip:ip:${visitor.ip}`)), 'the count is not in redis')
})

test('redis loses its scripts: the next request is still counted, once', async () => {
  const client = new Client(baseUrl)
  assert.equal((await ask(client)).left, LIMIT - 1)
  proxy.forgetScripts()
  assert.equal((await ask(client)).left, LIMIT - 2)
  assert.equal((await ask(client)).left, LIMIT - 3)
})

test('the connection drops while a script is on its way: requests are counted once it is back', async () => {
  proxy.forgetScripts()
  proxy.dropNextLoad()
  assert.deepEqual(await ask(new Client(baseUrl)), {status: 401, left: null})
  await countsAgain()
})

test('redis restarts: requests go through while it is away, and are counted after', async () => {
  await proxy.stop()
  proxy.forgetScripts()
  await assertOpen()
  await proxy.start()
  await countsAgain()
})

test('a count given back after its key is gone leaves no key behind', async () => {
  await resetDatabase()
  const user = await createUser()
  // the key goes while the password is being checked: after the count, before a right password gives it back
  let gone = 0
  const compare = bcrypt.compare.bind(bcrypt) as (password: string, hash: string) => Promise<boolean>
  const checking = mock.method(bcrypt, 'compare', async (password: string, hash: string) => {
    gone += await redis.forget('rl:signin-email-from:')
    return compare(password, hash)
  })
  const response = await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: user.password})
  checking.mock.restore()
  assert.equal(response.status, 200)
  assert.equal(gone, 1, 'there was no key to lose')
  await sleep(200)
  assert.deepEqual((await redis.keys()).filter((key) => key.includes('rl:signin-email-from:')), [])
})

test('the library printed nothing past the logger', () => {
  const lines = printed.flatMap(({mock: {calls}}) => calls.map((call) => call.arguments.join(' ')))
  assert.deepEqual(lines.filter((line) => line.includes('express-rate-limit')), [])
})
