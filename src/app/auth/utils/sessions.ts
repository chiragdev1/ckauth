import crypto from 'crypto'
import type { Request, Response } from 'express'
import { and, desc, eq, gt, isNotNull, lt, ne, notInArray, or } from 'drizzle-orm'

import { db } from '../../../db/index.js'
import { sessionsTable, userTotpTable } from '../../../db/schema.js'
import { ApiError } from '../../../utils/api-error.js'
import { cookieOptions } from './constants.js'
import { generateAccessToken, generateRefreshToken, getTokenExpiry, sessionOfRefreshToken } from './jwt-token.js'
import { hashToken } from './tokens.js'

// signing in on an 11th device signs out the one used least recently, so a leaked password can't pile up sessions forever
export const MAX_SESSIONS_PER_USER = 10

// a transaction or the db itself, so a session can be started inside the same transaction as the write that allows it
export type Executor = Pick<typeof db, 'select' | 'selectDistinct' | 'insert' | 'update' | 'delete'>

// what the device list shows; the user agent is whatever the browser claims, so it's cut to the column and never trusted
export function describeClient(req: Request) {
  return {
    userAgent: req.get('user-agent')?.slice(0, 512) || null,
    // node reports ipv4 visitors as ipv4-mapped ipv6 (::ffff:203.0.113.7); people recognise the plain form
    ipAddress: req.ip?.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '').slice(0, 45) || null,
  }
}

// a new row and a new pair of tokens. both carry the session id: ending the session ends the access token too, and a refresh
// token that was just replaced can still sign its own session out (endBrowserSession).
// mfaVerifiedAt: when a code was accepted for it, or null. never left out, so every caller has decided
export async function startSession(executor: Executor, userId: string, req: Request, mfaVerifiedAt: Date | null) {
  const id = crypto.randomUUID()
  const refreshToken = generateRefreshToken({userId, sid: id})
  const expiresAt = getTokenExpiry(refreshToken)

  const [session] = await executor.insert(sessionsTable).values({
    id,
    userId,
    refreshTokenHash: hashToken(refreshToken),
    expiresAt,
    mfaVerifiedAt,
    ...describeClient(req),
  }).returning({id: sessionsTable.id})

  if(!session) {
    throw new Error('Could not create session')
  }

  // the last word, whoever calls: an account with a second factor gets no session without it, not even when it was set up
  // a moment ago. after the insert, which waits for enrolling to finish (its foreign key locks the person's row)
  if(!mfaVerifiedAt && await hasSecondFactor(executor, userId)) {
    throw new ApiError(403, 'Sign in again with the code from your authenticator app', 'MFA_REQUIRED')
  }

  await pruneSessions(executor, userId)

  return {sessionId: session.id, accessToken: generateAccessToken({userId, sid: session.id}), refreshToken}
}

// an admin confirmed their password and a code: the session the request came with makes way for a new one, and only the new
// one carries the confirmation. the delete decides between requests arriving together: null when that session had already
// ended, and then nothing is started. it goes first, or an account with the most sessions allowed would lose another device's.
// alreadyEnded: this same transaction has just ended it (endIfReused). the only place that writes reauthenticated_at
export async function replaceConfirmedSession(tx: Executor, req: Request, {userId, sessionId, alreadyEnded}: {userId: string, sessionId: string, alreadyEnded: boolean}, confirmedAt: Date, mfaVerifiedAt: Date | null) {
  if(!alreadyEnded) {
    const [ended] = await tx.delete(sessionsTable).where(and(eq(sessionsTable.id, sessionId), eq(sessionsTable.userId, userId))).returning({id: sessionsTable.id})
    if(!ended) {
      return null
    }
  }
  const tokens = await startSession(tx, userId, req, mfaVerifiedAt)
  const [confirmed] = await tx.update(sessionsTable).set({reauthenticatedAt: confirmedAt}).where(eq(sessionsTable.id, tokens.sessionId)).returning({id: sessionsTable.id})
  if(!confirmed) {
    throw new Error('Could not confirm the new session')
  }
  return tokens
}

// an admin's second factor (docs/specs/06-admin-mfa.md)
export async function hasSecondFactor(executor: Executor, userId: string) {
  const [factor] = await executor.select({userId: userTotpTable.userId}).from(userTotpTable).where(eq(userTotpTable.userId, userId))
  return factor !== undefined
}

// drops expired sessions, then all but the most recently used MAX_SESSIONS_PER_USER
async function pruneSessions(executor: Executor, userId: string) {
  await executor.delete(sessionsTable).where(and(eq(sessionsTable.userId, userId), lt(sessionsTable.expiresAt, new Date())))

  const newest = executor.select({id: sessionsTable.id}).from(sessionsTable)
    .where(eq(sessionsTable.userId, userId))
    .orderBy(desc(sessionsTable.lastUsedAt), desc(sessionsTable.createdAt))
    .limit(MAX_SESSIONS_PER_USER)

  await executor.delete(sessionsTable).where(and(eq(sessionsTable.userId, userId), notInArray(sessionsTable.id, newest)))
}

export function setSessionCookies(res: Response, tokens: {accessToken: string, refreshToken: string}) {
  res.cookie('access_token', tokens.accessToken, {...cookieOptions, expires: getTokenExpiry(tokens.accessToken)})
  res.cookie('refresh_token', tokens.refreshToken, {...cookieOptions, expires: getTokenExpiry(tokens.refreshToken)})
}

// the session a browser's refresh cookie belongs to, as a condition: by the token's hash, or by the session id signed
// into it. another tab may have renewed the session a moment ago, and the hash alone would then match nothing
export function sessionOfCookie(refreshToken: string) {
  const sid = sessionOfRefreshToken(refreshToken)?.sid
  const byHash = eq(sessionsTable.refreshTokenHash, hashToken(refreshToken))
  return sid ? or(byHash, eq(sessionsTable.id, sid))! : byHash
}

// a request that sends the token replaced last, this soon after, lost a race with another tab or retried: not a copy
const REUSE_GRACE_MS = 60 * 1000

// a refresh token that is ours and unexpired, but no longer its session's current one, was replaced by a renewal. when it
// comes back, two parties may hold the same sign-in, and there's no telling which is the owner: the session ends.
// the exceptions are the token replaced last, for a minute, and a session renewed before that hash was kept.
// one delete carrying the whole rule: of many requests arriving together only one finds the row, and a renewal at the same
// moment is waited for and then seen. null when there was nothing to end
export async function endReusedSession(executor: Executor, refreshToken: string) {
  const token = sessionOfRefreshToken(refreshToken)
  if(!token) {
    return null
  }
  const presented = hashToken(refreshToken)
  const [ended] = await executor.delete(sessionsTable).where(and(
    eq(sessionsTable.id, token.sid),
    eq(sessionsTable.userId, token.userId),
    gt(sessionsTable.expiresAt, new Date()),
    ne(sessionsTable.refreshTokenHash, presented),
    isNotNull(sessionsTable.previousRefreshTokenHash),
    or(ne(sessionsTable.previousRefreshTokenHash, presented), lt(sessionsTable.lastUsedAt, new Date(Date.now() - REUSE_GRACE_MS))),
  )).returning({userId: sessionsTable.userId, userAgent: sessionsTable.userAgent, ipAddress: sessionsTable.ipAddress})
  return ended ?? null
}

// signs this browser out: its session row goes, then its cookies. the access token carries the session id, so it stops
// working at once, and sudo mode (stored on the session) ends with it. found by the refresh token, so it works after the
// access token has expired, and only someone holding one of this session's own tokens can end it. a replaced token can
// too: a sign-out that matched nothing would report success and leave the session alive
export async function endBrowserSession(req: Request, res: Response) {
  const refreshToken: unknown = req.cookies?.refresh_token
  if(typeof refreshToken === 'string' && refreshToken !== '') {
    await db.delete(sessionsTable).where(sessionOfCookie(refreshToken))
  }
  // cleared even with no session row, so a browser holding a dead cookie is fixed too
  clearSessionCookies(res)
}

export function clearSessionCookies(res: Response) {
  res.clearCookie('access_token', cookieOptions)
  res.clearCookie('refresh_token', cookieOptions)
}
