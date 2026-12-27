import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import pg from 'pg'
import { test, expect } from './fixtures.ts'
import { e2eDatabaseUrl } from './database-url.ts'
import type { Page } from '@playwright/test'

// apps on another site, in a real browser (docs/specs/02-public-routes.md): row 7, a single-page app that does everything
// itself, and row 3, a sign-in started by a form post. both use ckauth's public addresses, without /api
const CKAUTH = 'http://localhost:4180'

async function query(sql: string, values: unknown[]) {
  const client = new pg.Client({connectionString: e2eDatabaseUrl()})
  await client.connect()
  try {
    return (await client.query(sql, values)).rows
  } finally {
    await client.end()
  }
}

async function signIn(page: Page, user: {email: string, password: string}) {
  await page.getByLabel('Email').fill(user.email)
  await page.getByLabel('Password', {exact: true}).fill(user.password)
  await page.getByRole('main').getByRole('button', {name: 'Sign in'}).click()
}

// openid-client, a library that knows nothing about ckauth, straight from node_modules: its two dependencies are found from
// its own folder, and an import map names them, so nothing is bundled
const library = path.dirname(createRequire(import.meta.url).resolve('openid-client'))
const beside = createRequire(path.join(library, 'index.js'))
const packages: Record<string, string> = {
  'openid-client': library,
  oauth4webapi: path.dirname(beside.resolve('oauth4webapi')),
  jose: path.dirname(beside.resolve('jose')),
}

const spaPage = (clientId: string) => `<!doctype html><title>Notes</title><h1>Notes</h1><button id="in">Sign in with CKAuth</button><button id="bye">Sign out</button><pre id="out"></pre>
<script type="importmap">${JSON.stringify({imports: {
    'openid-client': '/lib/openid-client/index.js', oauth4webapi: '/lib/oauth4webapi/index.js',
    'jose/errors': '/lib/jose/util/errors.js', 'jose/jwe/compact/decrypt': '/lib/jose/jwe/compact/decrypt.js',
  }})}</script>
<script type="module">
  import * as client from 'openid-client'
  const show = (value) => { document.querySelector('#out').textContent = JSON.stringify(value) }
  const redirectUri = location.origin + '/callback'
  try {
    const config = await client.discovery(new URL('${CKAUTH}'), '${clientId}', undefined, client.None(), {execute: [client.allowInsecureRequests]})
    document.querySelector('#in').onclick = async () => {
      const verifier = client.randomPKCECodeVerifier(), state = client.randomState(), nonce = client.randomNonce()
      sessionStorage.setItem('flow', JSON.stringify({verifier, state, nonce}))
      location.href = client.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri, scope: 'openid profile email offline_access', state, nonce,
        code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
      }).href
    }
    document.querySelector('#bye').onclick = () => {
      location.href = client.buildEndSessionUrl(config, {id_token_hint: sessionStorage.getItem('idToken'), post_logout_redirect_uri: location.origin + '/signed-out', state: 'bye'}).href
    }
    if(location.pathname === '/signed-out') {
      show({signedOut: location.search})
    } else if(location.pathname === '/callback') {
      const {verifier, state, nonce} = JSON.parse(sessionStorage.getItem('flow'))
      const tokens = await client.authorizationCodeGrant(config, new URL(location.href), {pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce})
      sessionStorage.setItem('idToken', tokens.id_token)
      const profile = await client.fetchUserInfo(config, tokens.access_token, tokens.claims().sub)
      const renewed = await client.refreshTokenGrant(config, tokens.refresh_token)
      await client.tokenRevocation(config, renewed.refresh_token)
      // revoked, so this fails, and the page can read why (R8)
      const after = await client.refreshTokenGrant(config, renewed.refresh_token).catch((error) => ({error: error.error, status: error.status}))
      // a dead access token: the reason is in a header the page may read (R10)
      const dead = await fetch('${CKAUTH}/oauth/userinfo', {headers: {Authorization: 'Bearer a.b.c'}})
      show({profile, sameSub: profile.sub === renewed.claims().sub, renewed: renewed.access_token !== tokens.access_token, after, dead: [dead.status, dead.headers.get('www-authenticate')]})
    } else {
      show('ready')
    }
  } catch (error) {
    show({failed: String(error), cause: String(error?.cause)})
  }
</script>`

// a real site of its own: 127.0.0.1 is another site than localhost, and one browsers trust enough for crypto.subtle
async function startSpa(register: (origin: string) => Promise<string>) {
  let clientId = ''
  const server = http.createServer((req, res) => {
    const [, name, file] = /^\/lib\/([^/]+)\/([\w./-]+\.js)$/.exec(req.url ?? '') ?? []
    const folder = name === undefined ? undefined : packages[name]
    if(folder !== undefined && file !== undefined && !file.includes('..')) {
      return res.writeHead(200, {'content-type': 'text/javascript'}).end(readFileSync(path.join(folder, file)))
    }
    return res.writeHead(200, {'content-type': 'text/html'}).end(spaPage(clientId))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  clientId = await register(origin)
  return {origin, close: () => { server.closeAllConnections(); server.close() }}
}

// fixtures.ts adds X-Forwarded-For to every request, for the rate limits. chromium treats it like a header the page set, and
// asks permission for it in a preflight no real visitor would send
const onlyBrowserHeaders = (page: Page) => page.context().setExtraHTTPHeaders({})

const registerSpa = (allowedOrigins: (origin: string) => string[]) => async (origin: string) => {
  const rows = await query(
    `insert into oauth_clients (name, type, redirect_uris, post_logout_redirect_uris, allowed_origins, allowed_scopes, sector)
     values ('Notes', 'public', $1, $2, $3, '{openid,profile,email,offline_access}', '127.0.0.1') returning id`,
    [[`${origin}/callback`], [`${origin}/signed-out`], allowedOrigins(origin)],
  )
  return rows[0].id as string
}

test('row 7: a single-page app on another site signs in, reads the profile, refreshes, revokes and signs out, with no server of its own', async ({page, verifiedUser}) => {
  const spa = await startSpa(registerSpa((origin) => [origin]))
  try {
    await onlyBrowserHeaders(page)
    await page.goto(spa.origin)
    await expect(page.locator('#out')).toHaveText('"ready"')
    await page.getByRole('button', {name: 'Sign in with CKAuth'}).click()
    await signIn(page, verifiedUser)
    // 127.0.0.1 says nothing to most people (docs/specs/04-admin-apps.md, A11)
    await expect(page.getByText('an app on this device')).toBeVisible()
    await page.getByRole('button', {name: 'Allow'}).click()
    await expect(page.locator('#out')).toContainText('{')
    const shown = JSON.parse(await page.locator('#out').innerText())
    expect(shown).toMatchObject({
      profile: {name: verifiedUser.firstName, email: verifiedUser.email, email_verified: true},
      sameSub: true, renewed: true, after: {error: 'invalid_grant', status: 400},
    })
    expect(shown.dead[0]).toBe(401)
    expect(shown.dead[1]).toContain('error="invalid_token"')

    await page.getByRole('button', {name: 'Sign out'}).click()
    await expect(page.getByRole('heading', {name: 'Sign out of CKAuth too?'})).toBeVisible()
    await page.getByRole('main').getByRole('button', {name: 'Sign out'}).click()
    await expect(page.locator('#out')).toHaveText('{"signedOut":"?state=bye"}')
    expect((await page.request.get('/api/auth/me')).status()).toBe(401)
  } finally {
    spa.close()
  }
})

test('the same app on an origin it never registered: the browser gets no tokens, and the code isn\'t used up', async ({page, verifiedUser}) => {
  let clientId = ''
  const spa = await startSpa(async (origin) => clientId = await registerSpa(() => ['https://notes.example'])(origin))
  try {
    await onlyBrowserHeaders(page)
    await page.goto(spa.origin)
    await page.getByRole('button', {name: 'Sign in with CKAuth'}).click()
    await signIn(page, verifiedUser)
    await page.getByRole('button', {name: 'Allow'}).click()
    await expect(page.locator('#out')).toContainText('failed')
    const codes = await query('select used_at from oauth_codes where client_id = $1', [clientId])
    expect(codes).toEqual([{used_at: null}])
  } finally {
    spa.close()
  }
})

test('row 3: a form post from another site, signed in and already allowed: a code, and no page in between', async ({page, verifiedUser}) => {
  const callback = 'https://shop.example/callback'
  const [app] = await query(
    `insert into oauth_clients (name, type, secret_hash, redirect_uris, allowed_scopes, sector)
     values ('Shop', 'confidential', $1, $2, '{openid,email}', 'shop.example') returning id`,
    [createHash('sha256').update(randomBytes(32)).digest('hex'), [callback]],
  )
  await query(`insert into oauth_consents (user_id, client_id, scopes) select id, $1, '{openid,email}' from users where email = $2`, [app.id, verifiedUser.email])
  await page.goto('/sign-in')
  await signIn(page, verifiedUser)
  await expect(page.getByRole('heading', {name: `Hi, ${verifiedUser.firstName}`})).toBeVisible()

  const fields = {
    response_type: 'code', client_id: app.id, redirect_uri: callback, scope: 'openid email', state: 'posted',
    code_challenge: createHash('sha256').update('x').digest('base64url'), code_challenge_method: 'S256',
  }
  // plain http, like the test server: an https page posting to http is something browsers warn about
  await page.route('http://shop.example/', (route) => route.fulfill({contentType: 'text/html', body: `
    <form method="post" action="${CKAUTH}/oauth/authorize">
      ${Object.entries(fields).map(([name, value]) => `<input type="hidden" name="${name}" value="${value}">`).join('')}<button>Sign in with CKAuth</button>
    </form>`}))
  await page.goto('http://shop.example/')
  const visited: string[] = []
  page.on('request', (request) => { if(request.isNavigationRequest()) visited.push(`${request.method()} ${new URL(request.url()).pathname}`) })
  // shop.example doesn't exist, so the last navigation itself fails; what matters is where it was sent
  const arrived = page.waitForRequest((request) => request.url().startsWith(callback))
  await page.getByRole('button').click()
  const answer = new URL((await arrived).url()).searchParams
  expect(answer.get('state')).toBe('posted')
  expect(answer.get('code')).toMatch(/^[0-9a-f]{64}$/)
  expect(visited).toEqual(['POST /oauth/authorize', 'GET /oauth/authorize', 'GET /callback'])
})

test('a sign-in request that can\'t be read gets its own message', async ({page}) => {
  await page.goto('/authorize/error?error=invalid_request')
  await expect(page.getByRole('heading', {name: 'This sign-in link doesn\'t work'})).toBeVisible()
  await expect(page.getByText('Beta', {exact: true})).toBeVisible()
})
