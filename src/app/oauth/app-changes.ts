import { and, arrayOverlaps, eq, inArray, isNull, notExists, sql, type SQL } from 'drizzle-orm'

import { oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable, oauthRequestsTable, usersTable } from '../../db/schema.js'
import type { Executor } from '../auth/utils/sessions.js'
import type { OidcScope } from './authorize-params.js'
import { isRegisteredRedirectUri } from './redirect-uri.js'
import { deleteUntilGone, holdPersonOf } from './revoke.js'

// what an admin's change to an app does to everything the app was already given (docs/specs/04-admin-apps.md, A16 to A19).
// call these inside the transaction that changes the app, after lockAppForChange.
// the order, always: the admin who registered it, the app, pending requests, the people with codes, codes, consents, refresh tokens. it's the order in
// which deleting an account removes the same rows, so neither can hold what the other waits for

// takes turns with everything that makes a code (holdApp's share lock). no key update rather than update: a refresh in
// progress saves a new row that points at the app, which needs a key share lock, and update would block it while this waits
// for that refresh's old row.
// the admin who registered it comes first: deleting their account clears registered_by, so it needs this row too, after theirs
export async function lockAppForChange(tx: Executor, clientId: string) {
  await holdPersonOf(tx, tx.select({registeredBy: oauthClientsTable.registeredBy}).from(oauthClientsTable).where(eq(oauthClientsTable.id, clientId)))
  const [app] = await tx.select().from(oauthClientsTable).where(eq(oauthClientsTable.id, clientId)).for('no key update')
  return app
}

// codes nobody has redeemed yet. a redemption running now holds its code's row, so this waits for it, and the tokens it made
// are found afterwards. used codes stay their usual day, to recognise one that was copied.
// the rows of the people they belong to come first: one person can have two codes, and deleting their account at this moment
// could take them in the other order
async function deleteUnusedCodes(tx: Executor, clientId: string, which?: SQL) {
  const unused = and(eq(oauthCodesTable.clientId, clientId), isNull(oauthCodesTable.usedAt), which)
  await tx.select({id: usersTable.id}).from(usersTable)
    .where(inArray(usersTable.id, tx.select({userId: oauthCodesTable.userId}).from(oauthCodesTable).where(unused))).for('key share')
  await tx.delete(oauthCodesTable).where(unused)
}

// a new grant id for these consents, which is what ends everything issued under the old one: codes, refresh tokens and access
// tokens all name it. then the refresh tokens left without a consent go, including any a refresh running now has just added.
// updated_at stays as it was: the person changed nothing, and their dashboard shows that date
async function renewGrants(tx: Executor, clientId: string, which: SQL | undefined, changes: {scopes?: SQL} = {}) {
  await tx.update(oauthConsentsTable).set({...changes, grantId: sql`gen_random_uuid()`, updatedAt: sql`${oauthConsentsTable.updatedAt}`})
    .where(and(eq(oauthConsentsTable.clientId, clientId), which))
  await deleteUntilGone(tx, eq(oauthRefreshTokensTable.clientId, clientId), notExists(
    tx.select({grantId: oauthConsentsTable.grantId}).from(oauthConsentsTable)
      .where(and(eq(oauthConsentsTable.clientId, clientId), eq(oauthConsentsTable.grantId, oauthRefreshTokensTable.grantId))),
  ))
}

// the off switch (A18). people stay "allowed", so after it's switched on again they sign in without being asked, but nothing
// issued before works any more
export async function endEverythingIssued(tx: Executor, clientId: string) {
  await tx.delete(oauthRequestsTable).where(eq(oauthRequestsTable.clientId, clientId))
  await deleteUnusedCodes(tx, clientId)
  await renewGrants(tx, clientId, undefined)
}

// scopes the app may no longer have (A16): out of every consent that included one, so adding it back asks everyone again
// (rule 29). those people's codes and tokens go; everyone else's stay
export async function withdrawScopes(tx: Executor, clientId: string, removed: OidcScope[]) {
  await tx.delete(oauthRequestsTable).where(and(eq(oauthRequestsTable.clientId, clientId), arrayOverlaps(oauthRequestsTable.scopes, removed)))
  const affected = and(eq(oauthConsentsTable.clientId, clientId), arrayOverlaps(oauthConsentsTable.scopes, removed))
  await deleteUnusedCodes(tx, clientId, inArray(oauthCodesTable.userId, tx.select({userId: oauthConsentsTable.userId}).from(oauthConsentsTable).where(affected)))
  await renewGrants(tx, clientId, arrayOverlaps(oauthConsentsTable.scopes, removed), {
    scopes: sql`array(select scope from unnest(${oauthConsentsTable.scopes}) as scope where scope <> all(${sql.param(removed)}::oauth_scope[]) order by scope)`,
  })
}

// redirect addresses the app no longer has (A17): waiting sign-ins and unused codes on their way to one. compared as
// /authorize compares them, since a request may carry its own port on 127.0.0.1. tokens already issued stay
export async function dropRemovedAddresses(tx: Executor, clientId: string, registered: string[]) {
  const waiting = await tx.selectDistinct({uri: oauthRequestsTable.redirectUri}).from(oauthRequestsTable).where(eq(oauthRequestsTable.clientId, clientId))
  const issued = await tx.selectDistinct({uri: oauthCodesTable.redirectUri}).from(oauthCodesTable).where(and(eq(oauthCodesTable.clientId, clientId), isNull(oauthCodesTable.usedAt)))
  const gone = [...new Set([...waiting, ...issued].map(({uri}) => uri))].filter((uri) => !isRegisteredRedirectUri(registered, uri))
  if(gone.length > 0) {
    await tx.delete(oauthRequestsTable).where(and(eq(oauthRequestsTable.clientId, clientId), inArray(oauthRequestsTable.redirectUri, gone)))
    await deleteUnusedCodes(tx, clientId, inArray(oauthCodesTable.redirectUri, gone))
  }
}
