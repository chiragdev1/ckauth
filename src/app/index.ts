import express from 'express'
import cookieParser from 'cookie-parser'
import type {Express, Request, Response} from 'express'

import { authRouter } from './auth/routes.js';
import { adminRouter } from './admin/routes.js';
import { healthRouter } from './health/routes.js';
import { metricsRouter } from './metrics/routes.js';
import { devRouter } from './dev/routes.js';
import { wellKnownRouter } from './oidc/routes.js';
import { oauthRouter } from './oauth/routes.js';
import { isOidcEnabled } from './oidc/enabled.js';
import { loadOidcKeys } from './oidc/keys.js';
import { errorHandler } from './middlewares/error-handler.js';
import { requestLogger } from './middlewares/request-logger.js';
import { refuseCrossSite } from './middlewares/refuse-cross-site.js';
import { getFrontendUrl } from './auth/utils/constants.js';
import { loadTotpKey } from './auth/utils/totp-secret.js';

// the addresses other sites call. matched the way express matches a route: any case, with or without a trailing slash
const publicOidcRoutes = /^\/(oauth\/(authorize|token|userinfo|revoke|logout)|\.well-known\/(openid-configuration|jwks\.json))\/?$/i

export function createExpressApplication(): Express {
  // email links, the cross-site check and the oidc issuer are all built from it. a value without http(s)://
  // (`ckauth.chiragdev.com`) would otherwise be a 500 on every write and on discovery, so refuse to start instead
  const frontendUrl = URL.parse(getFrontendUrl())
  if(!frontendUrl || !['http:', 'https:'].includes(frontendUrl.protocol)) {
    throw new Error('FRONTEND_URL must be an absolute http(s) url, such as https://ckauth.chiragdev.com')
  }

  // reports a missing or malformed TOTP_ENCRYPTION_KEY now, once, instead of at an admin's next sign-in. it never stops the api
  loadTotpKey()

  const app = express()

  // in production caddy sits in front, so trust one proxy hop for req.ip and req.secure
  app.set('trust proxy', 1)
  app.disable('x-powered-by')

  // first, so every request gets an id and a log line, including ones a later middleware rejects
  app.use(requestLogger)
  // json only: no endpoint takes a form body, and a form is the one body another site can post without a cors preflight.
  // sign in with ckauth's public addresses read no json: some take a form, parsed on their own router. skipped there, so a
  // broken json body gets the route's own answer (a 404 while the feature is off) instead of this parser's error
  const parseJson = express.json({limit: '50kb'})
  app.use((req, res, next) => publicOidcRoutes.test(req.path) ? next() : parseJson(req, res, next))
  app.use(cookieParser())

  // the cookie-authenticated areas take writes from the web app's own origin only (see refuse-cross-site.ts)
  app.use('/auth', refuseCrossSite, authRouter)
  app.use('/admin', refuseCrossSite, adminRouter)
  app.use('/metrics', refuseCrossSite, metricsRouter)
  // sign in with ckauth (docs/OIDC.md), behind OIDC_ENABLED until the beta launches. unmounted rather than answering 503,
  // so a switched-off server looks like one that never had the feature. deploy/ckauth.caddy sends exactly seven addresses
  // here, which answer 404 until then
  if(isOidcEnabled()) {
    // not awaited: requests wait for the same promise, and it never rejects
    void loadOidcKeys()
    app.use('/.well-known', wellKnownRouter)
    app.use('/oauth', oauthRouter)
  }
  // email previews for the dev-only /dev/emails page; never mounted in production (see dev/routes.ts)
  if(process.env.NODE_ENV !== 'production') {
    app.use('/dev', devRouter)
  }

  // GET / says node is running (docker's healthcheck and the deploy's smoke test); GET /health says it can do its job.
  // docker stays on /, or a database outage would mark a working api unhealthy and block the deploy that might fix it
  app.use(healthRouter)
  app.get("/", (req: Request, res: Response)=> {
    return res.status(200).json({
      message: "Express Application is running"
    })
  })
  
  app.use(errorHandler)
  return app
}