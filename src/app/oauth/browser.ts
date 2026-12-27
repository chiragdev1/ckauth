import crypto from 'crypto'
import type { Request, Response } from 'express'
import { and, eq, gt } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { ApiError } from '../../utils/api-error.js'
import { sessionsTable, usersTable } from '../../db/schema.js'
import { cookieOptions } from '../auth/utils/constants.js'
import { verifyRefreshToken } from '../auth/utils/jwt-token.js'
import type { Executor } from '../auth/utils/sessions.js'
import { hashToken } from '../auth/utils/tokens.js'

// how long a pending /authorize request waits for sign-in and consent; the oauth_requests lifetime check allows at most this
export const PENDING_REQUEST_LIFETIME_SECONDS = 10 * 60

export type BrowserSession = {userId: string, sessionId: string, authTime: Date}

// the ckauth session of the browser behind this request, or null. /authorize is a top-level navigation from another
// site, which carries the lax session cookies. it reads the refresh token rather than the access token: the access cookie
// lasts 15 minutes, and someone signed in an hour ago is still signed in. read-only: nothing is rotated or extended here
export async function findBrowserSession(req: Request): Promise<BrowserSession | null> {
  const token: unknown = req.cookies.refresh_token
  if(typeof token !== 'string') {
    return null
  }
  let tokenUserId: unknown
  try {
    tokenUserId = verifyRefreshToken(token).userId
  } catch {
    return null
  }

  // the same conditions as /auth/refresh: the device's row still exists, hasn't expired and belongs to the token's
  // user. and as sign-in: an unverified user has no session that counts (rule 21)
  const [session] = await db.select({
    userId: sessionsTable.userId,
    sessionId: sessionsTable.id,
    createdAt: sessionsTable.createdAt,
    reauthenticatedAt: sessionsTable.reauthenticatedAt,
  }).from(sessionsTable)
    .innerJoin(usersTable, eq(usersTable.id, sessionsTable.userId))
    .where(and(eq(sessionsTable.refreshTokenHash, hashToken(token)), gt(sessionsTable.expiresAt, new Date()), eq(usersTable.emailVerified, true)))
    .limit(1)

  if(!session || session.userId !== tokenUserId) {
    return null
  }
  return {userId: session.userId, sessionId: session.sessionId, authTime: authTimeOf(session)}
}

// whether this browser holds a session cookie at all, dead or alive. cheaper and more cautious than findBrowserSession, which
// can't tell a session that ended from one whose cookie another tab is replacing right now
export function hasSessionCookie(req: Request) {
  const token: unknown = req.cookies.refresh_token
  return typeof token === 'string' && token !== ''
}

// auth_time is when the password was last typed: the sign-in that started this session, or a later sudo-mode check
function authTimeOf({createdAt, reauthenticatedAt}: {createdAt: Date, reauthenticatedAt: Date | null}) {
  return reauthenticatedAt && reauthenticatedAt > createdAt ? reauthenticatedAt : createdAt
}

// the same session as findBrowserSession, for an endpoint behind authenticateToken, which has already checked the
// device's row, its expiry and the verified email. read again here only for the two times auth_time is made of; a row
// gone in between (signed out that instant) is the same 401 authenticateToken gives
export async function sessionOf(userId: string, sessionId: string): Promise<BrowserSession> {
  const [session] = await db.select({createdAt: sessionsTable.createdAt, reauthenticatedAt: sessionsTable.reauthenticatedAt})
    .from(sessionsTable)
    .where(and(eq(sessionsTable.id, sessionId), eq(sessionsTable.userId, userId)))
    .limit(1)
  if(!session) {
    throw ApiError.unauthorized('Session has ended')
  }
  return {userId, sessionId, authTime: authTimeOf(session)}
}

// keeps this session from being deleted until the transaction ends, or refuses if it's already gone. a password change
// deletes the sessions and then the consents (rule 18): without this, an Allow that checked its session a moment earlier
// could save a consent after that, and the app would outlive the change. key share blocks only a delete, not the
// last-used updates.
// the person's row first: deleting the account and setting up an admin's second factor lock it before the sessions, and the
// consent saved after this needs it too. taken the other way round, each could wait for the other
export async function holdSession(tx: Executor, {userId, sessionId}: BrowserSession) {
  await tx.select({id: usersTable.id}).from(usersTable).where(eq(usersTable.id, userId)).for('key share')
  const [held] = await tx.select({id: sessionsTable.id}).from(sessionsTable).where(eq(sessionsTable.id, sessionId)).for('key share')
  if(!held) {
    throw ApiError.unauthorized('Session has ended')
  }
}

// in production the __Host- prefix: the browser then refuses this cookie from any other *.chiragdev.com site, so a sibling
// can't plant its own value and claim a victim's pending request. the prefix needs Secure, so plain http (dev, tests)
// drops it. a function so the tests can check both names
export function browserBindingCookieName(secure = cookieOptions.secure) {
  return secure ? '__Host-oauth_binding' : 'oauth_binding'
}
export const BROWSER_BINDING_COOKIE = browserBindingCookieName()
const bindingValue = /^[0-9a-f]{64}$/

// this browser's binding value, or null when it has none (or one ckauth never set)
function bindingOf(req: Request) {
  const value: unknown = req.cookies[BROWSER_BINDING_COOKIE]
  return typeof value === 'string' && bindingValue.test(value) ? value : null
}

// the hash a pending request of this browser stores, or null: a browser without the cookie owns no pending request
export function browserBindingHash(req: Request) {
  const value = bindingOf(req)
  return value === null ? null : hashToken(value)
}

// rule 10: a pending request belongs to the browser that started it. the browser keeps one random value, and each
// request stores its hash. reused while it's valid, so two tabs signing in to two apps don't cancel each other out.
// the hash goes in the row, and setCookie runs only once the row is saved, so a failed request leaves nothing behind
export function bindBrowser(req: Request, res: Response) {
  const value = bindingOf(req) ?? crypto.randomBytes(32).toString('hex')
  return {
    hash: hashToken(value),
    // path / (the default) is what the __Host- prefix requires
    setCookie: () => res.cookie(BROWSER_BINDING_COOKIE, value, {...cookieOptions, maxAge: PENDING_REQUEST_LIFETIME_SECONDS * 1000}),
  }
}
