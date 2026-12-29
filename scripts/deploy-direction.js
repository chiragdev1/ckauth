// the deploy job's "Refuse to go backwards" step (.github/workflows/deploy.yml). reads the server's API_TAG, WEB_TAG and
// LAST_RUN lines on stdin, and SERVICE, TAG, ROLLBACK, ATTEMPT, GITHUB_SHA and GITHUB_REF from the environment; exits 1
// to stop the deploy.
// no dependencies, so the job can run it without installing anything. the rules and their tests are in scripts/checks/
import { readFileSync } from 'node:fs'
import { gitIn, lastRunIn, liveTags, refusal } from './checks/deploy-direction.js'

const {SERVICE, TAG, ROLLBACK, ATTEMPT, GITHUB_SHA, GITHUB_REF} = process.env

let why, lastRun
try {
  const server = readFileSync(0, 'utf8')
  lastRun = lastRunIn(server)
  why = refusal({service: SERVICE, sha: GITHUB_SHA, tag: TAG, ref: GITHUB_REF, rollback: ROLLBACK === 'true', attempt: ATTEMPT, live: liveTags(server), lastRun}, gitIn(process.cwd()))
} catch (error) {
  why = error.message
}

if(why !== null) {
  // ::error:: puts it at the top of the run's page
  console.error(`::error::Refusing to deploy: ${why}. Start a new run of the workflow on main (Run workflow, tag empty), or type the tag to roll back on purpose. If main's newest commit is the one that was rolled back from, fix or revert it first: an empty tag would deploy it again.`)
  process.exit(1)
}
if(lastRun === null) console.log('nothing was written down yet: the server has no /opt/ckauth/.last-run')
console.log('nothing goes backwards')
