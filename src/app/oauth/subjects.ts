import crypto from 'crypto'
import { and, eq, sql } from 'drizzle-orm'

import { oauthSubjectsTable } from '../../db/schema.js'
import { insertedRow } from '../../utils/inserted-row.js'
import type { Executor } from '../auth/utils/sessions.js'

// the sub this sector already knows the person by, if any. only reads
export async function existingSubject(executor: Executor, userId: string, sector: string): Promise<string | undefined> {
  const [existing] = await executor.select({subject: oauthSubjectsTable.subject}).from(oauthSubjectsTable)
    .where(and(eq(oauthSubjectsTable.userId, userId), eq(oauthSubjectsTable.sector, sector)))
    .limit(1)
  return existing?.subject
}

// the pairwise sub (docs/OIDC.md, "Pairwise sub"): the id an app's sector knows this person by. one random value per
// user and sector, made the first time that sector gets a token and kept from then on, so two apps on different hosts
// can't match their user lists. stored, not derived from a secret, so rotating a key never changes anyone's sub
export async function subjectFor(executor: Executor, userId: string, sector: string): Promise<string> {
  // the usual case, a read: this person has signed in to this sector before
  const existing = await existingSubject(executor, userId, sector)
  if(existing !== undefined) {
    return existing
  }
  // the first time. an upsert that keeps the stored value, so two first sign-ins racing each other both get the
  // winner's sub: the loser waits for the winner's row, and its no-op update returns it (do nothing would return nothing)
  return insertedRow(await executor.insert(oauthSubjectsTable)
    .values({userId, sector, subject: crypto.randomBytes(32).toString('base64url')})
    .onConflictDoUpdate({target: [oauthSubjectsTable.userId, oauthSubjectsTable.sector], set: {subject: sql`oauth_subjects.subject`}})
    .returning({subject: oauthSubjectsTable.subject}), 'the pairwise subject').subject
}
