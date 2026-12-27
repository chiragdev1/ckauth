// the openid foundation's conformance suite against ckauth (docs/specs/07-proof.md, P5), all inside one github runner: the
// suite runs in docker, ckauth behind the real caddy files (site.js), and this file between them.
//
// ckauth refuses two things that "basic op" expects: an app without pkce, and a client secret in the body (decision G1 in
// docs/specs/README.md). the suite's apps send no pkce, so every test would stop at the front door and show nothing about the
// rest. so this file is also the door the suite knocks on: it adds a pkce challenge to a request that has none and the
// verifier to its code, as an app's library would, and changes nothing else. one test runs without that, to show the refusal.
//
// the suite's own browser can't run a modern web app, so a real one opens the addresses the suite asks for, and signs in and
// allows as a person would. where the suite wants a picture of an error or sign-in page, it gets one, and the run says
// REVIEW: a person has to look at it, in the artifact.
//   node scripts/proof/conformance.js <folder for the pictures and logs>   (TLS_KEY and TLS_CERT: the files for ckauth.test)
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { chromium } from '@playwright/test'
import bcrypt from 'bcrypt'
import pg from 'pg'

import { e2eDatabaseUrl } from '../../e2e/database-url.ts'
import { isKnownFailure } from '../checks/proof-answers.js'

const SUITE = 'https://localhost.emobix.co.uk:8443'
const CKAUTH = 'https://ckauth.test:9443'
const CALLBACK = `${SUITE}/test/a/ckauth/callback`
const out = process.argv[2]
mkdirSync(out, { recursive: true })
// the suite's certificate is its own, and everything here stays in this machine
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

// the failures that are known, each tied to the conditions that may fail: anything else in the same test is unexpected. being
// listed here doesn't make one a pass. docs/OIDC-PROOF.md, gate P5, says what each means for an app
const KNOWN = {
  'oidcc-server-client-secret-post': {
    conditions: ['EnsureServerConfigurationSupportsClientSecretPost', 'CheckTokenEndpointHttpStatus200'],
    why: 'a client secret in the Authorization header only (decision G1)',
  },
  // oidc core 15.1 asks every provider for rs256, so this is a real difference from the standard
  'oidcc-discovery-endpoint-verification': {
    conditions: ['OIDCCCheckDiscEndpointIdTokenSigningAlgValuesSupported'],
    why: 'id tokens are signed with es256 only',
  },
}
const WITHOUT_PKCE = { conditions: ['CheckIfAuthorizationEndpointError'], why: 'ckauth requires pkce of every app (decision G1)' }

// ---- the door ----

let addPkce = true
const verifier = randomBytes(32).toString('base64url')
const challenge = createHash('sha256').update(verifier).digest('base64url')
const withPkce = text => {
  const params = new URLSearchParams(text)
  if(!params.has('code_challenge')) {
    params.set('code_challenge', challenge)
    params.set('code_challenge_method', 'S256')
  }
  return params.toString()
}
const door = https.createServer({ key: readFileSync(process.env.TLS_KEY), cert: readFileSync(process.env.TLS_CERT) }, async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  let body = Buffer.concat(chunks)
  const [address, query] = req.url.split('?')
  let target = req.url
  if(addPkce && address === '/oauth/authorize') {
    if(req.method === 'POST') body = Buffer.from(withPkce(body.toString()))
    // the get after a post already has them
    else target = `${address}?${withPkce(query ?? '')}`
  }
  if(addPkce && address === '/oauth/token' && req.method === 'POST') {
    const params = new URLSearchParams(body.toString())
    if(params.get('grant_type') === 'authorization_code' && !params.has('code_verifier')) {
      params.set('code_verifier', verifier)
      body = Buffer.from(params.toString())
    }
  }
  const headers = { ...req.headers, host: 'localhost:4180', 'content-length': String(body.length) }
  const upstream = http.request({ host: '127.0.0.1', port: 4180, path: target, method: req.method, headers }, answer => {
    res.writeHead(answer.statusCode, answer.headers)
    answer.pipe(res)
  })
  upstream.on('error', () => res.writeHead(502).end())
  upstream.end(body)
})
await new Promise(resolve => door.listen(9443, '0.0.0.0', resolve))

// ---- two apps, and a new person for each test ----

const database = new pg.Client({ connectionString: e2eDatabaseUrl() })
await database.connect()
async function registerApp(name) {
  const secret = randomBytes(32).toString('hex')
  const { rows } = await database.query(
    `insert into oauth_clients (name, type, secret_hash, redirect_uris, allowed_scopes, sector)
     values ($1, 'confidential', $2, $3, '{openid,profile,email,offline_access}', 'localhost.emobix.co.uk') returning id`,
    [name, createHash('sha256').update(secret).digest('hex'), [CALLBACK]],
  )
  return { client_id: rows[0].id, client_secret: secret }
}
const password = randomBytes(12).toString('hex')
const passwordHash = await bcrypt.hash(password, 10)
async function newPerson() {
  const email = `suite-${randomUUID()}@example.test`
  await database.query('insert into users (first_name, last_name, email, email_verified, password) values (\'Suite\', \'Person\', $1, true, $2)', [email, passwordHash])
  return email
}

// ---- the suite ----

async function suite(method, address, body, type = 'application/json') {
  const response = await fetch(`${SUITE}/api/${address}`, { method, headers: body === undefined ? {} : { 'content-type': type }, body })
  if(!response.ok) throw new Error(`the suite answered ${response.status} to ${method} ${address.split('?')[0]}`)
  const text = await response.text()
  return text ? JSON.parse(text) : null
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP ckauth.test 127.0.0.1,MAP localhost.emobix.co.uk 127.0.0.1'] })

// opens an address as a person would, until the app has its answer or ckauth shows an error. returns pictures of the pages a
// reviewer may ask for: the error, and a sign-in asked of somebody who had already signed in
async function visit(page, { url, method }, person) {
  const pictures = []
  if(method === 'POST') {
    const { origin, pathname, searchParams } = new URL(url)
    const inputs = [...searchParams].map(([name, value]) => `<input type="hidden" name="${name}" value="${value.replaceAll('"', '&quot;')}">`).join('')
    await page.goto('about:blank')
    await page.setContent(`<form method="post" action="${origin}${pathname}">${inputs}<button>go</button></form>`)
    await page.getByRole('button').click()
  } else {
    await page.goto(url)
  }
  for(let step = 0; step < 8; step++) {
    const signIn = page.getByRole('main').getByRole('button', { name: 'Sign in' })
    const allow = page.getByRole('button', { name: 'Allow' })
    await Promise.race([
      page.waitForURL(address => address.href.startsWith(SUITE)),
      signIn.waitFor(), allow.waitFor(),
      page.waitForURL(address => address.pathname === '/authorize/error'),
    ])
    if(page.url().startsWith(SUITE)) {
      // the suite's own page passes the answer on with a script
      await page.waitForLoadState('networkidle')
      break
    }
    if(page.url().includes('/authorize/error')) {
      await page.getByRole('heading', { level: 1 }).waitFor()
      pictures.push(await page.screenshot({ type: 'jpeg', quality: 60, animations: 'disabled' }))
      break
    }
    if(await allow.isVisible()) {
      await allow.click()
      await allow.waitFor({ state: 'hidden' })
      continue
    }
    pictures.push(await page.screenshot({ type: 'jpeg', quality: 60, animations: 'disabled' }))
    await page.getByLabel('Email').fill(person)
    await page.getByLabel('Password', { exact: true }).fill(password)
    await signIn.click()
    await signIn.waitFor({ state: 'hidden' })
  }
  return pictures
}

async function runModule(plan, { testModule, variant }) {
  const query = new URLSearchParams({ test: testModule, plan })
  if(variant) query.set('variant', JSON.stringify(variant))
  const { id } = await suite('POST', `runner?${query}`)
  const person = await newPerson()
  const context = await browser.newContext({ ignoreHTTPSErrors: true, reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  let started = false
  let trouble = null
  const pictures = []
  const seen = new Set()
  const until = Date.now() + 180_000
  let info
  for(;;) {
    info = await suite('GET', `info/${id}`)
    if(['FINISHED', 'INTERRUPTED'].includes(info.status)) break
    if(Date.now() > until) {
      trouble ??= 'it never finished'
      break
    }
    if(info.status === 'CONFIGURED' && !started) {
      started = true
      await suite('POST', `runner/${id}`)
    }
    if(info.status === 'WAITING') {
      const { browser: asked } = await suite('GET', `runner/${id}`).catch(() => ({}))
      const next = (asked?.urlsWithMethod ?? []).find(({ url, method }) => !seen.has(`${method} ${url}`))
      if(next) {
        seen.add(`${next.method} ${next.url}`)
        await suite('POST', `runner/browser/${id}/visit?${new URLSearchParams({ url: next.url })}`).catch(() => {})
        try {
          pictures.push(...await visit(page, next, person))
        } catch (error) {
          trouble = `the browser stopped at ${page.url().split('?')[0]}: ${String(error.message).split('\n')[0]}`
        }
      } else if(pictures.length) {
        // it waits for a picture of the page the person ended on
        const log = await suite('GET', `log/${id}`)
        for(const { upload, img } of log) {
          if(upload && !img) await suite('POST', `log/${id}/images/${upload}`, `data:image/jpeg;base64,${pictures.at(-1).toString('base64')}`, 'text/plain')
        }
      }
    }
    await sleep(500)
  }
  await context.close()
  const log = await suite('GET', `log/${id}`)
  const file = `${testModule}${addPkce ? '' : '-without-pkce'}`
  writeFileSync(path.join(out, `${file}.json`), JSON.stringify(log, null, 1))
  pictures.forEach((picture, index) => writeFileSync(path.join(out, `${file}-${index + 1}.jpg`), picture))
  const failed = log.filter(({ result }) => result === 'FAILURE').map(({ src, msg }) => ({ condition: src, message: msg }))
  return { name: testModule, status: info.status, result: info.result ?? 'UNKNOWN', failed, trouble }
}

const [client, client2] = [await registerApp('Conformance suite'), await registerApp('Conformance suite two')]
const config = JSON.stringify({
  alias: 'ckauth', description: 'CKAuth, in a runner', server: { discoveryUrl: `${CKAUTH}/.well-known/openid-configuration` },
  client, client2, client_secret_post: client,
})
const makePlan = (name, variant) => suite('POST', `plan?${new URLSearchParams({ planName: name, ...(variant ? { variant: JSON.stringify(variant) } : {}) })}`, config)

let bad = 0
let known = 0
const report = (run, knownAs) => {
  const { name, status, result, failed, trouble } = run
  const fine = status === 'FINISHED' && ['PASSED', 'WARNING', 'REVIEW', 'SKIPPED'].includes(result)
  const expected = !fine && isKnownFailure(run, knownAs)
  // a known failure that passes is news too: a refusal is gone, or the entry is out of date
  const surprise = fine && Boolean(knownAs)
  if(expected) known++
  else if(!fine || surprise) bad++
  console.log(`${surprise ? 'FAIL ' : fine ? 'ok   ' : expected ? 'known' : 'FAIL '}  ${result.padEnd(8)} ${name}${expected ? `: ${knownAs.why}` : surprise ? ', which was known to fail' : ''}${trouble ? ` (${trouble})` : ''}`)
  if(!fine) for(const { condition, message } of failed.slice(0, 4)) console.log(`          ${`${condition}: ${message}`.slice(0, 260)}`)
}

try {
  const basic = { server_metadata: 'discovery', client_registration: 'static_client' }
  for(const [name, variant] of [['oidcc-config-certification-test-plan', null], ['oidcc-basic-certification-test-plan', basic]]) {
    const plan = await makePlan(name, variant)
    console.log(`\n${name}: ${plan.modules.length} tests`)
    if(!plan.modules.length) throw new Error(`${name} has no tests`)
    const results = []
    for(const module of plan.modules) {
      const result = await runModule(plan.id, module)
      results.push(result)
      report(result, KNOWN[result.name])
    }
    const count = kind => results.filter(({ result }) => result === kind).length
    console.log(`${count('PASSED')} passed, ${count('WARNING')} with a warning, ${count('REVIEW')} for a person to look at, ${count('SKIPPED')} skipped, ${count('FAILED')} failed`)
  }

  console.log('\nwithout pkce, as the suite sends it:')
  addPkce = false
  const plan = await makePlan('oidcc-basic-certification-test-plan', basic)
  const refused = await runModule(plan.id, plan.modules.find(({ testModule }) => testModule === 'oidcc-server'))
  report(refused, WITHOUT_PKCE)
} finally {
  await browser.close()
  await database.end()
  door.closeAllConnections()
  door.close()
}
console.log(`\n${known} known failures, ${bad} unexpected results`)
process.exitCode = bad ? 1 : 0
