import {z} from 'zod'
import { emailModel, existingPasswordModel, firstNameModel, lastNameModel, totpCodeModel } from '../auth/models.js'
import { availableAuditActions } from '../auth/utils/constants.js'
import { addressIssues, MAX_ADDRESSES } from '../oauth/app-addresses.js'
import { uuidFormat } from '../oauth/grant.js'
import { idTokenAlgs, oauthClientTypes, oidcScopes } from '../oidc/constants.js'

// query strings are always text, so coerce the numbers; limit is capped so one request can't read the whole table
const pageQueryModel = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20)
})

export const listUsersQueryModel = pageQueryModel.extend({
  // matched against name and email; trimmed, and empty means no filter
  search: z.string().trim().max(100).optional()
})

// an invite carries no password (the person chooses it from the emailed link) and no role: admins are made only on the server.
// strict, so a client sending password or role gets a 400 instead of having it silently ignored
export const inviteUserPayloadModel = z.object({
  firstName: firstNameModel,
  lastName: lastNameModel,
  email: emailModel,
}).strict()

export const reauthPayloadModel = z.object({
  password: existingPasswordModel,
  code: totpCodeModel
})

export const userIdParamsModel = z.object({
  id: z.uuid('Invalid user id')
})

// both optional: no filter lists every event, newest first
export const listActivityQueryModel = pageQueryModel.extend({
  action: z.enum(availableAuditActions).optional(),
  userId: z.uuid('Invalid user id').optional()
})

// ---- apps that use sign in with ckauth (docs/specs/04-admin-apps.md) ----

// what makes a name look like another or like nothing: control characters, invisible and direction-changing ones, private and
// unassigned code points, and the blank letters unicode doesn't call spaces. the column's check refuses most of them again
const invisible = /[\p{C}\p{Zl}\p{Zp}\u115f\u1160\u2800\u3164\uffa0]/u

const appNameModel = z.string().trim().min(1, 'Enter the app\'s name').max(80, 'Use at most 80 characters')
  .refine((name) => !invisible.test(name), 'Leave out invisible characters')

const addressListModel = z.array(z.string()).max(MAX_ADDRESSES, `Use at most ${MAX_ADDRESSES} addresses`)
const redirectUrisModel = addressListModel.min(1, 'Enter at least one address')

// stored without repeats, in the one order everything lists them in
const scopesModel = z.array(z.enum(oidcScopes)).refine((scopes) => scopes.includes('openid'), 'openid is always needed')
  .transform((scopes) => oidcScopes.filter((scope) => scopes.includes(scope)))

const clientIdModel = z.string().regex(uuidFormat, 'Invalid app id')

// strict, like the invite: a field that isn't here (sector, origins, status, anything meant to skip a rule) is a 400, never
// ignored. the admin's page makes the id, so the same press sent twice can't register two apps
export const registerAppPayloadModel = z.object({
  clientId: clientIdModel,
  name: appNameModel,
  type: z.enum(oauthClientTypes),
  redirectUris: redirectUrisModel,
  postLogoutRedirectUris: addressListModel.default([]),
  scopes: scopesModel,
  // rs256 unless the admin picks es256: it's what a library expects when nobody sets anything (docs/specs/09-rs256.md).
  // the column's own default is es256, so the insert always names this
  idTokenAlg: z.enum(idTokenAlgs).default('RS256'),
  // the answer to HOST_IN_USE
  sharesHost: z.boolean().default(false),
}).strict()

// version is the one the admin's page was showing, so a change made since isn't undone. no type: it can't change
export const updateAppPayloadModel = z.object({
  version: z.iso.datetime(),
  name: appNameModel.optional(),
  redirectUris: redirectUrisModel.optional(),
  postLogoutRedirectUris: addressListModel.optional(),
  scopes: scopesModel.optional(),
  idTokenAlg: z.enum(idTokenAlgs).optional(),
}).strict()

export const renewSecretPayloadModel = z.object({
  version: z.iso.datetime(),
  // how long the old secret goes on working
  overlapHours: z.union([z.literal(0), z.literal(24), z.literal(168)]).default(24),
}).strict()

export const appIdParamsModel = z.object({id: clientIdModel})
export const listAppsQueryModel = pageQueryModel

// the two lists against each other and against what the app already is, through parseOrThrow like every other field
export const appAddressesModel = (ownHost: string, host?: string | null) => z.object({
  type: z.enum(oauthClientTypes),
  redirectUris: z.array(z.string()),
  postLogoutRedirectUris: z.array(z.string()),
}).superRefine((addresses, context) => {
  for(const {path, message} of addressIssues(addresses, ownHost, host)) {
    context.addIssue({code: 'custom', path, message})
  }
})
