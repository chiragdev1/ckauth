// counts codeql's open findings of high or critical severity on this branch, leaving out the ones explained below, which were
// each read (docs/specs/07-proof.md, P10). the log is public, so it says how many are left and never which: those are in the
// repo's private Security tab. runs in .github/workflows/proof.yml, with GH_TOKEN and REF
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

// rule, file, and why it's not a problem. codeql knows neither this app's limiter (a function that makes one) nor its guard
// against other sites' posts
const explained = [
  ['js/missing-rate-limiting', 'src/app/auth/routes.ts', 'limited after authenticateToken, by person. those without a limit take no password, send no email and need a live session; a made-up token fails its signature check before any query'],
  ['js/missing-rate-limiting', 'src/app/admin/routes.ts', 'the same: every write has adminWritePerUser, and a read needs an admin who typed a code'],
  ['js/missing-rate-limiting', 'src/app/oauth/routes.ts', 'every route that does work is limited, some after the caller has proved who they are. posts to /authorize and /logout only redirect to the get, which counts them'],
  ['js/missing-token-validation', 'src/app/index.ts', 'refuseCrossSite is the csrf guard: the cookies are SameSite=Lax, and a post from any other origin is refused (test/cross-site.test.ts)'],
  ['js/insufficient-password-hash', 'src/app/auth/utils/tokens.ts', 'hashes 32 random bytes, never a password. passwords use bcrypt'],
  ['js/insufficient-password-hash', 'test/helpers.ts', 'the same hash, in the tests'],
  ['js/disabling-certificate-validation', 'scripts/proof/conformance.js', 'talks only to the conformance suite in the same runner, whose certificate is its own'],
  ['js/incomplete-multi-character-sanitization', 'scripts/docs-artifact/build.js', 'makes search text from this repo\'s own docs; it guards nothing'],
  ['js/xss-through-dom', 'scripts/docs-artifact/template.html', 'the links are from this repo\'s own docs, and the address always starts with the repo\'s'],
]
for(const [, file] of explained) if(!existsSync(file)) throw new Error(`codeql.js explains a file that's gone: ${file}`)

const { GITHUB_REPOSITORY: repo, REF: ref } = process.env
// the analysis just uploaded takes a moment to be read
await new Promise(resolve => setTimeout(resolve, 30_000))
const { status, stdout, stderr } = spawnSync('gh', ['api', '--paginate', `repos/${repo}/code-scanning/alerts?state=open&ref=${ref}&per_page=100`, '--jq', '.[] | [.rule.security_severity_level, .rule.id, .most_recent_instance.location.path] | @json'], { encoding: 'utf8' })
if(status !== 0) throw new Error(stderr)
const alerts = stdout.split('\n').filter(Boolean).map(line => JSON.parse(line))
const serious = alerts.filter(([severity]) => ['high', 'critical'].includes(severity))
const left = serious.filter(([, rule, file]) => !explained.some(each => each[0] === rule && each[1] === file))
console.log(`open findings: ${alerts.length}. high or critical: ${serious.length}, of which explained in scripts/proof/codeql.js: ${serious.length - left.length}. left to answer: ${left.length}`)
process.exitCode = left.length ? 1 : 0
