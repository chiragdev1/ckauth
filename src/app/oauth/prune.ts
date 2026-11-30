import { lte, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthRequestsTable } from '../../db/schema.js'

// a pending /authorize request nobody finished is useless once it expires (10 minutes), and nothing else removes it:
// without this, every abandoned sign-in would stay in the table for good. the database clock, as everywhere in oauth_*,
// and the expires_at index makes it one range scan
export async function pruneExpiredOauthRequests(): Promise<number> {
  const result = await db.delete(oauthRequestsTable).where(lte(oauthRequestsTable.expiresAt, sql`now()`))
  return Number(result.rowCount)
}
