// the rules that stop a deploy going backwards, against a real little git history, and the workflow step that applies
// them, run as written with a stand-in ssh. what these can't show is what github puts in run_attempt and the inputs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gitIn, liveTags, refusal } from './deploy-direction.js'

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

const why = (values) => refusal({service: 'api', rollback: false, attempt: '1', ...values}, gitIn(repo))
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

  test('an older image is refused, unless it is a rollback on its first attempt', () => {
    const older = {sha: C, tag: A, live: both(B)}
    assert.match(why(older), /the api would go back/)
    assert.equal(why({...older, rollback: true, attempt: '1'}), null)
    assert.match(why({...older, rollback: true, attempt: '2'}), /the api would go back/)
    assert.match(why({...older, rollback: true, attempt: undefined}), /the api would go back/)
    assert.match(why({...older, tag: side}), /the api would go back/)
  })

  test('the image is compared with its own service only', () => {
    assert.equal(why({service: 'web', sha: C, tag: B, live: {api: C, web: A}}), null)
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
      assert.throws(() => refusal({service: 'api', sha: C, tag: C, live: both(B)}, gitIn(empty)), /git rev-parse failed/)
    } finally {
      rmSync(empty, {recursive: true})
    }
  })

  test('the two lines are read as they are, and a repeated or missing one says nothing', () => {
    assert.deepEqual(liveTags(`API_TAG=${A}\nWEB_TAG=latest\n`), {api: A, web: 'latest'})
    assert.deepEqual(liveTags(`API_TAG=${A}\nAPI_TAG=${B}\n`), {api: undefined, web: undefined})
  })
})

const workflow = name => readFileSync(join(root, '.github/workflows', name), 'utf8')

describe('the workflows', () => {
  const step = () => workflow('deploy.yml').split('- name: Refuse to go backwards')[1]
  // the lines of its run: block, up to the first one indented less
  const script = () => {
    const lines = step().split('run: |\n')[1].split('\n')
    const end = lines.findIndex(line => line !== '' && !line.startsWith(' '.repeat(10)))
    return lines.slice(0, end).map(line => line.slice(10)).join('\n')
  }

  test('the check comes after ssh is set up and before anything is copied, with the whole history and no token', () => {
    const text = workflow('deploy.yml')
    const at = name => text.indexOf(name)
    assert.ok(at('- name: Configure SSH') < at('- name: Refuse to go backwards'))
    assert.ok(at('- name: Refuse to go backwards') < at('- name: Upload stack files'))
    assert.match(text, /actions\/checkout@\S+\n\s+with:\n(\s+#.*\n)*\s+fetch-depth: 0\n\s+persist-credentials: false\n/)
  })

  test('its inputs arrive through env, never written into the script', () => {
    assert.doesNotMatch(script(), /\$\{\{/)
    for(const line of ['SERVICE: ${{ inputs.service }}', 'TAG: ${{ inputs.tag }}', 'ROLLBACK: ${{ inputs.rollback }}', 'ATTEMPT: ${{ github.run_attempt }}']) {
      assert.ok(step().includes(line), line)
    }
  })

  test('both callers call it a rollback only for a typed tag, started by hand, on the first attempt', () => {
    for(const name of ['api.yml', 'web.yml']) {
      assert.ok(workflow(name).includes("rollback: ${{ github.event_name == 'workflow_dispatch' && inputs.tag != '' && github.run_attempt == 1 }}"), name)
    }
  })

  // the step as written, in bash as github runs it, with an ssh that runs the remote command here and keeps a copy of
  // what it sent back
  function runStep({env, dotenv, sshFails = false}) {
    const dir = mkdtempSync(join(tmpdir(), 'ckauth-step-'))
    try {
      mkdirSync(join(dir, 'bin'))
      mkdirSync(join(dir, 'app'))
      writeFileSync(join(dir, 'app/.env'), dotenv)
      writeFileSync(join(dir, 'bin/ssh'), `#!/usr/bin/env bash\nset -o pipefail\n${sshFails ? 'exit 255' : `bash -c "\${2//\\/opt\\/ckauth/${join(dir, 'app')}}" | tee '${join(dir, 'sent')}'`}\n`)
      chmodSync(join(dir, 'bin/ssh'), 0o755)
      mkdirSync(join(repo, 'scripts/checks'), {recursive: true})
      writeFileSync(join(repo, 'package.json'), '{"type":"module"}')
      for(const file of ['scripts/deploy-direction.js', 'scripts/checks/deploy-direction.js']) copyFileSync(join(root, file), join(repo, file))
      const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script()], {
        cwd: repo, encoding: 'utf8', env: {PATH: `${join(dir, 'bin')}:${process.env.PATH}`, VPS: 'deploy@server', ...env},
      })
      return {status: result.status, output: result.stdout + result.stderr, sent: existsSync(join(dir, 'sent')) ? readFileSync(join(dir, 'sent'), 'utf8') : ''}
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  }
  const forward = () => ({SERVICE: 'api', TAG: C, GITHUB_SHA: C, ROLLBACK: 'false', ATTEMPT: '1'})
  const dotenv = tag => `POSTGRES_PASSWORD=do-not-print\nAPI_TAG=${tag}\nWEB_TAG=${tag}\n`

  test('the step goes on for a newer commit, and nothing but the two tags leaves the server', () => {
    const {status, output, sent} = runStep({env: forward(), dotenv: dotenv(B)})
    assert.equal(status, 0, output)
    assert.equal(sent, `API_TAG=${B}\nWEB_TAG=${B}\n`)
  })

  test('the step stops an old run, and says what to do', () => {
    const {status, output} = runStep({env: {...forward(), TAG: A, GITHUB_SHA: A}, dotenv: dotenv(B)})
    assert.equal(status, 1, output)
    assert.match(output, /::error::Refusing to deploy:.*Run workflow, tag empty.*type the tag/)
    assert.doesNotMatch(output, /do-not-print/)
  })

  test('the step lets a first-attempt rollback through, and not its re-run', () => {
    const env = {...forward(), TAG: A, ROLLBACK: 'true'}
    assert.equal(runStep({env, dotenv: dotenv(B)}).status, 0)
    assert.equal(runStep({env: {...env, ATTEMPT: '2'}, dotenv: dotenv(B)}).status, 1)
  })

  test('the step fails when the server or git cannot be read', () => {
    // the server can't be reached
    assert.notEqual(runStep({env: forward(), dotenv: dotenv(B), sshFails: true}).status, 0)
    // no tag line at all: grep answers 1
    assert.notEqual(runStep({env: forward(), dotenv: 'POSTGRES_PASSWORD=x\n'}).status, 0)
    // one line only
    assert.equal(runStep({env: forward(), dotenv: `API_TAG=${B}\n`}).status, 1)
  })
})
