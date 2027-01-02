import type { NextFunction, Request, Response } from 'express'
import { eq } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { sessionsTable, userTotpTable } from '../../db/schema.js'
import { ApiError } from '../../utils/api-error.js'
import { ADMIN_REAUTH_WINDOW_MS } from '../auth/utils/constants.js'

// everything under /admin, reads included, needs a session that was started with a code (docs/specs/06-admin-mfa.md, M8), so a
// stolen password isn't enough. it reads the session's mark and never guesses from when the session began. the second factor
// must also still exist: an admin demoted and promoted again has none, and an old session's mark mustn't stand in for it.
// the two codes tell the page what to say: set one up on the server, or sign in again
export async function requireSecondFactor(req: Request, res: Response, next: NextFunction) {
  const [session] = await db.select({verifiedAt: sessionsTable.mfaVerifiedAt, enrolled: userTotpTable.userId}).from(sessionsTable)
    .leftJoin(userTotpTable, eq(userTotpTable.userId, sessionsTable.userId))
    .where(eq(sessionsTable.id, req.sessionId!))

  // signed out, or replaced by a confirmation in another tab, since authenticateToken looked
  if(!session) {
    throw ApiError.unauthorized('Session has ended')
  }
  if(!session.enrolled) {
    throw new ApiError(403, 'Admin pages need a second factor, and this account has none yet. It is set up on the server', 'MFA_ENROLL_REQUIRED')
  }
  if(!session.verifiedAt) {
    throw new ApiError(403, 'Sign in again with the code from your authenticator app', 'MFA_REQUIRED')
  }

  next()
}

// "sudo mode": admin writes need the admin's password and a code confirmed recently (POST /admin/reauth), so a stolen session
// cookie alone can't invite or delete anyone. runs after authenticateToken and authorizeRoles
export async function requireRecentReauth(req: Request, res: Response, next: NextFunction) {
  // per session, so confirming the password on one device doesn't unlock admin writes on another
  const [session] = await db.select({reauthenticatedAt: sessionsTable.reauthenticatedAt}).from(sessionsTable).where(eq(sessionsTable.id, req.sessionId!))

  if(!session) {
    throw ApiError.unauthorized('Session has ended')
  }
  const confirmedAt = session.reauthenticatedAt?.getTime() ?? 0
  if(Date.now() - confirmedAt > ADMIN_REAUTH_WINDOW_MS) {
    // the code tells the frontend to ask for the password and retry, rather than show an error
    throw new ApiError(403, 'Confirm your password to continue', 'REAUTH_REQUIRED')
  }

  next()
}
