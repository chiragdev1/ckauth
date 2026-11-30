import crypto from 'crypto'
import type { Request, Response } from 'express'
import { and, eq, gt } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { sessionsTable, usersTable } from '../../db/schema.js'
import { cookieOptions } from '../auth/utils/constants.js'
import { verifyRefreshToken } from '../auth/utils/jwt-token.js'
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
  // auth_time is when the password was last typed: the sign-in that started this session, or a later sudo-mode check
  const {reauthenticatedAt, createdAt} = session
  const authTime = reauthenticatedAt && reauthenticatedAt > createdAt ? reauthenticatedAt : createdAt
  return {userId: session.userId, sessionId: session.sessionId, authTime}
}

// in production the __Host- prefix: the browser then refuses this cookie from any other *.chiragdev.com site, so a sibling
// can't plant its own value and claim a victim's pending request. the prefix needs Secure, so plain http (dev, tests)
// drops it. a function so the tests can check both names
export function browserBindingCookieName(secure = cookieOptions.secure) {
  return secure ? '__Host-oauth_binding' : 'oauth_binding'
}
export const BROWSER_BINDING_COOKIE = browserBindingCookieName()
const bindingValue = /^[0-9a-f]{64}$/

// rule 10: a pending request belongs to the browser that started it. the browser keeps one random value, and each
// request stores its hash. reused while it's valid, so two tabs signing in to two apps don't cancel each other out.
// the hash goes in the row, and setCookie runs only once the row is saved, so a failed request leaves nothing behind
export function bindBrowser(req: Request, res: Response) {
  const existing: unknown = req.cookies[BROWSER_BINDING_COOKIE]
  const value = typeof existing === 'string' && bindingValue.test(existing) ? existing : crypto.randomBytes(32).toString('hex')
  return {
    hash: hashToken(value),
    // path / (the default) is what the __Host- prefix requires
    setCookie: () => res.cookie(BROWSER_BINDING_COOKIE, value, {...cookieOptions, maxAge: PENDING_REQUEST_LIFETIME_SECONDS * 1000}),
  }
}
