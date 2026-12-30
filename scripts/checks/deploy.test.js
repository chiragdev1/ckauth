// deploy/deploy.sh's tests of how it publishes the site config, run by pnpm check:pr. the real script runs in a temp folder
// with a stand-in for docker (and one for mv, to make a restore fail). what they can't show is what the real caddy accepts
// and reloads: the owner's deploy does that
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../../deploy/deploy.sh', import.meta.url))
const SHA = 'a'.repeat(40)
const OLD = '# the old ckauth site\n'
const NEW = '# the new ckauth site\n'
const OTHER = '# another site on this server\n'

// validate fails on a file with BROKEN in it; FAIL names what else fails (reload1, reload2, prune); KILL_AT_RELOAD sends
// deploy.sh a TERM during that reload, and KILL_AT_RESTORE names the signal sent while the old file is put back. it writes down what it was asked and what the files held at the time
const docker = `#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
case "$*" in
  *"exec -T caddy cat /etc/caddy/Caddyfile") cat "$CONTAINER_CADDYFILE" ;;
  *"exec -T caddy caddy validate --config /etc/caddy/sites/"*)
    config=\${!#}
    folder="$EDGE_DIR/sites/\${config#/etc/caddy/sites/}"
    folder=\${folder%/Caddyfile}
    cp "$folder/Caddyfile" "$SEEN/caddyfile"
    ls "$folder/sites" > "$SEEN/validated"
    cat "$folder"/sites/*.caddy > "$SEEN/validated-text"
    stat -c %a "$folder" "$folder/sites" "$folder/Caddyfile" "$folder"/sites/*.caddy > "$SEEN/modes"
    cat "$EDGE_DIR/sites/ckauth.caddy" > "$SEEN/live-at-validate" 2>/dev/null
    ! grep -q BROKEN "$folder"/sites/*.caddy ;;
  *"exec -T caddy caddy reload --config /etc/caddy/Caddyfile")
    n=$(grep -c "caddy reload" "$CALLS")
    cat "$EDGE_DIR/sites/ckauth.caddy" > "$SEEN/live-at-reload-$n" 2>/dev/null
    case ",$FAIL," in *",reload$n,"*) exit 1 ;; esac
    if [ "$KILL_AT_RELOAD" = "$n" ]; then kill -TERM "$PPID"; fi
    exit 0 ;;
  "image prune -f") case ",$FAIL," in *",prune,"*) exit 1 ;; esac ;;
esac
`
const mv = `#!/usr/bin/env bash
case ",$FAIL," in *",restore,"*) case "$*" in *"/previous "*) exit 1 ;; esac ;; esac
if [ -n "$KILL_AT_RESTORE" ]; then case "$*" in *"/previous "*) kill -s "$KILL_AT_RESTORE" "$PPID" ;; esac; fi
exec /bin/mv "$@"
`

let dir
let sites
let live

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ckauth-deploy-'))
  sites = join(dir, 'edge/sites')
  live = join(sites, 'ckauth.caddy')
  for (const folder of ['app', 'bin', 'seen', 'edge/sites']) {
    mkdirSync(join(dir, folder), { recursive: true })
  }
  for (const [name, source] of [['docker', docker], ['mv', mv]]) {
    writeFileSync(join(dir, 'bin', name), source)
    chmodSync(join(dir, 'bin', name), 0o755)
  }
  writeFileSync(join(dir, 'calls'), '')
  writeFileSync(join(dir, 'app/.env'), 'API_TAG=before\nWEB_TAG=before\n')
  writeFileSync(join(dir, 'app/ckauth.caddy'), NEW)
  // the running container's Caddyfile can differ from the host's: it is mounted as a single file
  writeFileSync(join(dir, 'container-caddyfile'), '# as the container has it\nimport sites/*.caddy\n')
  writeFileSync(join(dir, 'edge/Caddyfile'), '# as the host has it\nimport sites/*.caddy\n')
  writeFileSync(live, OLD)
  writeFileSync(join(sites, 'other.caddy'), OTHER)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const read = (path) => readFileSync(path, 'utf8')
const seen = (name) => read(join(dir, 'seen', name))
const leftovers = () => readdirSync(sites).filter((name) => name.startsWith('.check'))

function deploy({ fail = '', kill = '', killRestore = '', service = 'api' } = {}) {
  const env = {
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, APP_DIR: join(dir, 'app'), EDGE_DIR: join(dir, 'edge'),
    CALLS: join(dir, 'calls'), SEEN: join(dir, 'seen'), CONTAINER_CADDYFILE: join(dir, 'container-caddyfile'), FAIL: fail, KILL_AT_RELOAD: kill, KILL_AT_RESTORE: killRestore,
  }
  // the deploy user's umask must not matter: caddy has to be able to read what it's given
  const result = spawnSync('bash', ['-c', 'umask 077; exec bash "$0" "$@"', script, service, SHA], { encoding: 'utf8', env, timeout: 30_000 })
  const calls = read(join(dir, 'calls'))
  return {
    // a shell killed by a signal has no status, which counts as failed
    ok: result.status === 0,
    output: result.stdout + result.stderr,
    calls,
    reloads: calls.split('\n').filter((line) => line.includes('caddy reload')).length,
  }
}

describe('deploy.sh', () => {
  test('a good file goes live: validated as the proxy would read it, with every other site, then reloaded once', () => {
    const { ok, output, reloads, calls } = deploy()
    assert.ok(ok, output)
    assert.equal(read(live), NEW)
    assert.equal(seen('live-at-validate'), OLD, 'the live file was replaced before it was validated')
    assert.equal(seen('caddyfile'), read(join(dir, 'container-caddyfile')))
    assert.equal(seen('validated'), 'ckauth.caddy\nother.caddy\n')
    assert.ok(seen('validated-text').includes(NEW) && seen('validated-text').includes(OTHER))
    // readable by others (and the folders enterable): caddy is root without the right to read other people's files
    const modes = seen('modes').trim().split('\n').map((mode) => Number.parseInt(mode, 8))
    assert.ok(modes[0] & 1 && modes[1] & 1 && modes.every((mode) => mode & 4), seen('modes'))
    assert.ok(statSync(live).mode & 4, 'the published file is not readable by others')
    assert.equal(reloads, 1)
    assert.match(calls, /image prune -f/)
    assert.deepEqual(leftovers(), [])
    assert.equal(read(join(dir, 'app/.env')), `API_TAG=${SHA}\nWEB_TAG=before\n`)
  })

  test('a leftover folder from a killed run is neither read nor reused', () => {
    mkdirSync(join(sites, '.check.killed/sites'), { recursive: true })
    writeFileSync(join(sites, '.check.killed/sites/broken.caddy'), 'BROKEN')
    const { ok, output } = deploy({ service: 'web' })
    assert.ok(ok, output)
    assert.deepEqual(leftovers(), ['.check.killed'])
    assert.equal(read(join(dir, 'app/.env')), `API_TAG=before\nWEB_TAG=${SHA}\n`)
  })

  test('a bad file: the live one is never replaced, nothing is reloaded, and the deploy fails', () => {
    writeFileSync(join(dir, 'app/ckauth.caddy'), 'BROKEN')
    const before = statSync(live).ino
    const { ok, reloads, calls } = deploy()
    assert.ok(!ok)
    assert.equal(read(live), OLD)
    assert.equal(statSync(live).ino, before)
    assert.equal(reloads, 0)
    assert.doesNotMatch(calls, /image prune/)
    assert.deepEqual(leftovers(), [])
  })

  test('the reload fails: the old file is back, a second reload is tried, and the deploy fails', () => {
    const { ok, output, reloads } = deploy({ fail: 'reload1' })
    assert.ok(!ok)
    assert.equal(seen('live-at-reload-1'), NEW)
    assert.equal(seen('live-at-reload-2'), OLD)
    assert.equal(read(live), OLD)
    assert.ok(statSync(live).mode & 4, 'the restored file is not readable by others')
    assert.equal(reloads, 2)
    assert.match(output, /the one before is back/)
    assert.deepEqual(leftovers(), [])
  })

  test('the reload fails with no file before: none is left', () => {
    rmSync(live)
    const { ok, reloads } = deploy({ fail: 'reload1' })
    assert.ok(!ok)
    assert.ok(!existsSync(live))
    assert.equal(reloads, 2)
    assert.deepEqual(leftovers(), [])
  })

  test('killed between the rename and the reload: the old file is back', () => {
    const { ok, output, reloads } = deploy({ kill: '1' })
    assert.ok(!ok, output)
    assert.equal(seen('live-at-reload-1'), NEW)
    assert.equal(read(live), OLD)
    assert.equal(reloads, 2)
    assert.deepEqual(leftovers(), [])
  })

  // HUP and PIPE are what a closed ssh connection causes. no INT: bash drops one sent while a command that then ends well is
  // running, so its test could never fail
  for (const signal of ['HUP', 'TERM', 'PIPE']) {
    test(`${signal} while the old file is being put back: the clean-up still finishes`, () => {
      const { ok, output, reloads } = deploy({ fail: 'reload1', killRestore: signal })
      assert.ok(!ok)
      assert.equal(read(live), OLD)
      assert.equal(reloads, 2)
      assert.match(output, /the one before is back/)
      assert.deepEqual(leftovers(), [])
    })
  }

  test('removing old images fails after a good reload: the new file stays', () => {
    const { ok, reloads } = deploy({ fail: 'prune' })
    assert.ok(!ok)
    assert.equal(read(live), NEW)
    assert.equal(reloads, 1)
    assert.deepEqual(leftovers(), [])
  })

  test('the second reload fails too: the old file is back and no folder is left', () => {
    const { ok, reloads } = deploy({ fail: 'reload1,reload2' })
    assert.ok(!ok)
    assert.equal(read(live), OLD)
    assert.equal(reloads, 2)
    assert.deepEqual(leftovers(), [])
  })

  test('the restore itself fails: the folder with the old copy is kept, and named', () => {
    const { ok, output } = deploy({ fail: 'reload1,restore' })
    assert.ok(!ok)
    const [folder] = leftovers()
    assert.ok(folder, 'the only copy of the old file was removed')
    assert.equal(read(join(sites, folder, 'previous')), OLD)
    assert.ok(output.includes(join(sites, folder, 'previous')), output)
  })
})
