import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { and, arrayContains, eq } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthClientsTable } from '../../db/schema.js'
import { accessTokenOf } from './bearer.js'
import { clientOf } from './client-auth.js'
import { TokenError } from './token-errors.js'

// cors for apps that run in the browser (docs/OIDC.md, rule 25; docs/specs/02-public-routes.md, R6 to R11), on /token,
// /userinfo and /revoke only. it decides which other sites' pages may read an answer, and proves nothing about who is
// asking: pkce, secrets and single-use codes do that. never allow-credentials: these routes read no cookie

const PREFLIGHT_CACHE_SECONDS = 10 * 60

// compared as text: browsers send an origin in one form (lowercase, no default port, no path), and the column's check
// allows only that form, so `null` and look-alikes match nothing. only an active public app can have origins
async function isRegisteredOrigin(origin: string, clientId?: string) {
  const [app] = await db.select({id: oauthClientsTable.id}).from(oauthClientsTable)
    .where(and(
      eq(oauthClientsTable.status, 'active'),
      eq(oauthClientsTable.type, 'public'),
      arrayContains(oauthClientsTable.allowedOrigins, [origin]),
      clientId === undefined ? undefined : eq(oauthClientsTable.id, clientId),
    ))
    .limit(1)
  return app !== undefined
}

function closeToOrigin(res: Response) {
  res.removeHeader('Access-Control-Allow-Origin')
  res.removeHeader('Access-Control-Expose-Headers')
}

// first on the route, before anything can fail, so every answer has Vary and a registered app's page can read the errors
// too. which app is calling isn't known yet (a preflight never says), so any active public app's origin passes here; the
// two checks below narrow it to the app itself. no limiter on the preflight: one small query, and nothing secret
export function allowBrowserApps(...methods: ('GET' | 'POST')[]): RequestHandler {
  return async (req, res, next) => {
    res.vary('Origin')
    const origin = req.get('origin')
    // a server or a mobile app: nothing changes for it
    if(origin === undefined) {
      return next()
    }
    const preflight = req.method === 'OPTIONS'
    if(await isRegisteredOrigin(origin)) {
      res.set('Access-Control-Allow-Origin', origin)
      if(preflight) {
        res.set('Access-Control-Allow-Methods', methods.join(', '))
        res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
        res.set('Access-Control-Max-Age', String(PREFLIGHT_CACHE_SECONDS))
      } else {
        res.set('Access-Control-Expose-Headers', 'WWW-Authenticate, Retry-After')
      }
    } else {
      // counted apart by the per-ip limit (rate-limit.ts), so a stranger's page can't use up its visitor's allowance
      res.locals.unknownOrigin = true
    }
    return preflight ? res.status(204).end() : next()
  }
}

// /token and /revoke, after authenticateClient and before anything is spent. leaving the header out isn't enough: a form
// needs no preflight, so the code would be used up and the tokens made before the browser hid the answer
export function refuseOtherOrigins(req: Request, res: Response, next: NextFunction) {
  const origin = req.get('origin')
  const client = clientOf(res)
  if(origin === undefined || client.allowedOrigins.includes(origin)) {
    return next()
  }
  closeToOrigin(res)
  if(client.type === 'public') {
    throw new TokenError('invalid_request', 'The request came from an origin that is not registered for this app')
  }
  // a confidential app proved itself with its secret, whatever its http library sends as an origin
  return next()
}

// /userinfo, once the token has named the app. reading a profile spends nothing, so the header is only left out
export async function hideFromOtherOrigins(req: Request, res: Response, next: NextFunction) {
  const origin = req.get('origin')
  if(origin !== undefined && !await isRegisteredOrigin(origin, accessTokenOf(res).clientId)) {
    closeToOrigin(res)
  }
  next()
}
