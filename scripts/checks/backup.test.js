// deploy/backup.sh's tests, run by pnpm check:pr. the real script runs in a temp folder with stand-ins for docker, restic
// and curl that write down how they were called, so no server, bucket or restic is needed. what they can't show is that the
// real restic accepts these commands: the quarterly restore in docs/DEPLOYMENT.md does that
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../../deploy/backup.sh', import.meta.url))
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

let dir
let backups

// FAIL names the commands that must fail, e.g. "docker" or "restic backup"
const stub = name => `#!/usr/bin/env bash
echo "${name} $*" >> "$CALLS"
case ",$FAIL," in *",${name},"*|*",${name} $1,"*) ${name === 'docker' ? 'echo "half a dump";' : ''} exit 1 ;; esac
${name === 'docker' ? 'echo "-- a dump"' : ''}
${name === 'restic' ? 'if [ "$1" = snapshots ]; then cat "$SNAPSHOTS"; fi' : ''}
exit 0
`

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ckauth-backup-'))
  backups = join(dir, 'app/backups')
  mkdirSync(backups, { recursive: true })
  mkdirSync(join(dir, 'bin'))
  for (const name of ['docker', 'restic', 'curl']) {
    writeFileSync(join(dir, 'bin', name), stub(name))
    chmodSync(join(dir, 'bin', name), 0o755)
  }
  writeFileSync(join(dir, 'calls'), '')
  writeFileSync(join(dir, 'app/backup.env'), 'RESTIC_REPOSITORY=x\nBACKUP_PING_URL=https://ping.test/1\n')
  setSnapshots([])
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const setSnapshots = snapshots => writeFileSync(join(dir, 'snapshots'), JSON.stringify(snapshots))
const snapshot = (id, ageMs) => ({ id, time: new Date(Date.now() - ageMs).toISOString() })

const oldFile = (name, ageMs) => {
  const at = new Date(Date.now() - ageMs)
  writeFileSync(join(backups, name), 'old')
  utimesSync(join(backups, name), at, at)
}

function run({ args = [], fail = '', tz } = {}) {
  const env = { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, APP_DIR: join(dir, 'app'), CALLS: join(dir, 'calls'), SNAPSHOTS: join(dir, 'snapshots'), FAIL: fail, ...(tz && { TZ: tz }) }
  const result = spawnSync('bash', [script, ...args], { encoding: 'utf8', env })
  return { status: result.status, output: result.stdout + result.stderr, calls: readFileSync(join(dir, 'calls'), 'utf8'), files: readdirSync(backups) }
}
const newDumps = files => files.filter(file => /^ckauth-\d{4}-\d\d-\d\d-\d{4}\.sql\.gz$/.test(file))

describe('backup.sh', () => {
  test('a good night: dump, upload with the settings files, check, heartbeat', () => {
    const { status, output, calls, files } = run()
    assert.equal(status, 0, output)
    assert.equal(newDumps(files).length, 1)
    assert.match(calls, /restic backup .*--tag ckauth-db .*\.sql\.gz .*app\/\.env .*app\/api\.env/)
    assert.doesNotMatch(calls, /restic backup .*backup\.env/)
    assert.match(calls, /restic check/)
    assert.match(calls, /curl .*https:\/\/ping\.test\/1/)
    assert.match(output, /backup ok[\s\S]*off-site backup ok/)
  })

  // the restore runbook takes the time of the backup from this name and compares it with the database's times, which are utc
  test('a dump is named by the time in UTC, whatever the server\'s own time zone', () => {
    const minute = at => at.toISOString().slice(0, 16).replace('T', '-').replace(':', '')
    const before = minute(new Date())
    // five and a half hours ahead of utc, written so it needs no time zone database
    const { status, output, files } = run({ tz: 'IST-05:30' })
    const after = minute(new Date())
    assert.equal(status, 0, output)
    const [name] = newDumps(files)
    const stamp = name.slice('ckauth-'.length, -'.sql.gz'.length)
    assert.ok(stamp >= before && stamp <= after, `${name} isn't between ${before} and ${after} UTC`)
  })

  test('dumps are gone by day 13, so within the 14 days promised even after one missed night', () => {
    oldFile('ckauth-a.sql.gz', 12 * DAY)
    oldFile('ckauth-b.sql.gz', 13 * DAY - HOUR / 60)
    oldFile('ckauth-c.sql.gz', 20 * DAY)
    const { files } = run()
    assert.ok(files.includes('ckauth-a.sql.gz'))
    assert.ok(!files.includes('ckauth-b.sql.gz') && !files.includes('ckauth-c.sql.gz'), files.join())
  })

  test('a failed dump: says so, leaves no partial file, still cleans up, keeps the newest old dump, no heartbeat', () => {
    oldFile('ckauth-a.sql.gz', 30 * DAY)
    oldFile('ckauth-b.sql.gz', 20 * DAY)
    const { status, output, calls, files } = run({ fail: 'docker' })
    assert.equal(status, 1)
    assert.match(output, /database dump FAILED/)
    assert.deepEqual(files, ['ckauth-b.sql.gz'])
    assert.doesNotMatch(calls, /restic backup|curl/)
    assert.match(calls, /restic snapshots/)
  })

  test('a partial file from a killed run goes after a day, a fresh one stays', () => {
    oldFile('ckauth-a.sql.gz.partial', 2 * DAY)
    oldFile('ckauth-b.sql.gz.partial', HOUR)
    const { files } = run()
    assert.ok(!files.includes('ckauth-a.sql.gz.partial'))
    assert.ok(files.includes('ckauth-b.sql.gz.partial'))
  })

  test('off-site copies are deleted by today\'s date', () => {
    setSnapshots([snapshot('new', 0), snapshot('edge', 13 * DAY - HOUR / 60), snapshot('old', 40 * DAY), snapshot('kept', 12 * DAY)])
    assert.match(run().calls, /restic forget --quiet old edge\n/)
  })

  test('off-site, when uploads stopped long ago: only the newest copy is kept', () => {
    setSnapshots([snapshot('c', 60 * DAY), snapshot('a', 70 * DAY), snapshot('b', 65 * DAY)])
    const { status, output, calls } = run({ fail: 'restic backup' })
    assert.equal(status, 1)
    assert.match(output, /off-site upload FAILED/)
    assert.match(calls, /restic forget --quiet a b\n/)
    assert.doesNotMatch(calls, /curl/)
  })

  test('an empty store forgets nothing', () => {
    writeFileSync(join(dir, 'snapshots'), 'null')
    const { status, calls } = run()
    assert.equal(status, 0)
    assert.doesNotMatch(calls, /restic forget/)
  })

  for (const [command, message] of [['restic unlock', 'opening the off-site store'], ['restic snapshots', 'off-site cleanup'], ['restic prune', 'off-site cleanup'], ['restic check', 'off-site check'], ['curl', 'heartbeat']]) {
    test(`${command} failing is reported, and the dump is kept`, () => {
      const { status, output, files } = run({ fail: command })
      assert.equal(status, 1)
      assert.match(output, new RegExp(`${message} FAILED`))
      assert.equal(newDumps(files).length, 1)
    })
  }

  test('no backup.env is a failure, after the local dump', () => {
    rmSync(join(dir, 'app/backup.env'))
    const { status, output, files } = run()
    assert.equal(status, 1)
    assert.match(output, /off-site backup NOT made/)
    assert.equal(newDumps(files).length, 1)
  })

  test('without a heartbeat address it works, and says nobody is watching', () => {
    writeFileSync(join(dir, 'app/backup.env'), 'RESTIC_REPOSITORY=x\n')
    const { status, output } = run()
    assert.equal(status, 0)
    assert.match(output, /no alert if this stops/)
  })

  test('--local-only never touches the off-site store; a typo does nothing at all', () => {
    const local = run({ args: ['--local-only'] })
    assert.equal(local.status, 0)
    assert.doesNotMatch(local.calls, /restic|curl/)
    rmSync(backups, { recursive: true })
    const typo = spawnSync('bash', [script, '--localonly'], { encoding: 'utf8', env: { PATH: process.env.PATH, APP_DIR: join(dir, 'app') } })
    assert.equal(typo.status, 2)
    assert.ok(!existsSync(backups))
  })
})
