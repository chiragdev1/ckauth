import type { NextFunction, Request, Response } from 'express'
import * as jose from 'jose'

import { ApiError } from '../../utils/api-error.js'
import { oidcScopes } from '../oidc/constants.js'
import { oidcIssuer } from '../oidc/controller.js'
import { getSigningKey, OIDC_SIGNING_ALG, type SigningKey } from '../oidc/keys.js'
import type { OidcScope } from './authorize-params.js'
import { uuidFormat } from './grant.js'
import { ACCESS_TOKEN_LIFETIME_SECONDS } from './issue-tokens.js'

// the resource side of oauth (rfc 6750): an access token presented as a bearer token, today only at /oauth/userinfo.
// this file decides whether the token is one ckauth signed, for ckauth, and still in date; whether the grant behind it
// still stands is the database's question, asked by the controller (rule 19)

export type BearerErrorCode = 'invalid_request' | 'invalid_token'

// a refusal with the code and text the app is told. the description is always fixed text of ours, inside rfc 6750 §3's
// character set (no double quote, no backslash), since it's also quoted in the WWW-Authenticate header
// noCredentials: the request carried no token at all, so the challenge only says how to authenticate (rfc 6750 §3.1)
export class BearerError extends Error {
  constructor(public readonly code: BearerErrorCode, public readonly description: string, public readonly noCredentials = false) {
    super(description)
  }
}

// what a verified access token says: which app, which person (by the app's pairwise sub), under which consent (its
// grant id), and which scopes
export type AccessToken = {clientId: string, grantId: string, subject: string, scopes: OidcScope[]}

// rfc 6750 §2.1's b64token, after the scheme. the scheme is case-insensitive (rfc 9110 §11.1), the token is not
const bearerHeader = /^bearer +([A-Za-z0-9\-._~+/]+=*)$/i

const missingToken = () => new BearerError('invalid_token', 'Send an access token in the Authorization header', true)
// one answer for every way a presented token fails (a bad signature, the wrong typ, audience or issuer, expired, another
// key's), so a caller learns nothing about which check it failed
export const tokenRefused = () => new BearerError('invalid_token', 'The access token is invalid or expired')

// the public half of the signing key as a key object, imported once per loaded key
let verifyKey: {for: SigningKey, key: Promise<CryptoKey | Uint8Array>} | null = null
function publicKeyOf(signing: SigningKey) {
  if(verifyKey?.for !== signing) {
    verifyKey = {for: signing, key: jose.importJWK(signing.publicJwk, OIDC_SIGNING_ALG)}
  }
  return verifyKey.key
}

// what the token is allowed to say. the signature proves ckauth wrote it, so a mismatch here is a bug or a key leak, and
// is refused the same as a bad signature
function readClaims(payload: jose.JWTPayload): AccessToken | undefined {
  // jose has already refused a missing or non-string sub (requiredClaims, and its own type checks on registered claims),
  // so only our own claims are checked here. both ids are lowercase uuids, as postgres prints them; anything else would
  // reach a uuid column and make postgres answer with an error
  const {client_id: clientId, gid: grantId, scope} = payload
  const sub = payload.sub as string
  if(typeof clientId !== 'string' || !uuidFormat.test(clientId) || typeof grantId !== 'string' || !uuidFormat.test(grantId) || typeof scope !== 'string') {
    return undefined
  }
  const names = scope.split(' ')
  if(!names.includes('openid') || names.some((name) => !(oidcScopes as readonly string[]).includes(name))) {
    return undefined
  }
  return {clientId, grantId, subject: sub, scopes: oidcScopes.filter((scope) => names.includes(scope))}
}

// the token from the Authorization header, and nowhere else. a token in the query string ends up in logs and browser
// history (rfc 6750 §2.3, rfc 9700 §2.5), so one there is refused out loud rather than ignored. a form body (§2.2) isn't
// read: the app parses only json, and every client library sends the header
function presentedToken(req: Request) {
  if('access_token' in req.query) {
    throw new BearerError('invalid_request', 'Send the access token in the Authorization header, never in the URL')
  }
  const header = req.get('authorization')
  if(header === undefined) {
    throw missingToken()
  }
  const match = bearerHeader.exec(header)
  if(!match) {
    // another scheme (Basic, a cookie-style value) or a malformed bearer value
    throw new BearerError('invalid_request', 'The Authorization header must be Bearer followed by the access token')
  }
  return match[1] as string
}

// verifies the access token and sets res.locals.oauthClient (for the per-app rate limit, as at /token) and
// res.locals.accessToken. rule 14: es256 only, the key named by our kid only (never a key the token points at: jose never
// follows jku, x5u or jwk), typ at+jwt so an id token can't pass, and aud = the issuer so a token meant for another
// api can't either. no clock tolerance: ckauth both signs and checks, on one clock
export async function authenticateAccessToken(req: Request, res: Response, next: NextFunction) {
  const token = presentedToken(req)
  const signing = await getSigningKey()
  // loaded before the token is looked at, so a fault here is a 500, and everything the try below throws is about the token
  const publicKey = await publicKeyOf(signing)
  // the key for our kid, and no other: no kid, or another one, is refused before any signature is checked
  const keyForKid: jose.JWTVerifyGetKey = (header) => {
    if(header.kid !== signing.kid) {
      throw new jose.errors.JWKSNoMatchingKey()
    }
    return publicKey
  }
  const issuer = oidcIssuer()
  let payload: jose.JWTPayload
  try {
    ({payload} = await jose.jwtVerify(token, keyForKid, {
      algorithms: [OIDC_SIGNING_ALG],
      typ: 'at+jwt',
      issuer,
      audience: issuer,
      requiredClaims: ['sub', 'client_id', 'gid', 'scope', 'iat', 'exp', 'jti'],
      // an access token never lives longer than this, whatever its exp says
      maxTokenAge: ACCESS_TOKEN_LIFETIME_SECONDS,
    }))
  } catch {
    // only the token can fail in here (the key is already loaded), so whatever jose throws, it's refused: fail closed
    throw tokenRefused()
  }
  const accessToken = readClaims(payload)
  if(!accessToken) {
    throw tokenRefused()
  }
  res.locals.accessToken = accessToken
  res.locals.oauthClient = {id: accessToken.clientId}
  next()
}

// the token authenticateAccessToken verified, for a handler behind it
export function accessTokenOf(res: Response): AccessToken {
  return res.locals.accessToken as AccessToken
}

// rfc 6750 §3's challenge, quoted values only from our fixed text
function challenge(error?: BearerError) {
  const params = ['realm="ckauth"']
  if(error) {
    params.push(`error="${error.code}"`, `error_description="${error.description}"`)
  }
  return `Bearer ${params.join(', ')}`
}

// every failure at /userinfo: rfc 6750 §3's WWW-Authenticate header, plus the same code in a json body like /token's,
// since client libraries read one or the other. on this route only, so the rest of the api keeps its envelope
export function handleBearerFailure(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  res.set('Cache-Control', 'no-store')
  res.set('Pragma', 'no-cache')
  if(err instanceof BearerError) {
    res.set('WWW-Authenticate', challenge(err.noCredentials ? undefined : err))
    return res.status(err.code === 'invalid_token' ? 401 : 400).json({error: err.code, error_description: err.description})
  }
  if(err instanceof ApiError && err.statusCode === 429) {
    return res.status(429).json({error: 'temporarily_unavailable', error_description: 'Too many requests, please try again later'})
  }
  // a fault: the request logger writes it on the request's own line, as errorHandler would have
  res.err = err instanceof Error ? err : new Error(String(err))
  if(err instanceof ApiError && err.statusCode === 503) {
    return res.status(503).json({error: 'temporarily_unavailable', error_description: 'Sign in with CKAuth is not available right now'})
  }
  return res.status(500).json({error: 'server_error', error_description: 'CKAuth could not finish the request, please try again'})
}
