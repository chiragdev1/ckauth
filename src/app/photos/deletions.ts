import type { Logger } from 'pino'
import { and, asc, eq, lte, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { pendingPhotoDeletionsTable, usersTable } from '../../db/schema.js'
import { inBackground } from '../../utils/background.js'
import { deleteImage } from '../../utils/imagekit.js'

// the only way a photo is deleted (check-repo.js refuses a deleteImage call anywhere else). the file's id is saved in the
// transaction that lets go of the photo, tried once after the commit, and tried again from the table until the file is gone.
// so neither a crash nor an outage at imagekit leaves a photo behind that we said we'd delete

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// how long a try has the row to itself. a try is one call to imagekit, stopped after 30 seconds, and two short queries
const LEASE_MS = 5 * MINUTE
const RUN_LIMIT_MS = 4 * MINUTE
// imagekit is down, or refuses everything: the rest can wait for the next run
const FAILURES_IN_A_ROW = 3

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type PendingDeletion = typeof pendingPhotoDeletionsTable.$inferSelect

// call it in the transaction that replaces or removes a photo or deletes its owner, after that change (lock order: person,
// then this table), and hand the result to deletePhotoSoon once it has committed.
// every time here is a js date: postgres's now() has microseconds, which a date drops, and stillHeld would never match
export async function queuePhotoDeletion(tx: Transaction, fileId: string | null): Promise<PendingDeletion | null> {
  if(!fileId) {
    return null
  }
  const now = new Date()
  const fresh = {attempts: 0, nextTryAt: new Date(now.getTime() + LEASE_MS), createdAt: now}
  // already waiting, for instance after a save whose answer was lost: it starts again, and never fails the request
  await tx.insert(pendingPhotoDeletionsTable).values({fileId, ...fresh})
    .onConflictDoUpdate({target: pendingPhotoDeletionsTable.fileId, set: fresh})
  return {fileId, ...fresh}
}

// the first try, after the commit. the request doesn't wait for it, and if it fails the row is still there
export function deletePhotoSoon(log: Logger, pending: PendingDeletion | null) {
  if(pending) {
    inBackground(log, {task: 'delete-photo'}, () => tryDeletion(log, pending))
  }
}

// a photo that was uploaded, but whose save failed
export function deleteUnsavedPhoto(log: Logger, userId: string, fileId: string) {
  inBackground(log, {task: 'delete-unsaved-photo', userId}, async () => {
    let pending: PendingDeletion | null
    try {
      pending = await db.transaction(async (tx) => {
        // a save can fail here and still be committing in postgres. it holds the person's row until it's done, so waiting
        // for that row makes the "is it in use" check below see how it ended
        await tx.select({id: usersTable.id}).from(usersTable).where(eq(usersTable.id, userId)).for('no key update')
        return await queuePhotoDeletion(tx, fileId)
      })
    } catch (error) {
      // the database is probably what failed the save too. nothing will try this one again, so it's an error at once
      log.error({err: error, fileId}, 'photo deletion failed')
      return
    }
    if(pending) {
      await tryDeletion(log, pending)
    }
  })
}

// one try: throws if the file may still be there. a person who uses the file keeps it, whatever the table says: a save whose
// answer was lost had committed, or a backup was restored
export async function deletePhoto(pending: PendingDeletion) {
  const [inUse] = await db.select({id: usersTable.id}).from(usersTable).where(eq(usersTable.avatarFileId, pending.fileId)).limit(1)
  if(!inUse) {
    await deleteImage(pending.fileId)
  }
  await db.delete(pendingPhotoDeletionsTable).where(stillHeld(pending))
}

// the row as this try knew it. let go of again, or claimed by a later run meanwhile: it isn't this try's to change
function stillHeld({fileId, attempts, nextTryAt}: PendingDeletion) {
  return and(
    eq(pendingPhotoDeletionsTable.fileId, fileId),
    eq(pendingPhotoDeletionsTable.attempts, attempts),
    eq(pendingPhotoDeletionsTable.nextTryAt, nextTryAt),
  )
}

const waitingForADay = ({createdAt}: PendingDeletion) => Date.now() - createdAt.getTime() >= DAY

async function tryDeletion(log: Logger, pending: PendingDeletion): Promise<boolean> {
  try {
    await deletePhoto(pending)
    return true
  } catch (error) {
    if(waitingForADay(pending)) {
      log.error({err: error, fileId: pending.fileId}, 'photo deletion failed')
    } else {
      log.warn({err: error, fileId: pending.fileId}, 'photo deletion delayed')
    }
    return false
  }
}

// takes the row that has waited longest, for the length of the lease, and commits: no transaction is open during the try.
// skip locked, so a second process takes another row instead of waiting for this one
async function claimNext(): Promise<PendingDeletion | undefined> {
  const now = new Date()
  const due = db.select({fileId: pendingPhotoDeletionsTable.fileId}).from(pendingPhotoDeletionsTable)
    .where(lte(pendingPhotoDeletionsTable.nextTryAt, now)).orderBy(asc(pendingPhotoDeletionsTable.nextTryAt)).limit(1).for('update', {skipLocked: true})
  const [claimed] = await db.update(pendingPhotoDeletionsTable)
    .set({attempts: sql`${pendingPhotoDeletionsTable.attempts} + 1`, nextTryAt: new Date(now.getTime() + LEASE_MS)})
    .where(eq(pendingPhotoDeletionsTable.fileId, sql`(${due})`))
    .returning()
  return claimed
}

let running = false

// every 5 minutes (src/index.ts). a failed photo is tried again every hour for a day, then every day until it's gone: it
// never gives up, and from the first day on each failure is an error an alert reads
export async function retryPhotoDeletions(log: Logger) {
  if(running) {
    return
  }
  running = true
  try {
    const stopAt = Date.now() + RUN_LIMIT_MS
    let failures = 0
    while(failures < FAILURES_IN_A_ROW && Date.now() < stopAt) {
      const pending = await claimNext()
      if(!pending) {
        return
      }
      if(await tryDeletion(log, pending)) {
        failures = 0
        continue
      }
      failures += 1
      const nextTryAt = new Date(Date.now() + (waitingForADay(pending) ? DAY : HOUR))
      await db.update(pendingPhotoDeletionsTable).set({nextTryAt}).where(stillHeld(pending))
    }
  } finally {
    running = false
  }
}
