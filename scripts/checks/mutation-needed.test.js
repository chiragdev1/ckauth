// when mutation testing may be skipped, and the job that decides it, run as proof.yml runs it on a little git history
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import config from '../proof/stryker.config.js'
import { mutationReasons } from './mutation-needed.js'

const root = fileURLToPath(new URL('../../', import.meta.url))
const workflow = readFileSync(join(root, '.github/workflows/proof.yml'), 'utf8')
const reasons = (...changed) => mutationReasons(changed, config.tap.testFiles)

describe('mutationReasons', () => {
  test('the code it changes, the tests it runs, what they share and its setup all count', () => {
    for(const file of ['src/app/oauth/grant.ts', 'src/app/oidc/keys.ts', 'test/oidc.test.ts', 'test/connected-apps.test.ts', 'test/helpers.ts', 'test/env.ts', 'scripts/proof/survivors.js', 'scripts/proof/stryker.config.js', '.github/workflows/proof.yml', 'package.json', 'pnpm-lock.yaml']) {
      assert.deepEqual(reasons('README.md', file), [file])
    }
  })

  test('the rest does not', () => {
    assert.deepEqual(reasons('src/app/auth/routes.ts', 'test/sign-in-limits.test.ts', 'frontend/src/app.tsx', 'frontend/package.json', 'deploy/deploy.sh', '.github/workflows/deploy.yml', 'scripts/proof/zap.js', 'docs/src/app/oauth/x.md'), [])
  })
})

describe('the tests it runs', () => {
  // the ones stryker.config.js leaves out on purpose: slow proofs, or a count of the whole program's output
  const leftOut = ['oauth-authorize-fuzz', 'oidc-generated', 'oidc-log-search', 'oidc-races']

  // a test it isn't given can't catch anything, and the change it would have caught looks like one nobody checks
  test('every oauth and oidc test is on its list, or left out on purpose', () => {
    const all = readdirSync(join(root, 'test')).filter(file => /^(oauth|oidc).*\.test\.ts$/.test(file)).map(file => `test/${file}`)
    const listed = config.tap.testFiles.filter(file => /^test\/(oauth|oidc)/.test(file))
    assert.deepEqual([...listed, ...leftOut.map(name => `test/${name}.test.ts`)].sort(), all.sort())
  })
})

describe('the job', () => {
  let repo, git
  before(() => {
    repo = mkdtempSync(join(tmpdir(), 'ckauth-mutation-'))
    git = (...args) => execFileSync('git', args, {cwd: repo, encoding: 'utf8', env: {PATH: process.env.PATH, HOME: repo, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test'}})
    git('init', '--quiet', '-b', 'main')
    commit({'README.md': 'a', 'src/app/oauth/moved.ts': 'the same text before and after, so git could call it a rename'})
  })
  after(() => rmSync(repo, {recursive: true, force: true}))

  function commit(files, removed = []) {
    for(const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, file)), {recursive: true})
      writeFileSync(join(repo, file), text)
    }
    for(const file of removed) rmSync(join(repo, file))
    git('add', '-A')
    git('commit', '--quiet', '--allow-empty', '-m', 'change')
  }
  function run(event) {
    const output = join(repo, '.git/output')
    writeFileSync(output, '')
    const {status, stdout, stderr} = spawnSync(process.execPath, [join(root, 'scripts/proof/mutation-needed.js')], {cwd: repo, encoding: 'utf8', timeout: 20_000, env: {PATH: process.env.PATH, EVENT: event, GITHUB_OUTPUT: output}})
    return {status, stdout, stderr, output: readFileSync(output, 'utf8')}
  }

  test('with nothing to compare with it fails, and says nothing', () => {
    const {status, output} = run('pull_request')
    assert.notEqual(status, 0)
    assert.equal(output, '')
  })

  test('a pull request that changes no file fails too', () => {
    commit({})
    assert.match(run('pull_request').stderr, /comparison went wrong/)
  })

  test('a docs change skips them on a pull request, and never on another event', () => {
    commit({'README.md': 'b'})
    assert.equal(run('pull_request').output, 'run=false\n')
    for(const event of ['schedule', 'workflow_dispatch', '']) assert.equal(run(event).output, 'run=true\n', event)
  })

  test('a change of the oauth code runs them, and so does moving a file away', () => {
    commit({'src/app/oauth/grant.ts': 'x'})
    assert.equal(run('pull_request').output, 'run=true\n')
    commit({'src/app/moved.ts': 'the same text before and after, so git could call it a rename'}, ['src/app/oauth/moved.ts'])
    assert.equal(run('pull_request').output, 'run=true\n')
  })

  test('a line break in a file name cannot start a line of the log', () => {
    commit({'src/app/oauth/a\n::error::b.ts': 'x'})
    const {output, stdout} = run('pull_request')
    assert.equal(output, 'run=true\n')
    assert.doesNotMatch(stdout, /^::/m)
  })
})

describe('proof.yml', () => {
  test('the mutation job waits for the answer, which comes with the commit before', () => {
    const job = name => workflow.split(`\n  ${name}:\n`)[1].split(/\n  [a-z-]+:\n/)[0]
    assert.match(job('mutate'), /needs: mutation-needed\n\s+if: needs\.mutation-needed\.outputs\.run == 'true'\n/)
    assert.match(job('mutation-needed'), /run: \$\{\{ steps\.decide\.outputs\.run \}\}/)
    assert.match(job('mutation-needed'), /fetch-depth: 2\n/)
    assert.match(job('mutation-needed'), /id: decide\n\s+env:\n\s+EVENT: \$\{\{ github\.event_name \}\}\n\s+run: node scripts\/proof\/mutation-needed\.js\n/)
  })

  test('every file of the code is in exactly one part', () => {
    const parts = [...workflow.matchAll(/- \{ name: [a-z]+, files: "([^"]+)" \}/g)].flatMap(match => match[1].split(','))
    assert.ok(parts.includes('oidc/*'))
    const oauth = readdirSync(join(root, 'src/app/oauth')).filter(file => file.endsWith('.ts')).map(file => `oauth/${file.slice(0, -3)}`)
    assert.deepEqual(parts.filter(part => part !== 'oidc/*').sort(), oauth.sort())
  })
})
