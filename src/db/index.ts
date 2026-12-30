import "dotenv/config";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig } from "pg";

import { logger } from "../utils/logger.js";

// every connection runs in utc. the account tables' timestamps carry no time zone, so now() stores the connection's
// local wall time and drizzle reads it back as utc: on a server set to another zone, sessions.created_at (and so the
// auth_time and max_age of sign in with ckauth) would be off by hours.
// connectionTimeoutMillis: without it, a database that stops answering (paused, packets dropped) makes every request
// wait for a connection as long as the operating system's connect timeout, minutes; this fails it after 10 seconds.
// time limits are given as pg's own statement_timeout and lock_timeout fields, not in options: an options in the
// connection string would replace the one here
export function createDatabase(config: PoolConfig): NodePgDatabase & { $client: Pool } {
  const pool = new Pool({connectionString: process.env.DATABASE_URL!, options: '-c TimeZone=UTC', connectionTimeoutMillis: 10_000, ...config});

  // postgres can end a connection at any time (a restart, a network blip), and the connection reports it as an 'error'
  // event: node crashes the process on one nobody listens to. the pool listens only while a connection is idle, not
  // while it's handed out, which is the whole of a db.transaction(), so each connection gets a listener for its whole
  // life. the failing query or transaction still rejects, and the pool discards the dead connection when it's released
  // a connection dropped while handed out fires twice (postgres's "terminating connection", then the socket closing),
  // so only its first error is logged: one dropped connection, one line
  pool.on("connect", (client) => {
    let reported = false;
    client.on("error", (error) => {
      if(reported) {
        return;
      }
      reported = true;
      logger.error({err: error}, "database connection failed");
    });
  });
  // an idle connection's error is also re-emitted by the pool; the connection's own listener has already logged it
  pool.on("error", () => {});

  return drizzle({client: pool});
}

// the api's, which manage-users and the seed use too. a statement that runs past 30 s is stopped, a wait for a lock
// included, so a stuck request fails instead of holding its connection for good. the slowest real one is the daily
// prune of the activity log; what a request runs takes milliseconds
export const db = createDatabase({statement_timeout: 30_000});

// migrate.ts's own: one connection, and no statement limit, since a migration may take as long as it needs. but it must
// not queue for a lock behind the running api: every query after it would queue too. a pool opens nothing until it's
// asked, so this module's other pool stays closed in the migrate container
export const createMigrationDatabase = () => createDatabase({max: 1, lock_timeout: 5_000});
