// whether a pull request can change what mutation testing finds (docs/specs/07-proof.md, P9): only the code it changes, the
// tests it runs and its own setup. anything else, a shared helper in src/ included, waits for the weekly run, which is always
// complete. used by scripts/proof/mutation-needed.js
const SETUP = [
  '.github/workflows/proof.yml',
  // stryker's own version, and the libraries the code relies on
  'package.json',
  'pnpm-lock.yaml',
  'scripts/checks/mutation-needed.js',
  'scripts/checks/proof-answers.js',
  'scripts/proof/mutation-needed.js',
  'scripts/proof/mutation-score.js',
  'scripts/proof/stryker.config.js',
  'scripts/proof/survivors.js',
]

// testFiles: the ones stryker runs, from its config. a file in test/ that isn't a test itself is shared by them
export function mutationReasons(changed, testFiles) {
  return changed.filter(file =>
    file.startsWith('src/app/oauth/') || file.startsWith('src/app/oidc/')
    || SETUP.includes(file) || testFiles.includes(file)
    || (file.startsWith('test/') && !file.endsWith('.test.ts')))
}
