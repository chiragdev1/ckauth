import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'

// src/db/migrate.ts run as production runs it, as its own process, against this file's test database. the login step must
// never succeed here: ckauth_api belongs to the whole postgres server, the development database included. so its format()
// is answered by one in a throwaway schema, which the connection looks in first. ensure_api_role() has a search_path of
// its own and isn't affected
const SCHEMA = 'migrate_test'
const root = fileURLToPath(new URL('..', import.meta.url))

const removeSchema = () => db.execute(sql.raw(`drop schema if exists ${SCHEMA} cascade`))

before(async () => {
  await removeSchema()
  await db.execute(sql.raw(`create schema ${SCHEMA}`))
})

after(async () => {
  await removeSchema()
  await db.$client.end()
})

function runMigrate(password: string) {
  const url = new URL(process.env.DATABASE_URL!)
  url.searchParams.set('options', `-c search_path=${SCHEMA},public,pg_catalog`)
  const {status, stdout, stderr} = spawnSync(process.execPath, ['--import', 'tsx', 'src/db/migrate.ts'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: {...process.env, DATABASE_URL: url.toString(), API_DB_PASSWORD: password}
  })
  return {status, stdout, output: stdout + stderr}
}

// each body is a way for one of the step's two queries to fail, with the code postgres gives it
const failures = [
  {name: 'its first query', code: 'P0001', body: `begin raise exception 'refused %', $2; end`},
  {name: 'its second query', code: '42704', body: `begin return pg_catalog.format('ALTER ROLE ckauth_no_such_role WITH LOGIN PASSWORD %L', $2); end`}
]

for(const {name, code, body} of failures) {
  test(`when the login step fails at ${name}, the run says which step and the code, nothing else, and exits 1`, async () => {
    await db.execute(sql.raw(`create or replace function ${SCHEMA}.format(text, text) returns text language plpgsql as $body$ ${body} $body$`))
    const password = randomBytes(32).toString('hex')

    const {status, stdout, output} = runMigrate(password)

    assert.equal(status, 1)
    // the steps before it ran, so it's this step that failed
    assert.match(stdout, /Migrations applied/)
    assert.ok(output.includes(`Migration failed, Error: could not set ckauth_api's login (${code})`), 'names the step and the code')
    // not assert.doesNotMatch: its message would print the output
    assert.ok(!output.includes(password), 'the value is not printed')
    assert.ok(!/alter role|select format|failed query|params/i.test(output), 'the sql is not printed')
  })
}

test('a password that is not hex is refused, without printing it', () => {
  const password = `not-hex-${randomBytes(16).toString('hex')}`

  const {status, output} = runMigrate(password)

  assert.equal(status, 1)
  assert.match(output, /API_DB_PASSWORD must be at least 32 hex characters/)
  assert.ok(!output.includes(password), 'the value is not printed')
})
