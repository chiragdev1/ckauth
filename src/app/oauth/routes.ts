import express from 'express'
import type {Router} from 'express'
import { handleAuthorizeFailure, OauthController } from './controller.js'
import { OauthRequestsController } from './requests-controller.js'
import { authenticateToken } from '../auth/middleware.js'
import { rateLimits } from '../middlewares/rate-limit.js'
import { refuseCrossSite } from '../middlewares/refuse-cross-site.js'

// mounted at /oauth, behind the OIDC_ENABLED switch. the router itself isn't behind refuseCrossSite: /authorize is a GET
// that other sites send the browser to on purpose, and /token, /userinfo and /revoke (M3, M4) are called by other
// sites' servers. only the consent api below, which ckauth's own pages call with the session cookie, is
export const oauthRouter: Router = express.Router()

const oauthController = new OauthController()
const requestsController = new OauthRequestsController()

// each request can save a pending row for 10 minutes, so a script can't fill the table from one address. the failure
// handler sits on this route alone: the rate limit's 429 and any fault become a redirect, like every other /authorize
// answer, while the consent api's errors stay the usual json
oauthRouter.get('/authorize', rateLimits.oauthAuthorizePerIp, oauthController.handleAuthorize.bind(oauthController), handleAuthorizeFailure)

// the pending request after sign-in (docs/OIDC.md, steps 3–5), called by ckauth's own pages. refuseCrossSite (rule 11):
// a sibling *.chiragdev.com page would carry the lax session cookie, and must not be able to press allow. one limit
// shared by the three; each on one line, with its full path, so check-repo can read it
oauthRouter.get('/requests/:id', refuseCrossSite, authenticateToken, rateLimits.oauthConsentPerUser, requestsController.handleShow.bind(requestsController))
oauthRouter.post('/requests/:id/continue', refuseCrossSite, authenticateToken, rateLimits.oauthConsentPerUser, requestsController.handleContinue.bind(requestsController))
oauthRouter.post('/requests/:id/consent', refuseCrossSite, authenticateToken, rateLimits.oauthConsentPerUser, requestsController.handleConsent.bind(requestsController))
