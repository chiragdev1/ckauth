import type { CookieOptions } from 'express'

export const cookieOptions: CookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax'
}

// one cost for every hash (including admin-created accounts), so the dummy compare in sign-in takes exactly as long as a real one
export const PASSWORD_HASH_ROUNDS = 10

// email links point at frontend pages, which post the token to the api
export function getFrontendUrl() {
  return process.env.FRONTEND_URL || 'http://localhost:3000'
}

// every role a user can have; the database enum in schema.ts is built from these values, so they stay in sync
export const userRolesEnum = {
  USER: 'user',
  ADMIN: 'admin',
} as const

export type UserRole = typeof userRolesEnum[keyof typeof userRolesEnum]

export const availableUserRoles = Object.values(userRolesEnum) as [UserRole, ...UserRole[]]

// how long a confirmed password unlocks admin writes ("sudo mode"); after that the admin confirms it again
export const ADMIN_REAUTH_WINDOW_MS = 15 * 60 * 1000

// how long codes are refused after five wrong ones in a row (MAX_TOTP_ATTEMPTS in db/schema.ts)
export const MFA_LOCK_MS = 15 * 60 * 1000

// invite links last longer than reset links (15 minutes), because the person didn't ask for the mail and may open it days later
export const INVITE_LINK_LIFETIME_MS = 72 * 60 * 60 * 1000

// the link to a new address: longer than the 15-minute links, since that inbox may be one the person checks less often
export const EMAIL_CHANGE_LINK_MS = 60 * 60 * 1000

// every kind of audit event (the admin panel's activity log); the zod filter in admin/models.ts is built from these values.
// a varchar, not a postgres enum, so adding an action needs no migration
export const auditActions = {
  SIGN_IN: 'sign_in',
  SIGN_IN_FAILED: 'sign_in_failed',
  EMAIL_VERIFIED: 'email_verified',
  PASSWORD_CHANGED: 'password_changed',
  PASSWORD_RESET: 'password_reset',
  EMAIL_CHANGE_REQUESTED: 'email_change_requested',
  EMAIL_CHANGED: 'email_changed',
  PROFILE_UPDATED: 'profile_updated',
  AVATAR_CHANGED: 'avatar_changed',
  SESSIONS_REVOKED: 'sessions_revoked',
  // a refresh token that had been replaced came back, so its session was ended: it may have been copied
  SESSION_REUSE_DETECTED: 'session_reuse_detected',
  ACCOUNT_DELETED: 'account_deleted',
  ADMIN_REAUTH: 'admin_reauth',
  ADMIN_REAUTH_FAILED: 'admin_reauth_failed',
  // an admin's second factor (docs/specs/06-admin-mfa.md): set up or replaced on the server, a wrong code typed after the
  // right password, and the fifth in a row, which stops codes for a while
  MFA_ENROLLED: 'mfa_enrolled',
  MFA_FAILED: 'mfa_failed',
  MFA_LOCKED: 'mfa_locked',
  USER_INVITED: 'user_invited',
  USER_DELETED: 'user_deleted',
  ROLE_CHANGED: 'role_changed',
  // sign in with ckauth: a person allowed an app to see more than it could before (a first consent, or a wider one)
  CONSENT_GRANTED: 'consent_granted',
  // an app lost its permission: one event per app, with the reason: the person disconnected it, or their
  // password was changed or reset (rule 18)
  CONSENT_REVOKED: 'consent_revoked',
  // a used authorization code or refresh token came back to /oauth/token (or another app sent a refresh token): someone
  // copied it, and its refresh tokens were revoked
  TOKEN_REUSE_DETECTED: 'token_reuse_detected',
  // an admin and an app that uses sign in with ckauth (docs/specs/04-admin-apps.md). details name the app and what changed
  APP_REGISTERED: 'app_registered',
  APP_UPDATED: 'app_updated',
  APP_SECRET_ROTATED: 'app_secret_rotated',
  APP_DISABLED: 'app_disabled',
  APP_ENABLED: 'app_enabled',
} as const

export type AuditAction = typeof auditActions[keyof typeof auditActions]

export const availableAuditActions = Object.values(auditActions) as [AuditAction, ...AuditAction[]]
