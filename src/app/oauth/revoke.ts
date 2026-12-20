import type { Request } from 'express'
import { eq } from 'drizzle-orm'

import { oauthConsentsTable, oauthRefreshTokensTable } from '../../db/schema.js'
import { recordEvent } from '../auth/utils/audit.js'
import { auditActions } from '../auth/utils/constants.js'
import type { Executor } from '../auth/utils/sessions.js'

// every way an app's access ends early: the app throws its token away (/oauth/revoke), a copied token shows up, or the
// account's password changes

export type GrantKind = 'authorization_code' | 'refresh_token'
export type TokenFamily = {familyId: string, userId: string, clientId: string}
export type ReuseReport = {userId: string, clientId: string, revoked: number}

// every refresh token of one family. repeated until nothing is left, because one delete sees only the rows that existed
// when it started: a refresh running at the same moment makes it wait for the old token, and the new one the refresh just
// added would survive. each repeat sees what was committed meanwhile, and a refresh still running holds its old token's
// row, which the delete waits for, so a delete that finds nothing means the family is gone
export async function deleteFamily(tx: Executor, familyId: string) {
  let total = 0
  let deleted: number
  do {
    const result = await tx.delete(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.familyId, familyId))
    deleted = Number(result.rowCount)
    total += deleted
  } while(deleted > 0)
  return total
}

// a used code or refresh token presented again, or a refresh token presented by an app it wasn't issued to: someone
// copied it. every refresh token of its family goes (rfc 6749 §4.1.2, rfc 9700 §4.14.2), in the transaction that found
// it, with the event (rule 24). access tokens already issued can't be recalled; they last 10 minutes
export async function revokeStolenFamily(tx: Executor, req: Request, found: TokenFamily, grant: GrantKind): Promise<ReuseReport> {
  const revoked = await deleteFamily(tx, found.familyId)
  await recordEvent(tx, req, {action: auditActions.TOKEN_REUSE_DETECTED, targetId: found.userId, details: {clientId: found.clientId, grant, revoked}})
  return {userId: found.userId, clientId: found.clientId, revoked}
}

// a warning beside the audit event, so the log search that watches for attacks sees it too. never the token itself.
// after the commit, so a rolled-back revocation isn't reported
export function reportReuse(req: Request, reuse: ReuseReport | null, grant: GrantKind) {
  if(reuse !== null) {
    req.log.warn({userId: reuse.userId, clientId: reuse.clientId, grant, revoked: reuse.revoked}, 'oauth token reuse detected')
  }
}

// rule 18: a password change or reset cuts off every app along with every session. the consents are what matters most:
// codes, refresh tokens and access tokens all name their consent's grant id, so with it gone none of them works again,
// not even one a request running right now is about to issue. each app asks the person again next time.
// call it after deleting the sessions, never before: an Allow still running holds its session's row (requests-controller),
// so that delete waits for it, and the consent it saved is then seen and deleted here.
// one event per app (rule 24), and returns how many there were. deleting an account needs no call: the foreign keys cascade
export async function revokeAllApps(tx: Executor, req: Request, userId: string, reason: 'password_changed' | 'password_reset') {
  const consents = await tx.delete(oauthConsentsTable).where(eq(oauthConsentsTable.userId, userId)).returning({clientId: oauthConsentsTable.clientId})
  await tx.delete(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.userId, userId))
  for(const {clientId} of consents) {
    await recordEvent(tx, req, {action: auditActions.CONSENT_REVOKED, actorId: userId, targetId: userId, details: {clientId, reason}})
  }
  return consents.length
}
