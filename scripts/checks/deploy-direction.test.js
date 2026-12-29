// the rules that stop a deploy going backwards, against a real little git history, and the workflow steps that apply
// them, run as written with a stand-in ssh. what these can't show is what github puts in run_attempt, the inputs,
// GITHUB_SHA and GITHUB_REF
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gitIn, lastRunIn, liveTags, refusal } from './deploy-direction.js'

const root = fileURLToPath(new URL('../../', import.meta.url))
let repo, A, B, C, side

// A - B - C on main, and side: another commit on top of A
before(() => {
  repo = mkdtempSync(join(tmpdir(), 'ckauth-deploy-'))
  const git = (...args) => execFileSync('git', args, {cwd: repo, encoding: 'utf8', env: {PATH: process.env.PATH, HOME: repo, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test'}}).trim()
  const commit = message => (git('commit', '--quiet', '--allow-empty', '-m', message), git('rev-parse', 'HEAD'))
  git('init', '--quiet', '-b', 'main')
  A = commit('a')
  B = commit('b')
  C = commit('c')
  git('checkout', '--quiet', '-b', 'side', A)
  side = commit('side')
  git('checkout', '--quiet', 'main')
})
after(() => rmSync(repo, {recursive: true, force: true}))

const why = (values) => refusal({service: 'api', ref: 'refs/heads/main', rollback: false, attempt: '1', lastRun: null, ...values}, gitIn(repo))
const both = commit => ({api: commit, web: commit})

describe('refusal', () => {
  test('forward, and the same commit again, go on', () => {
    assert.equal(why({sha: C, tag: C, live: both(B)}), null)
    assert.equal(why({sha: B, tag: B, live: both(B)}), null)
  })

  test('an older run, or one from another line, would take the stack files back', () => {
    assert.match(why({sha: A, tag: A, live: both(B)}), /stack files would go back/)
    assert.match(why({sha: side, tag: side, live: both(B)}), /stack files would go back/)
  })

  test('so would a run older than the OTHER service, whichever is being deployed', () => {
    assert.match(why({sha: B, tag: B, live: {api: A, web: C}}), /stack files would go back: the live web/)
    assert.match(why({service: 'web', sha: B, tag: B, live: {api: C, web: A}}), /stack files would go back: the live api/)
  })

  test("an image other than the run's own is refused, unless it is a rollback on its first attempt", () => {
    const older = {sha: C, tag: A, live: both(B)}
    assert.match(why(older), /the api would go back/)
    assert.equal(why({...older, rollback: true, attempt: '1'}), null)
    assert.match(why({...older, rollback: true, attempt: '2'}), /the api would go back/)
    assert.match(why({...older, rollback: true, attempt: undefined}), /the api would go back/)
    assert.match(why({...older, tag: side}), /the api would go back/)
    // newer than what's live is still not this run's own, on either service
    assert.match(why({service: 'web', sha: C, tag: B, live: {api: C, web: A}}), /the web would go back/)
    assert.match(why({sha: C, tag: B, live: both('latest')}), /the api would go back/)
  })

  test("a rollback's re-run is refused, even when its image is newer than the live one", () => {
    const rerun = {sha: C, tag: B, live: both(A), lastRun: C, rollback: true}
    assert.equal(why(rerun), null)
    assert.match(why({...rerun, attempt: '2'}), /the api would go back/)
  })

  test('a run that is not on main is refused, with or without a typed tag', () => {
    for(const ref of [undefined, '', 'main', 'refs/heads/side', 'refs/heads/main-2', 'refs/tags/main', 'refs/heads/main\n']) {
      assert.match(why({ref, sha: C, tag: C, live: both(B)}), /isn't on main/, `ref ${ref}`)
      assert.match(why({ref, sha: C, tag: A, live: both(B), rollback: true}), /isn't on main/, `rollback, ref ${ref}`)
    }
  })

  test("after a rollback or a failed deploy, a run older than the last one is refused, whatever the tags say", () => {
    // rolled back to A by a run of C, and a deploy of C that failed with A live
    for(const live of [{api: A, web: B}, both(A)]) {
      assert.match(why({sha: B, tag: B, live, lastRun: C}), /files would go back.*\/opt\/ckauth\/\.last-run/)
      assert.equal(why({sha: C, tag: C, live, lastRun: C}), null)
    }
    // a later run than the last one
    assert.equal(why({sha: C, tag: C, live: both(A), lastRun: B}), null)
    assert.match(why({sha: C, tag: C, live: both(A), lastRun: side}), /files would go back/)
  })

  test('a deliberate rollback is held to the last run too', () => {
    const rollback = {tag: A, live: both(A), rollback: true}
    assert.equal(why({...rollback, sha: C, lastRun: B}), null)
    assert.match(why({...rollback, sha: B, lastRun: C}), /files would go back/)
  })

  test('only a missing file passes without a commit, and its text is never repeated', () => {
    for(const lastRun of [undefined, '', 'none', 'LAST_RUN_ABSENT', 'latest', B.slice(0, 7), `${B}\r`, 'f'.repeat(40)]) {
      const message = why({sha: C, tag: C, live: both(B), lastRun})
      assert.match(message, /\/opt\/ckauth\/\.last-run on the server isn't one line/, `last run ${lastRun}`)
      if(lastRun) assert.ok(!message.includes(lastRun), `last run ${lastRun}`)
    }
    assert.equal(why({sha: C, tag: C, live: both(B), lastRun: null}), null)
    assert.ok(!why({sha: B, tag: B, live: both(A), lastRun: C}).includes(C.slice(0, 7)))
  })

  test('a rollback is still held to the stack files rule', () => {
    assert.match(why({sha: A, tag: A, live: both(B), rollback: true}), /stack files would go back/)
  })

  test('latest, before a first deploy, passes; the other service is still checked', () => {
    assert.equal(why({sha: A, tag: A, live: both('latest')}), null)
    assert.match(why({sha: A, tag: A, live: {api: 'latest', web: B}}), /the live web/)
  })

  test('anything else that is not a commit git knows stops the deploy', () => {
    const unknown = 'f'.repeat(40)
    for(const value of [undefined, '', 'v1.2', 'Latest', A.slice(0, 7), `${A}\r`, `"${A}"`, unknown]) {
      assert.match(why({sha: C, tag: C, live: {api: value, web: B}}), /API_TAG on the server/, `live ${value}`)
      assert.match(why({sha: C, tag: C, live: {api: B, web: value}}), /WEB_TAG on the server/, `live ${value}`)
      assert.match(why({sha: value, tag: C, live: both(B)}), /this run's commit/, `run ${value}`)
      assert.match(why({sha: C, tag: value, live: both(B), rollback: true}), /the tag to deploy/, `tag ${value}`)
    }
    assert.match(why({service: 'db', sha: C, tag: C, live: both(B)}), /neither api nor web/)
  })

  test('when git fails it says so, and nothing passes', () => {
    const empty = mkdtempSync(join(tmpdir(), 'ckauth-no-git-'))
    try {
      assert.throws(() => refusal({service: 'api', ref: 'refs/heads/main', sha: C, tag: C, live: both(B)}, gitIn(empty)), /git rev-parse failed/)
    } finally {
      rmSync(empty, {recursive: true})
    }
  })

  test('the two lines are read as they are, and a repeated or missing one says nothing', () => {
    assert.deepEqual(liveTags(`API_TAG=${A}\nWEB_TAG=latest\n`), {api: A, web: 'latest'})
    assert.deepEqual(liveTags(`API_TAG=${A}\nAPI_TAG=${B}\n`), {api: undefined, web: undefined})
  })

  test('the last run is absent, one value, or unreadable, and never taken for absent by mistake', () => {
    assert.equal(lastRunIn(`API_TAG=${A}\nLAST_RUN_ABSENT\n`), null)
    assert.equal(lastRunIn(`API_TAG=${A}\nLAST_RUN=${B}\n`), B)
    assert.equal(lastRunIn('LAST_RUN=LAST_RUN_ABSENT\n'), 'LAST_RUN_ABSENT')
    for(const text of ['', `API_TAG=${A}\n`, `LAST_RUN=${B}\nLAST_RUN=${B}\n`, `LAST_RUN_ABSENT\nLAST_RUN=${B}\n`, 'LAST_RUN_ABSENT\nLAST_RUN_ABSENT\n', 'LAST_RUN_ABSENT \n', `LAST_RUN ${B}\n`]) {
      assert.equal(lastRunIn(text), undefined, JSON.stringify(text))
    }
  })
})

const workflow = name => readFileSync(join(root, '.github/workflows', name), 'utf8')

describe('the workflows', () => {
  const GUARD = 'Refuse to go backwards'
  const WRITE = "Write down this run's commit"
  const UPLOAD = 'Upload stack files'

  // the deploy job's steps, in the order the file has them
  const steps = () => workflow('deploy.yml').split(/^ {6}- /m).slice(1)
  const step = name => steps().find(block => block.startsWith(`name: ${name}\n`))
  // what follows run:, or the lines of its run: block up to the first one indented less
  const script = name => {
    const text = step(name)
    const run = text.match(/^ {8}run: (\|\n)?/m)
    const lines = text.slice(run.index + run[0].length).split('\n')
    if(!run[1]) return lines[0]
    const end = lines.findIndex(line => line !== '' && !line.startsWith(' '.repeat(10)))
    return lines.slice(0, end === -1 ? lines.length : end).map(line => line.slice(10)).join('\n')
  }

  test('the check comes after ssh is set up, then the commit is written down, then the copy, with the whole history and no token', () => {
    const text = workflow('deploy.yml')
    const at = name => {
      const index = text.indexOf(`- name: ${name}\n`)
      assert.notEqual(index, -1, name)
      return index
    }
    assert.ok(at('Configure SSH') < at(GUARD))
    assert.ok(at(GUARD) < at(WRITE))
    assert.ok(at(WRITE) < at(UPLOAD))
    assert.match(text, /actions\/checkout@\S+\n\s+with:\n(\s+#.*\n)*\s+fetch-depth: 0\n\s+persist-credentials: false\n/)
  })

  test('neither the check nor the write can be skipped, or fail and be passed over', () => {
    for(const name of [GUARD, WRITE]) assert.doesNotMatch(step(name), /^\s*(if|continue-on-error)\s*:/m, name)
  })

  test('its inputs arrive through env, never written into the script', () => {
    for(const name of [GUARD, WRITE]) assert.doesNotMatch(script(name), /\$\{\{/, name)
    for(const line of ['SERVICE: ${{ inputs.service }}', 'TAG: ${{ inputs.tag }}', 'ROLLBACK: ${{ inputs.rollback }}', 'ATTEMPT: ${{ github.run_attempt }}']) {
      assert.ok(step(GUARD).includes(line), line)
    }
  })

  test('both callers call it a rollback only for a typed tag, started by hand, on the first attempt', () => {
    for(const name of ['api.yml', 'web.yml']) {
      assert.ok(workflow(name).includes("rollback: ${{ github.event_name == 'workflow_dispatch' && inputs.tag != '' && github.run_attempt == 1 }}"), name)
    }
  })

  // the steps as written, in the workflow's order and in bash as github runs them: the first that fails stops the rest.
  // ssh runs the remote command here, in sh, and keeps a copy of what it sent back; scp only notes what was written down
  // by then. lastRun is the server's file, prepare changes the server folder, and standIns replaces commands on it
  function runStep({env, dotenv, lastRun, prepare, standIns = {}, names = [GUARD], sshFails = false}) {
    const dir = mkdtempSync(join(tmpdir(), 'ckauth-step-'))
    const app = join(dir, 'app')
    // null when there's no such file, or a folder in its place
    const read = path => {
      try { return readFileSync(path, 'utf8') } catch (error) {
        if(['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) return null
        throw error
      }
    }
    const command = (name, body) => {
      writeFileSync(join(dir, 'bin', name), `#!/usr/bin/env bash\n${body}\n`)
      chmodSync(join(dir, 'bin', name), 0o755)
    }
    try {
      mkdirSync(join(dir, 'bin'))
      mkdirSync(app)
      writeFileSync(join(app, '.env'), dotenv)
      if(lastRun !== undefined) writeFileSync(join(app, '.last-run'), lastRun)
      prepare?.(app)
      // a strict umask, as a server user might have: the write has to set its own
      command('ssh', `set -o pipefail\numask 077\n${sshFails ? 'exit 255' : `sh -c "\${2//\\/opt\\/ckauth/${app}}" | tee -a '${join(dir, 'sent')}'`}`)
      command('scp', `head -c 1000 '${join(app, '.last-run')}' > '${join(dir, 'at-upload')}'`)
      for(const [name, body] of Object.entries(standIns)) command(name, body)
      mkdirSync(join(repo, 'scripts/checks'), {recursive: true})
      writeFileSync(join(repo, 'package.json'), '{"type":"module"}')
      for(const file of ['scripts/deploy-direction.js', 'scripts/checks/deploy-direction.js']) copyFileSync(join(root, file), join(repo, file))

      let status = 0, output = ''
      for(const block of steps()) {
        const name = names.find(name => block.startsWith(`name: ${name}\n`))
        if(!name) continue
        const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script(name)], {
          cwd: repo, encoding: 'utf8', timeout: 20_000, env: {PATH: `${join(dir, 'bin')}:${process.env.PATH}`, VPS: 'deploy@server', ...env},
        })
        status = result.status
        output += result.stdout + result.stderr
        if(status !== 0) break
      }
      const written = join(app, '.last-run')
      return {
        status, output,
        sent: read(join(dir, 'sent')) ?? '',
        lastRun: read(written),
        mode: (statSync(written, {throwIfNoEntry: false})?.mode ?? 0) & 0o777,
        leftover: existsSync(join(app, '.last-run.new')),
        atUpload: read(join(dir, 'at-upload')),
      }
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  }
  const forward = () => ({SERVICE: 'api', TAG: C, GITHUB_SHA: C, GITHUB_REF: 'refs/heads/main', ROLLBACK: 'false', ATTEMPT: '1'})
  const dotenv = tag => `POSTGRES_PASSWORD=do-not-print\nAPI_TAG=${tag}\nWEB_TAG=${tag}\n`
  const all = [GUARD, WRITE, UPLOAD]

  test('the step goes on for a newer commit, and nothing but the two tags and the last run leaves the server', () => {
    const {status, output, sent} = runStep({env: forward(), dotenv: dotenv(B), lastRun: `${B}\n`})
    assert.equal(status, 0, output)
    assert.equal(sent, `API_TAG=${B}\nWEB_TAG=${B}\nLAST_RUN=${B}\n`)
    assert.doesNotMatch(output, /nothing was written down yet/)
  })

  test('with nothing written down yet the step goes on, and says so', () => {
    const {status, output, sent} = runStep({env: forward(), dotenv: dotenv(B)})
    assert.equal(status, 0, output)
    assert.equal(sent, `API_TAG=${B}\nWEB_TAG=${B}\nLAST_RUN_ABSENT\n`)
    assert.match(output, /nothing was written down yet/)
  })

  test('a file that is not one known commit stops the step', () => {
    for(const lastRun of ['', '\n', `${B}\n${B}\n`, `${B}\n\n`, `${B.slice(0, 7)}\n`, `${'f'.repeat(40)}\n`, 'LAST_RUN_ABSENT\n', 'none\n']) {
      const {status, output} = runStep({env: forward(), dotenv: dotenv(B), lastRun})
      assert.equal(status, 1, JSON.stringify(lastRun))
      assert.match(output, /::error::Refusing to deploy: \/opt\/ckauth\/\.last-run/, JSON.stringify(lastRun))
    }
  })

  test('a file that cannot be read stops the step, and is not taken for a missing one', () => {
    // a folder, and a link to nothing: neither can be read, even by root
    for(const prepare of [app => mkdirSync(join(app, '.last-run')), app => symlinkSync(join(app, 'gone'), join(app, '.last-run'))]) {
      const {status, output} = runStep({env: forward(), dotenv: dotenv(B), prepare})
      assert.notEqual(status, 0, output)
      assert.doesNotMatch(output, /nothing goes backwards/)
    }
  })

  test('a read that fails stops the step, even after it printed what would pass', () => {
    for(const [tool, prints] of [['grep', `API_TAG=${B}\nWEB_TAG=${B}`], ['sed', `LAST_RUN=${B}`]]) {
      const {status, output} = runStep({env: forward(), dotenv: dotenv(B), lastRun: `${B}\n`, standIns: {[tool]: `echo '${prints}'\nexit 2`}})
      assert.notEqual(status, 0, tool)
      // it stops at the server, before anything is compared
      assert.doesNotMatch(output, /Refusing|nothing goes backwards/, tool)
    }
  })

  test('the step stops an old run, and says what to do', () => {
    const {status, output} = runStep({env: {...forward(), TAG: A, GITHUB_SHA: A}, dotenv: dotenv(B)})
    assert.equal(status, 1, output)
    assert.match(output, /::error::Refusing to deploy:.*Run workflow, tag empty.*type the tag.*After a rollback, fix or revert the bad commit on main first/)
    assert.doesNotMatch(output, /do-not-print/)
  })

  test('the step stops a run that is not on main', () => {
    for(const GITHUB_REF of ['refs/heads/side', undefined]) {
      const env = {...forward(), GITHUB_REF}
      if(GITHUB_REF === undefined) delete env.GITHUB_REF
      const {status, output} = runStep({env, dotenv: dotenv(B)})
      assert.equal(status, 1, output)
      assert.match(output, /isn't on main/)
    }
  })

  test('the step lets a first-attempt rollback through, and not its re-run', () => {
    const env = {...forward(), TAG: A, ROLLBACK: 'true'}
    assert.equal(runStep({env, dotenv: dotenv(B)}).status, 0)
    assert.equal(runStep({env: {...env, ATTEMPT: '2'}, dotenv: dotenv(B)}).status, 1)
  })

  test("a rollback writes down the run's commit, not the image's, before anything is copied", () => {
    const env = {...forward(), TAG: A, ROLLBACK: 'true'}
    const {status, output, lastRun, mode, leftover, atUpload} = runStep({env, dotenv: dotenv(B), lastRun: `${B}\n`, names: all})
    assert.equal(status, 0, output)
    assert.equal(lastRun, `${C}\n`)
    assert.equal(atUpload, `${C}\n`)
    // both server users can read it
    assert.equal(mode, 0o644)
    assert.equal(leftover, false)
  })

  test('the first deploy writes it down', () => {
    const {status, output, lastRun} = runStep({env: forward(), dotenv: dotenv(B), names: all})
    assert.equal(status, 0, output)
    assert.equal(lastRun, `${C}\n`)
  })

  test('a refused run leaves the file as it was, and copies nothing', () => {
    const {status, lastRun, atUpload} = runStep({env: {...forward(), TAG: B, GITHUB_SHA: B}, dotenv: dotenv(A), lastRun: `${C}\n`, names: all})
    assert.equal(status, 1)
    assert.equal(lastRun, `${C}\n`)
    assert.equal(atUpload, null)
  })

  test('a leftover temporary file is replaced, not written into', () => {
    const prepare = app => writeFileSync(join(app, '.last-run.new'), 'half', {mode: 0o400})
    const {status, output, lastRun, mode, leftover} = runStep({env: forward(), dotenv: dotenv(B), prepare, names: all})
    assert.equal(status, 0, output)
    assert.equal(lastRun, `${C}\n`)
    assert.equal(mode, 0o644)
    assert.equal(leftover, false)
  })

  test('a write that fails stops the job before anything is copied', () => {
    // a folder where the temporary file goes can't be removed with rm -f or written over
    const prepare = app => mkdirSync(join(app, '.last-run.new'))
    const {status, lastRun, atUpload} = runStep({env: forward(), dotenv: dotenv(B), lastRun: `${B}\n`, prepare, names: all})
    assert.notEqual(status, 0)
    assert.equal(lastRun, `${B}\n`)
    assert.equal(atUpload, null)
    assert.notEqual(runStep({env: forward(), dotenv: dotenv(B), sshFails: true, names: [WRITE, UPLOAD]}).status, 0)
  })

  test('each command of the write stops the rest when it fails', () => {
    // in each, what comes after would work: no folder to go to, an rm that fails, and a write that fails because a folder is
    // in the temporary file's place. never /dev/full: with the rule broken, reading it back never ends and fills the memory
    const cases = {
      cd: {prepare: app => rmSync(app, {recursive: true})},
      rm: {standIns: {rm: 'exit 1'}},
      echo: {standIns: {rm: 'mkdir .last-run.new'}},
    }
    for(const [name, broken] of Object.entries(cases)) {
      const {status, atUpload, lastRun} = runStep({env: forward(), dotenv: dotenv(B), names: [WRITE, UPLOAD], ...broken})
      assert.notEqual(status, 0, name)
      assert.equal(atUpload, null, name)
      assert.equal(lastRun, null, name)
    }
  })

  test('the step fails when the server cannot be read', () => {
    // the server can't be reached
    assert.notEqual(runStep({env: forward(), dotenv: dotenv(B), sshFails: true}).status, 0)
    // no tag line at all: grep answers 1
    assert.notEqual(runStep({env: forward(), dotenv: 'POSTGRES_PASSWORD=x\n'}).status, 0)
    // one line only
    assert.equal(runStep({env: forward(), dotenv: `API_TAG=${B}\n`}).status, 1)
  })
})
