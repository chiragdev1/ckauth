import express from 'express'
import type { NextFunction, Request, Response } from 'express'

import { ApiError } from '../../utils/api-error.js'

// the error codes of rfc 6749 §5.2 the token endpoint answers with, plus rfc 7009 §2.2.1's unsupported_token_type for /revoke.
// temporarily_unavailable (the rate limit, or no signing key) and server_error are borrowed from §4.1.2.1, which most providers and client libraries also use at /token
export type TokenErrorCode = 'invalid_request' | 'invalid_client' | 'invalid_grant' | 'unsupported_grant_type' | 'invalid_scope' | 'unsupported_token_type'

// a refusal with the code and text the app is told. the description is always fixed text of ours, never from the
// request, and stays inside rfc 6749's character set for it (no double quote, no backslash)
export class TokenError extends Error {
  constructor(public readonly code: TokenErrorCode, public readonly description: string) {
    super(description)
  }
}

// every parameter /token and /revoke read, the only names an error description may mention
const knownParams = ['grant_type', 'code', 'redirect_uri', 'code_verifier', 'client_id', 'client_secret', 'refresh_token', 'scope', 'token', 'token_type_hint']

// what every token answer carries, refusals included: rfc 6749 §5.1 requires no-store, and Pragma is for old caches
function noStore(res: Response) {
  res.set('Cache-Control', 'no-store')
  res.set('Pragma', 'no-cache')
}

// rfc 6749 §4.1.3 and §6 send the parameters as a form, and only /token and /revoke (rfc 7009 §2.1) parse one: the app
// parses json alone, because a form is the one body another site can post without a cors preflight (src/app/index.ts). small, since the longest real
// request is a refresh token plus a scope list
const formParser = express.urlencoded({extended: false, limit: '8kb', parameterLimit: 20})

function requireForm(req: Request, res: Response, next: NextFunction) {
  noStore(res)
  // a json body has already been parsed by the app's own parser, so the content type is what tells them apart
  if(!req.is('application/x-www-form-urlencoded')) {
    throw new TokenError('invalid_request', 'Send the parameters as an application/x-www-form-urlencoded body')
  }
  // rfc 6749 §3.2: no parameter may appear twice, since which copy wins is what a parameter-pollution attack plays with.
  // named only when it's one of ours, like /authorize
  const repeated = Object.keys(req.body).find((name) => typeof req.body[name] !== 'string')
  if(repeated !== undefined) {
    throw new TokenError('invalid_request', knownParams.includes(repeated) ? `The ${repeated} parameter must appear once` : 'A parameter appears more than once')
  }
  next()
}

// the body handling, before the rate limit and the client check
export const tokenBody = [formParser, requireForm]

// one parameter of the form. rfc 6749 §3.1: a parameter sent without a value counts as omitted
export function formParam(req: Request, name: string): string | undefined {
  const value: unknown = req.body[name]
  return typeof value === 'string' && value !== '' ? value : undefined
}

// every failure at /token and /revoke answers in rfc 6749 §5.2's json, never errorHandler's envelope: client libraries read
// `error` at the top level. on these routes alone, like /authorize's redirect-style handler
export function handleTokenFailure(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  noStore(res)
  if(err instanceof TokenError) {
    // a 401 must name how to authenticate (rfc 6749 §5.2, and http itself)
    if(err.code === 'invalid_client') {
      res.set('WWW-Authenticate', 'Basic realm="ckauth", charset="UTF-8"')
    }
    return res.status(err.code === 'invalid_client' ? 401 : 400).json({error: err.code, error_description: err.description})
  }
  if(err instanceof ApiError && err.statusCode === 429) {
    return res.status(429).json({error: 'temporarily_unavailable', error_description: 'Too many requests, please try again later'})
  }
  // the form parser's own refusals (too large, too many parameters, an unknown charset) are http-errors marked expose
  if(err instanceof Error && 'expose' in err && err.expose === true) {
    return res.status(400).json({error: 'invalid_request', error_description: 'The request body could not be read'})
  }
  // a fault: the request logger writes it on the request's own line, as errorHandler would have
  res.err = err instanceof Error ? err : new Error(String(err))
  if(err instanceof ApiError && err.statusCode === 503) {
    return res.status(503).json({error: 'temporarily_unavailable', error_description: 'Sign in with CKAuth is not available right now'})
  }
  return res.status(500).json({error: 'server_error', error_description: 'CKAuth could not finish the request, please try again'})
}
