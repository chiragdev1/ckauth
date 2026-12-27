import assert from 'node:assert/strict'
import { before, describe, test } from 'node:test'
import { eq, sql, type SQL } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { oauthConsentsTable } from '../src/db/schema.js'
import { logger } from '../src/utils/logger.js'
import { captureLogs, Client, createAdmin, createUser, freshCode, resetDatabase, signIn, startApp } from './helpers.js'
import { assertRefused, insertApp, oidcApp, tokensFrom, type App, type Tokens } from './oidc-app.js'
import { countFrom, randomFrom, seed } from './random.js'

// everything that gives access against everything that takes it away, two at a time, through the real endpoints
// (docs/specs/07-proof.md, P7). whatever the order, nothing that was cut off still works, nothing else breaks, and postgres
// never has to end one of them with a deadlock. RACE_ROUNDS=100 is the proof; a few rounds run with every `pnpm test`
const baseUrl = await startApp()
const {token, refresh, userinfo, authorize, allow, connect, unusedCode} = oidcApp(baseUrl)
const ROUNDS = countFrom('RACE_ROUNDS', 1)
const random = randomFrom(seed)

before(resetDatabase)

type Answer = {status: number, body: any}
type Scene = Awaited<ReturnType<typeof scene>>

// switching apps off counts towards an admin's 30 writes in 15 minutes, so a new admin takes over in time
let admin: {browser: Client, writes: number} | undefined
async function adminBrowser() {
  if(!admin || admin.writes >= 28) {
    const user = await createAdmin()
    const browser = await signIn(baseUrl, user)
    assert.equal((await browser.post('/admin/reauth', {password: user.password, code: await freshCode(user)})).status, 200)
    admin = {browser, writes: 0}
  }
  admin.writes += 1
  return admin.browser
}

// one person, signed in on a phone and a laptop, with an app that holds tokens, a code it hasn't redeemed yet and a consent
// screen that is still open
async function scene() {
  const user = await createUser()
  const [phone, laptop] = [await signIn(baseUrl, user), await signIn(baseUrl, user)]
  const app = await insertApp()
  const tokens = await connect(phone, app)
  const code = await unusedCode(phone, app)
  const open = await authorize(phone, app, {prompt: 'consent'})
  assert.ok(open.request)
  return {user, phone, laptop, app, tokens, code, request: open.request, redeemAllowed: open.redeem, renewed: [] as Client[]}
}

async function revoke(app: App, refreshToken: string) {
  const response = await fetch(`${baseUrl}/oauth/revoke`, {
    method: 'POST',
    headers: {authorization: `Basic ${Buffer.from(`${app.id}:${app.secret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({token: refreshToken}).toString(),
  })
  return {status: response.status, body: await response.json().catch(() => null) as any}
}

// each one is a request someone could make at any moment. a clone is another tab with the same cookies
const actions = {
  'redeem the code': ({app, code}) => token(app, code),
  'refresh': ({app, tokens}) => refresh(app, tokens.refreshToken),
  'revoke': ({app, tokens}) => revoke(app, tokens.refreshToken),
  'Allow': ({phone, request}) => allow(phone.clone(), request),
  'renew the session': async ({phone, renewed}) => {
    const tab = phone.clone()
    const answer = await tab.post('/auth/refresh')
    renewed.push(tab)
    return answer
  },
  'sign out': ({phone}) => phone.clone().post('/auth/logout'),
  'disconnect': ({laptop, app}) => laptop.clone().delete(`/auth/apps/${app.id}`),
  'switch the app off': async ({app}) => (await adminBrowser()).post(`/admin/apps/${app.id}/disable`),
  'change the password': ({laptop, user}) => laptop.clone().post('/auth/change-password', {currentPassword: user.password, newPassword: 'another-secret-9'}),
  'delete the account': ({laptop, user}) => laptop.clone().delete('/auth/me', {password: user.password}),
} satisfies Record<string, (scene: Scene) => Promise<Answer>>
type Action = keyof typeof actions
const names = Object.keys(actions) as Action[]
const pairs = names.flatMap((one, index) => names.slice(index).map((other) => [one, other] as const))

// what must be true once both have finished, whichever came first
async function check(at: Scene, pair: readonly [Action, Action], answers: readonly [Answer, Answer]) {
  const did = (...which: Action[]) => pair.some((name) => which.includes(name))
  const answersOf = (name: Action) => answers.filter((_, index) => pair[index] === name)
  for(const [index, {status, body}] of answers.entries()) {
    assert.ok(status < 500, `${pair[index]} answered ${status}: ${JSON.stringify(body)}`)
  }
  if(did('switch the app off')) {
    // on again, so what is refused below is refused because it was ended, and not because the app is off
    assert.equal((await (await adminBrowser()).post(`/admin/apps/${at.app.id}/enable`)).status, 200)
  }

  const issued: Tokens[] = [...answersOf('redeem the code'), ...answersOf('refresh')].filter(({status}) => status === 200).map(tokensFrom)
  const cutOff = did('disconnect', 'switch the app off', 'change the password', 'delete the account')
  if(cutOff) {
    for(const tokens of [at.tokens, ...issued]) {
      assert.equal(await userinfo(tokens.accessToken), 401, 'an access token survived')
      assertRefused(await refresh(at.app, tokens.refreshToken))
    }
    assertRefused(await token(at.app, at.code))
  }

  // the code an Allow gave works only if the permission behind it still stands
  const allowed = answersOf('Allow').filter(({status}) => status === 200)
  const consents = await db.select().from(oauthConsentsTable).where(eq(oauthConsentsTable.clientId, at.app.id))
  if(did('change the password', 'delete the account')) {
    assert.equal(consents.length, 0, 'a permission survived')
  }
  for(const {body} of allowed) {
    const result = await token(at.app, at.redeemAllowed(new URL(body.data.redirectTo).searchParams.get('code')!))
    if(consents.length === 0 || did('switch the app off')) {
      assertRefused(result)
    } else {
      assert.equal(result.status, 200, JSON.stringify(result.body))
    }
  }

  // the same thing twice: one wins, and a code or token that came back ends its whole family
  if(pair[0] === pair[1]) {
    const wins = answers.filter(({status}) => status === 200).length
    if(did('redeem the code', 'refresh', 'Allow', 'renew the session')) {
      assert.equal(wins, 1, `${wins} of two won`)
    }
    if(did('redeem the code', 'refresh')) {
      assertRefused(await refresh(at.app, issued[0]!.refreshToken))
    }
  }
  if(did('revoke')) {
    for(const tokens of [at.tokens, ...answersOf('refresh').filter(({status}) => status === 200).map(tokensFrom)]) {
      assertRefused(await refresh(at.app, tokens.refreshToken))
    }
  }
  // and nobody is cut off by something that shouldn't
  if(!cutOff) {
    assert.equal(await userinfo(at.tokens.accessToken), 200, 'the app was cut off')
    if(!did('refresh', 'revoke')) {
      assert.equal((await refresh(at.app, at.tokens.refreshToken)).status, 200, 'the other sign-in was cut off')
    }
  }

  // the phone: its session, under the cookie it had and any it was given since
  const signedOut = did('sign out', 'change the password', 'delete the account')
  const tabs = await Promise.all([at.phone, ...at.renewed].map(async (tab) => (await tab.clone().get('/auth/me')).status))
  assert.ok(tabs.every((status) => status === (signedOut ? 401 : 200)), `the phone's tabs: ${tabs.join(', ')}`)
  if(signedOut) {
    for(const tab of at.renewed) {
      assert.equal((await tab.clone().post('/auth/refresh')).status, 401, 'a renewed session survived')
    }
  }
}

async function withoutDeadlock(run: () => Promise<void>) {
  const log = captureLogs(logger)
  try {
    await run()
  } finally {
    log.restore()
  }
  assert.doesNotMatch(log.lines.join('\n'), /deadlock/)
}

// roughly how long each takes, so the second can start anywhere inside the first
const took = new Map<Action, number>()
async function timed(name: Action, at: Scene) {
  const started = performance.now()
  const answer: Answer = await actions[name](at)
  took.set(name, performance.now() - started)
  return answer
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe(`every two at the same moment, ${ROUNDS} rounds each (FUZZ_SEED=${seed})`, () => {
  for(const pair of pairs) {
    test(pair.join(' + '), async () => {
      for(let round = 1; round <= ROUNDS; round++) {
        await withoutDeadlock(async () => {
          const at = await scene()
          const [first, second] = [took.get(pair[0]) ?? 10, took.get(pair[1]) ?? 10]
          const offset = random() * (first + second) - second
          const answers = await Promise.all([
            pause(Math.max(0, -offset)).then(() => timed(pair[0], at)),
            pause(Math.max(0, offset)).then(() => timed(pair[1], at)),
          ])
          await check(at, pair, answers)
        }).catch((error) => { throw new Error(`round ${round}: ${error.message}`, {cause: error}) })
      }
    })
  }
})

// luck rarely finds a deadlock. so hold one row that both need, let them queue behind it in a known order, and let go: if the
// first holds something the second needs and the other way round, this is where they block each other, every time
const rows = {
  'the person': ({user}) => sql`select 1 from users where id = ${user.id}`,
  'the session': ({user}) => sql`select 1 from sessions where user_id = ${user.id}`,
  'the app': ({app}) => sql`select 1 from oauth_clients where id = ${app.id}`,
  'the consent': ({app}) => sql`select 1 from oauth_consents where client_id = ${app.id}`,
  'the code': ({app}) => sql`select 1 from oauth_codes where client_id = ${app.id}`,
  'the refresh token': ({app}) => sql`select 1 from oauth_refresh_tokens where client_id = ${app.id}`,
} satisfies Record<string, (scene: Scene) => SQL>
type Row = keyof typeof rows

// waits until this many queries are waiting for a lock, or the request is over without needing the row
async function untilWaiting(count: number, request: Promise<unknown>) {
  let over = false
  void request.finally(() => { over = true })
  for(const deadline = Date.now() + 3000; Date.now() < deadline && !over;) {
    const {rows: [found]} = await db.execute<{waiting: number}>(sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)
    if(Number(found?.waiting) >= count) {
      return true
    }
    await pause(2)
  }
  return false
}

describe('every two, in a known order behind each row they share', () => {
  const ordered = names.flatMap((first) => names.map((second) => [first, second] as const))
  const cases = ordered.flatMap((pair) => (Object.keys(rows) as Row[]).map((row) => ({pair, row})))
  // all of them for the proof. with every `pnpm test`, the ones that take everything away, which hold the most rows
  const heavy: Action[] = ['switch the app off', 'delete the account', 'disconnect']
  const always = ({pair, row}: typeof cases[number]) => pair.every((name) => heavy.includes(name)) && row !== 'the session'
    || row === 'the person' && pair[0] === 'delete the account' && pair[1] === 'change the password'
  const chosen = ROUNDS > 1 ? cases : cases.filter(always)

  for(const row of Object.keys(rows) as Row[]) {
    test(`behind ${row}`, async () => {
      let queued = 0
      for(const {pair} of chosen.filter((each) => each.row === row)) {
        await withoutDeadlock(async () => {
          const at = await scene()
          // made before the row is held: becoming an admin needs no row of this person's, but takes a while
          await adminBrowser()
          let running: Promise<Answer>[] = []
          await db.transaction(async (tx) => {
            await tx.execute(sql`${rows[row](at)} for update`)
            const first = actions[pair[0]](at)
            const waiting = await untilWaiting(1, first)
            const second = actions[pair[1]](at)
            running = [first, second]
            if(await untilWaiting(waiting ? 2 : 1, second) && waiting) {
              queued += 1
            }
          })
          await check(at, pair, await Promise.all(running) as [Answer, Answer])
        }).catch((error) => { throw new Error(`${pair.join(', then ')}: ${error.message}`, {cause: error}) })
      }
      // if nothing ever queued, the row or the actions changed and this proves nothing
      assert.ok(queued > 0 || row === 'the session' && ROUNDS === 1, `no two ever waited behind ${row}`)
    })
  }
})

test('every action does what its name says when nothing else is running', async () => {
  for(const name of names) {
    const at = await scene()
    const {status, body} = await actions[name](at)
    assert.equal(status, 200, `${name}: ${JSON.stringify(body)}`)
  }
})
