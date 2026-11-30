import { ApiError } from './api-error.js'

// the row an INSERT … RETURNING (or a conditional UPDATE) gave back, or a 500 when it gave none. CLAUDE.md's rule
// ("check the row"), in one place, so the oidc code's 100% branch coverage doesn't need a database that fails on purpose
export function insertedRow<T>(rows: T[], what: string): T {
  const [row] = rows
  if(row === undefined) {
    throw ApiError.internal(`Could not save ${what}`)
  }
  return row
}
