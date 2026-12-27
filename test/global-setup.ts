import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
// .ts, not .js: node loads this file itself (before tsx is in play) and only strips the types, without remapping extensions
import { TEST_DATABASES, testDatabaseUrl } from './database-url.ts'

// runs once before every test file (node --test-global-setup): creates the test databases if needed and applies
// the same migrations production gets, so the tests always run against the current schema
export async function globalSetup() {
  // one after another: the migrations also touch the ckauth_api role, which every database on the server shares
  for(let slot = 1; slot <= TEST_DATABASES; slot++) {
    await prepareDatabase(testDatabaseUrl(slot))
  }
}

// also used by e2e/start-api.ts for its own database, so the two suites can run at the same time
export async function prepareDatabase(databaseUrl: string) {
  const url = new URL(databaseUrl)
  const name = decodeURIComponent(url.pathname.slice(1))

  // CREATE DATABASE has to run from another database; every Postgres server has one called postgres
  const serverUrl = new URL(url)
  serverUrl.pathname = '/postgres'
  const server = new pg.Client({connectionString: serverUrl.toString()})

  try {
    await server.connect()
  } catch (error) {
    throw new Error(`The tests need Postgres, and it isn't reachable (${error instanceof Error ? error.message : error}). Start it with: pnpm db:up`)
  }

  try {
    // two runs starting together must not create or migrate at once, and a run with a new migration must not change a
    // database under another run's file: the second is the lock that file holds (claimTestDatabase). both go with the connection
    // as long as claimTestDatabase waits, so a stuck run is an error here and not a silent hang
    await server.query(`set lock_timeout = '5min'`)
    await server.query(`select pg_advisory_lock(hashtextextended('ckauth test setup', 0))`)
    await server.query('select pg_advisory_lock(hashtextextended($1, 0))', [url.pathname])
    await createAndMigrate(server, name, url.toString())
  } finally {
    await server.end()
  }
}

async function createAndMigrate(server: pg.Client, name: string, databaseUrl: string) {
  try {
    await server.query(`create database "${name.replaceAll('"', '""')}"`)
  } catch (error) {
    // 42P04: it already exists, from an earlier run
    if((error as {code?: string}).code !== '42P04') {
      throw error
    }
  }

  const db = drizzle(databaseUrl)
  try {
    await migrate(db, {migrationsFolder: 'drizzle'})
  } finally {
    await db.$client.end()
  }
}
