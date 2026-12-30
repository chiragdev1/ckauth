import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

// a crash is one json line (src/utils/crash.ts), so the log shipper keeps it, with nothing of what a failed query holds.
// each case is its own process, as a crash ends one
const root = fileURLToPath(new URL('..', import.meta.url))
const crashModule = pathToFileURL(join(root, 'src/utils/crash.ts')).href
const folder = mkdtempSync(join(tmpdir(), 'ckauth-crash-'))
after(() => rmSync(folder, { recursive: true, force: true }))

const email = 'person@example.com'
const secret = randomBytes(16).toString('hex')

// an error as drizzle makes one for a failed query
const failedQuery = `Object.assign(new Error('Failed query: select * from users where email = $1\\nparams: ${email},${secret}'), {
  query: 'select * from users where email = $1', params: ['${email}', '${secret}'],
  cause: Object.assign(new Error('duplicate key ${email}'), {code: '23505', detail: 'Key (email)=(${email}) already exists.'}),
})`

function run(args: string[], env: Record<string, string> = {}) {
  const {status, stdout, stderr} = spawnSync(process.execPath, ['--import', 'tsx', ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
    // quiet: jwt-token.ts's own dotenv call prints a banner at every start, which is no part of a crash
    env: {...process.env, LOG_LEVEL: 'info', DOTENV_QUIET: 'true', ...env},
  })
  return {status, stdout, stderr}
}

// a program like src/index.ts: the crash module first, then whatever goes wrong
function program(rest: string) {
  const main = join(folder, `${randomBytes(4).toString('hex')}.mjs`)
  writeFileSync(join(folder, 'thrower.mjs'), `throw ${failedQuery}\n`)
  writeFileSync(main, `import ${JSON.stringify(crashModule)}\n${rest}\n`)
  return run([main])
}

function onlyLine({status, stdout, stderr}: ReturnType<typeof run>) {
  assert.equal(status, 1, stderr)
  // not assert.equal on stderr: its message would print what the test says must not be printed
  assert.ok(stderr === '', 'something was printed beside the line')
  const lines = stdout.trim().split('\n')
  assert.equal(lines.length, 1)
  assert.ok(!stdout.includes(email), 'the email is in the line')
  assert.ok(!stdout.includes(secret), 'a parameter is in the line')
  const line = JSON.parse(lines[0]!)
  assert.equal(line.level, 'fatal')
  assert.equal(line.msg, 'api crashed')
  return line
}

test('a throw while importing is one json line and exit code 1', () => {
  const line = onlyLine(program('import \'./thrower.mjs\''))
  assert.match(line.err.message, /^Failed query: select \* from users where email = \$1$/)
  assert.equal(line.err.cause.code, '23505')
})

test('an unhandled rejection is one json line and exit code 1', () => {
  onlyLine(program(`Promise.reject(${failedQuery})\nsetTimeout(() => {}, 5000)`))
})

test('src/index.ts listens before its other imports: a bad REDIS_URL is one json line, without the address', () => {
  const line = onlyLine(run(['src/index.ts'], {REDIS_URL: `not-redis://${email}:${secret}@[bad`, PORT: '0'}))
  assert.equal(line.err.message, 'REDIS_URL is not a valid redis address')
})
