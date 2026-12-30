import { and, arrayContains, eq, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthClientsTable, oauthCodesTable, oauthConsentsTable } from '../../db/schema.js'
import { ApiError } from '../../utils/api-error.js'
import { insertedRow } from '../../utils/inserted-row.js'
import { createTempToken } from '../auth/utils/tokens.js'
import type { Executor } from '../auth/utils/sessions.js'
import { oidcIssuer } from '../oidc/controller.js'
import { getSigningKeys } from '../oidc/keys.js'
import type { OidcScope, PromptValue } from './authorize-params.js'
import type { BrowserSession } from './browser.js'
import { isRegisteredRedirectUri } from './redirect-uri.js'

// the pieces /authorize and the pending-request endpoints share: when to ask again, and how a request becomes a code

// how long an authorization code works; the oauth_codes lifetime check allows at most this
export const CODE_LIFETIME_SECONDS = 60

// a client_id or a pending request's id is a uuid, in the lowercase form the database prints. anything else is unknown,
// and never reaches postgres, which would answer an invalid uuid with an error
export const uuidFormat = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// what a grant needs from a validated request, whether it arrived just now (/authorize) or waited (oauth_requests)
export type GrantRequest = {
  clientId: string
  redirectUri: string
  scopes: OidcScope[]
  state: string | undefined
  nonce: string | undefined
  codeChallenge: string
  prompt: PromptValue[]
  maxAge: number | undefined
}

// back to the app's redirect uri with the answer in the query string. appended to the registered text as it is, never
// rebuilt through a url parser, which could normalise it into an address the app didn't register. iss rides on every
// answer (rule 4, rfc 9207), and state whenever the app sent one
export function clientRedirectUrl(redirectUri: string, answer: Record<string, string>, state: string | undefined) {
  const query = new URLSearchParams(answer)
  if(state !== undefined) {
    query.set('state', state)
  }
  query.set('iss', oidcIssuer())
  return withQuery(redirectUri, query)
}

// a registered address plus our parameters, as text
export function withQuery(uri: string, query: URLSearchParams) {
  return `${uri}${uri.includes('?') ? '&' : '?'}${query}`
}

// prompt=login, prompt=select_account and an exceeded max_age all mean the person has to sign in again (rule 22), even
// with a session. a request that waited counts any sign-in after it started (startedAt) as that fresh sign-in: without
// it, max_age=0 and prompt=login would send the person back to sign in forever
export function needsFreshSignIn(session: BrowserSession, request: Pick<GrantRequest, 'prompt' | 'maxAge'>, startedAt?: Date) {
  if(startedAt !== undefined && session.authTime >= startedAt) {
    return false
  }
  if(request.prompt.includes('login') || request.prompt.includes('select_account')) {
    return true
  }
  // max_age=0 always asks, which is what oidc core says it means (the same as prompt=login)
  return request.maxAge !== undefined && Date.now() - session.authTime.getTime() >= request.maxAge * 1000
}

// a stored consent covers this request only if it includes every scope asked for: an app asking for more than the person
// allowed shows the screen again (rule 29). prompt=consent always shows it.
// and only an https address belongs to one app: any program on the device can listen on 127.0.0.1 or claim a private scheme
// and pose as the app, so there an earlier allow proves nothing and the person is asked every time (rfc 8252 §8.6)
export async function needsConsent(userId: string, request: Pick<GrantRequest, 'clientId' | 'redirectUri' | 'scopes' | 'prompt'>) {
  if(request.prompt.includes('consent') || !request.redirectUri.startsWith('https://')) {
    return true
  }
  const [consent] = await db.select({scopes: oauthConsentsTable.scopes}).from(oauthConsentsTable)
    .where(and(eq(oauthConsentsTable.userId, userId), eq(oauthConsentsTable.clientId, request.clientId)))
    .limit(1)
  return !consent || request.scopes.some((scope) => !consent.scopes.includes(scope))
}

// one answer for an unknown id, an expired request, another browser's request and a disabled app's: none of them tells
// someone guessing ids anything, and the person's next step is the same (start again from the app)
export const REQUEST_GONE = 'This sign-in request has expired or was started in another browser'

// an admin switched the app off, or took away the address or a scope, after this request was checked. a 404 like any
// request that can't go on; /authorize, which has no request to lose, shows its own page (handleAuthorizeFailure)
export class AppChangedError extends ApiError {
  constructor() {
    super(404, REQUEST_GONE)
  }
}

// a request whose app is locked and still allows it. only holdApp makes one, and issueCode takes nothing else, so no
// path can make a code without the lock
declare const held: unique symbol
export type HeldRequest = GrantRequest & {readonly [held]: true}

// every code starts here (docs/specs/04-admin-apps.md, A19): lock the app's row, then check it again. an admin's change
// locks the same row (app-changes.ts), so the two take turns: either the code is made first and the change deletes it, or
// the change comes first and this refuses. share, so sign-ins to one app don't wait for each other.
// the order, always: the person's row, their session, the app, then the pending request. two orders could block each other
export async function holdApp(tx: Executor, request: GrantRequest): Promise<HeldRequest> {
  const [app] = await tx.select({redirectUris: oauthClientsTable.redirectUris}).from(oauthClientsTable)
    .where(and(eq(oauthClientsTable.id, request.clientId), eq(oauthClientsTable.status, 'active'), arrayContains(oauthClientsTable.allowedScopes, request.scopes)))
    .for('share')
  if(!app || !isRegisteredRedirectUri(app.redirectUris, request.redirectUri)) {
    throw new AppChangedError()
  }
  return request as HeldRequest
}

// the one place a code is made: a random value the app gets once, stored only as its hash with everything /token will
// check again. returns the app's redirect uri carrying it. every caller has just found (or saved) a consent covering the
// request; the code names that consent's grant id, read in the same statement, so a consent withdrawn in between leaves
// it null, which the not-null column refuses: no code without a grant
export async function issueCode(executor: Executor, session: BrowserSession, request: HeldRequest) {
  // a request can wait up to 10 minutes for its person, across a restart that broke the keys: a 503 here rolls back the
  // caller's transaction, rather than handing out a code /token can't redeem
  await getSigningKeys()
  const {token: code, hashedToken} = createTempToken()
  insertedRow(await executor.insert(oauthCodesTable).values({
    codeHash: hashedToken,
    clientId: request.clientId,
    userId: session.userId,
    grantId: sql`(${executor.select({grantId: oauthConsentsTable.grantId}).from(oauthConsentsTable)
      .where(and(eq(oauthConsentsTable.userId, session.userId), eq(oauthConsentsTable.clientId, request.clientId), arrayContains(oauthConsentsTable.scopes, request.scopes)))})`,
    // the uri as requested (a loopback port included), which /token must present again character for character
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    nonce: request.nonce,
    scopes: request.scopes,
    authTime: session.authTime,
    // the database clock, which the lifetime check compares against created_at
    expiresAt: sql`now() + make_interval(secs => ${CODE_LIFETIME_SECONDS})`,
  }).returning({codeHash: oauthCodesTable.codeHash}), 'the authorization code')
  return clientRedirectUrl(request.redirectUri, {code}, request.state)
}
