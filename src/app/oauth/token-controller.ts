import crypto from 'crypto'
import type { Request, Response } from 'express'
import { and, arrayContains, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthCodesTable, oauthConsentsTable, oauthRefreshTokensTable, usersTable } from '../../db/schema.js'
import { recordEvent } from '../auth/utils/audit.js'
import { auditActions } from '../auth/utils/constants.js'
import type { Executor } from '../auth/utils/sessions.js'
import { hashToken } from '../auth/utils/tokens.js'
import { oidcScopes } from '../oidc/constants.js'
import { getSigningKey } from '../oidc/keys.js'
import type { OidcScope } from './authorize-params.js'
import { clientOf, type AuthenticatedClient } from './client-auth.js'
import { ACCESS_TOKEN_LIFETIME_SECONDS, issueRefreshToken, signTokens, type SignedGrant, type TokenUser } from './issue-tokens.js'
import { subjectFor } from './subjects.js'
import { formParam, TokenError } from './token-errors.js'

// rfc 7636 §4.1: 43 to 128 unreserved characters (rule 2)
const verifierFormat = /^[A-Za-z0-9._~-]{43,128}$/

// one answer for every way a code or refresh token fails (unknown, expired, used, another app's, a wrong verifier or
// redirect uri), so a caller learns nothing about which of them it hit
const codeRefused = () => new TokenError('invalid_grant', 'The authorization code is invalid, expired or already used')
const refreshRefused = () => new TokenError('invalid_grant', 'The refresh token is invalid, expired or already used')

type GrantKind = 'authorization_code' | 'refresh_token'
type ReuseReport = {userId: string, clientId: string, revoked: number}

// what a transaction decided. a refusal still commits (a spent code stays spent, a revoked family stays revoked); only
// a refusal that must leave the token usable (a too-wide scope) throws and rolls back
type Outcome = {ok: true, grant: SignedGrant, refreshToken: string | undefined} | {ok: false, reuse: ReuseReport | null}

// base64url(sha256(verifier)) against the stored challenge. both are always 43 characters (the column's check), which is
// what timingSafeEqual needs
function pkceMatches(verifier: string, challenge: string) {
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url')
  return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(challenge))
}

// a refresh may ask for fewer scopes than the token carries (rfc 6749 §6), never more and never an unknown one. returned in
// oidcScopes' order without repeats. openid stays required: the answer always carries an id token
function requestedScopes(value: string | undefined): OidcScope[] | undefined {
  if(value === undefined) {
    return undefined
  }
  const names = value.split(' ')
  if(names.some((name) => !(oidcScopes as readonly string[]).includes(name))) {
    throw new TokenError('invalid_scope', 'A requested scope is not one CKAuth supports')
  }
  if(!names.includes('openid')) {
    throw new TokenError('invalid_scope', 'The openid scope is required')
  }
  return oidcScopes.filter((scope) => names.includes(scope))
}

type GrantCheck = {userId: string, clientId: string, grantId: string, scopes: OidcScope[]}

// tokens only while the grant they come from still stands: the account still exists and is verified (rule 21), and the
// person's consent to this app is still the one the code or family was issued under (its grant id) and still covers
// their scopes. a consent withdrawn and given again is a new grant, so what came from the old one stays dead (rule 19)
async function grantHolder(executor: Executor, grant: GrantCheck): Promise<TokenUser | undefined> {
  const [user] = await executor.select({firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email})
    .from(usersTable)
    .innerJoin(oauthConsentsTable, and(
      eq(oauthConsentsTable.userId, usersTable.id),
      eq(oauthConsentsTable.clientId, grant.clientId),
      eq(oauthConsentsTable.grantId, grant.grantId),
      arrayContains(oauthConsentsTable.scopes, grant.scopes),
    ))
    .where(and(eq(usersTable.id, grant.userId), eq(usersTable.emailVerified, true)))
    .limit(1)
  return user
}

// a used code or refresh token presented again, or a refresh token presented by an app it wasn't issued to: someone
// copied it. every refresh token of its family goes (rfc 6749 §4.1.2, rfc 9700 §4.14.2), in the transaction that found
// it, with the event (rule 24). access tokens already issued can't be recalled; they last 10 minutes
async function revokeFamily(tx: Executor, req: Request, found: {familyId: string, userId: string, clientId: string}, grant: GrantKind): Promise<ReuseReport> {
  const result = await tx.delete(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.familyId, found.familyId))
  const revoked = Number(result.rowCount)
  await recordEvent(tx, req, {action: auditActions.TOKEN_REUSE_DETECTED, targetId: found.userId, details: {clientId: found.clientId, grant, revoked}})
  return {userId: found.userId, clientId: found.clientId, revoked}
}

function sendTokens(res: Response, tokens: {idToken: string, accessToken: string}, scopes: OidcScope[], refreshToken: string | undefined) {
  return res.status(200).json({
    access_token: tokens.accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_LIFETIME_SECONDS,
    id_token: tokens.idToken,
    scope: scopes.join(' '),
    ...(refreshToken !== undefined ? {refresh_token: refreshToken} : {}),
  })
}

export class OauthTokenController {

  // rfc 6749 §3.2, behind tokenBody → oauthTokenPerIp → authenticateClient → oauthTokenPerClient (routes.ts), so the
  // app is known and has proved it. answers in rfc 6749 §5's json, never the ApiResponse envelope
  public async handleToken(req: Request, res: Response) {
    const client = clientOf(res)
    const grantType = formParam(req, 'grant_type')
    if(grantType === 'authorization_code') {
      return this.exchangeCode(req, res, client)
    }
    if(grantType === 'refresh_token') {
      return this.refresh(req, res, client)
    }
    throw grantType === undefined
      ? new TokenError('invalid_request', 'The grant_type parameter is missing')
      : new TokenError('unsupported_grant_type', 'Only authorization_code and refresh_token are supported')
  }

  // docs/OIDC.md step 6: the code, its pkce verifier and the redirect uri it was issued for become tokens, once
  private async exchangeCode(req: Request, res: Response, client: AuthenticatedClient) {
    // the request's own shape first: a malformed request leaves the code untouched
    const code = formParam(req, 'code')
    const redirectUri = formParam(req, 'redirect_uri')
    const verifier = formParam(req, 'code_verifier')
    if(code === undefined) {
      throw new TokenError('invalid_request', 'The code parameter is missing')
    }
    if(redirectUri === undefined) {
      throw new TokenError('invalid_request', 'The redirect_uri parameter is missing')
    }
    // rule 3: every code has a challenge (the column is not null), so a missing verifier is a downgrade attempt
    if(verifier === undefined || !verifierFormat.test(verifier)) {
      throw new TokenError('invalid_request', 'The code_verifier parameter is missing or malformed: PKCE is required')
    }
    // before the code is spent: without a key, nothing could be signed afterwards
    const key = await getSigningKey()

    const codeHash = hashToken(code)
    const outcome = await db.transaction(async (tx): Promise<Outcome> => {
      // the one statement that spends a code: of two racing requests, one gets the row and the other waits, then finds
      // used_at set. the database clock decides expiry, as it set it
      const [redeemed] = await tx.update(oauthCodesTable).set({usedAt: sql`now()`})
        .where(and(eq(oauthCodesTable.codeHash, codeHash), isNull(oauthCodesTable.usedAt), gt(oauthCodesTable.expiresAt, sql`now()`)))
        .returning({
          clientId: oauthCodesTable.clientId,
          userId: oauthCodesTable.userId,
          familyId: oauthCodesTable.familyId,
          grantId: oauthCodesTable.grantId,
          redirectUri: oauthCodesTable.redirectUri,
          codeChallenge: oauthCodesTable.codeChallenge,
          nonce: oauthCodesTable.nonce,
          scopes: oauthCodesTable.scopes,
          authTime: oauthCodesTable.authTime,
        })
      if(!redeemed) {
        // spent before: a second redemption means the code leaked. an expired, unused one is only late
        const [spent] = await tx.select({familyId: oauthCodesTable.familyId, userId: oauthCodesTable.userId, clientId: oauthCodesTable.clientId})
          .from(oauthCodesTable)
          .where(and(eq(oauthCodesTable.codeHash, codeHash), isNotNull(oauthCodesTable.usedAt)))
          .limit(1)
        return {ok: false, reuse: spent ? await revokeFamily(tx, req, spent, 'authorization_code') : null}
      }

      // the code was issued to this app, for this exact redirect uri (rule 6: compared as text, like /authorize), and the
      // caller holds the verifier behind its challenge (rule 2). any miss still spends it: a code gets one try
      if(redeemed.clientId !== client.id || redeemed.redirectUri !== redirectUri || !pkceMatches(verifier, redeemed.codeChallenge)) {
        return {ok: false, reuse: null}
      }
      // the consent may have been withdrawn in the code's 60 seconds; the code is spent either way
      const user = await grantHolder(tx, {userId: redeemed.userId, clientId: client.id, grantId: redeemed.grantId, scopes: redeemed.scopes})
      if(!user) {
        return {ok: false, reuse: null}
      }

      const subject = await subjectFor(tx, redeemed.userId, client.sector)
      // only when the person allowed offline access (rule 17); a new family, which the code's family id names
      const refreshToken = redeemed.scopes.includes('offline_access')
        ? await issueRefreshToken(tx, {familyId: redeemed.familyId, clientId: client.id, grantId: redeemed.grantId, userId: redeemed.userId, scopes: redeemed.scopes, authTime: redeemed.authTime, rotatedFrom: null})
        : undefined
      return {
        ok: true,
        grant: {clientId: client.id, grantId: redeemed.grantId, subject, scopes: redeemed.scopes, authTime: redeemed.authTime, nonce: redeemed.nonce, user},
        refreshToken,
      }
    })

    if(!outcome.ok) {
      this.reportReuse(req, outcome.reuse, 'authorization_code')
      throw codeRefused()
    }
    return sendTokens(res, await signTokens(key, outcome.grant), outcome.grant.scopes, outcome.refreshToken)
  }

  // rfc 6749 §6 with rotation (rule 17): the token is spent, and the answer carries its successor in the same family,
  // with the same scopes and the family's absolute expiry
  private async refresh(req: Request, res: Response, client: AuthenticatedClient) {
    const presented = formParam(req, 'refresh_token')
    if(presented === undefined) {
      throw new TokenError('invalid_request', 'The refresh_token parameter is missing')
    }
    const requested = requestedScopes(formParam(req, 'scope'))
    const key = await getSigningKey()

    const tokenHash = hashToken(presented)
    const outcome = await db.transaction(async (tx): Promise<Outcome> => {
      const [current] = await tx.update(oauthRefreshTokensTable).set({usedAt: sql`now()`})
        .where(and(
          eq(oauthRefreshTokensTable.tokenHash, tokenHash),
          isNull(oauthRefreshTokensTable.usedAt),
          gt(oauthRefreshTokensTable.expiresAt, sql`now()`),
          gt(oauthRefreshTokensTable.idleExpiresAt, sql`now()`),
        ))
        .returning({
          id: oauthRefreshTokensTable.id,
          familyId: oauthRefreshTokensTable.familyId,
          clientId: oauthRefreshTokensTable.clientId,
          grantId: oauthRefreshTokensTable.grantId,
          userId: oauthRefreshTokensTable.userId,
          scopes: oauthRefreshTokensTable.scopes,
          authTime: oauthRefreshTokensTable.authTime,
        })
      if(!current) {
        // used before: the old token of a rotation came back, so either the app or a thief holds a copy. no grace period
        const [spent] = await tx.select({familyId: oauthRefreshTokensTable.familyId, userId: oauthRefreshTokensTable.userId, clientId: oauthRefreshTokensTable.clientId})
          .from(oauthRefreshTokensTable)
          .where(and(eq(oauthRefreshTokensTable.tokenHash, tokenHash), isNotNull(oauthRefreshTokensTable.usedAt)))
          .limit(1)
        return {ok: false, reuse: spent ? await revokeFamily(tx, req, spent, 'refresh_token') : null}
      }
      // another app's token: only someone who copied it could hold it
      if(current.clientId !== client.id) {
        return {ok: false, reuse: await revokeFamily(tx, req, current, 'refresh_token')}
      }

      const scopes = requested ?? current.scopes
      if(scopes.some((scope) => !current.scopes.includes(scope))) {
        // thrown, so the transaction rolls back and the token stays usable: asking for too much isn't theft
        throw new TokenError('invalid_scope', 'A refresh can narrow the scopes, never widen them')
      }

      // the grant still stands: the same consent the family was issued under, still covering its scopes, on a verified
      // account. revoking an app deletes its tokens, so this is the backstop if a future path forgets to
      const holder = await grantHolder(tx, {userId: current.userId, clientId: client.id, grantId: current.grantId, scopes: current.scopes})
      if(!holder) {
        // the family can never be used again, so it goes now rather than waiting for the prune
        await tx.delete(oauthRefreshTokensTable).where(eq(oauthRefreshTokensTable.familyId, current.familyId))
        return {ok: false, reuse: null}
      }

      const subject = await subjectFor(tx, current.userId, client.sector)
      const refreshToken = await issueRefreshToken(tx, {familyId: current.familyId, clientId: client.id, grantId: current.grantId, userId: current.userId, scopes: current.scopes, authTime: current.authTime, rotatedFrom: current.id})
      return {ok: true, grant: {clientId: client.id, grantId: current.grantId, subject, scopes, authTime: current.authTime, nonce: null, user: holder}, refreshToken}
    })

    if(!outcome.ok) {
      this.reportReuse(req, outcome.reuse, 'refresh_token')
      throw refreshRefused()
    }
    return sendTokens(res, await signTokens(key, outcome.grant), outcome.grant.scopes, outcome.refreshToken)
  }

  // a warning beside the audit event, so the log search that watches for attacks sees it too. never the token itself
  private reportReuse(req: Request, reuse: ReuseReport | null, grant: GrantKind) {
    if(reuse !== null) {
      req.log.warn({userId: reuse.userId, clientId: reuse.clientId, grant, revoked: reuse.revoked}, 'oauth token reuse detected')
    }
  }
}
