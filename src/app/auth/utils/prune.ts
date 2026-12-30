import { inArray, lt, sql } from 'drizzle-orm'

import { db } from '../../../db/index.js'
import { sessionsTable, usersTable } from '../../../db/schema.js'

// what the privacy policy says is deleted "usually within the following hour". like oauth/prune.ts, both skip rows someone
// has locked and the next hour takes them, so neither waits for a request or ends up in a deadlock with one. the subquery's
// lock is also what keeps a session renewed, or an email change asked for, at this very moment: without it the row would be
// picked by its old expiry and then changed anyway. new Date(), not now(), as every other read of these columns: they carry
// no time zone

// an expired session's refresh token and access token have expired with it, and nothing else removes it until its owner
// signs in again
export async function pruneExpiredSessions(): Promise<number> {
  const result = await db.delete(sessionsTable).where(inArray(sessionsTable.id,
    db.select({id: sessionsTable.id}).from(sessionsTable).where(lt(sessionsTable.expiresAt, new Date())).for('update', {skipLocked: true})))
  return Number(result.rowCount)
}

// a change of email nobody confirmed: the new address and the link's hash go. updated_at is set to itself, or $onUpdate
// would move it, and nobody changed the account
export async function clearExpiredEmailChanges(): Promise<number> {
  const result = await db.update(usersTable)
    .set({pendingEmail: null, emailChangeToken: null, emailChangeTokenExpiry: null, updatedAt: sql`${usersTable.updatedAt}`})
    .where(inArray(usersTable.id,
      db.select({id: usersTable.id}).from(usersTable).where(lt(usersTable.emailChangeTokenExpiry, new Date())).for('no key update', {skipLocked: true})))
  return Number(result.rowCount)
}
