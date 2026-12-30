import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

// as production runs it: the url with no options of its own, so what migrate's pool asks for is what the connection gets
function runPlain(cwd = root, password = randomBytes(32).toString('hex')) {
  assert.ok(!new URL(process.env.DATABASE_URL!).searchParams.has('options'))
  const started = Date.now()
  const {status, stdout, stderr} = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), join(root, 'src/db/migrate.ts')], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: {...process.env, API_DB_PASSWORD: password}
  })
  return {status, output: stdout + stderr, ms: Date.now() - started}
}

// a default of this test database's own, which new connections start with
async function databaseDefault(change: string) {
  const name = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1))
  await db.execute(sql.raw(`alter database "${name}" ${change}`))
}

test('its connection has no statement limit, waits 5 s for a lock, and is in utc', async () => {
  // the login step's format() answers again, with a code that says what the connection was set to
  await db.execute(sql.raw(`create or replace function ${SCHEMA}.format(text, text) returns text language plpgsql as $body$ begin
    if current_setting('statement_timeout') = '0' and current_setting('lock_timeout') = '5s' and current_setting('TimeZone') = 'UTC' then
      raise exception using errcode = 'OK001';
    end if;
    raise exception using errcode = 'NO001';
  end $body$`))
  try {
    await databaseDefault(`set search_path to ${SCHEMA}, public, pg_catalog`)
    await databaseDefault(`set timezone to 'Asia/Kolkata'`)
    assert.match(runPlain().output, /could not set ckauth_api's login \(OK001\)/)
  } finally {
    await databaseDefault('reset search_path')
    await databaseDefault('reset timezone')
  }
})

test('a lock that is not free within 5 s stops the run, which says why and that it is safe to run again', async () => {
  await db.transaction(async (tx) => {
    // what a running api holding a table a migration changes would do
    await tx.execute(sql`lock table drizzle.__drizzle_migrations in access exclusive mode`)
    const {status, output, ms} = runPlain()

    assert.equal(status, 1, output)
    assert.match(output, /Migration failed, .*Failed query: [\s\S]*\(55P03\)\nA lock wasn't free within 5 s\. It is safe to run again\./)
    assert.ok(!output.includes('params:'))
    assert.ok(ms >= 5000 && ms < 30_000, `it took ${ms} ms`)
  })
})

test('a migration that fails on a row\'s value says the code and never the value', async () => {
  // postgres's own message quotes it: invalid input syntax for type integer: "…"
  const value = `row-value-${randomBytes(8).toString('hex')}`
  await db.execute(sql.raw(`create table ${SCHEMA}.rows (v text)`))
  await db.execute(sql`insert into migrate_test.rows values (${value})`)
  // a folder with one migration of its own, newer than every real one; it fails, so nothing of it is kept
  const folder = mkdtempSync(join(tmpdir(), 'ckauth-migrate-'))
  try {
    mkdirSync(join(folder, 'drizzle/29990101000000_fails'), {recursive: true})
    writeFileSync(join(folder, 'drizzle/29990101000000_fails/migration.sql'), `select v::int from ${SCHEMA}.rows;\n`)

    const {status, output} = runPlain(folder)

    assert.equal(status, 1)
    assert.match(output, /Migration failed, .*Failed query: select v::int from migrate_test\.rows[\s\S]*\(22P02\)/)
    // not assert.doesNotMatch: its message would print the output
    assert.ok(!output.includes(value), 'the row\'s value is printed')
  } finally {
    rmSync(folder, {recursive: true, force: true})
  }
})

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
