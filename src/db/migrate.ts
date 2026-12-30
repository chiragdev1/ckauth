import "dotenv/config"
import { sql } from "drizzle-orm"
import { migrate } from "drizzle-orm/node-postgres/migrator"
import { createMigrationDatabase } from "./index.js"

// runs in production as a one-off container before the api starts, so the image doesn't need drizzle-kit.
// it connects as the owner (ckauth); the api itself connects as ckauth_api (drizzle/20261107081824_api_database_role)
const db = createMigrationDatabase()

async function main() {
  try {
    await migrate(db, { migrationsFolder: "./drizzle" })
    console.log("Migrations applied")
    // every time, not only when its migration first ran: puts the role back after a restore onto a new server
    await db.execute(sql`select ensure_api_role()`)
    await setApiRolePassword()
  } catch (error) {
    console.error(`Migration failed, ${describeFailure(error)}`)
    process.exitCode = 1
  } finally {
    await db.$client.end()
  }
}

// the migration makes ckauth_api without a login; this gives it one, with the password from /opt/ckauth/.env, on every
// deploy. so the password is never in the repo, and rotating it is: change .env, deploy (or run migrate) and restart the api
async function setApiRolePassword() {
  const password = process.env.API_DB_PASSWORD
  if(!password) {
    console.log("API_DB_PASSWORD not set: ckauth_api keeps no login (fine locally, where the api uses DATABASE_URL's owner)")
    return
  }
  // it's embedded in the api's DATABASE_URL, like POSTGRES_PASSWORD, so only url-safe hex is accepted
  if(!/^[0-9a-f]{32,}$/.test(password)) {
    throw new Error("API_DB_PASSWORD must be at least 32 hex characters (openssl rand -hex 32)")
  }
  // ALTER ROLE can't take a bind parameter, so postgres quotes the value itself with format's %L
  try {
    const statement = await db.execute<{sql: string}>(sql`select format('ALTER ROLE ckauth_api WITH LOGIN PASSWORD %L', ${password}::text) as sql`)
    await db.execute(sql.raw(statement.rows[0]!.sql))
  } catch (error) {
    // fixed words and the error's code, never the error itself or a cause: main() prints whatever this throws
    throw new Error(`could not set ckauth_api's login (${errorCode(error)})`)
  }
  console.log("ckauth_api login set")
}

// why it failed, for the deploy's log, which is public: the message without drizzle's values (as utils/logger.ts cuts
// them) and the code. never postgres's own message, which quotes a row's value when a cast or a check fails on one
function describeFailure(error: unknown) {
  const said = String(error).split("\nparams: ")[0]
  const code = errorCode(error)
  if(code === "no code") {
    return said
  }
  // 55P03: lock_timeout. the migrations run in one transaction, so nothing was changed
  const advice = code === "55P03" ? "\nA lock wasn't free within 5 s. It is safe to run again." : ""
  return `${said} (${code})${advice}`
}

// the short code postgres or node gives an error, e.g. 42501 or ECONNRESET; drizzle keeps the original error in cause
function errorCode(error: unknown) {
  const {code, cause} = (error ?? {}) as {code?: unknown, cause?: {code?: unknown}}
  const found = code ?? cause?.code
  return typeof found === "string" && /^[A-Z0-9_]{1,20}$/.test(found) ? found : "no code"
}

main()
