// docs/specs/02-public-routes.md: which addresses of sign in with ckauth are public, and which other sites may read their
// answers. three files list the seven addresses (caddy, vite's proxy for development, the api's "no json here" pattern), and
// one path too many makes an internal route public. called by scripts/check-repo.js
export const PUBLIC_PATHS = [
  '/.well-known/openid-configuration', '/.well-known/jwks.json',
  '/oauth/authorize', '/oauth/token', '/oauth/userinfo', '/oauth/revoke', '/oauth/logout',
]
// near misses a loose pattern would let through
const INTERNAL_PATHS = ['/oauth/requests/x', '/oauth/logout/request', '/oauth/logout/confirm', '/oauth/token/x', '/oauth/tokens', '/oauth', '/x/oauth/token', '/.well-known/security.txt', '/.well-known/jwksxjson', '/']

const words = text => text.trim().split(/\s+/).filter(Boolean)
const same = (a, b) => [...a].sort().join(' ') === [...b].sort().join(' ')
// comments may name a header or a path; only the code counts
const withoutComments = (source, marker) => source.split('\n').filter(line => !line.trim().startsWith(marker)).join('\n')

// exactly the seven match, and none of the near misses
function checkPattern(name, pattern) {
  if(!pattern) return [`${name}: the pattern for sign in with ckauth's public addresses wasn't found (scripts/checks/oidc-routes.js)`]
  const missed = PUBLIC_PATHS.filter(path => !pattern.test(path))
  const extra = INTERNAL_PATHS.filter(path => pattern.test(path))
  return missed.length || extra.length ? [`${name}: its public addresses must be exactly the seven of docs/specs/02 (missing: ${missed.join(' ') || 'none'}; too many: ${extra.join(' ') || 'none'})`] : []
}

// siteCaddy, viteConfig, apiApp: the three files' text. sources: Map of path → text for every api source file
export function checkOidcRoutes({ siteCaddy, viteConfig, apiApp, sources }) {
  const failures = []
  const caddy = withoutComments(siteCaddy, '#')

  // R1: one matcher with exactly the seven, sent to the api whole
  const listed = words(caddy.match(/^\s*@oidc path ([^\n]+)$/m)?.[1] ?? '')
  if(!same(listed, PUBLIC_PATHS)) failures.push(`deploy/ckauth.caddy: @oidc must list exactly ${PUBLIC_PATHS.join(' ')}, not ${listed.join(' ') || 'nothing'}`)
  if(!/^\thandle @oidc \{\n\t\treverse_proxy ckauth-api:8080\b/m.test(caddy)) failures.push('deploy/ckauth.caddy: "handle @oidc" must go straight to ckauth-api:8080, with nothing stripped')
  // no second way in: outside that list, only the COOP exception below may name these prefixes
  for(const line of caddy.split('\n')) {
    if(/\/oauth|\/\.well-known/.test(line) && !/^\s*@(oidc|isolated) /.test(line)) failures.push(`deploy/ckauth.caddy: "${line.trim()}" names an address outside @oidc, which is the only list of public ones`)
  }

  // R2: a popup must keep its link to the app that opened it, from the first address to the last
  const unisolated = words(caddy.match(/^\s*@isolated not path ([^\n]+)$/m)?.[1] ?? '')
  for(const path of ['/oauth/authorize', '/oauth/logout']) {
    if(!unisolated.includes(path)) failures.push(`deploy/ckauth.caddy: COOP must skip ${path}, or popup sign-in breaks (docs/OIDC.md, rule 9)`)
  }

  // R9: only the api decides who may read an answer. never credentials, and * only on the two public documents
  if(/access-control-|\bvary\b/i.test(caddy)) failures.push('deploy/ckauth.caddy: CORS headers and Vary are the api\'s to send (src/app/oauth/cors.ts)')
  let wildcards = 0
  for(const [file, source] of sources) {
    const code = withoutComments(source, '//')
    if(/access-control-allow-credentials/i.test(code)) failures.push(`${file}: never send Access-Control-Allow-Credentials (docs/specs/02, R9)`)
    for(const [, value] of code.matchAll(/['"]access-control-allow-origin['"]\s*,\s*([^)\n]+)/gi)) {
      const wildcard = /['"`]\*/.test(value)
      if(wildcard) wildcards++
      if(wildcard ? file !== 'src/app/oidc/controller.ts' : file !== 'src/app/oauth/cors.ts') failures.push(`${file}: only src/app/oauth/cors.ts allows an origin, and only discovery and the JWKS allow any (docs/specs/02, R9)`)
    }
  }
  if(!wildcards) failures.push('no Access-Control-Allow-Origin found in src/app/oidc/controller.ts: the CORS check no longer reads the code')

  // vite matches its key against the whole url, query included
  const viteKey = viteConfig.match(/'(\^\/[^'\n]*oauth[^'\n]*)'/)?.[1]?.replaceAll('\\\\', '\\')
  failures.push(...checkPattern('frontend/vite.config.ts', viteKey && new RegExp(viteKey)))
  const apiPattern = apiApp.match(/publicOidcRoutes = \/(.+)\/i$/m)?.[1]
  failures.push(...checkPattern('src/app/index.ts', apiPattern && new RegExp(apiPattern, 'i')))
  return failures
}
