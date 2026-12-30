import type { Request, Response } from 'express'
import { and, count, desc, eq, ne, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthClientsTable, usersTable } from '../../db/schema.js'
import { ApiError } from '../../utils/api-error.js'
import { ApiResponse } from '../../utils/api-response.js'
import { insertedRow } from '../../utils/inserted-row.js'
import { deliver } from '../mail/deliver.js'
import { inBackground } from '../../utils/background.js'
import { parseOrThrow } from '../../utils/validate.js'
import { recordEvent } from '../auth/utils/audit.js'
import { auditActions, getFrontendUrl, userRolesEnum } from '../auth/utils/constants.js'
import type { Executor } from '../auth/utils/sessions.js'
import { createTempToken, hashToken } from '../auth/utils/tokens.js'
import { originsOf, placeOfApp, sectorOf } from '../oauth/app-addresses.js'
import { dropRemovedAddresses, endEverythingIssued, lockAppForChange, withdrawScopes } from '../oauth/app-changes.js'
import { isOidcEnabled } from '../oidc/enabled.js'
import { appAddressesModel, appIdParamsModel, listAppsQueryModel, registerAppPayloadModel, renewSecretPayloadModel, updateAppPayloadModel } from './models.js'

// the apps that may use sign in with ckauth (docs/specs/04-admin-apps.md). an admin decides which apps exist; only each
// person decides what an app learns about them (docs/OIDC.md, rules 27 to 33). always mounted, like /auth/apps: the off
// switch has to work while the feature itself is off

type AppRow = typeof oauthClientsTable.$inferSelect

// leak scanners can recognise the prefix; check-repo.js looks for it too
const SECRET_PREFIX = 'ckauth_secret_'

function createSecret() {
  const secret = `${SECRET_PREFIX}${createTempToken().token}`
  return {secret, secretHash: hashToken(secret)}
}

// which state of the app a page is showing. every change moves it on, by at least the millisecond javascript can see
const versionOf = (app: Pick<AppRow, 'createdAt' | 'updatedAt'>) => (app.updatedAt ?? app.createdAt).toISOString()
const nextVersion = sql`greatest(clock_timestamp(), coalesce(${oauthClientsTable.updatedAt}, ${oauthClientsTable.createdAt}) + interval '1 millisecond')`

// how many people allow each app, never who (rule 30)
const people = sql<number>`(select count(*) from oauth_consents c where c.client_id = "oauth_clients"."id")`.mapWith(Number)
// the old secret of a renewal, by the database clock, which is what /oauth/token goes by
const previousSecretEndsAt = sql<Date | null>`case when ${oauthClientsTable.previousSecretExpiresAt} > now() then ${oauthClientsTable.previousSecretExpiresAt} end`.mapWith(oauthClientsTable.previousSecretExpiresAt)

// everything a page may know. picked by hand, so no hash can reach an answer (rule 31)
const appFields = {
  id: oauthClientsTable.id,
  name: oauthClientsTable.name,
  type: oauthClientsTable.type,
  status: oauthClientsTable.status,
  redirectUris: oauthClientsTable.redirectUris,
  postLogoutRedirectUris: oauthClientsTable.postLogoutRedirectUris,
  allowedOrigins: oauthClientsTable.allowedOrigins,
  scopes: oauthClientsTable.allowedScopes,
  idTokenAlg: oauthClientsTable.idTokenAlg,
  createdAt: oauthClientsTable.createdAt,
  updatedAt: oauthClientsTable.updatedAt,
  people,
  previousSecretEndsAt,
}

const selectApps = (executor: Executor) => executor.select(appFields).from(oauthClientsTable)

function describeApp({id, ...app}: Awaited<ReturnType<typeof selectApps>>[number]) {
  const {kind, host} = placeOfApp(app.redirectUris)
  return {clientId: id, ...app, kind, host, version: versionOf(app)}
}

async function findApp(executor: Executor, id: string) {
  const [app] = await selectApps(executor).where(eq(oauthClientsTable.id, id))
  if(!app) {
    throw appNotFound()
  }
  return describeApp(app)
}

const appNotFound = () => ApiError.notFound('App not found')

// the app, locked against every sign-in and every other admin until the transaction ends. version: what the admin was
// looking at; a change made since is refused rather than undone (A20)
async function lockApp(tx: Executor, id: string, version?: string) {
  const app = await lockAppForChange(tx, id)
  if(!app) {
    throw appNotFound()
  }
  if(version !== undefined && version !== versionOf(app)) {
    throw new ApiError(409, 'This app was changed since you opened it. Reload it and make your change again', 'APP_CHANGED')
  }
  return app
}

const adminOf = (req: Request) => req.user as unknown as {id: string, email: string}

const without = <T>(list: T[], other: T[]) => list.filter((item) => !other.includes(item))

// the event keeps the addresses themselves (A21): a malicious extra one is what an investigation would look for, and they're
// the app's data, not a person's. they hold no spaces, so a space separates them. empty lists are left out
function listed(lists: Record<string, string[]>) {
  return Object.fromEntries(Object.entries(lists).filter(([, items]) => items.length > 0).map(([key, items]) => [key, items.join(' ')]))
}

// every admin hears about a change that gives an app more (A22), so one stolen admin account can't do it quietly. after the
// commit, and never in the way of the answer
function tellAdmins(req: Request, app: {id: string, name: string}, change: string, added: string[] = []) {
  const log = req.log.child({clientId: app.id})
  inBackground(log, {task: 'tell-admins'}, async () => {
    try {
      const admins = await db.select({id: usersTable.id, email: usersTable.email, firstName: usersTable.firstName}).from(usersTable)
        .where(and(eq(usersTable.role, userRolesEnum.ADMIN), eq(usersTable.emailVerified, true)))
      for(const admin of admins) {
        deliver(log, {kind: 'app-changed', to: admin.email, userId: admin.id, details: {firstName: admin.firstName, appName: app.name, change, added, changedBy: adminOf(req).email}})
      }
    } catch (error) {
      // no address, so nothing to save and try again: this line is the only trace of the notice
      log.error({err: error, mail: 'app-changed'}, 'mail failed')
      log.error({mail: 'app-changed'}, 'security notice not delivered')
    }
  })
}

export class AdminAppsController {

  public async handleList(req: Request, res: Response) {
    const {page, limit} = await parseOrThrow(listAppsQueryModel, req.query)
    const [apps, [total]] = await Promise.all([
      selectApps(db).orderBy(desc(oauthClientsTable.createdAt), desc(oauthClientsTable.id)).limit(limit).offset((page - 1) * limit),
      db.select({count: count()}).from(oauthClientsTable),
    ])
    return ApiResponse.ok(res, 'Apps fetched successfully', {
      // whether this ckauth offers sign in with ckauth now. apps can be registered before it does
      available: isOidcEnabled(),
      apps: apps.map(describeApp),
      pagination: {page, limit, total: total?.count ?? 0},
    })
  }

  public async handleShow(req: Request, res: Response) {
    const {id} = await parseOrThrow(appIdParamsModel, req.params)
    return ApiResponse.ok(res, 'App fetched successfully', await findApp(db, id))
  }

  public async handleRegister(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store')
    // everything is checked before a secret is made or a row written
    const {clientId, sharesHost, ...input} = await parseOrThrow(registerAppPayloadModel, req.body)
    await parseOrThrow(appAddressesModel(new URL(getFrontendUrl()).hostname), {type: input.type, redirectUris: input.redirectUris, postLogoutRedirectUris: input.postLogoutRedirectUris})
    const sector = sectorOf(clientId, input.redirectUris)

    const admin = adminOf(req)
    const created = input.type === 'confidential' ? createSecret() : null
    const app = await db.transaction(async (tx) => {
      // said before saving, since it can't be undone (A12): people get one id per host, so the two apps could match them. one
      // registration per host at a time, or two at once would each find nobody there
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${sector}, 0))`)
      if(!sharesHost) {
        const [neighbour] = await tx.select({name: oauthClientsTable.name}).from(oauthClientsTable)
          .where(and(eq(oauthClientsTable.sector, sector), ne(oauthClientsTable.id, clientId))).limit(1)
        if(neighbour) {
          throw new ApiError(409, `"${neighbour.name}" already uses ${sector}. Both apps would know each person by the same ID, so they could match their users`, 'HOST_IN_USE')
        }
      }
      const [inserted] = await tx.insert(oauthClientsTable).values({
        id: clientId,
        name: input.name,
        type: input.type,
        secretHash: created?.secretHash ?? null,
        redirectUris: input.redirectUris,
        postLogoutRedirectUris: input.postLogoutRedirectUris,
        allowedScopes: input.scopes,
        idTokenAlg: input.idTokenAlg,
        allowedOrigins: originsOf(input.type, input.redirectUris),
        sector,
        registeredBy: admin.id,
        // null until something changes, like a consent's: left out, the column's $onUpdate would fill it here too
        updatedAt: null,
      }).onConflictDoNothing({target: oauthClientsTable.id}).returning({id: oauthClientsTable.id})
      // the same press, sent twice: the first one registered it, and only its answer has the secret
      if(!inserted) {
        throw new ApiError(409, 'This app is already registered. If you didn\'t see its secret, renew it', 'ALREADY_REGISTERED')
      }
      await recordEvent(tx, req, {action: auditActions.APP_REGISTERED, actorId: admin.id, details: {
        clientId, name: input.name, type: input.type, scopes: input.scopes.join(' '), idTokenAlg: input.idTokenAlg,
        ...listed({redirectUrisAdded: input.redirectUris, postLogoutRedirectUrisAdded: input.postLogoutRedirectUris}),
      }})
      return findApp(tx, clientId)
    })

    tellAdmins(req, {id: clientId, name: app.name}, 'was registered', input.redirectUris)
    return ApiResponse.created(res, 'App registered', {app, ...(created && {clientSecret: created.secret})})
  }

  public async handleUpdate(req: Request, res: Response) {
    const {id} = await parseOrThrow(appIdParamsModel, req.params)
    const {version, ...input} = await parseOrThrow(updateAppPayloadModel, req.body)

    const {app, gained} = await db.transaction(async (tx) => {
      const before = await lockApp(tx, id, version)
      const after = {
        name: input.name ?? before.name,
        redirectUris: input.redirectUris ?? before.redirectUris,
        postLogoutRedirectUris: input.postLogoutRedirectUris ?? before.postLogoutRedirectUris,
        scopes: input.scopes ?? before.allowedScopes,
        idTokenAlg: input.idTokenAlg ?? before.idTokenAlg,
      }
      if(input.redirectUris || input.postLogoutRedirectUris) {
        // an app keeps its host for good (A9): it decides everyone's sub
        const host = placeOfApp(before.redirectUris).kind === 'web' ? before.sector : null
        await parseOrThrow(appAddressesModel(new URL(getFrontendUrl()).hostname, host), {type: before.type, redirectUris: after.redirectUris, postLogoutRedirectUris: after.postLogoutRedirectUris})
      }

      const lists = {
        redirectUrisAdded: without(after.redirectUris, before.redirectUris),
        redirectUrisRemoved: without(before.redirectUris, after.redirectUris),
        postLogoutRedirectUrisAdded: without(after.postLogoutRedirectUris, before.postLogoutRedirectUris),
        postLogoutRedirectUrisRemoved: without(before.postLogoutRedirectUris, after.postLogoutRedirectUris),
        scopesAdded: without(after.scopes, before.allowedScopes),
        scopesRemoved: without(before.allowedScopes, after.scopes),
      }
      // a new algorithm gives the app nothing more, so nobody is mailed and nothing it holds is ended: the next id token is
      // signed the new way (docs/specs/09-rs256.md, A4)
      const changes = {
        ...listed(lists),
        ...(after.name !== before.name && {previousName: before.name}),
        ...(after.idTokenAlg !== before.idTokenAlg && {idTokenAlg: after.idTokenAlg, previousIdTokenAlg: before.idTokenAlg}),
      }
      // the same lists in another order, or nothing at all: nothing to save, and nothing to record
      if(Object.keys(changes).length === 0) {
        return {app: await findApp(tx, id), gained: []}
      }

      await tx.update(oauthClientsTable).set({
        name: after.name,
        redirectUris: after.redirectUris,
        postLogoutRedirectUris: after.postLogoutRedirectUris,
        allowedScopes: after.scopes,
        idTokenAlg: after.idTokenAlg,
        allowedOrigins: originsOf(before.type, after.redirectUris),
        updatedAt: nextVersion,
      }).where(eq(oauthClientsTable.id, id))
      if(lists.redirectUrisRemoved.length > 0) {
        await dropRemovedAddresses(tx, id, after.redirectUris)
      }
      if(lists.scopesRemoved.length > 0) {
        await withdrawScopes(tx, id, lists.scopesRemoved)
      }
      await recordEvent(tx, req, {action: auditActions.APP_UPDATED, actorId: adminOf(req).id, details: {clientId: id, name: after.name, ...changes}})
      return {app: await findApp(tx, id), gained: [...lists.redirectUrisAdded, ...lists.postLogoutRedirectUrisAdded, ...lists.scopesAdded]}
    })

    if(gained.length > 0) {
      tellAdmins(req, {id, name: app.name}, 'was given a new address or permission', gained)
    }
    return ApiResponse.ok(res, 'App updated', app)
  }

  // allowed while the app is off: after a leak, renew first, then switch it on (A15). needs the version, or a second press
  // would push out the secret the app is still using
  public async handleRenewSecret(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store')
    const {id} = await parseOrThrow(appIdParamsModel, req.params)
    const {version, overlapHours} = await parseOrThrow(renewSecretPayloadModel, req.body)

    const {secret, secretHash} = createSecret()
    const app = await db.transaction(async (tx) => {
      const before = await lockApp(tx, id, version)
      if(before.type === 'public') {
        throw ApiError.badRequest('A public app has no secret')
      }
      // at most two at once: the oldest makes room (rule 8)
      insertedRow(await tx.update(oauthClientsTable).set({
        secretHash,
        previousSecretHash: overlapHours === 0 ? null : before.secretHash,
        previousSecretExpiresAt: overlapHours === 0 ? null : sql`now() + make_interval(hours => ${overlapHours})`,
        updatedAt: nextVersion,
      }).where(eq(oauthClientsTable.id, id)).returning({id: oauthClientsTable.id}), 'the new secret')
      await recordEvent(tx, req, {action: auditActions.APP_SECRET_ROTATED, actorId: adminOf(req).id, details: {clientId: id, name: before.name, overlapHours}})
      return findApp(tx, id)
    })

    tellAdmins(req, {id, name: app.name}, 'got a new secret')
    return ApiResponse.ok(res, 'Secret renewed', {app, clientSecret: secret})
  }

  // the off switch: no version, since it must work whatever else changed. off already is a success with nothing to do
  public async handleDisable(req: Request, res: Response) {
    const {id} = await parseOrThrow(appIdParamsModel, req.params)
    const app = await db.transaction(async (tx) => {
      const before = await lockApp(tx, id)
      if(before.status === 'active') {
        await tx.update(oauthClientsTable).set({status: 'disabled', updatedAt: nextVersion}).where(eq(oauthClientsTable.id, id))
        await endEverythingIssued(tx, id)
        await recordEvent(tx, req, {action: auditActions.APP_DISABLED, actorId: adminOf(req).id, details: {clientId: id, name: before.name}})
      }
      return findApp(tx, id)
    })
    return ApiResponse.ok(res, 'App switched off', app)
  }

  public async handleEnable(req: Request, res: Response) {
    const {id} = await parseOrThrow(appIdParamsModel, req.params)
    const {app, changed} = await db.transaction(async (tx) => {
      const before = await lockApp(tx, id)
      const changed = before.status === 'disabled'
      if(changed) {
        await tx.update(oauthClientsTable).set({status: 'active', updatedAt: nextVersion}).where(eq(oauthClientsTable.id, id))
        await recordEvent(tx, req, {action: auditActions.APP_ENABLED, actorId: adminOf(req).id, details: {clientId: id, name: before.name}})
      }
      return {app: await findApp(tx, id), changed}
    })
    if(changed) {
      tellAdmins(req, {id, name: app.name}, 'was switched on')
    }
    return ApiResponse.ok(res, 'App switched on', app)
  }
}
