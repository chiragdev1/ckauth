// checks that a live site sends the security headers from deploy/ckauth.caddy, on the web app and on the api.
// run after every deploy (.github/workflows/deploy.yml), or by hand: node scripts/check-live-headers.js https://ckauth.chiragdev.com
// no dependencies, so the deploy job can run it without installing anything. exits 1 on any failure
const site = process.argv[2]?.replace(/\/$/, '')
if (!site) {
  console.error('usage: node scripts/check-live-headers.js https://<domain>')
  process.exit(2)
}

// each rule: a header, and what its value must satisfy (a header that must be absent checks for null)
const rules = [
  ['strict-transport-security', value => Number(value?.match(/max-age=(\d+)/)?.[1] ?? 0) >= 31536000, 'HSTS for at least a year'],
  ['x-content-type-options', value => value === 'nosniff', 'nosniff'],
  ['x-frame-options', value => value === 'DENY', 'DENY'],
  ['referrer-policy', value => value === 'no-referrer', 'no-referrer (links carry tokens)'],
  ['permissions-policy', value => /camera=\(\)/.test(value ?? ''), 'camera, microphone and location off'],
  ['content-security-policy', value => {
    const scriptSrc = value?.match(/script-src ([^;]+)/)?.[1] ?? ''
    return /default-src 'self'/.test(value ?? '') && /frame-ancestors 'none'/.test(value ?? '') && scriptSrc !== '' && !scriptSrc.includes("'unsafe-inline'")
  }, "default-src 'self', frame-ancestors 'none', no inline scripts"],
  ['server', value => value === null, 'absent (no server name or version)'],
  ['x-powered-by', value => value === null, 'absent (no framework name)'],
]

const failures = []
for (const path of ['/', '/api/']) {
  let response
  try {
    response = await fetch(`${site}${path}`, { redirect: 'manual' })
  } catch (error) {
    failures.push(`${path}: could not fetch (${error.message})`)
    continue
  }
  for (const [name, ok, want] of rules) {
    const value = response.headers.get(name)
    if (!ok(value)) failures.push(`${path}: ${name} is ${value === null ? 'missing' : `"${value}"`}, want ${want}`)
  }
}

// headers that differ by path (deploy/ckauth.caddy, frontend/Caddyfile): cross-origin isolation everywhere except the
// sign-in chain, which popup sign-in needs (docs/OIDC.md, rule 9); images made to be shown on other sites; one url per page
const pathRules = [
  ['/', 'cross-origin-opener-policy', value => value === 'same-origin', 'same-origin'],
  ['/', 'cross-origin-resource-policy', value => value === 'same-origin', 'same-origin'],
  ['/api/', 'cross-origin-resource-policy', value => value === 'same-origin', 'same-origin'],
  ['/dashboard', 'cross-origin-opener-policy', value => value === 'same-origin', 'same-origin'],
  ['/sign-in', 'cross-origin-opener-policy', value => value === null, 'absent (popup sign-in)'],
  ['/authorize/consent', 'cross-origin-opener-policy', value => value === null, 'absent (popup sign-in)'],
  ['/email/logo.png', 'cross-origin-resource-policy', value => value === 'cross-origin', 'cross-origin (mail apps load it)'],
  ['/og.png', 'cross-origin-resource-policy', value => value === 'cross-origin', 'cross-origin (link previews load it)'],
]
for (const [path, name, ok, want] of pathRules) {
  try {
    const value = (await fetch(`${site}${path}`, { redirect: 'manual' })).headers.get(name)
    if (!ok(value)) failures.push(`${path}: ${name} is ${value === null ? 'missing' : `"${value}"`}, want ${want}`)
  } catch (error) {
    failures.push(`${path}: could not fetch (${error.message})`)
  }
}
try {
  const response = await fetch(`${site}/index.html`, { redirect: 'manual' })
  const location = response.headers.get('location')
  if (response.status !== 301 || location !== '/') failures.push(`/index.html: ${response.status} to ${location ?? 'nowhere'}, want 301 to / (one url per page)`)
} catch (error) {
  failures.push(`/index.html: could not fetch (${error.message})`)
}

// sign in with ckauth's seven public addresses reach the api, and nothing beside them does (docs/specs/02-public-routes.md).
// one request each that a mounted route answers with something other than 404, so the check works with the feature on or
// off. the web container marks its own 404 page noindex (frontend/Caddyfile); the api never sends that header
const stranger = 'https://check-live-headers.invalid'
const fromWeb = response => response.headers.get('x-robots-tag') === 'noindex'
const form = { method: 'POST', headers: { origin: stranger, 'content-type': 'application/x-www-form-urlencoded' }, body: 'check=1' }
const oidcRequests = [
  ['/.well-known/openid-configuration', {}],
  ['/.well-known/jwks.json', {}],
  ['/oauth/authorize', {}],
  ['/oauth/logout', {}],
  ['/oauth/userinfo', { headers: { origin: stranger } }],
  ['/oauth/token', form],
  ['/oauth/revoke', form],
]
const answered = []
const missing = []
for (const [path, options] of oidcRequests) {
  try {
    const response = await fetch(`${site}${path}`, { redirect: 'manual', ...options })
    if (fromWeb(response)) failures.push(`${path}: answered by the web app, want the api (deploy/ckauth.caddy, @oidc)`)
    ;(response.status === 404 ? missing : answered).push(path)
    if (response.headers.get('strict-transport-security') === null) failures.push(`${path}: strict-transport-security is missing`)
    if (['/oauth/authorize', '/oauth/logout'].includes(path) && response.headers.get('cross-origin-opener-policy') !== null) {
      failures.push(`${path}: cross-origin-opener-policy must be absent (popup sign-in)`)
    }
    if (options.headers) {
      for (const name of ['access-control-allow-origin', 'access-control-allow-credentials']) {
        if (response.headers.get(name) !== null) failures.push(`${path}: ${name} was sent to an unregistered origin`)
      }
      if (response.status !== 404 && !/\bOrigin\b/i.test(response.headers.get('vary') ?? '')) failures.push(`${path}: Vary must name Origin`)
    }
  } catch (error) {
    failures.push(`${path}: could not fetch (${error.message})`)
  }
}
if (answered.length && missing.length) failures.push(`OIDC_ENABLED is one switch, but ${answered.join(', ')} answered and ${missing.join(', ')} gave 404`)
for (const path of ['/oauth/requests/x', '/oauth/token/x', '/oauth/anything-else', '/.well-known/anything-else']) {
  try {
    if (!fromWeb(await fetch(`${site}${path}`, { redirect: 'manual' }))) failures.push(`${path}: reached the api, want the web app (deploy/ckauth.caddy, @oidc)`)
  } catch (error) {
    failures.push(`${path}: could not fetch (${error.message})`)
  }
}

for (const failure of failures) console.log(`  FAIL  ${failure}`)
console.log(`security headers: ${failures.length} failed (${site}, / and /api/, ${pathRules.length + 1} per-path checks; sign in with ckauth is ${answered.length ? 'on' : 'off'})`)
process.exit(failures.length ? 1 : 0)
