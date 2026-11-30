import express from 'express'
import type {Router} from 'express'
import { handleAuthorizeFailure, OauthController } from './controller.js'
import { rateLimits } from '../middlewares/rate-limit.js'

// mounted at /oauth, behind the OIDC_ENABLED switch. not behind refuseCrossSite: /authorize is a GET that other sites
// send the browser to on purpose, and /token, /userinfo and /revoke (M3, M4) are called by other sites' servers
export const oauthRouter: Router = express.Router()

const oauthController = new OauthController()

// each request can save a pending row for 10 minutes, so a script can't fill the table from one address
oauthRouter.get('/authorize', rateLimits.oauthAuthorizePerIp, oauthController.handleAuthorize.bind(oauthController))

// last: the rate limit's 429 and any fault become a redirect, like every other /authorize answer
oauthRouter.use(handleAuthorizeFailure)
