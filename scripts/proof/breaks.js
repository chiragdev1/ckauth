// takes each security rule out of the code, one at a time, and checks that the test named for it fails (docs/specs/07-proof.md,
// P1). works in a throwaway clone of the last commit, so commit first; the working tree is never touched.
//   node scripts/proof/breaks.js            all of them        node scripts/proof/breaks.js 6a 14b    only these
//   node scripts/proof/breaks.js --shard 2/4                   a part, for running several at once on github
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { breaks } from './break-list.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const args = process.argv.slice(2)
const [shard, shards] = args[0] === '--shard' ? args[1].split('/').map(Number) : [1, 1]
const wanted = args[0] === '--shard' ? [] : args
const chosen = breaks.filter(({ id }, index) => index % shards === shard - 1 && (!wanted.length || wanted.includes(id)))
if(!chosen.length) throw new Error(`no such break: ${args.join(' ')}`)

const copy = mkdtempSync(path.join(tmpdir(), 'ckauth-breaks-'))
const git = (...rest) => {
  const result = spawnSync('git', rest, { encoding: 'utf8' })
  if(result.status !== 0) throw new Error(result.stderr)
}

// CI=1 makes the reporter list every test, so a file that fails to load (nothing passes) can't count as a caught break
const env = { ...process.env, CI: '1', FORCE_COLOR: '0' }
function run(what) {
  const command = what === 'check-repo' ? ['scripts/check-repo.js']
    : what.startsWith('checks/') ? ['--test', '--test-reporter=spec', `scripts/${what}.test.js`]
    : ['scripts/test-only.js', what]
  const { status, stdout, stderr } = spawnSync(process.execPath, command, { cwd: copy, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 })
  return { ok: status === 0, output: `${stdout}${stderr}`, lines: stdout.split('\n') }
}

const problems = []
try {
  git('clone', '--quiet', '--shared', root, copy)
  // check-repo compares with origin/main, which a clone of a branch may not have
  git('-C', copy, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'))
  // linked, never copied: a run that is interrupted leaves the clone behind, and must not leave the secrets in it
  if(existsSync(path.join(root, '.env'))) symlinkSync(path.join(root, '.env'), path.join(copy, '.env'))

  // a file that fails before anything is broken would "catch" everything
  for(const what of new Set(chosen.map(each => each.in))) {
    const { ok, output } = run(what)
    if(!ok) throw new Error(`${what} fails without any break:\n${output.slice(-4000)}`)
    if(/﹣/.test(output) && what.startsWith('checks/')) throw new Error(`${what} was skipped: set CADDY_BIN`)
  }

  for(const { id, rule, what, file, find, put, in: where, fails } of chosen) {
    const target = path.join(copy, file)
    const source = readFileSync(target, 'utf8')
    if(source.split(find).length !== 2) {
      problems.push(`${id}: ${file} no longer has this once: ${find}`)
      continue
    }
    writeFileSync(target, source.replace(find, () => put))
    const { ok, lines } = run(where)
    writeFileSync(target, source)
    const caught = !ok && lines.some(line => /✖|FAIL/.test(line) && line.includes(fails))
    const loaded = where === 'check-repo' || lines.some(line => line.includes('✔'))
    if(!caught || !loaded) problems.push(`${id} (rule ${rule}, ${what}): ${ok ? 'nothing failed' : !loaded ? 'the file didn\'t even load' : `"${fails}" didn't fail; these did: ${[...new Set(lines.filter(line => /✖|FAIL/.test(line)).map(line => line.trim()))].slice(0, 5).join(' / ')}`}`)
    console.log(`${caught && loaded ? 'caught' : 'MISSED'}  ${id.padEnd(4)} rule ${rule}: ${what}`)
  }
} finally {
  rmSync(copy, { recursive: true, force: true })
}

for(const problem of problems) console.log(`FAIL  ${problem}`)
console.log(`${chosen.length - problems.length} of ${chosen.length} breaks were caught by the test named for them`)
process.exitCode = problems.length ? 1 : 0
