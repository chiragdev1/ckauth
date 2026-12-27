import type { Request, Response } from 'express'
import { and, eq, gt, inArray, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthClientsTable, oauthConsentsTable, oauthRequestsTable } from '../../db/schema.js'
import { ApiError } from '../../utils/api-error.js'
import { ApiResponse } from '../../utils/api-response.js'
import { parseOrThrow } from '../../utils/validate.js'
import { recordEvent } from '../auth/utils/audit.js'
import { auditActions } from '../auth/utils/constants.js'
import type { Executor } from '../auth/utils/sessions.js'
import { oidcIssuer } from '../oidc/controller.js'
import { placeOf } from './app-addresses.js'
import type { PromptValue } from './authorize-params.js'
import { browserBindingHash, holdSession, sessionOf } from './browser.js'
import { clientRedirectUrl, holdApp, issueCode, needsConsent, needsFreshSignIn, REQUEST_GONE, uuidFormat, type GrantRequest } from './grant.js'
import { consentPayloadModel } from './models.js'

// the pending /authorize request (oauth_requests) after sign-in: the consent screen reads it, and it ends in a code or
// in access_denied. every answer that leaves ckauth is {redirectTo}, and the page navigates there itself (rule 11)

type PendingRow = typeof oauthRequestsTable.$inferSelect

function grantRequestOf(row: PendingRow): GrantRequest {
  return {
    clientId: row.clientId,
    redirectUri: row.redirectUri,
    scopes: row.scopes,
    state: row.state ?? undefined,
    nonce: row.nonce ?? undefined,
    codeChallenge: row.codeChallenge,
    // the column's check allows only these values, space-separated
    prompt: row.prompt === null ? [] : row.prompt.split(' ') as PromptValue[],
    maxAge: row.maxAge ?? undefined,
  }
}

// the conditions that make a pending request this browser's to answer: its id, this browser's binding (rule 10), not
// expired (the database clock, as everywhere in oauth_*), and an app that is still active
function ownedBy(id: string, bindingHash: string, executor: Executor) {
  return and(
    eq(oauthRequestsTable.id, id),
    eq(oauthRequestsTable.browserBindingHash, bindingHash),
    gt(oauthRequestsTable.expiresAt, sql`now()`),
    inArray(oauthRequestsTable.clientId, executor.select({id: oauthClientsTable.id}).from(oauthClientsTable).where(eq(oauthClientsTable.status, 'active'))),
  )
}

// the id and binding of the request this call is about, or a 404 before any query: a malformed id would be an error
// from postgres, and a browser without the binding cookie owns no pending request at all
function pendingKey(req: Request) {
  const id = String(req.params.id)
  const bindingHash = browserBindingHash(req)
  if(!uuidFormat.test(id) || bindingHash === null) {
    throw ApiError.notFound(REQUEST_GONE)
  }
  return {id, bindingHash}
}

async function findPending(key: {id: string, bindingHash: string}) {
  const [found] = await db.select({request: oauthRequestsTable, appName: oauthClientsTable.name})
    .from(oauthRequestsTable)
    .innerJoin(oauthClientsTable, eq(oauthClientsTable.id, oauthRequestsTable.clientId))
    .where(ownedBy(key.id, key.bindingHash, db))
    .limit(1)
  if(!found) {
    throw ApiError.notFound(REQUEST_GONE)
  }
  return found
}

// works once: the row is deleted as it's used, so two answers racing for it can't both win
async function takePending(tx: Executor, key: {id: string, bindingHash: string}) {
  const [taken] = await tx.delete(oauthRequestsTable).where(ownedBy(key.id, key.bindingHash, tx)).returning({id: oauthRequestsTable.id})
  if(!taken) {
    throw ApiError.notFound(REQUEST_GONE)
  }
}

// authenticateToken has checked the device; this adds when its password was last typed (auth_time)
function currentSession(req: Request) {
  return sessionOf((req.user as any)?.id, req.sessionId as string)
}

function signInAgainUrl(id: string) {
  return `${oidcIssuer()}/sign-in?continue=${id}`
}

function consentUrl(id: string) {
  return `${oidcIssuer()}/authorize/consent?request=${id}`
}

export class OauthRequestsController {

  // what the consent screen shows: the app's name, where the code will go (rule 12: a host, a scheme, or this device) and the
  // scopes it asks for, in the fixed order /authorize stored them in. the person's own values come from /auth/me
  public async handleShow(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store')
    const key = pendingKey(req)
    const {request, appName} = await findPending(key)
    return ApiResponse.ok(res, 'Sign-in request found', {app: {name: appName, ...placeOf(request.redirectUri)}, scopes: request.scopes})
  }

  // right after sign-in (/sign-in?continue=<id>): the server, not the page, decides what comes next. a sign-in made after
  // the request started is the fresh one prompt=login and max_age asked for (needsFreshSignIn's startedAt)
  public async handleContinue(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store')
    const key = pendingKey(req)
    const session = await currentSession(req)
    const {request: row} = await findPending(key)
    const request = grantRequestOf(row)

    if(needsFreshSignIn(session, request, row.createdAt)) {
      return ApiResponse.ok(res, 'Sign in again to continue', {redirectTo: signInAgainUrl(key.id)})
    }
    if(await needsConsent(session.userId, request)) {
      return ApiResponse.ok(res, 'Consent needed', {redirectTo: consentUrl(key.id)})
    }
    // already allowed: the same single sign-on /authorize gives a signed-in browser
    const redirectTo = await db.transaction(async (tx) => {
      await holdSession(tx, session)
      const held = await holdApp(tx, request)
      await takePending(tx, key)
      return issueCode(tx, session, held)
    })
    return ApiResponse.ok(res, 'Returning to the app', {redirectTo})
  }

  // the consent screen's answer. allow saves the consent and makes a code; cancel tells the app access_denied. both use
  // the request up, so a second press (or a replay) finds nothing
  public async handleConsent(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store')
    const {allow, account} = await parseOrThrow(consentPayloadModel, req.body)
    const key = pendingKey(req)
    const session = await currentSession(req)
    const {request: row} = await findPending(key)

    // the screen can sit open after the session changed (signed in again elsewhere, sudo mode). agreeing needs the fresh
    // sign-in the app asked for; cancelling never does
    if(allow && needsFreshSignIn(session, grantRequestOf(row), row.createdAt)) {
      return ApiResponse.ok(res, 'Sign in again to continue', {redirectTo: signInAgainUrl(key.id)})
    }

    // another account signed in, in another tab, since the screen was shown: this yes was to sharing someone else's name and
    // email. show the screen again, with the person who is here now
    if(allow && account !== undefined && account !== session.userId) {
      return ApiResponse.ok(res, 'Consent needed', {redirectTo: consentUrl(key.id)})
    }

    const redirectTo = await db.transaction(async (tx) => {
      await holdSession(tx, session)
      // for a cancel too: it goes back to the app's address, which must still be one
      const request = await holdApp(tx, grantRequestOf(row))
      await takePending(tx, key)
      if(!allow) {
        // rfc 6749 §4.1.2.1: the person said no. "cancel" on the screen, access_denied to the app
        return clientRedirectUrl(request.redirectUri, {error: 'access_denied', error_description: 'The user cancelled the request'}, request.state)
      }

      // one statement, so two consents racing for the same app can't lose a scope: a new row, or the old scopes plus the
      // new ones (sorted in the enum's order, the one oidcScopes lists). when they already cover the request, the update
      // doesn't run and nothing comes back, so nothing is recorded (rule 24: only real changes)
      const [widened] = await tx.insert(oauthConsentsTable)
        // null until it's widened: left out, the column's $onUpdate would fill it on the insert too, and the dashboard would
        // call a new consent a changed one
        .values({userId: session.userId, clientId: request.clientId, scopes: request.scopes, updatedAt: null})
        .onConflictDoUpdate({
          target: [oauthConsentsTable.userId, oauthConsentsTable.clientId],
          set: {
            scopes: sql`array(select distinct scope from unnest(${sql.raw('"oauth_consents"."scopes"')} || excluded.scopes) as scope order by scope)`,
            updatedAt: sql`now()`,
          },
          setWhere: sql`not (${sql.raw('"oauth_consents"."scopes"')} @> excluded.scopes)`,
        })
        .returning({scopes: oauthConsentsTable.scopes})
      if(widened) {
        await recordEvent(tx, req, {
          action: auditActions.CONSENT_GRANTED,
          actorId: session.userId,
          targetId: session.userId,
          details: {clientId: request.clientId, scopes: widened.scopes.join(' ')},
        })
      }
      return issueCode(tx, session, request)
    })
    return ApiResponse.ok(res, allow ? 'Returning to the app' : 'Request cancelled', {redirectTo})
  }
}
