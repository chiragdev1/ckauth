// every route without a rate limit is listed here with its reason, so a new one can't slip in unnoticed. codeql finds such routes
// too, but it doesn't know this app's limiter and names nearly every route, so its findings about them are only counted
// (scripts/proof/codeql.js), and this list is the real check.
// used by scripts/check-repo.js; its own tests are unlimited-routes.test.js

const READ = 'reads the signed-in person\'s own data: no password, email, token or audit event'
const ADMIN_READ = 'a read, for an admin who typed a code'
const LEADS_TO_GET = 'only redirects to the get, which is limited'
const PREFLIGHT = 'sets the cross-origin headers; the route behind it is limited'
const PUBLIC_DOCUMENT = 'a small public document, the same for everybody and read from memory'
const DEV = 'never mounted in production'

export const UNLIMITED = {
  'src/app/auth/routes.ts': {
    'post /logout': 'signing out must always work (src/app/middlewares/rate-limit.ts)',
    'get /me': READ,
    'get /sessions': READ,
    'delete /sessions': 'ends the person\'s own sessions, and a second call finds none to end',
    'delete /sessions/:id': 'the same: each session ends once',
    'get /apps': READ,
  },
  'src/app/admin/routes.ts': {
    'get /stats': ADMIN_READ, 'get /users': ADMIN_READ, 'get /activity': ADMIN_READ, 'get /apps': ADMIN_READ, 'get /apps/:id': ADMIN_READ,
  },
  'src/app/oauth/routes.ts': {
    'post /authorize': LEADS_TO_GET,
    'post /logout': LEADS_TO_GET,
    'post /logout/confirm': 'signing out must always work, like /auth/logout',
    'all /token': PREFLIGHT, 'all /revoke': PREFLIGHT, 'all /userinfo': PREFLIGHT,
  },
  'src/app/oidc/routes.ts': { 'get /openid-configuration': PUBLIC_DOCUMENT, 'get /jwks.json': PUBLIC_DOCUMENT },
  'src/app/health/routes.ts': { 'get /health': 'the deploy and the uptime check ask it all day' },
  'src/app/dev/routes.ts': { 'get /emails': DEV, 'get /emails/:id': DEV, 'get /outbox': DEV },
}

// sources: Map of path → text for every routes.ts. index: the text of src/app/index.ts
export function checkUnlimitedRoutes(sources, allowed = UNLIMITED, index) {
  const failures = []
  for(const [file, source] of sources) {
    const listed = allowed[file] ?? {}
    const found = new Set()
    let read = 0
    for(const [, method, route, rest] of source.matchAll(/^\w+\.(get|post|patch|put|delete|all)\('([^']+)', (.*)$/gm)) {
      read++
      if(/rateLimits\.\w+/.test(rest)) continue
      const name = `${method} ${route}`
      found.add(name)
      if(!Object.hasOwn(listed, name)) failures.push(`${file}: "${name}" has no rate limit. add one, or list it with the reason in scripts/checks/unlimited-routes.js`)
    }
    // a route written any other way (split over lines, .route(), another quote) would be skipped
    const written = (source.match(/\.(get|post|patch|put|delete|all|route)\(/g) ?? []).length
    if(read !== written) failures.push(`${file}: ${written} routes, of which the rate-limit check could read ${read}: keep each on one line as router.<method>('path', …)`)
    for(const name of Object.keys(listed)) if(!found.has(name)) failures.push(`scripts/checks/unlimited-routes.js lists "${name}" of ${file}, which has a limit now or is gone`)
  }
  // the app itself has one: anything else belongs in a routes.ts, where it is read
  for(const [, method, route] of (index ?? '').matchAll(/\bapp\.(get|post|patch|put|delete|all|route)\(\s*['"`]([^'"`]*)/g)) {
    if(`${method} ${route}` !== 'get /') failures.push(`src/app/index.ts: "${method} ${route}" belongs in a routes.ts, where its rate limit is checked`)
  }
  for(const file of Object.keys(allowed)) if(!sources.has(file)) failures.push(`scripts/checks/unlimited-routes.js lists ${file}, which is gone`)
  return failures
}
