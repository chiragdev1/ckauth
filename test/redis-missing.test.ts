import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'

// no REDIS_URL (test/env.ts sets it empty): each process counts rate limits on its own, which production should hear about
const { captureLogs, Client, createUser, resetDatabase, startApp } = await import('./helpers.js')
const { logger } = await import('../src/utils/logger.js')
const { watchRedis } = await import('../src/app/middlewares/rate-limit.js')

const baseUrl = await startApp()
beforeEach(resetDatabase)

function watched(environment: string) {
  const before = process.env.NODE_ENV
  process.env.NODE_ENV = environment
  const log = captureLogs(logger)
  watchRedis()
  log.restore()
  process.env.NODE_ENV = before
  return log.entries().map(({level, msg}) => `${level} ${msg}`)
}

test('production without REDIS_URL logs one error, and the api still serves', async () => {
  assert.deepEqual(watched('production'), ['error rate limits counted in memory'])

  const user = await createUser()
  assert.equal((await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: user.password})).status, 200)
})

test('outside production it says nothing', () => {
  for(const environment of ['development', 'test', '']) {
    assert.deepEqual(watched(environment), [])
  }
})
