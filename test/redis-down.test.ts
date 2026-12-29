import assert from 'node:assert/strict'
import { after, mock, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { RedisStore } from 'rate-limit-redis'

// a redis nobody listens on, set before the app is imported (rate-limit.ts reads REDIS_URL at import);
// this file runs in its own process, so no other test sees it
process.env.REDIS_URL = 'redis://127.0.0.1:1'

const { captureLogs, Client, createUser, resetDatabase, startApp } = await import('./helpers.js')
const { logger } = await import('../src/utils/logger.js')
const { closeRateLimitStore } = await import('../src/app/middlewares/rate-limit.js')

const baseUrl = await startApp()
after(closeRateLimitStore)

test('with redis unreachable, rate-limited requests still go through, without waiting for it', async () => {
  await resetDatabase()
  const user = await createUser()

  const started = Date.now()
  const response = await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: user.password})
  const elapsed = Date.now() - started

  // fails open (docs: known gaps) and fast: a queued redis command used to hold every limited request for ~5 s
  assert.equal(response.status, 200)
  assert.ok(elapsed < 1000, `sign-in took ${elapsed} ms with redis down`)
})

test('redis dropping before a count is given back is logged, not thrown', async () => {
  await resetDatabase()
  const user = await createUser()
  // counting works, and giving back, the real one, finds redis gone
  mock.method(RedisStore.prototype, 'increment', async () => ({totalHits: 1, resetTime: new Date(Date.now() + 60_000)}))
  const log = captureLogs(logger)
  const notGivenBack = () => log.entries().filter(({msg}) => msg === 'rate limit count not given back')

  // a right password, so its count is given back once the answer has gone
  const response = await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: user.password})
  for(const deadline = Date.now() + 2000; Date.now() < deadline && !notGivenBack().length;) {
    await sleep(10)
  }
  log.restore()
  mock.restoreAll()

  assert.equal(response.status, 200)
  assert.ok(notGivenBack().some(({limiter}) => limiter === 'signin-email-from'), 'the failure was not logged')
})
