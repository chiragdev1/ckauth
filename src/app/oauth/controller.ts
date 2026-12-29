import type { NextFunction, Request, Response } from 'express'
import { and, eq, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthClientsTable, oauthRequestsTable } from '../../db/schema.js'
import { ApiError } from '../../utils/api-error.js'
import { insertedRow } from '../../utils/inserted-row.js'
import { oidcIssuer } from '../oidc/controller.js'
import { getSigningKeys } from '../oidc/keys.js'
import { parseAuthorizeParams, singleParam } from './authorize-params.js'
import { bindBrowser, findBrowserSession, holdSession, PENDING_REQUEST_LIFETIME_SECONDS, type BrowserSession } from './browser.js'
import { AppChangedError, clientRedirectUrl, holdApp, issueCode, needsConsent, needsFreshSignIn, uuidFormat, type GrantRequest } from './grant.js'
import { readIdTokenHint } from './id-token-hint.js'
import { isRegisteredRedirectUri } from './redirect-uri.js'
import { existingSubject } from './subjects.js'

// the longest redirect uri oauth_requests and oauth_codes store (their redirect_uri checks in schema.ts). the test that
// saves a 2048-character one fails if the two ever differ
const MAX_URI_LENGTH = 2048

// the errors shown on ckauth's own page, because until the client and redirect uri checks pass there is no address it's
// safe to send the browser back to (rule 5): those two checks failing, a posted form that can't be read, the rate limit
// (which runs before either), and a fault before they finished. the page explains a fixed code and never shows text from the request
export type ErrorPageCode = 'invalid_client' | 'invalid_redirect_uri' | 'invalid_request' | 'invalid_logout' | 'temporarily_unavailable' | 'server_error'

// where a later fault is answered, saved in res.locals once both checks have passed
type ClientAnswer = {redirectUri: string, state: string | undefined}

export function showErrorPage(res: Response, error: ErrorPageCode) {
  return res.redirect(`${oidcIssuer()}/authorize/error?error=${error}`)
}

function redirectToClient(res: Response, redirectUri: string, answer: Record<string, string>, state: string | undefined) {
  return res.redirect(clientRedirectUrl(redirectUri, answer, state))
}

// prompt=none with an id_token_hint: the app asks to go on silently as one person, the one the hint was issued about. true
// only if this browser's session is theirs, by the sub this app knows them by; it never makes one (docs/specs/02, R13)
async function isHintedPerson(hint: string, session: BrowserSession, client: {id: string, sector: string}) {
  const hinted = await readIdTokenHint(hint)
  return hinted !== null && hinted.clientId === client.id && hinted.subject === await existingSubject(db, session.userId, client.sector)
}

export class OauthController {

  // the front door of sign in with ckauth (docs/OIDC.md, steps 2–5). the checks run in a fixed order: the client, then
  // the redirect uri (both shown on ckauth's own page when they fail), then everything else (sent back to the app)
  public async handleAuthorize(req: Request, res: Response) {
    // every answer carries a code or a request id in its Location
    res.set('Cache-Control', 'no-store')

    const clientId = singleParam(req.query, 'client_id')
    const [client] = clientId !== undefined && uuidFormat.test(clientId)
      ? await db.select({id: oauthClientsTable.id, redirectUris: oauthClientsTable.redirectUris, allowedScopes: oauthClientsTable.allowedScopes, sector: oauthClientsTable.sector})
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

    // without a usable key no code could be redeemed, so say so before asking anyone to sign in (issueCode checks again)
    await getSigningKeys()

    const session = await findBrowserSession(req)
    const request: GrantRequest = {clientId: client.id, redirectUri, ...params}
    const silent = params.prompt.includes('none')
    // without prompt=none the hint is ignored: the person may choose another account, and the app compares the sub
    const hint = silent ? singleParam(req.query, 'id_token_hint') || undefined : undefined
    // someone else signed in here is the same answer as nobody: the app doesn't learn which
    const signInNeeded = !session || needsFreshSignIn(session, request) || (hint !== undefined && !await isHintedPerson(hint, session, client))
    const consentNeeded = session !== null && !signInNeeded && await needsConsent(session.userId, request)

    // prompt=none: the app asks to know without showing anything, so the answer is a code or an error, never a page
    if(silent && (signInNeeded || consentNeeded)) {
      const answer = signInNeeded
        ? {error: 'login_required', error_description: 'The user must sign in to CKAuth'}
        : {error: 'consent_required', error_description: 'The user has not allowed this app yet'}
      return redirectToClient(res, redirectUri, answer, params.state)
    }

    // signed in and already allowed: single sign-on, straight back to the app with a code
    if(session && !signInNeeded && !consentNeeded) {
      return res.redirect(await db.transaction(async (tx) => {
        await holdSession(tx, session)
        return issueCode(tx, session, await holdApp(tx, request))
      }))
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
    const next = signInNeeded ? `/sign-in?continue=${pending.id}` : `/authorize/consent?request=${pending.id}`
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
  // an admin changed the app a moment ago, perhaps because this very address is hostile: nothing goes back to it (rule 5)
  if(err instanceof AppChangedError) {
    return showErrorPage(res, 'invalid_client')
  }
  // the request logger writes it on the request's own line, as errorHandler would have
  res.err = err instanceof Error ? err : new Error(String(err))
  const answer = res.locals.authorizeAnswer as ClientAnswer | undefined
  if(answer === undefined) {
    return showErrorPage(res, 'server_error')
  }
  // rfc 6749 §4.1.2.1 defines both codes for this: a 503 or a 500 can't reach the app through a redirect
  if(err instanceof ApiError && err.statusCode === 503) {
    return redirectToClient(res, answer.redirectUri, {error: 'temporarily_unavailable', error_description: 'Sign in with CKAuth is not available right now'}, answer.state)
  }
  return redirectToClient(res, answer.redirectUri, {error: 'server_error', error_description: 'CKAuth could not finish the request, please try again'}, answer.state)
}
