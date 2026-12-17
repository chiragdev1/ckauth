import "dotenv/config";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { logger } from "../utils/logger.js";

// every connection runs in utc. the account tables' timestamps carry no time zone, so now() stores the connection's
// local wall time and drizzle reads it back as utc: on a server set to another zone, sessions.created_at (and so the
// auth_time and max_age of sign in with ckauth) would be off by hours.
// connectionTimeoutMillis: without it, a database that stops answering (paused, packets dropped) makes every request
// wait for a connection as long as the operating system's connect timeout, minutes; this fails it after 10 seconds
const pool = new Pool({connectionString: process.env.DATABASE_URL!, options: '-c TimeZone=UTC', connectionTimeoutMillis: 10_000});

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

export const db: NodePgDatabase & { $client: Pool } = drizzle({client: pool});
