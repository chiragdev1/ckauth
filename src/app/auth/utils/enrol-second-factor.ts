import { eq } from 'drizzle-orm'

import { db } from '../../../db/index.js'
import { sessionsTable, userTotpTable, usersTable } from '../../../db/schema.js'
import { recordEvent } from './audit.js'
import { auditActions, userRolesEnum } from './constants.js'
import { hasSecondFactor } from './sessions.js'
import { sealTotpSecret } from './totp-secret.js'

// sets up or replaces an admin's second factor. in a file of its own, because only src/scripts/manage-users.ts may use
// it, on the server (scripts/check-repo.js fails otherwise): an endpoint that did would let whoever has the password enrol their
// own phone.
// step is the one of the code typed to prove the phone works, which counts as used. every session ends, so each device has to
// come back with a code
export async function enrolSecondFactor(key: Buffer, userId: string, secret: Buffer, step: number) {
  return await db.transaction(async (tx) => {
    // for update, not just the update's own lock: starting a session puts a key share on this row, so one that began before
    // is finished and seen by the delete below, and one that begins now waits and then finds the second factor
    const [admin] = await tx.select({role: usersTable.role}).from(usersTable).where(eq(usersTable.id, userId)).for('update')
    if(admin?.role !== userRolesEnum.ADMIN) {
      throw new Error('this account is not an admin any more, so nothing was saved')
    }
    const replaced = await hasSecondFactor(tx, userId)
    const factor = {secret: sealTotpSecret(key, userId, secret), lastUsedStep: step, failedAttempts: 0, lockedUntil: null, createdAt: new Date()}
    await tx.insert(userTotpTable).values({userId, ...factor}).onConflictDoUpdate({target: userTotpTable.userId, set: factor})
    const ended = await tx.delete(sessionsTable).where(eq(sessionsTable.userId, userId)).returning({id: sessionsTable.id})
    await recordEvent(tx, null, {action: auditActions.MFA_ENROLLED, targetId: userId, details: {replaced, sessionsEnded: ended.length}})
    return {replaced, sessionsEnded: ended.length}
  })
}
