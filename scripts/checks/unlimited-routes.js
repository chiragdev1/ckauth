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
    'authRouter post /logout': 'signing out must always work (src/app/middlewares/rate-limit.ts)',
    'authRouter get /me': READ,
    'authRouter get /sessions': READ,
    'authRouter delete /sessions': 'ends the person\'s own sessions, and a second call finds none to end',
    'authRouter delete /sessions/:id': 'the same: each session ends once',
    'authRouter get /apps': READ,
  },
  'src/app/admin/routes.ts': {
    'adminRouter get /stats': ADMIN_READ, 'adminRouter get /users': ADMIN_READ, 'adminRouter get /activity': ADMIN_READ,
    'adminRouter get /apps': ADMIN_READ, 'adminRouter get /apps/:id': ADMIN_READ,
  },
  'src/app/oauth/routes.ts': {
    'oauthRouter post /authorize': LEADS_TO_GET,
    'oauthRouter post /logout': LEADS_TO_GET,
    'oauthRouter post /logout/confirm': 'signing out must always work, like /auth/logout',
    'oauthRouter all /token': PREFLIGHT, 'oauthRouter all /revoke': PREFLIGHT, 'oauthRouter all /userinfo': PREFLIGHT,
  },
  'src/app/oidc/routes.ts': { 'wellKnownRouter get /openid-configuration': PUBLIC_DOCUMENT, 'wellKnownRouter get /jwks.json': PUBLIC_DOCUMENT },
  'src/app/health/routes.ts': { 'healthRouter get /health': 'the deploy and the uptime check ask it all day' },
  'src/app/dev/routes.ts': { 'devRouter get /emails': DEV, 'devRouter get /emails/:id': DEV, 'devRouter get /outbox': DEV },
}

// what a routes file may put on its whole router, as written. anything else, a path or a router from another file included,
// could answer requests that this check never sees
const ON_A_ROUTER = {
  'src/app/admin/routes.ts': ['authenticateToken, authorizeRoles(userRolesEnum.ADMIN), requireSecondFactor'],
}

// everything src/app/index.ts may mount, as written. a new one is added here once it has been read
const MOUNTS = [
  'requestLogger',
  '(req, res, next) => publicOidcRoutes.test(req.path) ? next() : parseJson(req, res, next)',
  'cookieParser()',
  "'/auth', refuseCrossSite, authRouter",
  "'/admin', refuseCrossSite, adminRouter",
  "'/metrics', refuseCrossSite, metricsRouter",
  "'/.well-known', wellKnownRouter",
  "'/oauth', oauthRouter",
  "'/dev', devRouter",
  'healthRouter',
  'errorHandler',
]

const METHODS = 'get|post|patch|put|delete|all|options|head'

// a string is matched first, so the "//" in an address stays; so is any escaped character, for the "\/" in a regex
const withoutComments = source => source.replace(/('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\\.)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match, kept) => kept ?? '')

// the arguments of a call, from just after its "(" to the ")" that closes it
function argsFrom(text, start) {
  const args = ['']
  let depth = 0
  for(const [part] of text.slice(start).matchAll(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\\.|[\s\S]/g)) {
    if(depth === 0 && part === ')') break
    if(depth === 0 && part === ',') { args.push(''); continue }
    if('([{'.includes(part)) depth++
    else if(')]}'.includes(part)) depth--
    args[args.length - 1] += part
  }
  return args.map(arg => arg.trim()).filter(Boolean)
}

// every way a line can call one of these, a type in angle brackets included
const callsOf = methods => new RegExp(String.raw`\.(${methods})\s*[(<]`, 'g')

const usesIn = text => [...text.matchAll(/\.use\s*(?:<[^(]*)?\(/g)].map(match => argsFrom(text, match.index + match[0].length))

// a limiter counts only where it runs: before the handler that answers. what follows that handler is for errors
function isLimited(args) {
  const steps = [...args]
  while(/^handle\w*Failure$/.test(steps.at(-1))) steps.pop()
  const handler = steps.findIndex(step => /\.handle[A-Z]/.test(step))
  return steps.slice(0, handler === -1 ? -1 : handler).some(step => /^rateLimits\.\w+$/.test(step))
}

// sources: Map of path → text for every routes.ts. index: the text of src/app/index.ts. others: the same Map for the rest of src
export function checkUnlimitedRoutes(sources, allowed = UNLIMITED, index, others = new Map()) {
  const failures = []
  for(const [file, text] of others) {
    if(new RegExp(String.raw`\b\w+Router\b|\bRouter\s*[(<]|\bexpress\s*\(|\.(${METHODS}|route)\s*(?:<[^(]*)?\(\s*['"\`]/`).test(withoutComments(text))) {
      failures.push(`${file}: makes or uses a router, the app or a route. those belong in a src/app/<area>/routes.ts, where the rate limit is checked`)
    }
  }
  for(const [file, text] of sources) {
    const source = withoutComments(text)
    const listed = allowed[file] ?? {}
    const found = new Set()
    let read = 0
    for(const [, router, method, route, rest] of source.matchAll(new RegExp(String.raw`^(\w+)\.(${METHODS})\('([^']+)', (.*)$`, 'gm'))) {
      read++
      if(isLimited([route, ...argsFrom(rest, 0)])) continue
      const name = `${router} ${method} ${route}`
      found.add(name)
      if(!Object.hasOwn(listed, name)) failures.push(`${file}: "${name}" has no rate limit. add one before its handler, or list it with the reason in scripts/checks/unlimited-routes.js`)
    }
    // a route written any other way (split over lines, .route(), another quote) would be skipped
    const written = (source.match(callsOf(`${METHODS}|route`)) ?? []).length
    if(read !== written) failures.push(`${file}: ${written} routes, of which the rate-limit check could read ${read}: keep each on one line as router.<method>('path', …)`)
    // a router handed to a function, renamed or taken from another file could be given routes where this check can't see them
    const made = [...source.matchAll(/^export const (\w+): Router = express\.Router\(\)$/gm)].map(([, name]) => name)
    const makes = (source.match(/\bRouter\s*[(<]/g) ?? []).length
    if(made.length !== makes) failures.push(`${file}: makes ${makes} routers, of which the rate-limit check could read ${made.length}: write each as export const <name>Router: Router = express.Router()`)
    for(const name of new Set([...made, ...(source.match(/\b\w+Router\b/g) ?? [])])) {
      const all = source.match(new RegExp(String.raw`\b${name}\b`, 'g')).length
      const known = (source.match(new RegExp(String.raw`^${name}\.(${METHODS}|use)\b|^export const ${name}: Router = express\.Router\(\)$`, 'gm')) ?? []).length
      if(!made.includes(name) || all !== known) failures.push(`${file}: ${name} may only be made here and given routes, each on its own line as ${name}.<method>('path', …)`)
    }
    for(const args of usesIn(source)) {
      if(!ON_A_ROUTER[file]?.includes(args.join(', '))) failures.push(`${file}: use(…) may not add to a whole router, where no rate limit is checked. write each route as router.<method>('path', …), and mount a router in src/app/index.ts`)
    }
    for(const name of Object.keys(listed)) if(!found.has(name)) failures.push(`scripts/checks/unlimited-routes.js lists "${name}" of ${file}, which has a limit now or is gone`)
  }
  // the app itself has one: anything else belongs in a routes.ts, where it is read. so does a route put on a router here
  const app = withoutComments(index ?? '')
  const direct = (app.match(callsOf(`${METHODS}|route`)) ?? []).length
  const root = (app.match(/^ {2}app\.get\("\/", /gm) ?? []).length
  if(direct !== root || root > 1) failures.push(`src/app/index.ts: ${direct} routes are written here, and only app.get("/", …) may be: the others belong in a routes.ts, where their rate limit is checked`)
  // nor may the app or a router be handed to something else that adds routes to it
  const names = (app.match(/\bapp\b/g) ?? []).length
  const knownNames = (app.match(/\bapp\.(use|set|disable|get)\b|\bconst app = express\(\)|\breturn app\b/g) ?? []).length
  if(names !== knownNames) failures.push('src/app/index.ts: the app may only be made, set up, given its known mounts and returned')
  const routersNamed = (app.replace(/^import .*$/gm, '').match(/\b\w+Router\b/g) ?? []).length
  const routersMounted = usesIn(app).filter(args => args.at(-1)?.endsWith('Router')).length
  if(routersNamed !== routersMounted) failures.push('src/app/index.ts: a router may only be imported and mounted with app.use')
  for(const args of usesIn(app)) {
    const mount = args.join(', ')
    if(!MOUNTS.includes(mount)) { failures.push(`src/app/index.ts: use(${mount}) is not a known mount. a route belongs in a routes.ts; a new router or middleware is added to MOUNTS in scripts/checks/unlimited-routes.js`); continue }
    const router = args.at(-1)
    if(!router.endsWith('Router')) continue
    const folder = new RegExp(String.raw`import \{ ${router} \} from '\./([\w-]+)/routes\.js'`).exec(app)?.[1]
    if(!withoutComments(sources.get(`src/app/${folder}/routes.ts`) ?? '').includes(`export const ${router}: Router = express.Router()`)) {
      failures.push(`src/app/index.ts: ${router} is mounted, but it doesn't come from a src/app/<folder>/routes.ts that the rate-limit check read`)
    }
  }
  for(const file of Object.keys(allowed)) if(!sources.has(file)) failures.push(`scripts/checks/unlimited-routes.js lists ${file}, which is gone`)
  return failures
}
