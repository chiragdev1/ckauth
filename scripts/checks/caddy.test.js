// the two real caddy files in front of a stand-in api (docs/specs/02-public-routes.md, rows 1, 2 and 11): only the site's
// name and the upstreams' addresses are changed. needs caddy itself, on the PATH or in CADDY_BIN; skipped without it, and
// then scripts/checks/oidc-routes.js still reads the same rules from the file's text. a CADDY_BIN that doesn't work fails
// instead, so the proof workflow, which sets it, can't skip this by accident
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { PUBLIC_PATHS } from './oidc-routes.js'

const caddy = process.env.CADDY_BIN ?? 'caddy'
const missing = spawnSync(caddy, ['version']).status !== 0
const read = file => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
const swap = (text, from, to) => {
  assert.ok(text.includes(from), `"${from}" is no longer in the caddy file`)
  return text.replaceAll(from, to)
}

async function freePort() {
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

describe('the real caddy files', { skip: missing && !process.env.CADDY_BIN && 'caddy is not installed (set CADDY_BIN)' }, () => {
  let api, child, dir, site
  let logs = ''
  const reached = []

  before(async () => {
    // answers like express: what it was asked, a redirect with a code in it, and a 404 for GET /
    api = http.createServer((req, res) => {
      reached.push(req.url)
      const headers = { vary: 'Origin', 'access-control-allow-origin': req.headers.origin ?? 'none', 'content-security-policy': "default-src 'none'", server: 'node' }
      res.writeHead(req.url.startsWith('/oauth/authorize') ? 302 : 404, { ...headers, ...(req.url.startsWith('/oauth/authorize') ? { location: 'https://app.example/?code=secret-code' } : {}) }).end('api')
    })
    await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
    const [sitePort, webPort] = [await freePort(), await freePort()]
    site = `http://localhost:${sitePort}`
    dir = mkdtempSync(path.join(tmpdir(), 'ckauth-caddy-'))
    for(const file of ['index.html', 'app.html', 'og.png']) writeFileSync(path.join(dir, file), file)
    let edge = swap(read('deploy/ckauth.caddy'), 'ckauth.chiragdev.com {', `${site} {`)
    edge = swap(edge, 'ckauth-api:8080 {', `127.0.0.1:${api.address().port} {`)
    edge = swap(edge, 'ckauth-web:8080 {', `127.0.0.1:${webPort} {`)
    const web = swap(swap(read('frontend/Caddyfile'), ':8080 {', `http://:${webPort} {`), '/srv', dir)
    writeFileSync(path.join(dir, 'Caddyfile'), `${web}\n${edge}`)
    child = spawn(caddy, ['run', '--adapter', 'caddyfile', '--config', path.join(dir, 'Caddyfile')], { env: { ...process.env, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir } })
    child.stdout.on('data', data => { logs += data })
    child.stderr.on('data', data => { logs += data })
    for(let i = 0; i < 100; i++) {
      if(await fetch(site).then(() => true, () => false)) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(`caddy didn't start:\n${logs}`)
  })

  after(() => {
    child?.kill()
    api?.closeAllConnections()
    api?.close()
    if(dir) rmSync(dir, { recursive: true })
  })

  const get = (address, options) => fetch(`${site}${address}`, { redirect: 'manual', ...options })

  test('row 1: exactly the seven addresses reach the api, whole; everything beside them is the web app\'s', async () => {
    reached.length = 0
    for(const address of PUBLIC_PATHS) await get(`${address}?a=b`)
    assert.deepEqual(reached, PUBLIC_PATHS.map(address => `${address}?a=b`))
    reached.length = 0
    for(const address of ['/oauth/requests/x', '/oauth/logout/request', '/oauth/logout/confirm', '/oauth/token/', '/oauth/token/x', '/oauth/tokens', '/oauth', '/.well-known/security.txt', '/.well-known/anything-else', '/.well-known/jwks.json/x']) {
      const response = await get(address)
      assert.equal(response.status, 404, address)
      assert.equal(response.headers.get('x-robots-tag'), 'noindex', address)
    }
    assert.deepEqual(reached, [])
    await get('/api/oauth/requests/x')
    assert.deepEqual(reached, ['/oauth/requests/x'], '/api still strips its prefix')
  })

  test('COOP is off the sign-in chain only, the other headers stay, and the api\'s Vary and CORS headers pass through', async () => {
    for(const address of PUBLIC_PATHS) {
      const { headers } = await get(address, { headers: { origin: 'https://spa.example', 'accept-encoding': 'gzip' } })
      assert.equal(headers.get('cross-origin-opener-policy'), ['/oauth/authorize', '/oauth/logout'].includes(address) ? null : 'same-origin', address)
      assert.equal(headers.get('strict-transport-security'), 'max-age=31536000')
      assert.equal(headers.get('x-frame-options'), 'DENY')
      assert.equal(headers.get('referrer-policy'), 'no-referrer')
      assert.match(headers.get('content-security-policy'), /^default-src 'self'[^,]*$/, 'the site\'s own policy, once')
      assert.equal(headers.get('server'), null)
      assert.equal(headers.get('access-control-allow-origin'), 'https://spa.example')
      assert.match(headers.get('vary'), /\bOrigin\b/)
    }
    assert.equal((await get('/')).headers.get('cross-origin-opener-policy'), 'same-origin')
  })

  test('the log keeps neither the query nor the Location, which carry codes, states and hints', async () => {
    await get('/oauth/authorize?state=secret-state&id_token_hint=secret-hint')
    for(let i = 0; i < 40 && !logs.includes('/oauth/authorize?:redacted'); i++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.match(logs, /\/oauth\/authorize\?:redacted/)
    assert.doesNotMatch(logs, /secret-/)
  })

  test('the post-deploy check agrees about the routing', async () => {
    const script = fileURLToPath(new URL('../check-live-headers.js', import.meta.url))
    const stdout = await new Promise(resolve => execFile(process.execPath, [script, site], (_error, out) => resolve(out)))
    // the stand-in api allows every origin on purpose (above), so those are the failures expected about these addresses
    const about = stdout.split('\n').filter(line => /FAIL {2}\/(oauth|\.well-known)/.test(line) && !/access-control-allow-origin/.test(line))
    assert.deepEqual(about, [])
  })
})
