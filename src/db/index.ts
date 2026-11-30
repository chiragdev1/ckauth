import "dotenv/config";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

// every connection runs in utc. the account tables' timestamps carry no time zone, so now() stores the connection's
// local wall time and drizzle reads it back as utc: on a server set to another zone, sessions.created_at (and so the
// auth_time and max_age of sign in with ckauth) would be off by hours
export const db: NodePgDatabase & { $client: Pool } = drizzle({
  client: new Pool({connectionString: process.env.DATABASE_URL!, options: '-c TimeZone=UTC'}),
});
