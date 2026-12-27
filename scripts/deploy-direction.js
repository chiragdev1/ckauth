// the deploy job's "Refuse to go backwards" step (.github/workflows/deploy.yml). reads the server's API_TAG and WEB_TAG
// lines on stdin, and SERVICE, TAG, ROLLBACK, ATTEMPT and GITHUB_SHA from the environment; exits 1 to stop the deploy.
// no dependencies, so the job can run it without installing anything. the rules and their tests are in scripts/checks/
import { readFileSync } from 'node:fs'
import { gitIn, liveTags, refusal } from './checks/deploy-direction.js'

const {SERVICE, TAG, ROLLBACK, ATTEMPT, GITHUB_SHA} = process.env

let why
try {
  const live = liveTags(readFileSync(0, 'utf8'))
  why = refusal({service: SERVICE, sha: GITHUB_SHA, tag: TAG, rollback: ROLLBACK === 'true', attempt: ATTEMPT, live}, gitIn(process.cwd()))
} catch (error) {
  why = error.message
}

if(why !== null) {
  // ::error:: puts it at the top of the run's page
  console.error(`::error::Refusing to deploy: ${why}. Start a new run of the workflow on main (Run workflow, tag empty), or type the tag to roll back on purpose.`)
  process.exit(1)
}
console.log('nothing goes backwards')
