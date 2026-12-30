import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { describe, mock, test } from 'node:test'

import { requestLogger } from '../src/app/middlewares/request-logger.js'
import { db } from '../src/db/index.js'
import { logger } from '../src/utils/logger.js'
import { captureLogs, Client, createAdmin, createUser, freshCode, resetDatabase, signIn, startApp } from './helpers.js'
import { oidcApp, tokensFrom, type App } from './oidc-app.js'
import { findSecrets } from './secret-shapes.js'

// nothing secret or personal reaches a log line, whatever happens (docs/specs/07-proof.md, P14; docs/OIDC.md, rule 24). here
// the exact values are known and searched for. the proof workflow also searches the lines of the whole test run, by shape
const baseUrl = await startApp()
const {token, refresh, authorize, allow} = oidcApp(baseUrl)

test('after everything an app and a person can do, right and wrong, no line holds a value of theirs', async () => {
  await resetDatabase()
  const secrets = new Map<string, string>()
  const keep = (name: string, value: string | null | undefined) => {
    assert.ok(value && value.length >= 6, `${name} is missing`)
    secrets.set(name, value)
    return value
  }
  // both loggers, and every level: what is only a debug line today may be read tomorrow
  const logs = [captureLogs(logger), captureLogs(requestLogger.logger)]
  logger.level = requestLogger.logger.level = 'trace'
  try {
    const admin = await createAdmin({email: 'asha.admin@people.example'})
    const office = await signIn(baseUrl, admin)
    const code = keep('the admin\'s code', await freshCode(admin))
    await office.post('/admin/reauth', {password: admin.password, code})
    const registered = await office.post('/admin/apps', {clientId: randomUUID(), name: 'Shop', type: 'confidential', redirectUris: ['https://shop.example/callback'], postLogoutRedirectUris: ['https://shop.example/bye'], scopes: ['openid', 'profile', 'email', 'offline_access']})
    assert.equal(registered.status, 201)
    const app: App = {id: registered.body.data.app.clientId, redirectUri: 'https://shop.example/callback', secret: keep('the client secret', registered.body.data.clientSecret)}

    const user = await createUser({email: 'ravi.kumar@people.example', password: 'correct-horse-battery', firstName: 'Raviprakash'})
    for(const [name, value] of Object.entries({email: user.email, password: user.password, 'first name': 'Raviprakash', 'admin email': admin.email})) keep(name, value)
    const browser = await signIn(baseUrl, user)
    keep('the access cookie', browser.cookie('access_token'))
    keep('the refresh cookie', browser.cookie('refresh_token'))
    const state = keep('state', 'state-of-the-shop-1')
    const nonce = keep('nonce', 'nonce-of-the-shop-1')
    const visit = await authorize(browser, app, {state, nonce})
    keep('the binding cookie', browser.cookie('oauth_binding'))
    const allowed = await allow(browser, visit.request!)
    const form = visit.redeem(keep('the code', new URL(allowed.body.data.redirectTo).searchParams.get('code')))
    keep('the verifier', form.code_verifier)
    // every kind of failure on the way, with the real values in it
    await token(app, {...form, client_secret: app.secret!})
    await token(app, {...form, code_verifier: 'short'})
    await token({...app, secret: `${app.secret}x`}, form)
    const answer = await token(app, form)
    const tokens = tokensFrom(answer)
    keep('the access token', tokens.accessToken)
    keep('the refresh token', tokens.refreshToken)
    const hint = keep('the ID token', answer.body.id_token)
    await token(app, form) // reused: a warning is logged
    await fetch(`${baseUrl}/oauth/userinfo?access_token=${tokens.accessToken}`)
    await fetch(`${baseUrl}/oauth/userinfo/${tokens.accessToken}`)
    await fetch(`${baseUrl}/oauth/userinfo`, {headers: {authorization: `Bearer ${tokens.accessToken}x`}})
    await fetch(`${baseUrl}/oauth/token/${form.code}`, {method: 'POST'})
    await fetch(`${baseUrl}/oauth/token`, {method: 'POST', headers: {'content-type': 'application/json'}, body: `{"refresh_token": "${tokens.refreshToken}"`})
    await refresh(app, tokens.refreshToken)
    await browser.navigate(`/oauth/logout?${new URLSearchParams({id_token_hint: hint, post_logout_redirect_uri: 'https://shop.example/bye', state})}`)
    await browser.navigate(`/oauth/authorize?${new URLSearchParams({client_id: app.id, redirect_uri: app.redirectUri, id_token_hint: hint, prompt: 'none', state})}`)
    await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: `${user.password}x`})
    // and a database that fails with those values in its hands
    const failing = mock.method(db.$client, 'connect', async () => { throw new Error(`connection lost for ${user.email}`) })
    const queries = mock.method(db.$client, 'query', async () => { throw Object.assign(new Error('duplicate key'), {code: '23505', detail: `Key (email)=(${user.email}) already exists.`}) })
    try {
      assert.equal((await refresh(app, tokens.refreshToken)).status, 500)
      await browser.navigate(`/oauth/authorize?${new URLSearchParams({client_id: app.id, redirect_uri: app.redirectUri, state})}`)
      await browser.get('/auth/me')
      await new Client(baseUrl).post('/auth/sign-in', {email: user.email, password: user.password})
    } finally {
      failing.mock.restore()
      queries.mock.restore()
    }
    await browser.delete(`/auth/apps/${app.id}`)
    await browser.post('/auth/change-password', {currentPassword: user.password, newPassword: keep('the new password', 'another-horse-battery')})
    await browser.delete('/auth/me', {password: 'another-horse-battery'})
    await new Promise((resolve) => setTimeout(resolve, 100))
  } finally {
    logs.forEach((log) => log.restore())
  }

  const lines = logs.flatMap((log) => log.lines)
  // it was listening, and to the failures too
  assert.ok(lines.length > 20, `only ${lines.length} lines`)
  assert.ok(lines.some((line) => line.includes('oauth token reuse detected')) && lines.some((line) => line.includes('"level":"error"')))
  for(const [name, value] of secrets) {
    for(const spelled of new Set([value, encodeURIComponent(value), Buffer.from(value).toString('base64').replace(/=+$/, '')])) {
      const found = lines.find((line) => line.includes(spelled))
      assert.equal(found, undefined, `${name} is in a log line`)
    }
  }
  assert.deepEqual(findSecrets(lines.join('\n')), [])
})

describe('a server started with a secret setting that is wrong', () => {
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url))
  const MARK = 'hunter2secretvalue'
  const withPassword = (scheme: string, rest: string) => `${scheme}://ckauth:${MARK}@${rest}`
  const key = generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey.export({type: 'pkcs8', format: 'pem'}) as string
  const rsaKey = generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey.export({type: 'pkcs8', format: 'pem'}) as string
  const privateJwk = JSON.stringify([{kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: MARK}])
  const settings: [setting: string, how: string, value: string][] = [
    ['DATABASE_URL', 'a password postgres refuses', withPassword('postgres', '127.0.0.1:1/ckauth')],
    ['DATABASE_URL', 'not an address', withPassword('postgres', '[nowhere/ckauth')],
    ['REDIS_URL', 'a server that isn\'t there', withPassword('redis', '127.0.0.1:1')],
    ['REDIS_URL', 'not an address', withPassword('redis', '[nowhere')],
    ['REDIS_URL', 'the wrong kind of address', withPassword('https', 'redis.example')],
    ['OIDC_SIGNING_KEY', 'not a key', MARK],
    ['OIDC_SIGNING_KEY', 'cut short', key.slice(0, 120) + MARK],
    ['OIDC_RSA_SIGNING_KEY', 'not a key', MARK],
    ['OIDC_RSA_SIGNING_KEY', 'cut short', rsaKey.slice(0, 120) + MARK],
    ['OIDC_EXTRA_PUBLIC_KEYS', 'not json', `{"d": "${MARK}"`],
    ['OIDC_EXTRA_PUBLIC_KEYS', 'a private key', privateJwk],
    ['TOTP_ENCRYPTION_KEY', 'not a key', MARK],
    ['ACCESS_TOKEN_SECRET_KEY', 'missing', ''],
    ['REFRESH_TOKEN_SECRET_KEY', 'missing', ''],
    ['RESEND_API_KEY', 'not a key', MARK],
    ['RESEND_API_KEY', 'missing', ''],
    ['IMAGEKIT_PRIVATE_KEY', 'not a key', MARK],
  ]
  const good = {
    ACCESS_TOKEN_SECRET_KEY: `${MARK}-access`, REFRESH_TOKEN_SECRET_KEY: `${MARK}-refresh`, TOTP_ENCRYPTION_KEY: randomBytes(32).toString('hex'), OIDC_SIGNING_KEY: key, OIDC_RSA_SIGNING_KEY: rsaKey, OIDC_EXTRA_PUBLIC_KEYS: '',
  }

  // the whole program, as docker starts it: what it writes before its logger exists counts as well
  async function start(changes: Record<string, string>) {
    const child = spawn(process.execPath, ['--import', 'tsx', entry], {env: {...process.env, ...good, NODE_TEST_CONTEXT: undefined, NODE_ENV: 'production', PORT: '0', LOG_LEVEL: 'trace', ...changes}})
    let output = ''
    const ended = new Promise((resolve) => child.on('exit', resolve))
    child.stdout.on('data', (data) => { output += data })
    child.stderr.on('data', (data) => { output += data })
    const deadline = Date.now() + 20_000
    while(!output.includes('server started') && child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    // the first cleanup and the first connections fail just after the start
    await new Promise((resolve) => setTimeout(resolve, 300))
    child.kill('SIGKILL')
    await ended
    return output
  }

  test('its output names no secret, whichever setting it is', async () => {
    for(let index = 0; index < settings.length; index += 3) {
      await Promise.all(settings.slice(index, index + 3).map(async ([setting, how, value]) => {
        const output = await start({[setting]: value})
        assert.ok(output.length > 0, `${setting}, ${how}: it said nothing at all`)
        const secrets = [MARK, good.TOTP_ENCRYPTION_KEY, ...key.split('\n').slice(1, -2), ...rsaKey.split('\n').slice(1, -2)]
        assert.ok(!secrets.some((secret) => output.includes(secret)), `${setting}, ${how}: the value is in its output:\n${output.replaceAll(MARK, '<the value>').slice(0, 1500)}`)
        assert.deepEqual(findSecrets(output), [], `${setting}, ${how}`)
      }))
    }
  })
})

// scripts/proof/log-search.js sets this to see its search of the whole run find something
if(process.env.PLANT_A_SECRET) logger.info({note: randomBytes(32).toString('hex')}, 'planted')

test('the search itself finds each kind of value, and nothing in ordinary lines', () => {
  const planted = [randomBytes(32).toString('hex'), `ckauth_secret_${randomBytes(32).toString('hex')}`, `eyJhbGciOiJFUzI1NiJ9.${'a'.repeat(30)}.${'b'.repeat(30)}`, 'ravi@people.example', `-----BEGIN ${'PRIVATE'} KEY-----`, '/cb?code=abc', 'id_token_hint=abc', '"d":"abc"', 'otpauth://totp/x', `postgres://user:${'pass'}@db/x`]
  for(const value of planted) {
    assert.equal(findSecrets(`{"msg":"x ${value} y"}`).length, 1, value)
  }
  assert.deepEqual(findSecrets(`{"level":"info","reqId":"${randomUUID()}","route":"/oauth/authorize","status":302,"stack":"at x (file:///a/node_modules/.pnpm/pino@10.4.0/node_modules/pino/x.js:1:2)"}`), [])
})
