// repo-wide pre-PR rules that no compiler checks: secrets, the security rules in CLAUDE.md, files that must change together.
// run by scripts/check-pr.js; compares the branch with origin/main (main if there's no remote). exits 1 on any failure; warnings don't fail
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { checkBetaBadge } from './checks/beta-badge.js'
import { findOidcFlags, scopeOf } from './checks/oidc-flags.js'
import { checkOidcProof } from './checks/oidc-proof.js'
import { checkOidcRoutes } from './checks/oidc-routes.js'
import { checkSecondFactorEnrolment } from './checks/second-factor.js'
import { checkUnlimitedRoutes } from './checks/unlimited-routes.js'
import { checkSpecs } from './checks/specs.js'
import { checkSecurityTxt } from './checks/security-txt.js'
import { checkSessionLength } from './checks/session-length.js'
import { checkLogMessages } from './checks/log-messages.js'
import { checkConfirmedSession } from './checks/confirmed-session.js'
import { checkEmailSending } from './checks/email-sending.js'
import { checkPhotoDeletions } from './checks/photo-deletions.js'
import { breaks } from './proof/break-list.js'

const failures = []
const warnings = []
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })

// origin/main when it exists: a local main nobody has pulled lags behind and makes merged work look like this branch's
const hasOriginMain = (() => { try { git('rev-parse', '--verify', '--quiet', 'origin/main'); return true } catch { return false } })()
const base = git('merge-base', 'HEAD', hasOriginMain ? 'origin/main' : 'main').trim()
// committed and uncommitted changes, so it works before and after the last commit
const changed = new Set([...git('diff', '--name-only', base).split('\n'), ...git('ls-files', '--others', '--exclude-standard').split('\n')].filter(Boolean))
const changedUnder = prefix => [...changed].some(file => file.startsWith(prefix))
const tracked = git('ls-files').split('\n').filter(Boolean)

// secrets: the shapes of the keys this project uses, plus the usual suspects. only added lines are checked
const secretPatterns = [
  [/\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{8,}/, 'Resend API key'],
  [/\bprivate_[A-Za-z0-9+/=]{20,}/, 'ImageKit private key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key'],
  [/\bckauth_secret_[0-9a-f]{64}\b/, 'secret of a Sign in with CKAuth app'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, 'GitHub token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'JWT'],
  [/postgres(ql)?:\/\/[^:\s]+:(?!postgres@)[^@\s]{6,}@(?!localhost|db[:/])/, 'database URL with a real password'],
]
const added = git('diff', base, '--unified=0', '--no-color').split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++'))
for(const line of added) {
  for(const [pattern, name] of secretPatterns) {
    if(pattern.test(line)) failures.push(`possible ${name} added: ${line.slice(0, 80)}`)
  }
}
for(const file of tracked) {
  if(/(^|\/)\.env$|\.env\.(?!sample$)[^/]*$/.test(file)) failures.push(`${file} is tracked; env files hold secrets`)
}

// the security rules in CLAUDE.md that a grep can enforce
const apiSources = tracked.filter(file => file.startsWith('src/') && file.endsWith('.ts') && existsSync(file))
for(const file of apiSources) {
  const source = readFileSync(file, 'utf8')
  if(source.includes('bcryptjs')) failures.push(`${file}: use native bcrypt, never bcryptjs`)
  // every jwt.verify names its algorithms (docs/OIDC.md, "Pinning today's algorithm"): an unpinned verify trusts the
  // token's own header to pick the algorithm, which becomes algorithm confusion once a public key exists
  // jose's jwtVerify too, which the oidc code will use. a call is read up to its first ")" at a line end, so options
  // split over several lines still count, and a later call's algorithms can't vouch for this one
  for(const match of source.matchAll(/\b(?:jwt\.verify|jwtVerify)\(/g)) {
    const end = source.indexOf(')\n', match.index)
    const call = source.slice(match.index, end === -1 ? undefined : end)
    if(!call.includes('algorithms')) {
      failures.push(`${file}:${source.slice(0, match.index).split('\n').length}: ${match[0]}…) must name its algorithms`)
    }
  }
  // the api logs through pino (req.log / logger) so every line is JSON with a request id; only the CLIs print
  const mayPrint = file.startsWith('src/scripts/') || file === 'src/db/migrate.ts'
  source.split('\n').forEach((line, index) => {
    if(!mayPrint && /\bconsole\.\w+\(/.test(line)) {
      failures.push(`${file}:${index + 1}: log with req.log or logger (src/utils/logger.ts), never console (CLAUDE.md → Logging)`)
    }
    if(/console\.\w+\(.*\b(password|newPassword|currentPassword|token|refreshToken|accessToken|secret)\b\s*[,)}]/.test(line)) {
      failures.push(`${file}:${index + 1}: logs a password, token or secret`)
    }
    if(file.includes('controller') && /res\.status\(\s*[45]\d\d\s*\)\.json\(/.test(line)) {
      failures.push(`${file}:${index + 1}: errors are thrown as ApiError, not sent with res.status().json()`)
    }
  })
}

// a committed file may only link to committed files: a link to an ignored, local-only doc works on this machine and
// is broken for everyone who clones the repo (and names a file meant to stay private). the docs bundle's list counts too
// "committed" means tracked, or new and not ignored (it will be committed with the change); ignored files are the
// local-only ones (.gitignore and .git/info/exclude)
const committable = [...tracked, ...git('ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean)]
const committableSet = new Set(committable)
const isTracked = target => committableSet.has(target) || committable.some(file => file.startsWith(`${target.replace(/\/$/, '')}/`))
for(const file of committable.filter(name => name.endsWith('.md'))) {
  // fenced code blocks hold examples, not links
  const prose = readFileSync(file, 'utf8').replace(/^```[\s\S]*?^```/gm, '')
  for(const match of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1].split('#')[0]
    if(!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), decodeURIComponent(target)))
    if(!isTracked(resolved)) failures.push(`${file}: links to ${target}, which isn't committed (local-only or missing)`)
  }
  // naming one in backticks leaks it too. only a path that exists here but isn't committed counts, so an example name
  // like `<name>.md` or a doc still to be written doesn't trip it
  for(const match of prose.matchAll(/`([\w./-]+\.md)`/g)) {
    const candidates = [match[1], path.posix.join(path.posix.dirname(file), match[1])].map(candidate => path.posix.normalize(candidate))
    if(candidates.some(candidate => existsSync(candidate) && !isTracked(candidate))) {
      failures.push(`${file}: names ${match[1]}, a local-only file (keep local docs out of committed files)`)
    }
  }
}
for(const match of readFileSync('scripts/docs-artifact/build.js', 'utf8').matchAll(/\bpath: '([^']+)'/g)) {
  if(!isTracked(match[1])) failures.push(`scripts/docs-artifact/build.js: bundles ${match[1]}, which isn't committed (local-only docs go in local-docs.json)`)
}

// docs/API.md's rate-limit table must say what the code does: the same endpoints, limits, windows, keys and
// failures-only counting. the code side is rebuilt from rate-limit.ts and every routes.ts, mounted as src/app/index.ts says
const limiterSource = readFileSync('src/app/middlewares/rate-limit.ts', 'utf8')
const windows = { 'MINUTE': 'minute', '15 * MINUTE': '15 min', 'HOUR': 'hour' }
const keyKinds = { ipKey: 'ip', ipAndOriginKey: 'ip', visitKey: 'ip', emailKey: 'email', emailFromKey: 'email and ip', browserOrEmailFromKey: 'browser, or email and ip', userKey: 'user', clientOrPersonKey: 'client, public by ip', clientIpKey: 'client and ip' }
// a limiter that skips one kind of browser counts the other
const browsersCounted = { isKnownBrowser: 'new', isNewBrowser: 'known' }
const limiters = new Map([...limiterSource.matchAll(/^\s+(\w+): createRateLimiter\(\{([^}]*)\}\)/gm)].map(([, name, options]) => [name, {
  window: windows[options.match(/windowMs: ([^,]+)/)?.[1].trim()] ?? `unknown window in ${name}`,
  limit: Number(options.match(/limit: (\d+)/)?.[1]),
  key: keyKinds[options.match(/key: (\w+)/)?.[1] ?? 'ipKey'],
  failuresOnly: /failuresOnly: true/.test(options),
  successesOnly: /successesOnly: true/.test(options),
  browsers: options.match(/skip: (\w+)/) ? browsersCounted[options.match(/skip: (\w+)/)[1]] ?? `unknown skip in ${name}` : undefined,
}]))
const mounts = Object.fromEntries([...readFileSync('src/app/index.ts', 'utf8').matchAll(/app\.use\('(\/[\w.-]+)', (?:\w+, )*(\w+Router)\)/g)].map(([, prefix, router]) => [router, prefix]))
const describeLimit = ({window, limit, key, failuresOnly, successesOnly, browsers}) => `${limit}/${window}/${key}${browsers ? `/${browsers} browsers` : ''}${failuresOnly ? '/failures' : ''}${successesOnly ? '/successes' : ''}`
const codeLimits = new Set()
let limiterUses = 0
let limiterUsesRead = 0
for(const file of tracked.filter(name => /^src\/app\/[^/]+\/routes\.ts$/.test(name))) {
  limiterUses += (readFileSync(file, 'utf8').match(/rateLimits\.\w+/g) ?? []).length
  for(const [, router, method, route, middleware] of readFileSync(file, 'utf8').matchAll(/^(\w+)\.(get|post|patch|put|delete)\('([^']+)', (.*)$/gm)) {
    for(const [, name] of middleware.matchAll(/rateLimits\.(\w+)/g)) {
      limiterUsesRead++
      const limiter = limiters.get(name)
      if(!limiter) { failures.push(`${file}: rateLimits.${name} isn't defined in rate-limit.ts`); continue }
      codeLimits.add(`${method.toUpperCase()} ${mounts[router] ?? `(unmounted ${router})`}${route} ${describeLimit(limiter)}`)
    }
  }
}
const apiDoc = readFileSync('docs/API.md', 'utf8')
const docLimits = new Set()
for(const [, endpoints, limitText, perText] of apiDoc.slice(apiDoc.indexOf('### Rate limits'), apiDoc.indexOf('\n---', apiDoc.indexOf('### Rate limits'))).matchAll(/^\| ((?:`[A-Z]+ \/[^`]+`(?: and )?)+) \| ([^|]+) \| ([^|]+) \|$/gm)) {
  const window = limitText.match(/per (15 min|hour|minute)/)?.[1] ?? `unparsed "${limitText.trim()}"`
  const key = /^IP/.test(perText) ? 'ip' : /^Known browser, or email/.test(perText) ? 'browser, or email and ip' : /^Email address and IP/.test(perText) ? 'email and ip' : /^Email/.test(perText) ? 'email' : /^Signed-in/.test(perText) ? 'user' : /^App and IP/.test(perText) ? 'client and ip' : /^App; a public app/.test(perText) ? 'client, public by ip' : `unparsed "${perText.trim()}"`
  const browsers = /^Email address, browsers that are new/.test(perText) ? 'new' : /^Email address, known browsers/.test(perText) ? 'known' : undefined
  const limit = { window, limit: Number(limitText.match(/^(\d+)/)?.[1]), key, browsers, failuresOnly: /failed|wrong password/.test(limitText), successesOnly: /successful/.test(limitText) }
  for(const [, endpoint] of endpoints.matchAll(/`([A-Z]+ \/[^`]+)`/g)) docLimits.add(`${endpoint} ${describeLimit(limit)}`)
}
// a limiter on a route split over lines, or applied with router.use, would otherwise be skipped silently
if(limiterUses !== limiterUsesRead) failures.push(`routes.ts files use rateLimits ${limiterUses} times but the rate-limit check read ${limiterUsesRead}: keep each limited route on one line as router.<method>('path', …)`)
// an empty side means a parser stopped matching (a renamed heading, a reformatted call), not that all is well
if(!codeLimits.size || !docLimits.size) failures.push(`rate-limit check read ${codeLimits.size} limits from the code and ${docLimits.size} from docs/API.md: a parser no longer matches`)
for(const entry of codeLimits) if(!docLimits.has(entry)) failures.push(`docs/API.md rate-limit table is missing or wrong for: ${entry} (limit/window/key from the code)`)
failures.push(...checkUnlimitedRoutes(new Map(tracked.filter(name => /^src\/app\/[^/]+\/routes\.ts$/.test(name)).map(file => [file, readFileSync(file, 'utf8')])), undefined, readFileSync('src/app/index.ts', 'utf8'),
  new Map(tracked.filter(name => /^src\/.*\.ts$/.test(name) && name !== 'src/app/index.ts' && !/^src\/app\/[^/]+\/routes\.ts$/.test(name)).map(file => [file, readFileSync(file, 'utf8')]))))
for(const entry of docLimits) if(!codeLimits.has(entry)) failures.push(`docs/API.md rate-limit table lists ${entry}, which the code doesn't have`)

// docs/OIDC.md rule 27: no trusted, first-party or skip-consent flag, in the schema or in the code. the detector and
// its scope are in checks/oidc-flags.js, with its own tests (oidc-flags.test.js) for what it must and mustn't catch
const rule27Files = committable.filter(file => scopeOf(file) && existsSync(file))
for(const file of rule27Files) {
  for(const {line, name, reason} of findOidcFlags(file, readFileSync(file, 'utf8'))) {
    failures.push(`${file}:${line}: "${name}" ${reason}. No app may skip consent, PKCE, the exact redirect match, scope limits or pairwise ids (docs/OIDC.md, rule 27)`)
  }
}
// an empty scope would pass forever without checking anything: a moved folder or renamed schema must fail here
if(!rule27Files.some(file => file.startsWith('src/app/oidc/')) || !rule27Files.includes('src/db/schema.ts')) {
  failures.push('rule 27 check no longer reads src/app/oidc/ or src/db/schema.ts: fix scopeOf in scripts/checks/oidc-flags.js')
}

// the beta badge goes on every oidc page and nowhere else (CLAUDE.md → Frontend); the rule is in checks/beta-badge.js
const frontendFiles = committable.filter(file => file.startsWith('frontend/src/') && file.endsWith('.tsx') && existsSync(file))
failures.push(...checkBetaBadge(new Map(frontendFiles.map(file => [file, readFileSync(file, 'utf8')]))))

// backups must be gone before the privacy policy says they are, with a day to spare for a missed night
const policyDays = Number(readFileSync('frontend/src/pages/legal.tsx', 'utf8').match(/are kept for at most (\d+) days/)?.[1])
const backupDays = Number(readFileSync('deploy/backup.sh', 'utf8').match(/^KEEP_DAYS=\$\{KEEP_DAYS:-(\d+)\}$/m)?.[1])
if(!(backupDays < policyDays)) {
  failures.push(`deploy/backup.sh keeps backups ${backupDays} days; it must be fewer than the ${policyDays} the privacy policy promises (frontend/src/pages/legal.tsx)`)
}

// the session length the policy and the sign-in page state is production's (checks/session-length.js)
failures.push(...checkSessionLength({
  env: readFileSync('deploy/api.env.sample', 'utf8'),
  policy: readFileSync('frontend/src/pages/legal.tsx', 'utf8'),
  signIn: readFileSync('frontend/src/pages/sign-in.tsx', 'utf8'),
}))

// every log message is one the alerts can read, and each they do read is still logged (checks/log-messages.js). read from
// the folder, so a file not committed yet counts too
const logSources = readdirSync('src', { recursive: true }).filter(file => file.endsWith('.ts')).map(file => `src/${file}`)
const sources = Object.fromEntries(logSources.map(file => [file, readFileSync(file, 'utf8')]))
failures.push(...checkLogMessages(sources))

// a photo is deleted only through the module that tries again (checks/photo-deletions.js)
failures.push(...checkPhotoDeletions(sources))

// an email is sent only through deliver(), which tries again (checks/email-sending.js)
failures.push(...checkEmailSending(sources))

// an admin's confirmation is written only on a new session (checks/confirmed-session.js)
failures.push(...checkConfirmedSession(sources))

// the web Caddyfile's @app list must match the routes in app.tsx, or a route gets a 404 (or a noindex goes missing)
// /dev/… pages are development only (frontend/scripts/check-dist.js fails a build that ships one), so caddy never serves them
const routes = [...readFileSync('frontend/src/app.tsx', 'utf8').matchAll(/path: '(\/[^']+)'/g)].map(match => match[1]).filter(route => !route.startsWith('/dev/')).sort()
const caddyLine = readFileSync('frontend/Caddyfile', 'utf8').match(/@app path ([^\n]+)/)
const caddyRoutes = (caddyLine?.[1] ?? '').split(/\s+/).filter(path => path && path !== '/app.html').sort()
if(routes.join(' ') !== caddyRoutes.join(' ')) {
  failures.push(`frontend/Caddyfile @app (${caddyRoutes.join(' ')}) doesn't match app.tsx routes (${routes.join(' ')})`)
}

// sign in with ckauth's public addresses, and who may read their answers (docs/specs/02-public-routes.md, R1, R2, R9)
failures.push(...checkOidcRoutes({
  siteCaddy: readFileSync('deploy/ckauth.caddy', 'utf8'),
  viteConfig: readFileSync('frontend/vite.config.ts', 'utf8'),
  apiApp: readFileSync('src/app/index.ts', 'utf8'),
  sources: new Map(apiSources.map(file => [file, readFileSync(file, 'utf8')])),
}))

// an admin's second factor is set up on the server only (docs/specs/06-admin-mfa.md): no file of the api may reach the code
// that does it, or a stolen password could enrol the thief's own phone
failures.push(...checkSecondFactorEnrolment(new Map(apiSources.map(file => [file, readFileSync(file, 'utf8')]))))

// where to report a security problem, and until when that can be trusted (docs/specs/08-launch.md, B6)
const securityTxt = 'frontend/public/.well-known/security.txt'
failures.push(...checkSecurityTxt(existsSync(securityTxt) ? readFileSync(securityTxt, 'utf8') : undefined))

// each spec hands on what building it taught (docs/specs/README.md)
failures.push(...checkSpecs(new Map(committable.filter(file => /^docs\/specs\/\d\d-[\w-]+\.md$/.test(file) && existsSync(file)).map(file => [file, readFileSync(file, 'utf8')]))))

// every rule of docs/OIDC.md and every row of the built specs names a test that exists and runs (docs/specs/07-proof.md, P1)
failures.push(...checkOidcProof({
  oidc: readFileSync('docs/OIDC.md', 'utf8'),
  proof: readFileSync('docs/OIDC-PROOF.md', 'utf8'),
  specs: new Map(committable.filter(file => /^docs\/specs\/0[1-69]-[\w-]+\.md$/.test(file)).map(file => [file, readFileSync(file, 'utf8')])),
  read: file => existsSync(file) ? readFileSync(file, 'utf8') : null,
  workflow: existsSync('.github/workflows/proof.yml') ? readFileSync('.github/workflows/proof.yml', 'utf8') : '',
  breaks,
}))

// cross-origin isolation in deploy/ckauth.caddy (docs/OIDC.md, rule 9): COOP on every page except the sign-in chain,
// which popup sign-in needs. every oidc page in app.tsx (/authorize/…) and both sign-in pages must stay outside COOP,
// email icons and the preview image must stay embeddable, and /index.html must redirect. scripts/check-live-headers.js
// checks the same on the live site after each deploy
const siteCaddy = readFileSync('deploy/ckauth.caddy', 'utf8')
const unisolated = (siteCaddy.match(/@isolated not path ([^\n]+)/)?.[1] ?? '').split(/\s+/).filter(Boolean)
const coversPath = (patterns, path) => patterns.some(pattern => pattern.endsWith('/*') ? path.startsWith(pattern.slice(0, -1)) : pattern === path)
const signInChain = ['/sign-in', '/sign-up', ...routes.filter(route => route.startsWith('/authorize'))]
const isolatedChain = signInChain.filter(path => !coversPath(unisolated, path))
if(!/header @isolated Cross-Origin-Opener-Policy "same-origin"/.test(siteCaddy) || isolatedChain.length) {
  failures.push(`deploy/ckauth.caddy: COOP must be set on @isolated and skip the sign-in chain (${isolatedChain.join(', ') || 'COOP line missing'}); popup sign-in breaks otherwise (docs/OIDC.md, rule 9)`)
}
const embeddable = (siteCaddy.match(/@shared path ([^\n]+)/)?.[1] ?? '').split(/\s+/).filter(Boolean)
if(!coversPath(embeddable, '/email/logo.png') || !coversPath(embeddable, '/og.png') || !/header @shared Cross-Origin-Resource-Policy "cross-origin"/.test(siteCaddy)) {
  failures.push('deploy/ckauth.caddy: email icons (/email/*) and /og.png need CORP cross-origin, or mail apps and link previews show broken images')
}
if(!/^\s*redir \/index\.html \/ 301$/m.test(siteCaddy)) failures.push('deploy/ckauth.caddy: /index.html must 301 to / (one url per page, docs/SEO-AUDIT.md C07)')

// caddy must not log one-time tokens: email links carry them in the query, the api's paths in a segment. the site's log
// records every request and the proxy's default log every failed one, so both need the same url filter
const uriFilter = 'request>uri regexp `(\\?).*|(/)[^/?]{32,}` "$1$2:redacted"'
for(const file of ['deploy/ckauth.caddy', 'deploy/edge/Caddyfile']) {
  const blocks = readFileSync(file, 'utf8').split(/^\tlog\b[^\n]*\{$/m).slice(1).map(rest => rest.split(/^\t\}$/m)[0])
  if(!blocks.length || !blocks.every(block => block.split('\n').some(line => line.trim() === uriFilter))) {
    failures.push(`${file}: every log block needs the line ${uriFilter}, or one-time tokens in urls reach the logs`)
  }
}
if(!/^\tlog default \{$/m.test(readFileSync('deploy/edge/Caddyfile', 'utf8'))) failures.push('deploy/edge/Caddyfile: the filter must be on "log default", which is where caddy writes failed requests')

// the api connects as ckauth_api, never as the owner (CLAUDE.md → Deploys): the owner can edit and delete the activity log
// and drop its triggers. the api service's block runs from "  api:" to the next service at the same indent
const composeFile = readFileSync('deploy/compose.yml', 'utf8')
const apiService = composeFile.match(/\n  api:\n([\s\S]*?)(?=\n  [a-z][\w-]*:\n)/)?.[1] ?? ''
const apiDatabaseUrl = apiService.match(/DATABASE_URL:\s*(\S+)/)?.[1] ?? ''
if(!/^postgres(ql)?:\/\/ckauth_api:/.test(apiDatabaseUrl)) {
  failures.push(`deploy/compose.yml: the api service must connect as ckauth_api, not ${apiDatabaseUrl.split(':')[1]?.replace('//', '') || 'nothing'} (CLAUDE.md, least privilege)`)
}

// files that must change together (CLAUDE.md → Workflow)
if(changed.has('src/db/schema.ts') && !changedUnder('drizzle/')) failures.push('schema.ts changed without a migration in drizzle/')
if((changedUnder('src/') || changedUnder('frontend/src/')) && !changed.has('DEVLOG.md')) warnings.push('code changed but DEVLOG.md did not')
if([...changed].some(file => /^src\/app\/[^/]+\/(routes|models)\.ts$/.test(file)) && !changed.has('docs/API.md')) {
  warnings.push('routes or models changed but docs/API.md did not')
}
const featureTouched = [...changed].some(file => file.startsWith('frontend/src/pages/') || /^src\/app\/[^/]+\/routes\.ts$/.test(file))
if(featureTouched && !changed.has('frontend/index.html')) warnings.push('a page or endpoint changed: does the search title/description still match? (frontend/index.html)')
// .claude/CONTEXT.md indexes these files (endpoint matrix, tables, routes, audit actions, limiters, checks); a warning,
// not a failure, since its line numbers are hints and not every edit moves what it indexes
const indexed = [/^src\/app\/[^/]+\/routes\.ts$/, /^src\/db\/schema\.ts$/, /^frontend\/src\/app\.tsx$/, /^src\/app\/auth\/utils\/constants\.ts$/, /^src\/app\/middlewares\/rate-limit\.ts$/, /^scripts\/check-repo\.js$/, /^frontend\/scripts\/check-dist\.js$/]
const indexTouched = [...changed].filter(file => indexed.some(pattern => pattern.test(file)))
if(indexTouched.length && !changed.has('.claude/CONTEXT.md')) warnings.push(`${indexTouched.join(', ')} changed but .claude/CONTEXT.md did not: update its tables`)

for(const warning of warnings) console.log(`  warn  ${warning}`)
for(const failure of failures) console.log(`  FAIL  ${failure}`)
console.log(`repo checks: ${failures.length} failed, ${warnings.length} warnings (${changed.size} files changed since main)`)
process.exit(failures.length ? 1 : 0)
