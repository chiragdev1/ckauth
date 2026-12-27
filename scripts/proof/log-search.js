// runs the whole test suite with its logs on, at the lowest level, and searches every line for anything with the shape of a
// secret or an email (docs/specs/07-proof.md, P14). first one file with a secret planted in its log, which must be found: a
// search that can't find anything would pass as well
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const swap = (text, from, to) => {
  if(!text.includes(from)) throw new Error(`log-search: package.json's "test" script no longer has ${from}`)
  return text.replace(from, to)
}
const everything = swap(scripts.test, './test/quiet-reporter.ts', './test/log-search-reporter.ts')
const oneFile = swap(everything, "'test/**/*.test.ts'", 'test/oidc-log-search.test.ts')

function run(command, env) {
  const { status, stdout, stderr } = spawnSync(command, { shell: true, encoding: 'utf8', env: { ...process.env, TEST_LOG_LEVEL: 'trace', ...env }, maxBuffer: 512 * 1024 * 1024 })
  return { status, output: `${stdout}${stderr}` }
}

const planted = run(oneFile, { PLANT_A_SECRET: '1' })
if(!planted.output.includes('FOUND a code, token or hash in "planted"')) {
  console.log(planted.output.slice(-3000))
  throw new Error('log-search: the planted secret was not found, so the search proves nothing')
}
console.log('the planted secret was found')

const { status, output } = run(everything)
console.log(output)
const lines = Number(/searched (\d+) lines/.exec(output)?.[1] ?? 0)
// a run whose logs were off would find nothing too
if(lines < 1000) throw new Error(`log-search: only ${lines} lines were searched`)
process.exitCode = status !== 0 || output.includes('FOUND') ? 1 : 0
