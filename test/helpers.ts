import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after } from 'node:test'
import { createHash } from 'node:crypto'
import bcrypt from 'bcrypt'
import { eq, sql } from 'drizzle-orm'
import { pino, type Logger } from 'pino'

import { createExpressApplication } from '../src/app/index.js'
import { withAuditMaintenance } from '../src/app/auth/utils/audit.js'
import { db } from '../src/db/index.js'
import { auditEventsTable, oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable, oauthRequestsTable, oauthSubjectsTable, failedEmailsTable, pendingPhotoDeletionsTable, referralVisitsTable, sessionsTable, usersTable, userTotpTable } from '../src/db/schema.js'
import { outbox } from '../src/utils/mail.js'
import { forgetWaitingLinks } from '../src/app/mail/deliver.js'
import { settled } from '../src/utils/background.js'
import { createTotpSecret, stepAt, totpCode } from '../src/app/auth/utils/totp.js'
import { loadTotpKey, sealTotpSecret } from '../src/app/auth/utils/totp-secret.js'
import type { UserRole } from '../src/app/auth/utils/constants.js'

// the real app on a free port, one per test file; closed with the db pool once the file's tests have run.
// call it at the top level of a test file, so after() belongs to the file rather than to a hook
export async function startApp() {
  const server = await new Promise<Server>((resolve) => {
    const listening = createExpressApplication().listen(0, () => resolve(listening))
  })

  after(async () => {
    // fetch keeps connections alive for a few seconds, which would hold close() open
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await db.$client.end()
  })

  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

// a fresh slate for every test: no users, no mails. every table is named, and no CASCADE on purpose: if the database
// holds tables this schema doesn't know (someone else's test database), postgres refuses instead of emptying them
export async function resetDatabase() {
  // nothing left over from the last test may write into this one
  await settled()
  forgetWaitingLinks()
  // the activity log refuses a truncate unless the transaction opts in (withAuditMaintenance)
  // failed_emails and pending_photo_deletions have no foreign key, so nothing else would empty them
  // postgres refuses to truncate a table others reference unless they're in the same statement, so a new table with a
  // foreign key to users (or to oauth_clients) must be added here
  await withAuditMaintenance((tx) => tx.execute(sql`truncate table ${auditEventsTable}, ${failedEmailsTable}, ${pendingPhotoDeletionsTable}, ${referralVisitsTable}, ${sessionsTable}, ${userTotpTable}, ${oauthRequestsTable}, ${oauthCodesTable}, ${oauthConsentsTable}, ${oauthRefreshTokensTable}, ${oauthSubjectsTable}, ${oauthClientsTable}, ${usersTable}`))
  outbox.length = 0
}

type ApiResult = {status: number, body: any, setCookies: string[], headers: Headers}

let clientCount = 0

// a tiny browser: remembers the cookies the api sets, and sends them back, like credentials: 'include'.
// each client also has its own ip (sent as X-Forwarded-For, which the app trusts for one proxy hop), so per-ip rate limits
// behave as they would for separate visitors instead of every test sharing 127.0.0.1
export class Client {
  private cookies = new Map<string, string>()
  readonly ip: string
  // what the "browser" calls itself; fetch's default is "node"
  userAgent: string | undefined
  // headers a real browser adds on its own (Origin, Sec-Fetch-Site), for tests about where a request came from
  browserHeaders: Record<string, string> = {}

  constructor(private baseUrl: string, ip?: string) {
    clientCount += 1
    this.ip = ip ?? `10.${(clientCount >> 16) & 255}.${(clientCount >> 8) & 255}.${clientCount & 255}`
  }

  cookie(name: string) {
    return this.cookies.get(name)
  }

  // a second "device" holding the same cookies, e.g. to replay an old refresh token later
  clone() {
    const copy = new Client(this.baseUrl, this.ip)
    copy.cookies = new Map(this.cookies)
    return copy
  }

  // redirect: 'manual' answers a 3xx with its Location instead of following it, like reading a browser's network tab
  async request(method: string, path: string, body?: unknown, redirect: 'follow' | 'manual' = 'follow'): Promise<ApiResult> {
    const headers: Record<string, string> = {...this.browserHeaders, 'x-forwarded-for': this.ip}
    if(this.userAgent) {
      headers['user-agent'] = this.userAgent
    }
    // FormData (uploads) sets its own multipart content type, with the boundary; anything else is sent as JSON
    const isForm = body instanceof FormData
    if(this.cookies.size > 0) {
      headers.cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    }
    if(body !== undefined && !isForm) {
      headers['content-type'] = 'application/json'
    }

    const response = await fetch(`${this.baseUrl}${path}`, {method, headers, redirect, body: body === undefined ? null : isForm ? body : JSON.stringify(body)})

    const setCookies = response.headers.getSetCookie()
    for(const line of setCookies) {
      const pair = line.split(';')[0] ?? ''
      const name = pair.slice(0, pair.indexOf('='))
      const value = pair.slice(pair.indexOf('=') + 1)
      // res.clearCookie() sends an empty value that expired in 1970
      if(value === '' || /expires=Thu, 01 Jan 1970/i.test(line)) {
        this.cookies.delete(name)
      } else {
        this.cookies.set(name, value)
      }
    }

    const answer = {status: response.status, body: await response.json().catch(() => null), setCookies, headers: response.headers}
    // some work carries on after the answer (utils/background.ts): without waiting, "no mail" would pass before it was sent
    await settled()
    return answer
  }

  get(path: string) {
    return this.request('GET', path)
  }

  // a top-level navigation that stops at the first redirect: where the browser would go next, as a URL
  async navigate(path: string) {
    const response = await this.request('GET', path, undefined, 'manual')
    const location = response.headers.get('location')
    return {...response, location: location === null ? null : new URL(location)}
  }

  // for tests that need a cookie the api would never set, e.g. a forged or expired token
  setCookie(name: string, value: string) {
    this.cookies.set(name, value)
  }

  post(path: string, body?: unknown) {
    return this.request('POST', path, body)
  }

  patch(path: string, body?: unknown) {
    return this.request('PATCH', path, body)
  }

  delete(path: string, body?: unknown) {
    return this.request('DELETE', path, body)
  }
}

type NewUser = {email?: string, password?: string, firstName?: string, role?: UserRole, verified?: boolean}

let userCount = 0

// straight into the database, so a test about admins doesn't depend on sign-up and email verification working
export async function createUser({email, password = 'secret123', firstName = 'Test', role = 'user', verified = true}: NewUser = {}) {
  userCount += 1
  const values = {
    firstName,
    email: email ?? `user${userCount}@ckauth.test`,
    // the lowest bcrypt cost keeps the suite fast; compare() reads the cost from the hash, so sign-in works the same
    password: await bcrypt.hash(password, 4),
    emailVerified: verified,
    role,
  }

  const [user] = await db.insert(usersTable).values(values).returning({id: usersTable.id, email: usersTable.email})
  assert.ok(user, 'test user was not created')
  return {...user, password}
}

// gives an account a second factor, straight into the database, as createUser does. the real way in is the command
// (test/manage-users.test.ts)
export async function giveSecondFactor(userId: string) {
  const secret = createTotpSecret()
  const key = loadTotpKey()
  assert.ok(key, 'the tests have no TOTP_ENCRYPTION_KEY')
  await db.insert(userTotpTable).values({userId, secret: sealTotpSecret(key, userId, secret), lastUsedStep: 0})
  return secret
}

// an admin as they are in production: with a second factor. pass the result to signIn, which types the code too
export async function createAdmin(options: Omit<NewUser, 'role'> = {}) {
  const admin = await createUser({...options, role: 'admin'})
  return {...admin, secret: await giveSecondFactor(admin.id)}
}

// the code the app on the phone shows now, or some steps away from now
export function codeFrom(secret: Buffer, stepsAway = 0) {
  return totpCode(secret, stepAt(Date.now()) + stepsAway)
}

// the same, after forgetting which codes were used: a test that signs in twice would otherwise wait 30 seconds for the next
export async function freshCode({id, secret}: {id: string, secret: Buffer}) {
  await db.update(userTotpTable).set({lastUsedStep: 0}).where(eq(userTotpTable.userId, id))
  return codeFrom(secret)
}

export async function signIn(baseUrl: string, user: {id?: string, email: string, password: string, secret?: Buffer}) {
  const client = new Client(baseUrl)
  const response = await client.post('/auth/sign-in', {email: user.email, password: user.password, ...(user.id && user.secret && {code: await freshCode({id: user.id, secret: user.secret})})})
  assert.equal(response.status, 200, `sign-in as ${user.email} failed: ${JSON.stringify(response.body)}`)
  return client
}

// the newest mail to this address; fails the test if there is none
export function lastMailTo(email: string) {
  const mail = outbox.findLast((sent) => sent.to === email)
  assert.ok(mail, `no mail was sent to ${email}`)
  return mail
}

// the single-use token from a verify or reset link, exactly as the user would click it
export function tokenFrom(mail: {text: string}) {
  const token = mail.text.match(/token=([0-9a-f]{64})/)?.[1]
  assert.ok(token, 'the mail has no token link')
  return token
}

// the whole stored row, to check what the database really holds (hashes, expiry times)
export async function findUser(email: string) {
  const [user] = await db.select().from(usersTable).where(eq(usersTable.email, email))
  return user
}

// signs up through the api and returns the token from the verification mail
export async function signUp(baseUrl: string, email: string, password = 'secret123') {
  const response = await new Client(baseUrl).post('/auth/sign-up', {firstName: 'Ada', email, password})
  assert.equal(response.status, 201)
  return tokenFrom(lastMailTo(email))
}

export function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

// every session row of a user, newest first, to check what the database holds for each device
export async function sessionsOf(userId: string) {
  return db.select().from(sessionsTable).where(eq(sessionsTable.userId, userId)).orderBy(sql`${sessionsTable.createdAt} desc`)
}

export function mailsTo(email: string) {
  return outbox.filter((sent) => sent.to === email)
}

// presses Allow on the consent screen, which names the account it showed: whoever this browser is signed in as
export async function allowRequest(browser: Client, id: string) {
  const me = await browser.get('/auth/me')
  return browser.post(`/oauth/requests/${id}/consent`, {allow: true, account: me.body?.data?.id ?? crypto.randomUUID()})
}

// pino writes every line to its stream, and children share their parent's, so swapping it on one logger catches the
// lines of that logger and every child made from it
export function captureLogs(target: Logger) {
  const loggerWithStream = target as unknown as Record<symbol, unknown>
  const previous = {stream: loggerWithStream[pino.symbols.streamSym], level: target.level}
  const lines: string[] = []
  loggerWithStream[pino.symbols.streamSym] = {write: (line: string) => { lines.push(line) }}
  target.level = 'info'
  return {
    lines,
    entries: () => lines.map((line) => JSON.parse(line)),
    restore() {
      loggerWithStream[pino.symbols.streamSym] = previous.stream
      target.level = previous.level
    },
  }
}
