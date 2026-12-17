import assert from 'node:assert/strict'
import { describe, mock, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { createHealthCheck } from '../src/app/health/check.js'
import { db } from '../src/db/index.js'
import { Client, startApp } from './helpers.js'

// what the outside uptime monitor calls: "can this server do its job?", not just "is node running?"

const baseUrl = await startApp()

describe('GET /health', () => {
  // the endpoint reuses an answer for 5 s, so each test starts later than the last one's answer
  let now = Date.now()
  const later = () => {
    now += 60_000
    return mock.method(Date, 'now', () => now)
  }

  test('is 200 while the database answers, and is never cached', async () => {
    const clock = later()
    const result = await new Client(baseUrl).get('/health')
    clock.mock.restore()
    assert.equal(result.status, 200)
    assert.deepEqual(result.body, {success: true, message: 'Healthy', data: null})
    assert.equal(result.headers.get('cache-control'), 'no-store')
  })

  test('is 503 when the database fails, without saying why, while GET / stays 200', async () => {
    const clock = later()
    const query = mock.method(db.$client, 'query', async () => { throw new Error('connect ECONNREFUSED db:5432') })
    const client = new Client(baseUrl)
    const result = await client.get('/health')
    const root = await client.get('/')
    query.mock.restore()
    clock.mock.restore()
    assert.equal(result.status, 503)
    assert.deepEqual(result.body, {success: false, message: 'Service unavailable'})
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.equal(root.status, 200)
  })

  test('recovers once the database is back', async () => {
    const clock = later()
    const result = await new Client(baseUrl).get('/health')
    clock.mock.restore()
    assert.equal(result.status, 200)
  })
})

describe('createHealthCheck', () => {
  const ignore = () => {}

  test('a flood of calls runs one query, and its answer is reused', async () => {
    const query = mock.fn(async () => { await sleep(20) })
    const isHealthy = createHealthCheck({query, onError: ignore, timeoutMs: 1000, cacheMs: 1000})
    const answers = await Promise.all(Array.from({length: 50}, () => isHealthy()))
    answers.push(await isHealthy())
    assert.ok(answers.every(Boolean))
    assert.equal(query.mock.callCount(), 1)
  })

  test('asks again once the answer is old', async () => {
    const query = mock.fn(async () => {})
    const isHealthy = createHealthCheck({query, onError: ignore, timeoutMs: 1000, cacheMs: 10})
    await isHealthy()
    await sleep(30)
    await isHealthy()
    assert.equal(query.mock.callCount(), 2)
  })

  test('a database that never answers is a no after the timeout, with one stuck query however many calls', async () => {
    let answer = () => {}
    const query = mock.fn(() => new Promise<void>((resolve) => { answer = resolve }))
    const isHealthy = createHealthCheck({query, onError: ignore, timeoutMs: 20, cacheMs: 1000})
    assert.equal(await isHealthy(), false)
    assert.equal(await isHealthy(), false)
    assert.equal(query.mock.callCount(), 1)
    // the stuck query finishes: healthy again at once, not after another query
    answer()
    assert.equal(await isHealthy(), true)
  })

  test('a query that throws before returning a promise is a no, and the next answer can be yes', async () => {
    let down = true
    const query = () => {
      if(down) {
        throw new Error('pool has ended')
      }
      return Promise.resolve()
    }
    const isHealthy = createHealthCheck({query, onError: ignore, timeoutMs: 1000, cacheMs: 0})
    assert.equal(await isHealthy(), false)
    down = false
    assert.equal(await isHealthy(), true)
  })

  // the error report runs inside the check: if it throws, the shared query must still be cleared, or every later call
  // waits on the same rejected promise and the endpoint fails until a restart
  test('an error report that throws never sticks the answer', async () => {
    let down = true
    const query = async () => {
      if(down) {
        throw new Error('down')
      }
    }
    const onError = () => { throw new Error('the logger failed') }
    const isHealthy = createHealthCheck({query, onError, timeoutMs: 1000, cacheMs: 0})
    assert.equal(await isHealthy(), false)
    down = false
    assert.equal(await isHealthy(), true)
  })

  test('reports each failed query once, not once per caller', async () => {
    const onError = mock.fn()
    const isHealthy = createHealthCheck({query: async () => { throw new Error('down') }, onError, timeoutMs: 1000, cacheMs: 1000})
    assert.deepEqual(await Promise.all([isHealthy(), isHealthy(), isHealthy()]), [false, false, false])
    assert.equal(onError.mock.callCount(), 1)
  })
})
