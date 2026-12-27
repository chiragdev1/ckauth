import express from 'express'
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { and, arrayContains, eq } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthClientsTable, usersTable } from '../../db/schema.js'
import { ApiResponse } from '../../utils/api-response.js'
import { parseOrThrow } from '../../utils/validate.js'
import { endBrowserSession } from '../auth/utils/sessions.js'
import { oidcIssuer } from '../oidc/controller.js'
import { printableValue, singleParam } from './authorize-params.js'
import { findBrowserSession, hasSessionCookie } from './browser.js'
import { handleAuthorizeFailure, showErrorPage } from './controller.js'
import { uuidFormat, withQuery } from './grant.js'
import { appOfIdTokenHint } from './id-token-hint.js'
import { logoutConfirmPayloadModel } from './models.js'

// openid connect rp-initiated logout 1.0 (docs/specs/01-logout.md): an app that signed someone out sends them here to sign
// out of ckauth too. nothing about the request is stored: no value in it is secret, and each step checks them all again

const MAX_ADDRESS_LENGTH = 8 * 1024
const logoutParams = ['id_token_hint', 'client_id', 'post_logout_redirect_uri', 'state'] as const

// kept as text, not parsed into an object, so a parameter sent twice arrives at the GET twice and is refused there
export const logoutBody: RequestHandler = express.text({type: 'application/x-www-form-urlencoded', limit: '8kb'})

type ReturnTarget = {clientId: string, name: string, host: string, uri: string}

// the app and the address to go back to, only when both hold: an active app, and an address it registered for this,
// character for character. the loopback port exception of /authorize doesn't apply (the standard allows none)
async function findReturnTarget(clientId: string | undefined, uri: string | undefined): Promise<ReturnTarget | null> {
  // postgres text can't hold a nul, and would answer with an error
  if(clientId === undefined || !uuidFormat.test(clientId) || uri === undefined || uri.includes('\0')) {
    return null
  }
  const [app] = await db.select({name: oauthClientsTable.name, host: oauthClientsTable.sector})
    .from(oauthClientsTable)
    .where(and(eq(oauthClientsTable.id, clientId), eq(oauthClientsTable.status, 'active'), arrayContains(oauthClientsTable.postLogoutRedirectUris, [uri])))
    .limit(1)
  return app ? {clientId, ...app, uri} : null
}

// the app's own value, handed back only if it's one /authorize would have accepted
function validState(state: string | undefined) {
  return state !== undefined && printableValue.test(state) ? state : undefined
}

function returnUrl(target: ReturnTarget, state: string | undefined) {
  return state === undefined ? target.uri : withQuery(target.uri, new URLSearchParams({state}))
}

// who is asking. a hint names the app and proves it; a client_id only names it. no app at all when a parameter comes twice
// (which copy wins is what parameter pollution plays with) or when the hint and the client_id name different apps
async function askingApp(query: Request['query']): Promise<{clientId: string | undefined, proved: boolean}> {
  if(logoutParams.some((name) => query[name] !== undefined && typeof query[name] !== 'string')) {
    return {clientId: undefined, proved: false}
  }
  const named = singleParam(query, 'client_id') || undefined
  const hint = singleParam(query, 'id_token_hint')
  const hinted = hint ? await appOfIdTokenHint(hint) : null
  if(hinted === null) {
    return {clientId: named, proved: false}
  }
  return named === undefined || named === hinted ? {clientId: hinted, proved: true} : {clientId: undefined, proved: false}
}

export class OauthLogoutController {

  // a cross-site post doesn't carry the lax session cookie, but the get after a 303 does (checked in three browser
  // engines), and then one handler does all the checking. a relative address keeps the path, whatever proxy prefix it had
  public handleLogoutPost(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store')
    const address = typeof req.body === 'string' ? `?${new URLSearchParams(req.body)}` : null
    // node refuses a request with over 16 kb of headers, so a long body can't simply become an address
    if(address === null || address.length > MAX_ADDRESS_LENGTH) {
      return showErrorPage(res, 'invalid_logout')
    }
    return res.redirect(303, address)
  }

  // any site can send a browser here, so it changes nothing: it leads to the page that asks. the hint holds a name and an
  // email, so it stops here; the page gets only the app and the return address, once checked, and the state
  public async handleLogout(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store')
    const {clientId, proved} = await askingApp(req.query)
    const target = await findReturnTarget(clientId, singleParam(req.query, 'post_logout_redirect_uri'))
    if(!target) {
      return res.redirect(`${oidcIssuer()}/authorize/logout`)
    }
    const state = validState(singleParam(req.query, 'state'))

    // nobody to sign out and an app that proved itself: straight back. one that only named itself needs a press on the
    // page, since the standard forbids returning on an unconfirmed word. "nobody" means no cookie at all: one that matches
    // no session may have been renewed by another tab this instant, and the page waits for that before it looks
    if(proved && !hasSessionCookie(req)) {
      return res.redirect(returnUrl(target, state))
    }
    const query = new URLSearchParams({client_id: target.clientId, post_logout_redirect_uri: target.uri})
    if(state !== undefined) {
      query.set('state', state)
    }
    return res.redirect(`${oidcIssuer()}/authorize/logout?${query}`)
  }

  // what the page shows: the app (only with an address it registered, so this can't be used to look up app names) and the
  // account signed in to this browser
  public async handleShow(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store')
    const target = await findReturnTarget(singleParam(req.query, 'client_id'), singleParam(req.query, 'post_logout_redirect_uri'))
    const session = await findBrowserSession(req)
    const [user] = session ? await db.select({email: usersTable.email}).from(usersTable).where(eq(usersTable.id, session.userId)) : []
    return ApiResponse.ok(res, 'Sign-out request checked', {
      app: target && {name: target.name, host: target.host},
      signedInAs: user?.email ?? null,
    })
  }

  // the person's answer. the app and the address are checked again: the page's own url is anyone's to write. only this
  // browser's session ends; other devices, consents and the apps' refresh tokens stay (an app revokes its own)
  public async handleConfirm(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store')
    const {clientId, postLogoutRedirectUri, state, signOut} = await parseOrThrow(logoutConfirmPayloadModel, req.body)
    const target = await findReturnTarget(clientId, postLogoutRedirectUri)
    if(signOut) {
      await endBrowserSession(req, res)
    }
    return ApiResponse.ok(res, signOut ? 'Signed out of CKAuth' : 'Still signed in to CKAuth', {redirectTo: target && returnUrl(target, validState(state))})
  }
}

// the browser arrived on a navigation, so a failure is a page here too. a body the parser refused (too large, an unknown
// charset) is the sender's mistake; the rest answers as /authorize does
export function handleLogoutFailure(err: unknown, req: Request, res: Response, next: NextFunction) {
  if(err instanceof Error && 'expose' in err && err.expose === true) {
    res.set('Cache-Control', 'no-store')
    return showErrorPage(res, 'invalid_logout')
  }
  return handleAuthorizeFailure(err, req, res, next)
}
