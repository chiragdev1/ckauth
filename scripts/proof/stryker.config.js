// mutation testing of sign in with ckauth (docs/specs/07-proof.md, P9): stryker changes the code in many small ways, one at a
// time, and a change no test notices is a rule nobody checks. run on github, in parts (.github/workflows/proof.yml):
//   pnpm test:only oidc                     first: it makes the test databases
//   MUTATE=src/app/oauth/grant.ts NODE_TEST_CONTEXT=stryker pnpm exec stryker run scripts/proof/stryker.config.js
import { readdirSync } from 'node:fs'

// what drives the code of src/app/oauth and src/app/oidc. the quickest and closest first: a mutant dies at its first failure.
// not the slow proofs, whose job is another one (races, generated input), nor those that count on the whole program's output
const first = ['oauth-edges', 'oidc-keys', 'oidc-rs256', 'oidc', 'app-addresses', 'oauth-token', 'oauth-authorize', 'oauth-consent', 'oauth-userinfo', 'oauth-revoke', 'oauth-logout', 'oauth-browser-apps', 'oauth-app-locks', 'admin-apps', 'connected-apps', 'oauth-schema']
const files = first.map(name => `test/${name}.test.ts`)
const present = new Set(readdirSync(new URL('../../test/', import.meta.url)))
for(const name of first) if(!present.has(`${name}.test.ts`)) throw new Error(`stryker.config: no test/${name}.test.ts`)

export default {
  mutate: (process.env.MUTATE ?? 'src/app/oauth/*.ts,src/app/oidc/*.ts').split(','),
  testRunner: 'tap',
  plugins: ['@stryker-mutator/tap-runner'],
  tap: {
    testFiles: files,
    // the way package.json's "test" starts them. NODE_TEST_CONTEXT is what makes test/env.ts claim a database
    nodeArgs: ['--import', 'tsx', '--import', './test/env.ts', '--test-reporter=tap', '-r', '{{hookFile}}', '{{testFile}}'],
    forceBail: true,
  },
  coverageAnalysis: 'perTest',
  // each needs a database of its own, and there are four
  concurrency: 4,
  // long: a timeout counts as caught, and a slow machine must not catch what the tests didn't
  timeoutMS: 120_000,
  reporters: ['clear-text', 'json'],
  clearTextReporter: { logTests: false, allowColor: false, reportTests: false, reportScoreTable: true },
  jsonReporter: { fileName: 'reports/mutation.json' },
  tempDirName: '.stryker-tmp',
  ignorePatterns: ['frontend', 'coverage', 'dist', 'test-results', 'playwright-report', '.docs-artifact', 'perf-data', 'docs', '.claude'],
  // text of messages and comments isn't a rule; the tests check it where it is one
  checkers: [],
}
