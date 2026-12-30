// first: it loads .env and catches whatever the imports below throw
import "./utils/crash.js";
import http from "node:http"
import { createExpressApplication } from "./app/index.js";
import { logger } from "./utils/logger.js";
import { pruneAuditEvents } from "./app/auth/utils/audit.js";
import { pruneExpiredOauthGrants, pruneExpiredOauthRequests } from "./app/oauth/prune.js";
import { clearExpiredEmailChanges, pruneExpiredSessions } from "./app/auth/utils/prune.js";
import { retryPhotoDeletions } from "./app/photos/deletions.js";
import { pruneFailedEmails } from "./app/mail/failed-emails.js";
import { retryEmails } from "./app/mail/retry.js";
import { watchRedis } from "./app/middlewares/rate-limit.js";
import { runEvery } from "./utils/schedule.js";

async function main() {
  try {
    const server = http.createServer(createExpressApplication())
    // caddy keeps idle upstream connections open far longer than node's 5 s default; if node closes one first,
    // caddy can reuse a dead socket and a POST (sign-in, refresh) fails with a 502, so outlive the proxy instead
    server.keepAliveTimeout = 125_000
    // must be longer than keepAliveTimeout, or node can drop a reused connection mid-request
    server.headersTimeout = 126_000
    const PORT: number = process.env.PORT? +process.env.PORT : 8080

    server.listen(PORT, () => {
      logger.info({port: PORT, env: process.env.NODE_ENV}, 'server started')
    })

    watchRedis()

    // every prune first runs a minute after start, then on its own interval (utils/schedule.ts)
    const hour = 60 * 60 * 1000
    runEvery(24 * hour, () => pruneAuditEvents()
      .then((deleted) => logger.info({deleted}, 'old audit events pruned'))
      .catch((error) => logger.error({err: error}, 'audit event pruning failed')))

    // abandoned sign in with ckauth requests, hourly: each lives 10 minutes, and the per-ip limit lets one address
    // leave at most 400 an hour. runs whether or not OIDC_ENABLED is on, since the table exists either way
    runEvery(hour, () => pruneExpiredOauthRequests()
      .then((deleted) => logger.info({deleted}, 'expired oauth requests pruned'))
      .catch((error) => logger.error({err: error}, 'oauth request pruning failed')))

    // codes a day past their expiry and refresh tokens past their idle expiry, hourly beside the requests
    runEvery(hour, () => pruneExpiredOauthGrants()
      .then((deleted) => logger.info({...deleted}, 'expired oauth grants pruned'))
      .catch((error) => logger.error({err: error}, 'oauth grant pruning failed')))

    // what the privacy policy promises to delete within the hour: expired sessions and unconfirmed email changes
    runEvery(hour, () => pruneExpiredSessions()
      .then((deleted) => logger.info({deleted}, 'expired sessions pruned'))
      .catch((error) => logger.error({err: error}, 'session pruning failed')))
    runEvery(hour, () => clearExpiredEmailChanges()
      .then((cleared) => logger.info({cleared}, 'expired email changes cleared'))
      .catch((error) => logger.error({err: error}, 'email change clearing failed')))

    // photos imagekit couldn't delete at the time. says nothing when it works: most runs find nothing to do
    runEvery(5 * 60 * 1000, () => retryPhotoDeletions(logger)
      .catch((error) => logger.error({err: error}, 'photo retries failed')))

    // emails that failed: tried again every minute, silent when there is nothing to do, and deleted within 8 days
    runEvery(60 * 1000, () => retryEmails(logger)
      .catch((error) => logger.error({err: error}, 'email retries failed')))
    runEvery(hour, () => pruneFailedEmails()
      .then((deleted) => logger.info({deleted}, 'old unsent emails pruned'))
      .catch((error) => logger.error({err: error}, 'failed email pruning failed')))
  } catch (error) {
    logger.fatal({err: error}, 'could not start the http server')
    process.exit(1)
  }
}

main()