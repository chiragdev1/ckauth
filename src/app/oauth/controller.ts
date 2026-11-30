import type { NextFunction, Request, Response } from 'express'
import { and, eq, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthClientsTable, oauthCodesTable, oauthConsentsTable, oauthRequestsTable } from '../../db/schema.js'
import { ApiError } from '../../utils/api-error.js'
import { insertedRow } from '../../utils/inserted-row.js'
import { createTempToken } from '../auth/utils/tokens.js'
import { oidcIssuer } from '../oidc/controller.js'
import { parseAuthorizeParams, singleParam, type AuthorizeParams } from './authorize-params.js'
import { bindBrowser, findBrowserSession, PENDING_REQUEST_LIFETIME_SECONDS, type BrowserSession } from './browser.js'
import { isRegisteredRedirectUri } from './redirect-uri.js'

// how long an authorization code works; the oauth_codes lifetime check allows at most this
export const CODE_LIFETIME_SECONDS = 60

// the longest redirect uri oauth_requests and oauth_codes store (their redirect_uri checks in schema.ts). the test that
// saves a 2048-character one fails if the two ever differ
const MAX_URI_LENGTH = 2048

// a client_id is the oauth_clients row's uuid, in the lowercase form the database prints. anything else is unknown, and
// never reaches postgres, which would answer an invalid uuid with an error
const clientIdFormat = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// the errors shown on ckauth's own page, because until the client and redirect uri checks pass there is no address it's
// safe to send the browser back to (rule 5): those two checks failing, the rate limit (which runs before either), and a
// fault before they finished. the page explains a fixed code and never shows text from the request
type ErrorPageCode = 'invalid_client' | 'invalid_redirect_uri' | 'temporarily_unavailable' | 'server_error'

// where a later fault is answered, saved in res.locals once both checks have passed
type ClientAnswer = {redirectUri: string, state: string | undefined}

function showErrorPage(res: Response, error: ErrorPageCode) {
  return res.redirect(`${oidcIssuer()}/oauth/error?error=${error}`)
}

// back to the app's redirect uri with the answer in the query string. appended to the registered text as it is, never
// rebuilt through a url parser, which could normalise it into an address the app didn't register. iss rides on every
// answer (rule 4, rfc 9207), and state whenever the app sent one
function redirectToClient(res: Response, redirectUri: string, answer: Record<string, string>, state: string | undefined) {
  const query = new URLSearchParams(answer)
  if(state !== undefined) {
    query.set('state', state)
  }
  query.set('iss', oidcIssuer())
  return res.redirect(`${redirectUri}${redirectUri.includes('?') ? '&' : '?'}${query}`)
}

// prompt=login, prompt=select_account and an exceeded max_age all mean the person has to sign in again (rule 22), even
// with a session
function needsFreshSignIn(session: BrowserSession, params: AuthorizeParams) {
  if(params.prompt.includes('login') || params.prompt.includes('select_account')) {
    return true
  }
  // max_age=0 always asks, which is what oidc core says it means (the same as prompt=login)
  return params.maxAge !== undefined && Date.now() - session.authTime.getTime() >= params.maxAge * 1000
}

// a stored consent covers this request only if it includes every scope asked for: an app asking for more than the person
// allowed shows the screen again (rule 29). prompt=consent always shows it
async function needsConsent(session: BrowserSession, clientId: string, params: AuthorizeParams) {
  if(params.prompt.includes('consent')) {
    return true
  }
  const [consent] = await db.select({scopes: oauthConsentsTable.scopes}).from(oauthConsentsTable)
    .where(and(eq(oauthConsentsTable.userId, session.userId), eq(oauthConsentsTable.clientId, clientId)))
    .limit(1)
  return !consent || params.scopes.some((scope) => !consent.scopes.includes(scope))
}

export class OauthController {

  // the front door of sign in with ckauth (docs/OIDC.md, steps 2–5). the checks run in a fixed order: the client, then
  // the redirect uri (both shown on ckauth's own page when they fail), then everything else (sent back to the app)
  public async handleAuthorize(req: Request, res: Response) {
    // every answer carries a code or a request id in its Location
    res.set('Cache-Control', 'no-store')

    const clientId = singleParam(req.query, 'client_id')
    const [client] = clientId !== undefined && clientIdFormat.test(clientId)
      ? await db.select({id: oauthClientsTable.id, redirectUris: oauthClientsTable.redirectUris, allowedScopes: oauthClientsTable.allowedScopes})
        .from(oauthClientsTable)
        .where(and(eq(oauthClientsTable.id, clientId), eq(oauthClientsTable.status, 'active')))
        .limit(1)
      : []
    if(!client) {
      return showErrorPage(res, 'invalid_client')
    }

    // the length first: a registered uri can be longer than oauth_requests and oauth_codes store, and a loopback one
    // grows by its port, so a match could still fail to save
    const redirectUri = singleParam(req.query, 'redirect_uri')
    if(redirectUri === undefined || redirectUri.length > MAX_URI_LENGTH || !isRegisteredRedirectUri(client.redirectUris, redirectUri)) {
      return showErrorPage(res, 'invalid_redirect_uri')
    }

    const parsed = parseAuthorizeParams(req.query, client.allowedScopes)
    if(!parsed.ok) {
      return redirectToClient(res, redirectUri, {error: parsed.error, error_description: parsed.description}, parsed.state)
    }
    const {params} = parsed
    res.locals.authorizeAnswer = {redirectUri, state: params.state} satisfies ClientAnswer

    const session = await findBrowserSession(req)
    const signInNeeded = !session || needsFreshSignIn(session, params)
    const consentNeeded = session !== null && !signInNeeded && await needsConsent(session, client.id, params)

    // prompt=none: the app asks to know without showing anything, so the answer is a code or an error, never a page
    if(params.prompt.includes('none') && (signInNeeded || consentNeeded)) {
      const answer = signInNeeded
        ? {error: 'login_required', error_description: 'The user must sign in to CKAuth'}
        : {error: 'consent_required', error_description: 'The user has not allowed this app yet'}
      return redirectToClient(res, redirectUri, answer, params.state)
    }

    // signed in and already allowed: single sign-on, straight back to the app with a code
    if(session && !signInNeeded && !consentNeeded) {
      const {token: code, hashedToken} = createTempToken()
      insertedRow(await db.insert(oauthCodesTable).values({
        codeHash: hashedToken,
        clientId: client.id,
        userId: session.userId,
        // the uri as requested (a loopback port included), which /token must present again character for character
        redirectUri,
        codeChallenge: params.codeChallenge,
        nonce: params.nonce,
        scopes: params.scopes,
        authTime: session.authTime,
        // the database clock, which the lifetime check compares against created_at
        expiresAt: sql`now() + make_interval(secs => ${CODE_LIFETIME_SECONDS})`,
      }).returning({codeHash: oauthCodesTable.codeHash}), 'the authorization code')
      return redirectToClient(res, redirectUri, {code}, params.state)
    }

    // the person has to sign in or answer the consent screen first. the validated request waits for them, tied to this
    // browser (rule 10); the frontend gets only its id, never a url, so it can't become an open redirect
    const binding = bindBrowser(req, res)
    const pending = insertedRow(await db.insert(oauthRequestsTable).values({
      clientId: client.id,
      browserBindingHash: binding.hash,
      redirectUri,
      scopes: params.scopes,
      state: params.state,
      nonce: params.nonce,
      codeChallenge: params.codeChallenge,
      prompt: params.prompt.length > 0 ? params.prompt.join(' ') : null,
      maxAge: params.maxAge,
      expiresAt: sql`now() + make_interval(secs => ${PENDING_REQUEST_LIFETIME_SECONDS})`,
    }).returning({id: oauthRequestsTable.id}), 'the authorization request')
    binding.setCookie()
    const next = signInNeeded ? `/sign-in?continue=${pending.id}` : `/oauth/consent?request=${pending.id}`
    return res.redirect(`${oidcIssuer()}${next}`)
  }
}

// a failure anywhere in /authorize still answers like /authorize, with a redirect and no-store, never errorHandler's
// json: the browser arrived on a navigation from another site, and an app waiting on prompt=none would never hear back
export function handleAuthorizeFailure(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  res.set('Cache-Control', 'no-store')
  // the rate limit runs before any check, so there's no app to answer yet (and it isn't a fault worth logging)
  if(err instanceof ApiError && err.statusCode === 429) {
    return showErrorPage(res, 'temporarily_unavailable')
  }
  // the request logger writes it on the request's own line, as errorHandler would have
  res.err = err instanceof Error ? err : new Error(String(err))
  const answer = res.locals.authorizeAnswer as ClientAnswer | undefined
  if(answer === undefined) {
    return showErrorPage(res, 'server_error')
  }
  // rfc 6749 §4.1.2.1 defines server_error for this: a 500 can't reach the app through a redirect
  return redirectToClient(res, answer.redirectUri, {error: 'server_error', error_description: 'CKAuth could not finish the request, please try again'}, answer.state)
}
