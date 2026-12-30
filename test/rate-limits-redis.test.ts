import assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { countInRedis } from './redis.js'

// every test of rate-limits.test.ts again, with the counts in redis as in production instead of this process's memory
const redis = await countInRedis()
const { closeRateLimitStore } = await import('../src/app/middlewares/rate-limit.js')
after(closeRateLimitStore)

await import('./rate-limits.test.js')

test('the counts really were in redis', async () => {
  assert.notEqual((await redis.keys()).length, 0)
})
