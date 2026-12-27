import 'dotenv/config'
import pg from 'pg'

// how many databases there are, one for each file --test-concurrency (package.json) runs at once
export const TEST_DATABASES = 4

// tests get their own databases on the development server, ckauth_test_1 to _4, so they can empty tables freely: files run
// at the same time, and each empties the tables it uses. a fixed name rather than "<dev name>_test": another branch's suite
// already owns that one, with a different schema. TEST_DATABASE_URL overrides the server and the first part, e.g. in CI
export function testDatabaseUrl(slot: number) {
  const base = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  if(!base) {
    throw new Error('Set DATABASE_URL (or TEST_DATABASE_URL) in .env so the tests know which Postgres server to use')
  }
  // same server and credentials as development, different database
  const url = new URL(base)
  url.pathname = `${process.env.TEST_DATABASE_URL ? url.pathname : '/ckauth_test'}_${slot}`
  return url.toString()
}

// a database no other test process is using, held until this process ends. the claim is a postgres advisory lock, which goes
// with its connection, so a crash can't leave one taken, and a second run waits instead of emptying tables in use. not
// NODE_TEST_WORKER_ID: node hands those numbers out in turn, so two running files can have the same one
export async function claimTestDatabase() {
  const server = new URL(testDatabaseUrl(1))
  // locks belong to one database, so every process takes them in the one that always exists
  server.pathname = '/postgres'
  const client = new pg.Client({connectionString: server.toString()})
  try {
    await client.connect()
  } catch (error) {
    throw new Error(`The tests need Postgres, and it isn't reachable (${error instanceof Error ? error.message : error}). Start it with: pnpm db:up`)
  }
  // a dropped connection drops the claim: stop, rather than go on in a database someone else may take
  client.on('error', (error) => { throw new Error('Lost the claim on the test database', {cause: error}) })

  const deadline = Date.now() + 5 * 60 * 1000
  while(Date.now() < deadline) {
    for(let slot = 1; slot <= TEST_DATABASES; slot++) {
      const url = testDatabaseUrl(slot)
      const {rows} = await client.query('select pg_try_advisory_lock(hashtextextended($1, 0)) as claimed', [new URL(url).pathname])
      if(rows[0].claimed) {
        // the open connection alone must not keep a finished test process alive. pg has unref, its types don't list it
        ;(client as pg.Client & {unref: () => void}).unref()
        return url
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('Every test database stayed in use for 5 minutes: is another test run stuck?')
}
