import { lte, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthCodesTable, oauthRefreshTokensTable, oauthRequestsTable } from '../../db/schema.js'

// a pending /authorize request nobody finished is useless once it expires (10 minutes), and nothing else removes it:
// without this, every abandoned sign-in would stay in the table for good. the database clock, as everywhere in oauth_*,
// and the expires_at index makes it one range scan
export async function pruneExpiredOauthRequests(): Promise<number> {
  const result = await db.delete(oauthRequestsTable).where(lte(oauthRequestsTable.expiresAt, sql`now()`))
  return Number(result.rowCount)
}

// how long a code's row outlives its 60 seconds: a code that turns up again within this window (a leaked log line, a
// browser history entry) is still recognised as reused, and revokes what it was exchanged for
export const SPENT_CODE_RETENTION_HOURS = 24

// codes and refresh tokens nobody can use any more. a code is kept a day past its expiry for reuse detection; a refresh
// token goes once its idle expiry passes, which is never later than its absolute one, so one index covers both. a used
// token in a live family stays until then too, so presenting it again is still caught as reuse
export async function pruneExpiredOauthGrants(): Promise<{codes: number, refreshTokens: number}> {
  const codes = await db.delete(oauthCodesTable)
    .where(lte(oauthCodesTable.expiresAt, sql`now() - make_interval(hours => ${SPENT_CODE_RETENTION_HOURS})`))
  const refreshTokens = await db.delete(oauthRefreshTokensTable).where(lte(oauthRefreshTokensTable.idleExpiresAt, sql`now()`))
  return {codes: Number(codes.rowCount), refreshTokens: Number(refreshTokens.rowCount)}
}
