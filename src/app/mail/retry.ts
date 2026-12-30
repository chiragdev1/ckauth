import type { Logger } from 'pino'
import { and, asc, eq, lte, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { failedEmailsTable, usersTable } from '../../db/schema.js'
import { userRolesEnum } from '../auth/utils/constants.js'
import { type FailedEmail, forget, nextTry, planNext, TOO_LATE_MS, tryAgain, withNewKey } from './failed-emails.js'
import { kindOf } from './kinds.js'

// how long a try has the row to itself: two sends of at most 20 seconds and a few short queries
const LEASE_MS = 5 * 60 * 1000
const RUN_LIMIT_MS = 50 * 1000
// nobody is answering: the rest can wait for the next run
const UNREACHABLE_IN_A_ROW = 3
// resend forgets a key after 24 hours. a new one from here on, rather than one that might be forgotten half-way
const KEY_LIFETIME_MS = 23 * 60 * 60 * 1000

// takes the row that has waited longest, for the length of the lease, and commits: no transaction is open during a send.
// skip locked, so a second process takes another row instead of waiting for this one
async function claimNext(): Promise<FailedEmail | undefined> {
  const now = new Date()
  const due = db.select({id: failedEmailsTable.id}).from(failedEmailsTable)
    .where(and(eq(failedEmailsTable.status, 'retrying'), lte(failedEmailsTable.nextTryAt, now)))
    .orderBy(asc(failedEmailsTable.nextTryAt)).limit(1).for('update', {skipLocked: true})
  const [claimed] = await db.update(failedEmailsTable)
    .set({attempts: sql`${failedEmailsTable.attempts} + 1`, nextTryAt: new Date(now.getTime() + LEASE_MS)})
    .where(eq(failedEmailsTable.id, sql`(${due})`))
    .returning()
  return claimed
}

// the address is always the one the email was for, never the account's current one: after a takeover, "your email was
// changed" has to reach the old inbox. some kinds are only right while the account still has that address
async function isStillTrue({userId, toEmail}: FailedEmail, needs: 'account' | 'admin' | undefined): Promise<boolean> {
  if(!needs) {
    return true
  }
  const [person] = userId ? await db.select({email: usersTable.email, role: usersTable.role}).from(usersTable).where(eq(usersTable.id, userId)) : []
  return person?.email === toEmail && (needs === 'account' || person.role === userRolesEnum.ADMIN)
}

let running = false

// every minute (src/index.ts): the notices and courtesy emails that are due
export async function retryEmails(log: Logger) {
  if(running) {
    return
  }
  running = true
  try {
    const stopAt = Date.now() + RUN_LIMIT_MS
    let unreachable = 0
    while(unreachable < UNREACHABLE_IN_A_ROW && Date.now() < stopAt) {
      const row = await claimNext()
      if(!row) {
        return
      }
      const kind = kindOf(row.kind)
      const age = Date.now() - row.firstTryAt.getTime()
      // a link that is due lost its process, and with it the link. an unknown kind was saved by a newer version
      if(!kind || kind.class === 'link' || age > TOO_LATE_MS) {
        await planNext(log, row, row.reason, null)
        continue
      }
      if(!(await isStillTrue(row, kind.needs))) {
        await forget(row)
        continue
      }
      const held = age > KEY_LIFETIME_MS ? await withNewKey(row) : row
      const failure = held && await tryAgain(log, held)
      if(!failure) {
        unreachable = 0
        continue
      }
      await planNext(log, failure.held, failure.reason, nextTry(kind.class, failure.reason, row.firstTryAt, new Date()))
      unreachable = failure.reason === 'unreachable' ? unreachable + 1 : 0
    }
  } finally {
    running = false
  }
}
