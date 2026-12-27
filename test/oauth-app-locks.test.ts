import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { asc, desc, eq, sql } from 'drizzle-orm'

import { db } from '../src/db/index.js'
import { oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable, oauthRequestsTable, oauthSubjectsTable, usersTable } from '../src/db/schema.js'
import { dropRemovedAddresses, endEverythingIssued, lockAppForChange, withdrawScopes } from '../src/app/oauth/app-changes.js'
import type { Executor } from '../src/app/auth/utils/sessions.js'
import { pruneExpiredOauthGrants, pruneExpiredOauthRequests } from '../src/app/oauth/prune.js'
import { resetDatabase, startApp } from './helpers.js'
import { assertRefused, heldBy, insertApp, oidcApp, tokensFrom, untilBlocked, type App } from './oidc-app.js'

// docs/specs/04-admin-apps.md, A19: an admin's change and a sign-in can't cross, whichever comes first, and nothing here can
// block for good. every race is forced: a transaction of the test's own holds one row until postgres says the others are
// waiting, so the bad order happens each time and not by luck
const baseUrl = await startApp()
const {token, refresh, authorize, allow, connect, unusedCode, person, assertDead} = oidcApp(baseUrl)

beforeEach(resetDatabase)

const switchOff = async (tx: Executor, app: App) => {
  await lockAppForChange(tx, app.id)
  await tx.update(oauthClientsTable).set({status: 'disabled'}).where(eq(oauthClientsTable.id, app.id))
  await endEverythingIssued(tx, app.id)
}
const switchOn = (app: App) => db.update(oauthClientsTable).set({status: 'active'}).where(eq(oauthClientsTable.id, app.id))

const moveTo = (uri: string) => async (tx: Executor, app: App) => {
  await lockAppForChange(tx, app.id)
  await tx.update(oauthClientsTable).set({redirectUris: [uri]}).where(eq(oauthClientsTable.id, app.id))
  await dropRemovedAddresses(tx, app.id, [uri])
}
const takeEmail = async (tx: Executor, app: App) => {
  await lockAppForChange(tx, app.id)
  await tx.update(oauthClientsTable).set({allowedScopes: ['openid', 'profile', 'offline_access']}).where(eq(oauthClientsTable.id, app.id))
  await withdrawScopes(tx, app.id, ['email'])
}

const changes = {
  'switched off': switchOff,
  'its address removed': moveTo('https://shop.example/other'),
  'a scope removed': takeEmail,
}

describe('the change comes first: the sign-in waits, then is refused', () => {
  for(const [name, change] of Object.entries(changes)) {
    test(`Allow, with the app ${name}: no code, no consent`, async () => {
      const app = await insertApp()
      const {browser} = await person()
      const {request} = await authorize(browser, app)
      let answer: ReturnType<typeof allow> | undefined
      await db.transaction(async (tx) => {
        await lockAppForChange(tx, app.id)
        answer = allow(browser, request!)
        await untilBlocked(1)
        await change(tx, app)
      })
      const {status, body} = await answer!
      assert.equal(status, 404, JSON.stringify(body))
      assert.equal(body.message, 'This sign-in request has expired or was started in another browser')
      const left = await heldBy(app)
      assert.deepEqual([left.requests.length, left.unusedCodes.length, left.consents.length], [0, 0, 0])
    })

    test(`/oauth/authorize for a person already allowed, with the app ${name}: ckauth's own page, no code`, async () => {
      const app = await insertApp()
      const {browser} = await person()
      await connect(browser, app)
      let visit: ReturnType<typeof authorize> | undefined
      await db.transaction(async (tx) => {
        await lockAppForChange(tx, app.id)
        visit = authorize(browser, app)
        await untilBlocked(1)
        await change(tx, app)
      })
      const {location, error} = await visit!
      // never back to the app: the address may be the reason for the change
      assert.deepEqual([location.origin, location.pathname, error], ['http://ckauth.test', '/authorize/error', 'invalid_client'])
      assert.equal((await heldBy(app)).unusedCodes.length, 0)
    })
  }

  test('continue after sign-in, with the app switched off: no code', async () => {
    const app = await insertApp()
    const {user, browser} = await person()
    await connect(browser, app)
    await browser.post('/auth/logout')
    const id = (await authorize(browser, app)).location.searchParams.get('continue')
    assert.ok(id)
    assert.equal((await browser.post('/auth/sign-in', {email: user.email, password: user.password})).status, 200)
    let answer: ReturnType<typeof browser.post> | undefined
    await db.transaction(async (tx) => {
      await lockAppForChange(tx, app.id)
      answer = browser.post(`/oauth/requests/${id}/continue`)
      await untilBlocked(1)
      await switchOff(tx, app)
    })
    assert.equal((await answer!).status, 404)
    assert.equal((await heldBy(app)).unusedCodes.length, 0)
  })

  test('a cancel is refused too: it would go back to an address that was removed', async () => {
    const app = await insertApp()
    const {browser} = await person()
    const {request} = await authorize(browser, app)
    let answer: ReturnType<typeof browser.post> | undefined
    await db.transaction(async (tx) => {
      await lockAppForChange(tx, app.id)
      answer = browser.post(`/oauth/requests/${request}/consent`, {allow: false})
      await untilBlocked(1)
      await moveTo('https://shop.example/other')(tx, app)
    })
    const {status, body} = await answer!
    assert.equal(status, 404)
    assert.equal(body.data?.redirectTo, undefined)
  })
})

describe('the sign-in comes first: the change waits, then removes what it made', () => {
  for(const [name, change] of Object.entries(changes)) {
    test(`Allow, then the app ${name}: its code is gone`, async () => {
      const app = await insertApp()
      const {browser} = await person()
      const visit = await authorize(browser, app)
      let answer: ReturnType<typeof allow> | undefined
      let changing: Promise<void> | undefined
      await db.transaction(async (tx) => {
        // Allow has the app's lock and stops at its pending request
        await tx.select().from(oauthRequestsTable).where(eq(oauthRequestsTable.id, visit.request!)).for('update')
        answer = allow(browser, visit.request!)
        await untilBlocked(1)
        changing = db.transaction((other) => change(other, app))
        await untilBlocked(2)
      })
      const allowed = await answer!
      assert.equal(allowed.status, 200, JSON.stringify(allowed.body))
      await changing
      assert.equal((await heldBy(app)).unusedCodes.length, 0)
      await switchOn(app)
      const code = new URL(allowed.body.data.redirectTo).searchParams.get('code')!
      assertRefused(await token(app, visit.redeem(code)))
    })
  }
})

describe('tokens being made while the app changes', () => {
  // a person whose sub for the app isn't there yet. another transaction is about to save the same one, so the request waits for
  // it halfway: after it has spent its code or token, and before it has saved the new one
  async function stopHalfway<T>(app: App, start: () => ReturnType<typeof token>, userId: string, meanwhile: () => Promise<T>) {
    await db.delete(oauthSubjectsTable)
    let asking: ReturnType<typeof token> | undefined
    let other: Promise<T> | undefined
    await db.transaction(async (tx) => {
      await tx.insert(oauthSubjectsTable).values({userId, sector: 'shop.example', subject: 'a'.repeat(43)})
      asking = start()
      await untilBlocked(1)
      other = meanwhile()
      await untilBlocked(2)
    })
    return {other: await other!, answer: await asking!}
  }
  // it has the app's row and waits for the token's. the token's request still has to save a row that points at the app: with a
  // plain FOR UPDATE on the app, the two would wait for each other
  const switchedOff = (app: App) => () => db.transaction((tx) => switchOff(tx, app))

  test('a refresh finishes, no deadlock, and what it got is dead, also after switching on again', async () => {
    const app = await insertApp()
    const {user, browser} = await person()
    const before = await connect(browser, app)
    const {answer: renewed} = await stopHalfway(app, () => refresh(app, before.refreshToken), user.id, switchedOff(app))
    assert.equal((await heldBy(app)).tokens.length, 0)
    await switchOn(app)
    await assertDead(app, before)
    await assertDead(app, tokensFrom(renewed))
  })

  test('a code being redeemed: the same', async () => {
    const app = await insertApp()
    const {user, browser} = await person()
    await connect(browser, app)
    const code = await unusedCode(browser, app)
    const {answer: redeemed} = await stopHalfway(app, () => token(app, code), user.id, switchedOff(app))
    assert.equal((await heldBy(app)).tokens.length, 0)
    await switchOn(app)
    await assertDead(app, tokensFrom(redeemed))
  })

  // deleting an account takes the person's row and then their codes and tokens, so these two must take the person's row first
  // as well. without that, postgres ends one of them with an error
  for(const kind of ['a refresh', 'a code being redeemed']) {
    test(`${kind}, while the person deletes their account: both finish, and nothing is left`, async () => {
      const app = await insertApp()
      const {user, browser} = await person()
      const {refreshToken} = await connect(browser, app)
      const code = await unusedCode(browser, app)
      const {other, answer} = await stopHalfway(app, () => kind === 'a refresh' ? refresh(app, refreshToken) : token(app, code), user.id,
        () => browser.delete('/auth/me', {password: user.password}))
      assert.equal(other.status, 200, JSON.stringify(other.body))
      await assertDead(app, tokensFrom(answer))
      const {consents, unusedCodes, tokens} = await heldBy(app)
      assert.deepEqual([consents.length, unusedCodes.length, tokens.length], [0, 0, 0])
    })
  }

  test('a change holds the people whose codes it removes, so deleting an account can\'t take two of them in the other order', async () => {
    const app = await insertApp()
    const {user, browser} = await person()
    await connect(browser, app)
    await unusedCode(browser, app)
    await unusedCode(browser, app)
    await db.transaction(async (tx) => {
      await switchOff(tx, app)
      await assert.rejects(db.transaction((other) => other.select().from(usersTable).where(eq(usersTable.id, user.id)).for('update', {noWait: true})),
        ({cause}: Error) => (cause as {code?: string}).code === '55P03')
    })
  })
})

describe('other ways the same rows go: they take turns instead of blocking each other', () => {
  // two people allowed the app, and the first one's consent is held, so the change stops halfway: it has the codes, and still
  // needs the second one's consent
  async function whileChanging(first: 'held' | 'theirs', other: (them: Awaited<ReturnType<typeof person>>, app: App) => Promise<{status: number, body: any}>, waits = true) {
    const app = await insertApp()
    const people = [await person(), await person()]
    for(const {browser} of people) {
      await connect(browser, app)
      await unusedCode(browser, app)
    }
    const [holder, them] = first === 'held' ? people : [people[1]!, people[0]!]
    let changing: Promise<void> | undefined
    let answer: Promise<{status: number, body: any}> | undefined
    await db.transaction(async (tx) => {
      await tx.select().from(oauthConsentsTable).where(eq(oauthConsentsTable.userId, holder!.user.id)).for('update')
      changing = db.transaction((change) => switchOff(change, app))
      await untilBlocked(1)
      answer = other(them!, app)
      await (waits ? untilBlocked(2) : answer)
    })
    await changing
    const {status, body} = await answer!
    assert.equal(status, 200, JSON.stringify(body))
    const {consents, unusedCodes, tokens} = await heldBy(app)
    assert.deepEqual([consents.length, unusedCodes.length, tokens.length], [1, 0, 0])
  }

  for(const first of ['held', 'theirs'] as const) {
    test(`a person disconnecting the app (the ${first} consent first)`, async () => {
      await whileChanging(first, ({browser}, app) => browser.delete(`/auth/apps/${app.id}`))
    })
    test(`a person deleting their account (the ${first} consent first)`, async () => {
      await whileChanging(first, ({browser, user}) => browser.delete('/auth/me', {password: user.password}))
    })
    test(`a person changing their password (the ${first} consent first)`, async () => {
      // it removes consents and tokens but never codes, so it waits only if the change already has its consent
      await whileChanging(first, ({browser, user}) => browser.post('/auth/change-password', {currentPassword: user.password, newPassword: 'another-secret1'}), first === 'theirs')
    })
  }
})

describe('one order for everyone', () => {
  // while someone holds the person's row, as deleting their account does, nothing else that deletion needs may be taken yet
  const free = (tx: Executor, app: App) => tx.select().from(oauthClientsTable).where(eq(oauthClientsTable.id, app.id)).for('update', {noWait: true})

  test('/oauth/authorize and continue hold the person before the app, which a deletion of the admin who registered it needs', async () => {
    const app = await insertApp()
    const {user, browser} = await person()
    const {request} = await authorize(browser, app)
    await db.insert(oauthConsentsTable).values({userId: user.id, clientId: app.id, scopes: ['openid', 'profile', 'email', 'offline_access']})
    for(const start of [() => browser.post(`/oauth/requests/${request}/continue`), () => authorize(browser, app)]) {
      let answer: Promise<unknown> | undefined
      await db.transaction(async (tx) => {
        await tx.select().from(usersTable).where(eq(usersTable.id, user.id)).for('update')
        answer = start()
        await untilBlocked(1)
        await free(tx, app)
      })
      await answer
    }
    assert.equal((await heldBy(app)).unusedCodes.length, 2)
  })

  test('an admin\'s change holds the admin who registered the app before the app, for the same reason', async () => {
    const {user, browser} = await person()
    const app = await insertApp('Shop', {registeredBy: user.id})
    await connect(browser, app)
    await unusedCode(browser, app)
    let changing: Promise<void> | undefined
    await db.transaction(async (tx) => {
      await tx.select().from(usersTable).where(eq(usersTable.id, user.id)).for('update')
      changing = db.transaction((change) => switchOff(change, app))
      await untilBlocked(1)
      await free(tx, app)
    })
    await changing
    assert.equal((await heldBy(app)).unusedCodes.length, 0)
  })

  test('/oauth/revoke holds the person before their tokens', async () => {
    const app = await insertApp()
    const {user, browser} = await person()
    const {refreshToken} = await connect(browser, app)
    let answer: Promise<Response> | undefined
    await db.transaction(async (tx) => {
      await tx.select().from(usersTable).where(eq(usersTable.id, user.id)).for('update')
      answer = fetch(`${baseUrl}/oauth/revoke`, {
        method: 'POST', body: new URLSearchParams({token: refreshToken}),
        headers: {authorization: `Basic ${Buffer.from(`${app.id}:${app.secret}`).toString('base64')}`},
      })
      await untilBlocked(1)
      await tx.select().from(oauthRefreshTokensTable).for('update', {noWait: true})
    })
    assert.equal((await answer!).status, 200)
    assert.equal((await heldBy(app)).tokens.length, 0)
  })

  test('refresh tokens are deleted in the order of their ids, whatever order they were saved in', async () => {
    const app = await insertApp()
    for(let count = 0; count < 4; count++) {
      await connect((await person()).browser, app)
    }
    // saved again from the highest id to the lowest, so reading the table from its start gives the wrong order
    const rows = await db.select().from(oauthRefreshTokensTable).orderBy(desc(oauthRefreshTokensTable.id))
    await db.delete(oauthRefreshTokensTable)
    for(const row of rows) {
      await db.insert(oauthRefreshTokensTable).values(row)
    }
    let changing: Promise<void> | undefined
    await db.transaction(async (tx) => {
      const [first, ...others] = await tx.select({id: oauthRefreshTokensTable.id}).from(oauthRefreshTokensTable).orderBy(asc(oauthRefreshTokensTable.id))
      await tx.select().from(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.id, first!.id)).for('update')
      changing = db.transaction((other) => switchOff(other, app))
      await untilBlocked(1)
      for(const {id} of others) {
        await tx.select().from(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.id, id)).for('update', {noWait: true})
      }
    })
    await changing
    assert.equal((await heldBy(app)).tokens.length, 0)
  })

  test('the hourly cleanup waits for nobody: it leaves a locked row for the next hour', async () => {
    const app = await insertApp()
    for(let count = 0; count < 2; count++) {
      const {browser} = await person()
      await connect(browser, app)
      await unusedCode(browser, app)
      await authorize((await person()).browser, app)
    }
    await db.execute(sql`update oauth_requests set created_at = now() - interval '3 days', expires_at = now() - interval '3 days' + interval '10 minutes'`)
    await db.execute(sql`update oauth_codes set created_at = now() - interval '3 days', expires_at = now() - interval '3 days' + interval '1 minute'`)
    await db.execute(sql`update oauth_refresh_tokens set created_at = now() - interval '20 days', expires_at = now() + interval '10 days', idle_expires_at = now() - interval '6 days'`)
    const before = {requests: await db.$count(oauthRequestsTable), codes: await db.$count(oauthCodesTable), refreshTokens: await db.$count(oauthRefreshTokensTable)}
    await db.transaction(async (tx) => {
      await tx.select().from(oauthRequestsTable).limit(1).for('update')
      await tx.select().from(oauthCodesTable).limit(1).for('update')
      await tx.select().from(oauthRefreshTokensTable).limit(1).for('update')
      assert.equal(await pruneExpiredOauthRequests(), before.requests - 1)
      assert.deepEqual(await pruneExpiredOauthGrants(), {codes: before.codes - 1, refreshTokens: before.refreshTokens - 1})
    })
    assert.equal(await pruneExpiredOauthRequests(), 1)
    assert.deepEqual(await pruneExpiredOauthGrants(), {codes: 1, refreshTokens: 1})
  })
})
