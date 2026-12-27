// scripts/check-live-headers.js runs after a deploy, when a check that can't fail is worse than none: here it meets a
// stand-in site that behaves, with the feature on and off, and one broken in each way it must notice
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import http from 'node:http'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { PUBLIC_PATHS } from './oidc-routes.js'

const script = fileURLToPath(new URL('../check-live-headers.js', import.meta.url))
const always = {
  'strict-transport-security': 'max-age=31536000', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=()', 'content-security-policy': "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
}
const statuses = { '/oauth/authorize': 302, '/oauth/logout': 302, '/oauth/userinfo': 401, '/oauth/token': 400, '/oauth/revoke': 400 }
const crossOriginRoutes = ['/oauth/userinfo', '/oauth/token', '/oauth/revoke']

// what the real site answers: { status, headers }
function answer(path, method, on) {
  const headers = { ...always, 'cross-origin-resource-policy': /^\/(email\/|og\.png)/.test(path) ? 'cross-origin' : 'same-origin' }
  if(path === '/index.html') return { status: 301, headers: { ...headers, location: '/' } }
  if(!/^\/(api\/|sign-in|authorize\/|oauth\/(authorize|logout)$)/.test(path)) headers['cross-origin-opener-policy'] = 'same-origin'
  if(PUBLIC_PATHS.includes(path)) {
    // /token and /revoke have no GET, so the script must send a POST to tell on from off
    const found = on && (method === 'POST' || !['/oauth/token', '/oauth/revoke'].includes(path))
    return { status: found ? statuses[path] ?? 200 : 404, headers: { ...headers, ...(found && crossOriginRoutes.includes(path) ? { vary: 'Accept-Encoding, Origin' } : {}) } }
  }
  if(/^\/(oauth|\.well-known)\//.test(path)) return { status: 404, headers: { ...headers, 'x-robots-tag': 'noindex' } }
  return { status: 200, headers }
}

async function run({ on, change = value => value }) {
  const server = http.createServer((req, res) => {
    const { status, headers } = change(answer(req.url, req.method, on), req.url)
    res.writeHead(status, headers).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    return await new Promise(resolve => execFile(process.execPath, [script, `http://127.0.0.1:${server.address().port}`], (error, stdout) => resolve({ code: error?.code ?? 0, stdout })))
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

test('a healthy site passes with the feature off, and with it on', async () => {
  const [off, on] = await Promise.all([run({ on: false }), run({ on: true })])
  assert.equal(off.code, 0, off.stdout)
  assert.match(off.stdout, /sign in with ckauth is off/)
  assert.equal(on.code, 0, on.stdout)
  assert.match(on.stdout, /sign in with ckauth is on/)
})

const withHeader = (path, name, value) => (result, url) => url === path ? { ...result, headers: { ...result.headers, [name]: value } } : result
const breaks = [
  ['an address still served by the web app', false, withHeader('/oauth/token', 'x-robots-tag', 'noindex'), /\/oauth\/token: answered by the web app/],
  ['an internal route that reached the api', false, (result, url) => url === '/oauth/requests/x' ? { ...result, headers: always } : result, /\/oauth\/requests\/x: reached the api/],
  ['one address on while the rest are off', false, (result, url) => url === '/.well-known/jwks.json' ? { ...result, status: 200 } : result, /one switch/],
  ['COOP on /oauth/authorize', true, withHeader('/oauth/authorize', 'cross-origin-opener-policy', 'same-origin'), /\/oauth\/authorize: cross-origin-opener-policy/],
  ['COOP on /oauth/logout', true, withHeader('/oauth/logout', 'cross-origin-opener-policy', 'same-origin'), /\/oauth\/logout: cross-origin-opener-policy/],
  ['any origin allowed', true, withHeader('/oauth/token', 'access-control-allow-origin', '*'), /\/oauth\/token: access-control-allow-origin/],
  ['credentials allowed', true, withHeader('/oauth/userinfo', 'access-control-allow-credentials', 'true'), /allow-credentials/],
  ['no Vary', true, withHeader('/oauth/revoke', 'vary', 'Accept-Encoding'), /\/oauth\/revoke: Vary/],
  ['no HSTS on an address', true, (result, url) => url === '/oauth/logout' ? { ...result, headers: {} } : result, /\/oauth\/logout: strict-transport/],
]
test('each way of breaking it is reported', async () => {
  await Promise.all(breaks.map(async ([name, on, change, message]) => {
    const { code, stdout } = await run({ on, change })
    assert.equal(code, 1, name)
    assert.match(stdout, message, name)
  }))
})
