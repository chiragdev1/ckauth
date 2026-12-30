import assert from 'node:assert/strict'
import { describe, mock, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import pg from 'pg'

import { createDatabase, db } from '../src/db/index.js'
import { logger } from '../src/utils/logger.js'
import { Client, startApp } from './helpers.js'

// the api's connection pool. a connection is an event emitter, and node throws an 'error' event nobody listens to. the
// pool listens only while a connection is idle, so without a listener of our own a connection postgres drops (a restart,
// a network blip) crashes the whole api, idle or in the middle of a transaction

const baseUrl = await startApp()

// postgres ends one connection from outside, as a restart or an admin would
async function terminate(pid: number) {
  const admin = new pg.Client({connectionString: process.env.DATABASE_URL})
  await admin.connect()
  await admin.query('select pg_terminate_backend($1)', [pid])
  await admin.end()
}

async function untilCalled(fn: {mock: {callCount(): number}}) {
  for(let tries = 0; tries < 100 && fn.mock.callCount() === 0; tries++) {
    await sleep(20)
  }
}

describe('the database pool', () => {
  test('an idle connection that postgres drops is logged once, and the api carries on', async () => {
    const logged = mock.method(logger, 'error')

    // one connection, back in the pool and idle
    const connection = await db.$client.connect()
    const {rows} = await connection.query<{pid: number}>('select pg_backend_pid() as pid')
    connection.release()

    await terminate(rows[0]!.pid)
    await untilCalled(logged)
    // both the pool and the connection report it; one line is enough
    await sleep(50)
    logged.mock.restore()

    assert.equal(logged.mock.callCount(), 1)
    assert.equal(logged.mock.calls[0]!.arguments[1], 'database connection failed')
    // the pool drops the dead connection and opens a new one for the next query
    const result = await new Client(baseUrl).get('/health')
    assert.equal(result.status, 200)
  })

  // db.transaction() checks a connection out of the pool, and the pool stops listening to a connection it has handed out
  test('a connection dropped in the middle of a transaction fails that transaction, not the api', async () => {
    const logged = mock.method(logger, 'error')

    let reportPid: (pid: number) => void = () => {}
    const pid = new Promise<number>((resolve) => { reportPid = resolve })
    let carryOn: () => void = () => {}
    const dropped = new Promise<void>((resolve) => { carryOn = resolve })

    const transaction = db.transaction(async (tx) => {
      const result = await tx.execute<{pid: number}>(sql`select pg_backend_pid() as pid`)
      reportPid(result.rows[0]!.pid)
      // between two queries, as while bcrypt runs inside a transaction
      await dropped
      await tx.execute(sql`select 1`)
    })

    await terminate(await pid)
    await untilCalled(logged)
    carryOn()
    await assert.rejects(transaction)
    logged.mock.restore()

    assert.equal(logged.mock.callCount(), 1)
    assert.equal(logged.mock.calls[0]!.arguments[1], 'database connection failed')
    // the dead connection isn't handed out again: the pool takes the most recently released one first
    await db.execute(sql`select 1`)
    await db.execute(sql`select 1`)
  })

  // a statement stuck behind a lock, or just running away, would otherwise hold its connection for good
  test('the api\'s statements are stopped after 30 seconds, on connections in utc', async () => {
    const setting = async (name: string) => (await db.execute<{value: string}>(sql`select current_setting(${name}) as value`)).rows[0]!.value
    assert.equal(await setting('statement_timeout'), '30s')
    assert.equal(await setting('lock_timeout'), '0')
    assert.equal(await setting('TimeZone'), 'UTC')
  })

  // the same pool with a short limit, so the test doesn't take 30 seconds
  test('a statement over the limit fails, and the pool carries on', async () => {
    const short = createDatabase({max: 1, statement_timeout: 200})
    await assert.rejects(short.execute(sql`select pg_sleep(5)`), (error: {cause?: {code?: string}}) => error.cause?.code === '57014')
    assert.equal((await short.execute(sql`select 1 as one`)).rows.length, 1)
    await short.$client.end()
  })

  // a database that stops answering (paused, or packets dropped) would otherwise make each request wait for a connection
  // for as long as the operating system's own connect timeout, minutes, instead of failing
  test('gives up on getting a connection after 10 seconds', () => {
    assert.equal(db.$client.options.connectionTimeoutMillis, 10_000)
  })
})
