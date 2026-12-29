// decides whether proof.yml's mutation jobs run, and writes run=true or run=false for it. always, except on a pull request
// that touches nothing they look at. a failure to compare fails the job: it must never look like "not needed"
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

import { mutationReasons } from '../checks/mutation-needed.js'
import config from './stryker.config.js'

let run = true
if(process.env.EVENT === 'pull_request') {
  // github checks out the pull request merged into its base, so the first parent is the base. no renames: a file moved away
  // from the oauth folder has to count under its old name
  const changed = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD'], {encoding: 'utf8'}).split('\0').filter(Boolean)
  if(changed.length === 0) throw new Error('the pull request changes no file, so the comparison went wrong')
  const reasons = mutationReasons(changed, config.tap.testFiles)
  run = reasons.length > 0
  // quoted: a line break in a file's name could otherwise start a command for github's log
  console.log(run ? `mutation tests run, because of:\n${reasons.map(file => JSON.stringify(file)).join('\n')}` : `mutation tests are skipped: none of the ${changed.length} changed files is one they look at. the weekly run has them all`)
}
appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`)
