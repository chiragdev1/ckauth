import type { Request } from 'express'
import { and, asc, eq, isNull, sql, type SQL, type SQLWrapper } from 'drizzle-orm'

import { oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable, usersTable } from '../../db/schema.js'
import { recordEvent } from '../auth/utils/audit.js'
import { auditActions } from '../auth/utils/constants.js'
import type { Executor } from '../auth/utils/sessions.js'

// every way an app's access ends early: the app throws its token away (/oauth/revoke), a copied token shows up, the person
// disconnects it, or the account's password changes

export type GrantKind = 'authorization_code' | 'refresh_token'
export type TokenFamily = {familyId: string, userId: string, clientId: string}
export type ReuseReport = {userId: string, clientId: string, revoked: number}

// the row of the person whose code or refresh token this is, before that code or token itself. saving a new token locks the
// person anyway (its foreign key), and deleting the account locks the person first and those second: in the other order, each
// would wait for the other. key share, so it waits for a deletion and nothing else. with no such person (an unknown token, or
// an account just deleted), what follows finds nothing
export async function holdPersonOf(tx: Executor, person: SQLWrapper) {
  await tx.select({id: usersTable.id}).from(usersTable).where(eq(usersTable.id, person)).for('key share')
}

// deletes these refresh tokens, repeated until nothing is left, because one delete sees only the rows that existed when it
// started: a refresh running at the same moment makes it wait for the old token, and the new one the refresh just added
// would survive. each repeat sees what was committed meanwhile, and a refresh still running holds its old token's row,
// which the delete waits for, so a delete that finds nothing means they are gone
// locked by id first: two deletes that share rows (an app switched off while it throws a family away) then take them in the
// same order, and can't each hold what the other waits for. so tx must be a transaction
// at least one condition, by its type: a delete without any would sign everyone out of every app
export async function deleteUntilGone(tx: Executor, ...which: [SQL, ...SQL[]]) {
  let total = 0
  for(;;) {
    const rows = await tx.select({id: oauthRefreshTokensTable.id}).from(oauthRefreshTokensTable).where(and(...which)).orderBy(asc(oauthRefreshTokensTable.id)).for('update')
    if(rows.length === 0) {
      return total
    }
    // one array, not one parameter per row: postgres allows 65,535 of those
    await tx.delete(oauthRefreshTokensTable).where(sql`${oauthRefreshTokensTable.id} = any(${sql.param(rows.map(({id}) => id))}::uuid[])`)
    total += rows.length
  }
}

// every refresh token of one family
export async function deleteFamily(tx: Executor, familyId: string) {
  await holdPersonOf(tx, tx.select({userId: oauthRefreshTokensTable.userId}).from(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.familyId, familyId)).limit(1))
  return deleteUntilGone(tx, eq(oauthRefreshTokensTable.familyId, familyId))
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
  await deleteUntilGone(tx, eq(oauthRefreshTokensTable.userId, userId))
  for(const {clientId} of consents) {
    await recordEvent(tx, req, {action: auditActions.CONSENT_REVOKED, actorId: userId, targetId: userId, details: {clientId, reason}})
  }
  return consents.length
}

// the person disconnects one app from their dashboard (docs/specs/05): its consent, its codes nobody has redeemed yet and
// its refresh tokens go, with one event. with no consent there is nothing to withdraw, and nothing is recorded.
// - deleting the consent is what cuts the app off: everything it holds names that consent's grant id. an Allow or a second
//   disconnect running now holds the consent's row, so this waits for it and then sees how it ended
// - codes before tokens: a redemption running now holds its code's row, so by the time the tokens are deleted, the ones it
//   made are there to be found. used codes stay for a day, as always, to recognise one that was copied
// - the sub stays (C6), so a person who comes back finds the same account in the app
export async function disconnectApp(tx: Executor, req: Request, userId: string, clientId: string) {
  // deleting the account removes the same rows in another order (the foreign keys': codes, then consents). holding the
  // user's row makes the two take turns; without it each could wait for the other, and postgres would end one with an error
  await holdPersonOf(tx, sql`${userId}`)
  // the same for an admin changing the app: it removes codes before consents too, so the two take turns on the app's row
  await tx.select({id: oauthClientsTable.id}).from(oauthClientsTable).where(eq(oauthClientsTable.id, clientId)).for('share')
  const [withdrawn] = await tx.delete(oauthConsentsTable)
    .where(and(eq(oauthConsentsTable.userId, userId), eq(oauthConsentsTable.clientId, clientId)))
    .returning({clientId: oauthConsentsTable.clientId})
  if(!withdrawn) {
    return
  }
  await tx.delete(oauthCodesTable).where(and(eq(oauthCodesTable.userId, userId), eq(oauthCodesTable.clientId, clientId), isNull(oauthCodesTable.usedAt)))
  await deleteUntilGone(tx, eq(oauthRefreshTokensTable.userId, userId), eq(oauthRefreshTokensTable.clientId, clientId))
  await recordEvent(tx, req, {action: auditActions.CONSENT_REVOKED, actorId: userId, targetId: userId, details: {clientId: withdrawn.clientId, reason: 'user'}})
}
