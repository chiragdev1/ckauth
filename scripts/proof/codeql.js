// counts codeql's open findings of high or critical severity on this branch, leaving out the ones explained below, which were
// each read (docs/specs/07-proof.md, P10), and expecting exactly as many of each. the log is public, so it says how many are
// left and never which: those are in the repo's private Security tab. runs in .github/workflows/proof.yml, with GH_TOKEN and REF
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

import { unansweredFindings } from '../checks/proof-answers.js'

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
  {rule: 'js/disabling-certificate-validation', file: 'scripts/proof/conformance.js', count: 1, why: 'talks only to the conformance suite in the same runner, whose certificate is its own'},
  {rule: 'js/incomplete-multi-character-sanitization', file: 'scripts/docs-artifact/build.js', count: 1, why: 'makes search text from this repo\'s own docs; it guards nothing'},
  {rule: 'js/xss-through-dom', file: 'scripts/docs-artifact/template.html', count: 1, why: 'the links are from this repo\'s own docs, and the address always starts with the repo\'s'},
]
for(const { file } of explained) if(!existsSync(file)) throw new Error(`codeql.js explains a file that's gone: ${file}`)

const { GITHUB_REPOSITORY: repo, REF: ref } = process.env
// the analysis just uploaded takes a moment to be read
await new Promise(resolve => setTimeout(resolve, 30_000))
const { status, stdout, stderr } = spawnSync('gh', ['api', '--paginate', `repos/${repo}/code-scanning/alerts?state=open&ref=${ref}&per_page=100`, '--jq', '.[] | [.rule.security_severity_level, .rule.id, .most_recent_instance.location.path] | @json'], { encoding: 'utf8' })
if(status !== 0) throw new Error(stderr)
const alerts = stdout.split('\n').filter(Boolean).map(line => JSON.parse(line))
const { serious, left, wrongCount } = unansweredFindings(alerts, explained)
console.log(`open findings: ${alerts.length}. high or critical: ${serious}, of which not explained in scripts/proof/codeql.js: ${left}. explanations whose number of findings changed: ${wrongCount.length}`)
process.exitCode = left || wrongCount.length ? 1 : 0
