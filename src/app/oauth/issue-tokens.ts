import crypto from 'crypto'
import * as jose from 'jose'
import { sql } from 'drizzle-orm'

import { oauthRefreshTokensTable } from '../../db/schema.js'
import { insertedRow } from '../../utils/inserted-row.js'
import { createTempToken } from '../auth/utils/tokens.js'
import type { Executor } from '../auth/utils/sessions.js'
import type { IdTokenAlg } from '../oidc/constants.js'
import { oidcIssuer } from '../oidc/controller.js'
import { ACCESS_TOKEN_ALG, type SigningKeys } from '../oidc/keys.js'
import type { OidcScope } from './authorize-params.js'

// docs/OIDC.md, "Tokens and their fields". the id token is read once, at sign-in; the access token is a bearer token,
// so it's short-lived; the refresh token lives longest and so is a random value checked against the database
export const ID_TOKEN_LIFETIME_SECONDS = 5 * 60
export const ACCESS_TOKEN_LIFETIME_SECONDS = 10 * 60
// the oauth_refresh_tokens lifetime checks allow at most these
export const REFRESH_TOKEN_LIFETIME_DAYS = 30
export const REFRESH_TOKEN_IDLE_DAYS = 14

// what the tokens say about the person: only the fields their granted scopes cover (rule 20)
export type TokenUser = {firstName: string, lastName: string | null, email: string}

export type SignedGrant = {
  clientId: string
  // the consent the tokens come from (oauth_consents.grant_id)
  grantId: string
  subject: string
  scopes: OidcScope[]
  authTime: Date
  // only on the code exchange: oidc core 12.2 says a refreshed id token shouldn't repeat it
  nonce: string | null
  user: TokenUser
}

function unixSeconds(date: Date) {
  return Math.floor(date.getTime() / 1000)
}

// profile and email are what the consent screen listed. the id token and /userinfo both build their claims here, so the
// two never disagree. email_verified is always true, since tokens never go to an unverified account (rule 21)
export function scopeClaims(scopes: readonly OidcScope[], user: TokenUser) {
  return {
    ...(scopes.includes('profile') ? {name: user.lastName ? `${user.firstName} ${user.lastName}` : user.firstName} : {}),
    ...(scopes.includes('email') ? {email: user.email, email_verified: true} : {}),
  }
}

// the id token (oidc core 2) and the access token (rfc 9068), each with its key's kid. the id token is signed with the
// app's own algorithm (idTokenAlg, from the app that just proved itself); the access token always with es256. their typ
// headers differ (JWT and at+jwt), and so do their audiences (the app, and ckauth itself, the only api that reads them
// today: docs/OIDC.md, "Open decisions"), so neither can pass as the other (rule 14)
export async function signTokens(keys: SigningKeys, idTokenAlg: IdTokenAlg, grant: SignedGrant) {
  const issuer = oidcIssuer()
  const now = Math.floor(Date.now() / 1000)
  // the header and the key always name the same algorithm
  const sign = (token: jose.SignJWT, alg: IdTokenAlg, typ: 'JWT' | 'at+jwt') => token.setProtectedHeader({alg, kid: keys[alg].kid, typ}).sign(keys[alg].privateKey)

  const idToken = new jose.SignJWT({
    auth_time: unixSeconds(grant.authTime),
    ...(grant.nonce !== null ? {nonce: grant.nonce} : {}),
    ...scopeClaims(grant.scopes, grant.user),
  })
    .setIssuer(issuer)
    .setSubject(grant.subject)
    .setAudience(grant.clientId)
    .setIssuedAt(now)
    .setExpirationTime(now + ID_TOKEN_LIFETIME_SECONDS)

  // no profile data in it: it says who and what for, and /userinfo answers the rest from the database (rule 19). gid names
  // the consent behind it, so /userinfo can tell that consent from one withdrawn and given again: an opaque random id,
  // which tells the app nothing it doesn't know already (that this person allowed it)
  const accessToken = new jose.SignJWT({client_id: grant.clientId, scope: grant.scopes.join(' '), gid: grant.grantId})
    .setIssuer(issuer)
    .setSubject(grant.subject)
    .setAudience(issuer)
    .setIssuedAt(now)
    .setExpirationTime(now + ACCESS_TOKEN_LIFETIME_SECONDS)
    .setJti(crypto.randomUUID())

  return {idToken: await sign(idToken, idTokenAlg, 'JWT'), accessToken: await sign(accessToken, ACCESS_TOKEN_ALG, 'at+jwt')}
}

type RefreshGrant = {
  familyId: string
  clientId: string
  // the consent the family was issued under; every rotation keeps it
  grantId: string
  userId: string
  scopes: OidcScope[]
  authTime: Date
  // the token this one replaces, or null for a new family. a rotation keeps the family's absolute expiry, so refreshing
  // never stretches 30 days into more
  rotatedFrom: string | null
}

// the one place a refresh token is made (rule 17): a random value the app gets once, stored only as its hash. the
// database clock sets both expiries, as the lifetime checks require; the idle one never passes the absolute one. a
// rotated expiry is copied in sql, not through a js Date, which would drop postgres's microseconds
export async function issueRefreshToken(executor: Executor, grant: RefreshGrant) {
  const {token, hashedToken} = createTempToken()
  const expiresAt = grant.rotatedFrom !== null
    ? sql`(select expires_at from oauth_refresh_tokens where id = ${grant.rotatedFrom})`
    : sql`now() + make_interval(days => ${REFRESH_TOKEN_LIFETIME_DAYS})`
  insertedRow(await executor.insert(oauthRefreshTokensTable).values({
    tokenHash: hashedToken,
    familyId: grant.familyId,
    clientId: grant.clientId,
    grantId: grant.grantId,
    userId: grant.userId,
    scopes: grant.scopes,
    authTime: grant.authTime,
    expiresAt,
    idleExpiresAt: sql`least(now() + make_interval(days => ${REFRESH_TOKEN_IDLE_DAYS}), (${expiresAt})::timestamptz)`,
  }).returning({id: oauthRefreshTokensTable.id}), 'the refresh token')
  return token
}
