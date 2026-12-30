import { timingSafeEqual } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import { and, eq, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthClientsTable } from '../../db/schema.js'
import { hashToken } from '../auth/utils/tokens.js'
import type { IdTokenAlg } from '../oidc/constants.js'
import { uuidFormat } from './grant.js'
import { formParam, TokenError } from './token-errors.js'

// the app calling /token, once it has proved who it is. set on res.locals for the per-app rate limit and the handler
export type AuthenticatedClient = {id: string, type: 'confidential' | 'public', sector: string, allowedOrigins: string[], idTokenAlg: IdTokenAlg}

export function clientOf(res: Response): AuthenticatedClient {
  return res.locals.oauthClient as AuthenticatedClient
}

// one answer for an unknown app, a disabled one, a wrong secret and a missing one: client ids are public, but the reason
// a secret was refused is nobody's business
function clientFailed() {
  return new TokenError('invalid_client', 'Client authentication failed')
}

// rfc 7617, with rfc 6749 §2.3.1's twist: the id and the secret are form-urlencoded before they're joined and encoded
const basicCredentials = /^basic +([A-Za-z0-9+/]+={0,2}) *$/i

function formDecode(value: string) {
  return decodeURIComponent(value.replace(/\+/g, ' '))
}

// who the caller says it is, and the secret it offers. confidential apps send both in the Authorization header
// (client_secret_basic); public apps send only client_id in the body (none). discovery advertises exactly these two
function credentialsOf(req: Request): {clientId: string | undefined, secret: string | undefined} {
  const bodyClientId = formParam(req, 'client_id')
  // client_secret_post isn't supported: one way per client type means one code path to get right (rfc 6749 §2.3: a
  // client must not use more than one method, and this one leaves the secret in the body, where logs are likelier to see it)
  if(formParam(req, 'client_secret') !== undefined) {
    throw new TokenError('invalid_request', 'Send the client secret in the Authorization header, not in the body')
  }
  const header = req.headers.authorization
  if(header === undefined) {
    return {clientId: bodyClientId, secret: undefined}
  }

  const encoded = basicCredentials.exec(header)?.[1] ?? ''
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if(colon < 0) {
    throw clientFailed()
  }
  let clientId: string
  let secret: string
  try {
    clientId = formDecode(decoded.slice(0, colon))
    secret = formDecode(decoded.slice(colon + 1))
  } catch {
    // a malformed %-escape
    throw clientFailed()
  }
  // the body may repeat the id (rfc 6749 §4.1.3), but two different ids would leave it unclear which app is asking
  if(bodyClientId !== undefined && bodyClientId !== clientId) {
    throw new TokenError('invalid_request', 'The client_id in the body differs from the Authorization header')
  }
  return {clientId, secret}
}

// both sides are sha-256 digests, so the comparison takes the same time whatever was sent (rule 8)
function digestEquals(presented: Buffer, storedHex: string | null) {
  return storedHex !== null && timingSafeEqual(presented, Buffer.from(storedHex, 'hex'))
}

// the current secret, or the old one during a rotation
function secretMatches(secret: string, client: {secretHash: string | null, previousSecretHash: string | null}) {
  const presented = Buffer.from(hashToken(secret), 'hex')
  return digestEquals(presented, client.secretHash) || digestEquals(presented, client.previousSecretHash)
}

// the first step at /token, after the rate limit: which app is calling, and whether it proved it
export async function authenticateClient(req: Request, res: Response, next: NextFunction) {
  const {clientId, secret} = credentialsOf(req)
  const [client] = clientId !== undefined && uuidFormat.test(clientId)
    ? await db.select({
      id: oauthClientsTable.id,
      type: oauthClientsTable.type,
      sector: oauthClientsTable.sector,
      allowedOrigins: oauthClientsTable.allowedOrigins,
      idTokenAlg: oauthClientsTable.idTokenAlg,
      secretHash: oauthClientsTable.secretHash,
      // the old secret of a rotation counts only until its end date, by the database clock (rule 8)
      previousSecretHash: sql<string | null>`case when ${oauthClientsTable.previousSecretExpiresAt} > now() then ${oauthClientsTable.previousSecretHash} end`,
    }).from(oauthClientsTable)
      .where(and(eq(oauthClientsTable.id, clientId), eq(oauthClientsTable.status, 'active')))
      .limit(1)
    : []
  if(!client) {
    throw clientFailed()
  }

  // a public app has no secret, so one that sends a secret is confused or isn't that app. a confidential app must send
  // its secret: pkce alone isn't enough for an app that was registered as able to keep one
  const proved = client.type === 'public'
    ? secret === undefined
    : secret !== undefined && secretMatches(secret, client)
  if(!proved) {
    throw clientFailed()
  }

  res.locals.oauthClient = {id: client.id, type: client.type, sector: client.sector, allowedOrigins: client.allowedOrigins, idTokenAlg: client.idTokenAlg} satisfies AuthenticatedClient
  next()
}
