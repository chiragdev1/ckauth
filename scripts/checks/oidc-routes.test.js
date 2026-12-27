// what the check must and mustn't catch: the real files pass, and each way of breaking them fails
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { checkOidcRoutes } from './oidc-routes.js'

const read = file => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
const real = () => ({
  siteCaddy: read('deploy/ckauth.caddy'),
  viteConfig: read('frontend/vite.config.ts'),
  apiApp: read('src/app/index.ts'),
  sources: new Map(['src/app/oauth/cors.ts', 'src/app/oidc/controller.ts', 'src/app/auth/routes.ts'].map(file => [file, read(file)])),
})

test('the files as they are pass', () => {
  assert.deepEqual(checkOidcRoutes(real()), [])
})

const caddyBreaks = [
  ['a path is missing', '@oidc path /.well-known/openid-configuration ', '@oidc path ', /exactly/],
  ['one path too many', '/oauth/revoke /oauth/logout\n\thandle', '/oauth/revoke /oauth/logout /oauth/requests/x\n\thandle', /exactly/],
  ['the whole prefix', '/oauth/authorize /oauth/token /oauth/userinfo /oauth/revoke /oauth/logout\n\thandle', '/oauth/*\n\thandle', /exactly/],
  ['the prefix through a second handle', '\t# everything else is the SPA', '\thandle /oauth/* {\n\t\treverse_proxy ckauth-api:8080\n\t}\n\n\t# everything else is the SPA', /outside @oidc/],
  ['sent to the web container', 'handle @oidc {\n\t\treverse_proxy ckauth-api', 'handle @oidc {\n\t\treverse_proxy ckauth-web', /straight to/],
  ['a prefix stripped', 'handle @oidc {\n', 'handle @oidc {\n\t\turi strip_prefix /x\n', /straight to/],
  ['COOP on the start of the chain', '/authorize/* /oauth/authorize /oauth/logout', '/authorize/* /oauth/logout', /skip \/oauth\/authorize/],
  ['COOP on the end of it', '/authorize/* /oauth/authorize /oauth/logout', '/authorize/* /oauth/authorize', /skip \/oauth\/logout/],
  ['a CORS header set by caddy', '\t\t-Server', '\t\tAccess-Control-Allow-Origin "*"\n\t\t-Server', /api's to send/],
]
for(const [name, from, to, message] of caddyBreaks) {
  test(`caught in the caddy file: ${name}`, () => {
    const files = real()
    assert.equal(files.siteCaddy.split(from).length, 2, `"${from}" is no longer in the file once`)
    const failures = checkOidcRoutes({ ...files, siteCaddy: files.siteCaddy.replace(from, to) })
    assert.match(failures.join('\n'), message)
  })
}

test('caught in the code: credentials, a wildcard elsewhere, an origin allowed outside cors.ts, and nothing found at all', () => {
  const withSource = (file, source) => checkOidcRoutes({ ...real(), sources: new Map([...real().sources, [file, source]]) }).join('\n')
  assert.match(withSource('src/app/oauth/cors.ts', `res.set('Access-Control-Allow-Credentials', 'true')`), /Allow-Credentials/)
  assert.match(withSource('src/app/oauth/cors.ts', `res.set('Access-Control-Allow-Origin', '*')`), /only src\/app\/oauth\/cors.ts/)
  assert.match(withSource('src/app/auth/routes.ts', `res.set('access-control-allow-origin', origin)`), /only src\/app\/oauth\/cors.ts/)
  assert.match(checkOidcRoutes({ ...real(), sources: new Map() }).join('\n'), /no longer reads the code/)
})

test('caught in the other two lists: a missing address, the whole prefix, a pattern that moved', () => {
  for(const [key, file] of [['viteConfig', /vite\.config/], ['apiApp', /src\/app\/index/]]) {
    for(const [from, to] of [['|revoke', ''], ['(authorize|token|userinfo|revoke|logout)', '.*'], ['oauth', 'oidc']]) {
      const files = real()
      const line = files[key].split('\n').find(text => text.includes('(authorize|token|userinfo|revoke|logout)'))
      assert.ok(line)
      files[key] = files[key].replace(line, line.replace(from, to))
      assert.match(checkOidcRoutes(files).join('\n'), file, `${key}: ${from} → ${to}`)
    }
  }
})
