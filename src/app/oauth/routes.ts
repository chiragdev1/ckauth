import express from 'express'
import type {Router} from 'express'
import { handleAuthorizeFailure, OauthController } from './controller.js'
import { formToGet } from './form-post.js'
import { OauthLogoutController } from './logout-controller.js'
import { OauthRequestsController } from './requests-controller.js'
import { OauthRevokeController } from './revoke-controller.js'
import { OauthTokenController } from './token-controller.js'
import { OauthUserinfoController } from './userinfo-controller.js'
import { authenticateAccessToken, handleBearerFailure } from './bearer.js'
import { authenticateClient } from './client-auth.js'
import { allowBrowserApps, hideFromOtherOrigins, refuseOtherOrigins } from './cors.js'
import { handleTokenFailure, tokenBody } from './token-errors.js'
import { authenticateToken } from '../auth/middleware.js'
import { rateLimits } from '../middlewares/rate-limit.js'
import { refuseCrossSite, requireSameOrigin } from '../middlewares/refuse-cross-site.js'

// mounted at /oauth, behind the OIDC_ENABLED switch. the router itself isn't behind refuseCrossSite: /authorize is a GET
// that other sites send the browser to on purpose, and /token, /userinfo and /revoke are called by other
// sites' servers and pages (cors.ts). only the consent api below, which ckauth's own pages call with the session
// cookie, is
export const oauthRouter: Router = express.Router()

const oauthController = new OauthController()
const requestsController = new OauthRequestsController()
const logoutController = new OauthLogoutController()
const tokenController = new OauthTokenController()
const revokeController = new OauthRevokeController()
const userinfoController = new OauthUserinfoController()

// each request can save a pending row for 10 minutes, so a script can't fill the table from one address. the failure
// handler sits on this route alone: the rate limit's 429 and any fault become a redirect, like every other /authorize
// answer, while the consent api's errors stay the usual json
oauthRouter.get('/authorize', rateLimits.oauthAuthorizePerIp, oauthController.handleAuthorize.bind(oauthController), handleAuthorizeFailure)
// oidc core 3.1.2.1 requires a form post too. it only redirects to the get, which checks and counts it
oauthRouter.post('/authorize', formToGet('invalid_request'))

// the pending request after sign-in (docs/OIDC.md, steps 3–5), called by ckauth's own pages. refuseCrossSite (rule 11):
// a sibling *.chiragdev.com page would carry the lax session cookie, and must not be able to press allow. one limit
// shared by the three; each on one line, with its full path, so check-repo can read it
oauthRouter.get('/requests/:id', refuseCrossSite, authenticateToken, rateLimits.oauthConsentPerUser, requestsController.handleShow.bind(requestsController))
oauthRouter.post('/requests/:id/continue', refuseCrossSite, authenticateToken, rateLimits.oauthConsentPerUser, requestsController.handleContinue.bind(requestsController))
oauthRouter.post('/requests/:id/consent', refuseCrossSite, authenticateToken, rateLimits.oauthConsentPerUser, requestsController.handleConsent.bind(requestsController))

// signing out at ckauth when an app asks (docs/specs/01-logout.md). get and post only lead to the page that asks the person:
// any site can send a browser here, so neither changes anything. the post redirects to the get, which counts it
oauthRouter.get('/logout', rateLimits.oauthLogoutPerIp, logoutController.handleLogout.bind(logoutController), handleAuthorizeFailure)
oauthRouter.post('/logout', formToGet('invalid_logout'))
// the page's own two calls. no authenticateToken: like /auth/logout, they work after the access token has expired. confirm
// has no limit on purpose, also like /auth/logout (rate-limit.ts says why). request is refused to other sites before the
// limit counts it, though it's a read, or they could use up the visitor's allowance
oauthRouter.get('/logout/request', requireSameOrigin, rateLimits.oauthLogoutPagePerIp, logoutController.handleShow.bind(logoutController))
oauthRouter.post('/logout/confirm', refuseCrossSite, logoutController.handleConfirm.bind(logoutController))

// apps in the browser on other sites call these three (cors.ts). on every method, so a preflight is answered and every
// answer has Vary: Origin; a fault while looking the origin up answers as the route itself does
oauthRouter.all('/token', allowBrowserApps('POST'), handleTokenFailure)
oauthRouter.all('/revoke', allowBrowserApps('POST'), handleTokenFailure)
oauthRouter.all('/userinfo', allowBrowserApps('GET', 'POST'), handleBearerFailure)

// the back channel (docs/OIDC.md, steps 6 and 8): an app's server swaps a code or a refresh token for tokens. a form body,
// parsed here alone; the client proves who it is before the per-app limit counts it. not behind refuseCrossSite (other
// sites call it on purpose) and it reads no cookie, so there's no session to forge a request with. every failure answers
// in rfc 6749 §5.2's json (handleTokenFailure, on this route and /revoke only)
oauthRouter.post('/token', tokenBody, rateLimits.oauthTokenPerIp, authenticateClient, refuseOtherOrigins, rateLimits.oauthTokenPerClient, tokenController.handleToken.bind(tokenController), handleTokenFailure)

// an app throws a refresh token away (docs/OIDC.md, step 9; rfc 7009). the same form, client check and errors as /token, and
// the same per-ip count of failures, so guessing an app's secret here and there adds up. another site's
// page is refused before the per-app limit counts it, or it could use up the visitor's sign-outs
oauthRouter.post('/revoke', tokenBody, rateLimits.oauthTokenPerIp, authenticateClient, refuseOtherOrigins, rateLimits.oauthRevokePerClientIp, revokeController.handleRevoke.bind(revokeController), handleTokenFailure)

// the person's profile for an app holding an access token (docs/OIDC.md, step 8; oidc core 5.3). get and post, as oidc
// core 5.3.1 requires, both reading the token from the Authorization header only. not behind refuseCrossSite and reads no
// cookie, like /token. the token is verified before the per-app limit counts it, and every failure answers in rfc 6750
// §3's form (handleBearerFailure, on these routes only)
oauthRouter.get('/userinfo', authenticateAccessToken, hideFromOtherOrigins, rateLimits.oauthUserinfoPerClientIp, userinfoController.handleUserinfo.bind(userinfoController), handleBearerFailure)
oauthRouter.post('/userinfo', authenticateAccessToken, hideFromOtherOrigins, rateLimits.oauthUserinfoPerClientIp, userinfoController.handleUserinfo.bind(userinfoController), handleBearerFailure)
