// counts codeql's findings of high or critical severity in the whole code, leaving out the ones explained below, which were
// each read (docs/specs/07-proof.md, P10), and expecting exactly as many of each. the log is public, so it says how many are
// left and never which. to see which, run codeql on your own machine: only a run of main, the weekly one included, is sent to
// the repo's private Security tab, as a branch's findings could be shown on its public pull request. runs in .github/workflows/proof.yml:
//   node scripts/proof/codeql.js <the folder the analyze step wrote its .sarif files to>
// the files and not github's list of alerts, which on a pull request holds only those in the lines it changes
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { findingsIn, unansweredFindings } from '../checks/proof-answers.js'

// rule, file, how many, and why it's not a problem. codeql knows neither this app's limiter (a function that makes one) nor its
// guard against other sites' posts. a route it names for having no limit is judged by scripts/checks/unlimited-routes.js, which
// lists each one: codeql names limited routes too, and only the first line of admin's
const explained = [
  {rule: 'js/missing-rate-limiting', file: 'src/app/auth/routes.ts', count: 12, why: 'limited after authenticateToken, by person. those without a limit take no password, send no email and need a live session; a made-up token fails its signature check before any query'},
  {rule: 'js/missing-rate-limiting', file: 'src/app/admin/routes.ts', count: 1, why: 'the same: every write has adminWritePerUser, and a read needs an admin who typed a code'},
  {rule: 'js/missing-rate-limiting', file: 'src/app/oauth/routes.ts', count: 7, why: 'every route that does work is limited, some after the caller has proved who they are. posts to /authorize and /logout only redirect to the get, which counts them'},
  {rule: 'js/missing-token-validation', file: 'src/app/index.ts', count: 1, why: 'refuseCrossSite is the csrf guard: the cookies are SameSite=Lax, and a post from any other origin is refused (test/cross-site.test.ts)'},
  {rule: 'js/insufficient-password-hash', file: 'src/app/auth/utils/tokens.ts', count: 1, why: 'hashes 32 random bytes, never a password. passwords use bcrypt'},
  {rule: 'js/insufficient-password-hash', file: 'test/helpers.ts', count: 1, why: 'the same hash, in the tests'},
  {rule: 'js/insufficient-password-hash', file: 'src/app/auth/utils/known-browser.ts', count: 1, why: 'an hmac, with a key only the server has, of the stored bcrypt hash, never of a password. it only tells whether the password has changed since'},
  {rule: 'js/insufficient-password-hash', file: 'test/sign-in-limits.test.ts', count: 1, why: 'the same mark, in its tests'},
  {rule: 'js/disabling-certificate-validation', file: 'scripts/proof/conformance.js', count: 1, why: 'talks only to the conformance suite in the same runner, whose certificate is its own'},
  {rule: 'js/incomplete-multi-character-sanitization', file: 'scripts/docs-artifact/build.js', count: 1, why: 'makes search text from this repo\'s own docs; it guards nothing'},
  {rule: 'js/xss-through-dom', file: 'scripts/docs-artifact/template.html', count: 1, why: 'the links are from this repo\'s own docs, and the address always starts with the repo\'s'},
]
for(const { file } of explained) if(!existsSync(file)) throw new Error(`codeql.js explains a file that's gone: ${file}`)

const folder = process.argv[2]
const files = folder ? readdirSync(folder).filter(name => name.endsWith('.sarif')) : []
if(!files.length) throw new Error('no .sarif file to read: give the folder the analyze step wrote to')
const findings = files.flatMap(name => {
  const text = readFileSync(path.join(folder, name), 'utf8')
  let sarif
  // a parse error quotes the text around it, and this log is public
  try { sarif = JSON.parse(text) } catch { throw new Error('a .sarif file is not json') }
  return findingsIn(sarif)
})
const { serious, left, wrongCount } = unansweredFindings(findings, explained)
console.log(`findings: ${findings.length}. high or critical: ${serious}, of which not explained in scripts/proof/codeql.js: ${left}. explanations whose number of findings changed: ${wrongCount.length}`)
process.exitCode = left || wrongCount.length ? 1 : 0
