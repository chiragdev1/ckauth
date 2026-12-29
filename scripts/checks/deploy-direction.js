// whether a deploy would go backwards (docs/specs/08-launch.md, B11). re-running an old run, or two merges approved out
// of order, would put an older image, or older stack files, over newer ones. used by scripts/deploy-direction.js
import { spawnSync } from 'node:child_process'

const SERVICES = {api: 'API_TAG', web: 'WEB_TAG'}
const COMMIT = /^[0-9a-f]{40}$/
const short = commit => commit.slice(0, 7)

// the two lines of the server's .env that say what's live. a line that's missing or there twice says nothing
export function liveTags(text) {
  const lines = text.split('\n')
  return Object.fromEntries(Object.entries(SERVICES).map(([service, variable]) => {
    const found = lines.filter(line => line.startsWith(`${variable}=`))
    return [service, found.length === 1 ? found[0].slice(variable.length + 1) : undefined]
  }))
}

// the commit of the last run that started to change the server: null only when the server says there's no file, and
// undefined when what it says isn't one value. the file's own lines all arrive behind LAST_RUN=, so none can say absent
export function lastRunIn(text) {
  const found = text.split('\n').filter(line => line.startsWith('LAST_RUN'))
  if(found.length !== 1) return undefined
  if(found[0] === 'LAST_RUN_ABSENT') return null
  return found[0].startsWith('LAST_RUN=') ? found[0].slice('LAST_RUN='.length) : undefined
}

// why the deploy must stop, or null to go on. git.known(commit) says whether git has it, and git.contains(newer, older)
// whether newer is older itself or a later commit that includes it. both throw when git fails
export function refusal({service, sha, tag, ref, rollback, attempt, live, lastRun}, git) {
  // another branch would write down a commit main may never contain, and every later deploy would be refused
  if(ref !== 'refs/heads/main') return "this run isn't on main"
  if(!Object.hasOwn(SERVICES, service)) return 'the service to deploy is neither api nor web'
  const commit = value => COMMIT.test(value ?? '') && git.known(value)
  if(!commit(sha)) return "this run's commit isn't one git knows"
  if(!commit(tag)) return "the tag to deploy isn't the full sha of a commit git knows"

  const running = {}
  for(const [name, variable] of Object.entries(SERVICES)) {
    // what env.sample holds, before the service's first deploy
    if(live[name] === 'latest') continue
    // the value isn't repeated: whatever it is, it came out of the file with the passwords
    if(!commit(live[name])) return `${variable} on the server is missing, or isn't the full sha of a commit git knows`
    running[name] = live[name]
  }

  // compose.yml, the site file and deploy.sh come from this run's commit, whichever service it deploys
  for(const [name, value] of Object.entries(running)) {
    if(!git.contains(sha, value)) return `the stack files would go back: the live ${name} is ${short(value)}, which this run's commit ${short(sha)} doesn't contain`
  }

  // the live tags don't say whose files are on the server: a rollback leaves an older tag under newer files, and a failed
  // deploy leaves the old tag under some of its own. only null is "no file", and what the file says is never repeated
  if(lastRun !== null) {
    if(!commit(lastRun)) return "/opt/ckauth/.last-run on the server isn't one line with the full sha of a commit git knows"
    if(!git.contains(sha, lastRun)) return `the server's files would go back: this run's commit ${short(sha)} doesn't contain the last run's, in /opt/ckauth/.last-run`
  }

  // a re-run keeps the tag that was typed the first time, so only a first attempt is someone deciding now
  const deliberate = rollback && attempt === '1'
  if(tag !== sha && !deliberate) {
    return `the ${service} would go back, or may: the image ${short(tag)} isn't this run's commit ${short(sha)}, and this isn't a rollback typed by hand on its first attempt`
  }
  return null
}

export function gitIn(cwd) {
  // the exit code is git's answer: anything else than these is a failure, never a "no"
  const answer = args => {
    const {status, error} = spawnSync('git', args, {cwd, encoding: 'utf8'})
    if(error || (status !== 0 && status !== 1)) throw new Error(`git ${args[0]} failed, so nothing can be compared`)
    return status === 0
  }
  return {
    known: commit => answer(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]),
    contains: (newer, older) => answer(['merge-base', '--is-ancestor', older, newer]),
  }
}
