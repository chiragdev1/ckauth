# CKAuth context index

A map for Claude Code: where each thing lives and which files change together, so a task starts by opening the right
3–5 files instead of scanning. **CLAUDE.md holds the rules and is always loaded; this file never repeats it.** Read the
section you need (the index below), then open the files it names.

- **Snapshot:** 7 Nov 2026, `feat/oidc-provider` at `028bcb7`. Line numbers are hints that
  drift by a few lines; symbol names are the stable key, so `grep -n <symbol>` when a line is off.
- **Refresh:** §10 has the commands that regenerate every table here.

## Index

1. [Request path](#1-request-path): how a request flows through the code
2. [Endpoint matrix](#2-endpoint-matrix): endpoint → handler → limiter → model → audit → mail → frontend → test
3. [Backend file map](#3-backend-file-map): every src/ file, its key symbols, size
4. [Data model](#4-data-model): tables, columns that matter, migrations
5. [Frontend file map](#5-frontend-file-map): routes, pages and their sections, lib, components
6. [Change recipes](#6-change-recipes): "to do X, touch these files", the cross-file couplings
7. [Tests, checks and CI](#7-tests-checks-and-ci): which test covers what, what each check enforces
8. [Docs map](#8-docs-map): which doc answers what, with line numbers into the long ones
9. [Traps](#9-traps): things that surprise. Work in progress lives in git (branches, `git log`), not here
10. [Maintaining this file](#10-maintaining-this-file)
11. [Subsystem details](#11-subsystem-details): what each area of the code does, and the test setup, in full (moved from CLAUDE.md)

---

## 1. Request path

```
browser ──/api/*──▶ edge Caddy (deploy/ckauth.caddy: strips /api, CSP + headers) ──▶ ckauth-api :8080
  src/index.ts                       crash handler imported first; http server, keepAlive 125s, watchRedis(); runEvery: audit events daily; oauth requests,
                                     oauth grants, expired sessions, expired email changes hourly (all first a minute after start)
  src/app/index.ts                   createExpressApplication(): trust proxy 1 → requestLogger → json(50kb) (no form parser) → cookieParser
    /auth, /admin, /metrics are mounted behind refuseCrossSite (writes from the web app's own origin only)
    /auth    src/app/auth/routes.ts      rateLimits.* → authenticateToken → [uploadAvatar] → AuthController.handleX
    /admin   src/app/admin/routes.ts     router.use(authenticateToken, authorizeRoles('admin'), requireSecondFactor) → limiter → requireRecentReauth → AdminController
    /metrics src/app/metrics/routes.ts   metricsVisitPerIp → MetricsController.handleVisit
    /health  src/app/health/routes.ts    no auth, no limiter → check.ts: select 1, 2s timeout, one shared answer per 5s (503 when the db is down; GET / never asks it)
    /.well-known src/app/oidc/routes.ts  only when isOidcEnabled() (OIDC_ENABLED === 'true'); no auth, no limiter → OidcController
    /oauth   src/app/oauth/routes.ts     same switch, not behind refuseCrossSite (other sites navigate here); oauthAuthorizePerIp → OauthController; post → `formToGet('invalid_request')` (form-post.ts): a 303 to the get
             /oauth/requests/*            refuseCrossSite → authenticateToken → oauthConsentPerUser → OauthRequestsController (json)
             /oauth/token                 allowBrowserApps (cors.ts, on every method: Vary, preflight, allow header) → tokenBody (urlencoded, this route only) → oauthTokenPerIp (failures) → authenticateClient → refuseOtherOrigins → oauthTokenPerClient (successes) → OauthTokenController → handleTokenFailure (rfc 6749 json)
             /oauth/revoke                the same chain as /token with oauthRevokePerClientIp → OauthRevokeController
             /oauth/logout (get+post)     get: oauthLogoutPerIp → OauthLogoutController → handleAuthorizeFailure; post: formToGet('invalid_logout') (form-post.ts, text) → 303 to the get. changes nothing
             /oauth/logout/request, /confirm  requireSameOrigin (a read, refused to other sites before its limit counts) / refuseCrossSite, no authenticateToken (works after the access token expired); request: oauthLogoutPagePerIp, confirm: no limit
             /oauth/userinfo (get+post)   allowBrowserApps → authenticateAccessToken → hideFromOtherOrigins (leaves the header out, refuses nothing) → oauthUserinfoPerClientIp → OauthUserinfoController → handleBearerFailure (rfc 6750 json + WWW-Authenticate)
    /dev     src/app/dev/routes.ts       only when NODE_ENV !== 'production'
    errorHandler (src/app/middlewares/error-handler.ts) last
handler: parseOrThrow(model, req.body) → db query → check → db.transaction(tx → write + recordEvent(tx)) → send*Mail().catch → ApiResponse.ok
```

Frontend side: page → `api()` in `frontend/src/lib/api.ts` (only `fetch`; `/api` prefix; on 401 for `authed`
requests a single-flight `POST /auth/refresh`, then retry) → `describeError()` in `lib/validation.ts` maps the API
error onto form fields.

## 2. Endpoint matrix

Controller line = where `handleX` starts. "Audit" is the `auditActions` key written (`tx` = inside the transaction,
`db` = outside, nothing to roll back). Tests: the main file; `rate-limits`, `request-logger`, `mail-failure` also hit most.

| Endpoint | Handler (line) | Limiters (`rateLimits.`) | Model (`models.ts`) | Audit | Mail sent | Frontend caller | Test | API.md |
|---|---|---|---|---|---|---|---|---|
| POST /auth/sign-up | handleSignup (86) | signupPerIp, signupPerEmailFrom | signupPayloadModel | none (dropped 6 Nov) | EmailVerification / AccountExists | pages/sign-up.tsx | sign-up | 190 |
| POST /auth/sign-in | handleSignin (168) | signinPerIp, signinPerEmailFrom, signinPerEmail, signinPerEmailKnown (the last three failures only) | signinPayloadModel | SIGN_IN_FAILED db (in the background), SIGN_IN tx, SESSION_REUSE_DETECTED tx | EmailVerification (unverified), NewSignIn (unknown browser), SessionReuse | pages/sign-in.tsx | sign-in | 256 |
| POST /auth/verify-email/:token | handleVerifyEmail (261) | verifyEmailPerIp | verifyEmailPayloadModel | EMAIL_VERIFIED tx, SESSION_REUSE_DETECTED tx | Welcome, SessionReuse | pages/verify-email.tsx | verify-email | 222 |
| POST /auth/logout | handleLogout (318) | none | none | none | none | lib/auth.tsx | session | 326 |
| GET /auth/me | handleMe (325) | none | none | none | none | lib/auth.tsx | session | 340 |
| POST /auth/refresh | handleRefresh (425) | refreshPerIp | none (cookie) | SESSION_REUSE_DETECTED tx (a replaced token) | SessionReuse (other browser or address) | lib/api.ts (auto) | session, session-reuse | 296 |
| GET /auth/sessions | handleListSessions (330) | none | none | none | none | dashboard.tsx useSessions | session | 488 |
| DELETE /auth/sessions/:id | handleRevokeSession (348) | none | sessionIdParamsModel | SESSIONS_REVOKED tx `{count:1,current}` | none | dashboard.tsx SessionsCard | session | 516 |
| DELETE /auth/sessions | handleRevokeOtherSessions (374) | none | none | SESSIONS_REVOKED tx `{count}` (only if ≥ 1) | none | dashboard.tsx SessionsCard | session | 535 |
| GET /auth/apps | handleListApps | none | none | none | none | lib/oauth.ts `getConnectedApps` (components/oauth-connected-apps.tsx) | connected-apps | yes |
| DELETE /auth/apps/:clientId | handleDisconnectApp → `disconnectApp` (oauth/revoke.ts) | disconnectAppPerUser | clientIdParamsModel | CONSENT_REVOKED tx `{clientId, reason: 'user'}` (only if there was a consent) | none | lib/oauth.ts `disconnectApp` | connected-apps, e2e connected-apps | yes |
| POST /auth/forgot-password | handleForgotPassword (514) | forgotPasswordPerIp, forgotPasswordPerEmailFrom, forgotPasswordPerEmail | forgotPasswordPayloadModel | none | ResetPassword | pages/forgot-password.tsx | password | 687 |
| POST /auth/reset-password/:token | handleResetPassword (535) | resetPasswordPerIp | resetPasswordPayloadModel | PASSWORD_RESET tx | none | pages/reset-password.tsx | password | 709 |
| POST /auth/change-password | handleChangePassword (598) | changePasswordPerUser | changePasswordPayloadModel (+ `code` for a second factor) | PASSWORD_CHANGED tx, MFA_FAILED / MFA_LOCKED db | PasswordChanged | dashboard.tsx ChangePasswordCard | password, second-factor, password-races | 747 |
| POST /auth/upload-avatar | handleUploadAvatar (659) | uploadAvatarPerUser (+ multer `uploadAvatar`) | none (file) | AVATAR_CHANGED tx `{removed:false}` | none | dashboard.tsx ProfileCard | upload-avatar | 606 |
| DELETE /auth/avatar | handleDeleteAvatar (702) | uploadAvatarPerUser | none | AVATAR_CHANGED tx `{removed:true}` (only if a photo existed) | none | dashboard.tsx ProfileCard | account | 647 |
| PATCH /auth/me | handleUpdateProfile (729) | none | updateProfilePayloadModel | PROFILE_UPDATED tx (`profileChangeDetails`) | none | dashboard.tsx EditProfileForm | account | 377 |
| DELETE /auth/me | handleDeleteAccount (761) | deleteAccountPerUser (failures only) | deleteAccountPayloadModel | ACCOUNT_DELETED tx | AccountDeleted('user') | dashboard.tsx DeleteAccountCard | account | 406 |
| POST /auth/change-email | handleChangeEmail (819) | changeEmailPerUser | changeEmailPayloadModel (+ `code` for a second factor) | EMAIL_CHANGE_REQUESTED tx (the same for a taken address), MFA_FAILED / MFA_LOCKED db | ConfirmEmailChange (new) + EmailChangeRequested (old), or EmailTaken | dashboard.tsx ChangeEmailForm | account, second-factor, password-races | 434 |
| POST /auth/confirm-email/:token | handleConfirmEmailChange (889) | confirmEmailChangePerIp | confirmEmailChangePayloadModel | EMAIL_CHANGED tx | EmailChanged (old address) | pages/confirm-email.tsx | account | 464 |
| POST /auth/resend-verification | handleResendVerification (946) | resendVerificationPerIp, resendVerificationPerEmailFrom, resendVerificationPerEmail | resendVerificationPayloadModel | none | EmailVerification | components/resend-email.tsx | account | 661 |
| GET /admin/stats | handleStats (admin 64) | none | none | none | none | lib/admin.ts useAdminData | admin, metrics | 1193 |
| GET /admin/users | handleListUsers (107) | none | listUsersQueryModel | none | none | lib/admin.ts useAdminData | admin | 1219 |
| GET /admin/activity | handleListActivity (263) | none | listActivityQueryModel | none | none | lib/admin.ts useActivity | activity | 1264 |
| POST /admin/reauth | handleReauth (127) | adminReauthPerUser (failures only) | reauthPayloadModel (password + code) | ADMIN_REAUTH tx (+ SESSION_REUSE_DETECTED), ADMIN_REAUTH_FAILED / MFA_FAILED / MFA_LOCKED db. Starts a new session and sets its cookies | MfaLocked (fifth wrong code), SessionReuse | admin-frame.tsx ReauthDialog | admin, admin-confirm | 1344 |
| POST /admin/users | handleInviteUser (182) | adminWritePerUser + requireRecentReauth | inviteUserPayloadModel (.strict) | USER_INVITED tx | Invite | admin.tsx InviteUserForm | admin | 1372 |
| DELETE /admin/users/:id | handleDeleteUser (218) | adminWritePerUser + requireRecentReauth | userIdParamsModel | USER_DELETED tx | AccountDeleted (verified only) | admin.tsx DeleteUserButton | admin | 1401 |
| GET /admin/apps, GET /admin/apps/:id | `AdminAppsController` (admin/apps-controller.ts) handleList, handleShow | none | listAppsQueryModel, appIdParamsModel | none | none | lib/oauth-apps.ts `useApps` (pages/oauth-apps.tsx) | admin-apps | yes |
| POST /admin/apps | handleRegister | adminWritePerUser + requireRecentReauth | registerAppPayloadModel (.strict), then appAddressesModel | APP_REGISTERED tx | AppChanged (every verified admin) | admin-app-forms.tsx RegisterAppForm | admin-apps, app-addresses | yes |
| PATCH /admin/apps/:id | handleUpdate | same | updateAppPayloadModel (.strict, `version`) | APP_UPDATED tx (only a real change) | AppChanged (gained address or scope) | admin-app-forms.tsx EditAppForm | admin-apps, oauth-app-locks | yes |
| POST /admin/apps/:id/secret | handleRenewSecret | same | renewSecretPayloadModel (`version`, `overlapHours` 0/24/168) | APP_SECRET_ROTATED tx | AppChanged | oauth-apps.tsx RenewPanel | admin-apps | yes |
| POST /admin/apps/:id/disable, …/enable | handleDisable, handleEnable | same | appIdParamsModel | APP_DISABLED / APP_ENABLED tx (only a real change) | AppChanged (enable) | oauth-apps.tsx SwitchPanel | admin-apps, oauth-app-locks | yes |
| POST /metrics/visit | handleVisit (metrics 11) | metricsVisitPerIp | visitPayloadModel (metrics/models.ts) | none | none | lib/referral.ts captureReferral | metrics | 771 |
| GET /health | inline (health/routes.ts) | none (public; answer shared for 5 s) | none | none | none | none (uptime monitor) | health, request-logger | 1514 |
| GET /.well-known/openid-configuration | handleDiscovery (oidc 16) | none (public, no db) | none | none | none | none (client libraries) | oidc | n/a (not yet) |
| GET /.well-known/jwks.json | handleJwks (oidc 52) | none (public, no db) | none | none | none | none (client libraries) | oidc | n/a (not yet) |
| GET+POST /oauth/authorize | handleAuthorize (oauth 38) | oauthAuthorizePerIp (GET; the POST only redirects to it) | none (`authorize-params.ts`, query not body) | none | none | none (apps redirect browsers here) | oauth-authorize, oauth-authorize-fuzz | yes |
| GET /oauth/requests/:id | handleShow (requests-controller 101) | oauthConsentPerUser (+ refuseCrossSite, authenticateToken) | none (id + binding cookie) | none | none | pages/oauth-consent.tsx | oauth-consent | yes |
| POST /oauth/requests/:id/continue | handleContinue (110) | oauthConsentPerUser | none | none | none | pages/sign-in.tsx (continue mode) | oauth-consent | yes |
| POST /oauth/requests/:id/consent | handleConsent (130) | oauthConsentPerUser | `consentPayloadModel` (oauth/models.ts, strict) | CONSENT_GRANTED tx `{clientId, scopes}` (only when the consent widened) | none | pages/oauth-consent.tsx | oauth-consent | yes |
| POST /oauth/token | handleToken (token-controller 91) | oauthTokenPerIp (failures only), oauthTokenPerClient (successes only, after `authenticateClient`; a public app per ip) | none (form body: `formParam`, `requestedScopes`; client auth in `client-auth.ts`) | TOKEN_REUSE_DETECTED tx `{clientId, grant, revoked}` (reused code/refresh token, or another app's refresh token) | none | none (apps' servers call it) | oauth-token | 948 |
| POST /oauth/revoke | handleRevoke (revoke-controller) | oauthTokenPerIp (failures, shared with /token), oauthRevokePerClientIp | none (form body: `formParam`) | TOKEN_REUSE_DETECTED tx (another app's refresh token) | none | none (apps call it: servers, and pages through cors.ts) | oauth-revoke, oauth-browser-apps | yes |
| GET+POST /oauth/logout | handleLogout (logout-controller), `formToGet` (form-post.ts) | oauthLogoutPerIp (GET; the POST only redirects to it) | none (query; the hint in `id-token-hint.ts`) | none | none | none (apps send browsers here) | oauth-logout, e2e oauth-logout | yes |
| GET /oauth/logout/request | handleShow (logout-controller) | oauthLogoutPagePerIp (+ requireSameOrigin) | none | none | none | pages/oauth-logout.tsx | oauth-logout | yes |
| POST /oauth/logout/confirm | handleConfirm (logout-controller) | none on purpose, like /auth/logout (+ refuseCrossSite) | `logoutConfirmPayloadModel` (strict) | none | none | pages/oauth-logout.tsx | oauth-logout | yes |
| GET+POST /oauth/userinfo | handleUserinfo (userinfo-controller) | oauthUserinfoPerClientIp (after `authenticateAccessToken`, so only tokens ckauth signed count) | none (bearer header only, `bearer.ts`; `?access_token` refused) | none (read-only) | none | none (apps call it: servers, and pages through cors.ts) | oauth-userinfo, oauth-browser-apps | yes |
| GET /dev/emails, /dev/emails/:id, /dev/outbox | inline in dev/routes.ts | none | inline zod | none | none | pages/dev-emails.tsx, e2e/fixtures.ts | emails | n/a |

`ROLE_CHANGED`, a CLI `USER_DELETED` (`src/scripts/manage-users.ts`) and `MFA_ENROLLED` (`enrol-second-factor.ts`) come only from the server (`source: 'cli'`).
`MFA_FAILED`/`MFA_LOCKED` are written in `auth/utils/second-factor.ts`. For the rest: `grep -n 'recordEvent(' src/app/*/controller.ts`.
No event, on purpose: sign-up (dropped 6 Nov 2026, kept in a git stash), logout, an ordinary refresh, reads, forgot-password, resend.

## 3. Backend file map

Lines in brackets are file sizes, so you know whether to read the whole file.

**`src/app/auth/`**
- `controller.ts` [983]: `AuthController`. Top-of-file constants: `DUMMY_PASSWORD_HASH` (timing-safe "no such user"),
  `VERIFICATION_LINK_MS`, `RESET_LINK_MS` (15 min), `ACCOUNT_EXISTS_MAIL_COOLDOWN_MS`, `EMAIL_CHANGE_LINK_MS` (60 min),
  `RESEND_COOLDOWN_MS` (60 s), `verificationUrl()`, `profileChangeDetails()` (what `profile_updated` keeps), `replaceBrowserSession()`
  (the session a sign-in or verify replaces). Handler lines in §2.
- `routes.ts` [34]: every `/auth` route on one line each; the order of middleware there is the contract.
- `models.ts` [108]: shared field models `emailModel` (7), `firstNameModel` (15), `lastNameModel` (16),
  `existingPasswordModel` (21); payload models from 27 on; `reqUserModel` (48) is what `authenticateToken` builds.
- `middleware.ts` [83]: `authenticateToken` (22; pinned `HS256`, reads the user and session row every request, 401 if
  the session row is gone, 403 if unverified), `authorizeRoles` (72).
- `utils/second-factor.ts` [150] (an admin's code, spec 06): `checkCode(req, res, user, code, 'sign_in' | 'sudo' | 'email_change' | 'password_change')` takes a try in Postgres, then compares; null
  when the account has no second factor. `withFactor(checked, {id, password, lock?}, work)` locks the account (`FOR SHARE`, or `lock: 'no key update'` when `work` writes that row: raising it later deadlocks) while the compared hash is still its password (else
  `PasswordReplaced`), then uses the code up in the transaction that does `work`.
  `utils/totp.ts` [61] (RFC 6238 with node:crypto: `totpCode`, `matchingStep`, `base32`, `otpauthUrl`), `utils/totp-secret.ts` [71] (AES-256-GCM, `loadTotpKey` once
  per process, `sealTotpSecret`, `openTotpSecret`), `utils/enrol-second-factor.ts` [30] (only `manage-users.ts` may import it: check-repo).
- `utils/session-reuse.ts` [31]: `endIfReused(tx, req, token)` (a replaced refresh token coming back: ends its session, writes the event) and `tellOfReuse(req, reuse)` (the mail, after the commit). Used by
  sign-in, verify, refresh and the admin's confirmation.
- `utils/sessions.ts` [150]: `MAX_SESSIONS_PER_USER` 10, `Executor` type (db or tx), `describeClient`, `startSession(tx, userId, req, mfaVerifiedAt)`, `replaceConfirmedSession` (sudo mode: ends the
  request's session, starts a new one and marks it; null when the session had ended; the only writer of `reauthenticatedAt`: check-repo), `hasSecondFactor`,
  `setSessionCookies`, `clearSessionCookies`, `sessionOfCookie` (by hash or signed `sid`), `endReusedSession` (one conditional delete).
- `utils/known-browser.ts`: `knownBrowserCookieName`, `rememberBrowser(res, email, passwordHash)`, `readBrowserCookie(req, email)` (`{id, passwordMark}` or null), `isMarkOf(mark, passwordHash)`: a signed
  cookie (key derived from the refresh secret) that only picks which rate limit counts a sign-in; never proof of identity. It counts only while its mark
  is the current password's.
- `utils/jwt-token.ts` [48]: `generateAccessToken`, `generateRefreshToken` (HS256, random `jwtid`), `getTokenExpiry`,
  `verifyRefreshToken`, `sessionOfRefreshToken` (`{userId, sid}` or null).
- `utils/tokens.ts` [12]: `hashToken` (sha256), `createTempToken()` → `{token, hashedToken}` (32 random bytes hex; the raw one goes in the link, the hash in the db).
- `utils/audit.ts` [51]: `recordEvent(executor, req|null, event)`, `ROUTINE_EVENT_RETENTION_DAYS` 90,
  `ACCOUNT_EVENT_RETENTION_DAYS` 365, `pruneAuditEvents`.
- `utils/constants.ts` [52]: `cookieOptions`, `PASSWORD_HASH_ROUNDS` 10, `getFrontendUrl()`, `userRolesEnum`,
  `availableUserRoles`, `ADMIN_REAUTH_WINDOW_MS` 15 min, `INVITE_LINK_LIFETIME_MS` 72 h, `MFA_LOCK_MS` 15 min, `auditActions`.
- `utils/user-columns.ts` [15]: `safeUserColumns` = id, firstName, lastName, age, email, emailVerified, role, avatarUrl, createdAt.

**`src/app/admin/`**: `controller.ts` [261] (`adminUserFields` adds `lastActiveAt`, `deviceCount` subqueries;
`activityFields` joins users twice as `actor_users`/`target_users`; `likePattern` escapes LIKE wildcards),
`models.ts` [36] (`pageQueryModel` base), `middleware.ts` [48] (`requireSecondFactor` on every route: `MFA_ENROLL_REQUIRED` / `MFA_REQUIRED`; `requireRecentReauth` on writes: `REAUTH_REQUIRED`; a session row that is gone: `401` from both),
`routes.ts` [25].

**`src/app/metrics/`**: `sources.ts` (`referralSources = ['x']`, `normalizeRefSource`), `models.ts` (`refModel`,
`visitPayloadModel`; `refModel` is also used by `signupPayloadModel`), `controller.ts` (upsert into `referral_visits`).

**`src/app/oidc/`** (Sign in with CKAuth, being built; design and the 33 rules in `docs/OIDC.md`):
`enabled.ts` [6] (`isOidcEnabled(value = process.env.OIDC_ENABLED)`: exact `'true'` only, fail closed; read once in
`createExpressApplication`), `keys.ts` (`ACCESS_TOKEN_ALG` = `'ES256'`; `idTokenAlgs` = `['RS256','ES256']` in `constants.ts`; one private key per algorithm, both needed, RSA size/exponent checked at load; `loadOidcKeys()` called at app creation when OIDC is
on, never rejects, result kept, a failure logged once as `oidc keys unusable` with fixed text only, since JSON.parse quotes its input;
`getSigningKeys()` → `{RS256, ES256}`, `getPublishedJwks()` (RS256, ES256, then `OIDC_EXTRA_PUBLIC_KEYS`, either kind, max 3); `ownKeyForKid()` matches `kid` and `alg` together all three throw a 503 when unusable;
`publicJwkOf(pem)` for `src/scripts/oidc-public-key.ts`; `kid` = RFC 7638 thumbprint; `resetSigningKeyForTests`), `controller.ts` [58]
(`oidcIssuer()` = `FRONTEND_URL` without trailing slash, never the Host header; `OidcController.handleDiscovery`,
`handleJwks`, plain JSON, not the `ApiResponse` envelope, `Cache-Control: public, max-age=300`), `routes.ts` [12]
(`wellKnownRouter`).

**`src/app/oauth/`** (the `/oauth/*` endpoints, mounted under the same switch; M2: `/authorize` and the pending-request api):
`app-addresses.ts` (spec 04: `addressIssues` = every rule for a registered address, `placeOf`/`placeOfApp` → `{kind, host}` for the pages people see, `sectorOf`, `originsOf`), `app-changes.ts` (`lockAppForChange`, then `endEverythingIssued` / `withdrawScopes` / `dropRemovedAddresses`: new grant ids end everything issued; the lock order is at its top),
`redirect-uri.ts` [24] (`isRegisteredRedirectUri`: exact text match, plus any port for a registered `http://127.0.0.1`,
RFC 8252; no URL parser), `authorize-params.ts` [138] (`parseAuthorizeParams(query, allowedScopes)` → params or
`{error, description, state}` in a fixed check order; repeated params refused; descriptions name only `knownParams`;
`singleParam`, `promptValues`), `browser.ts` [69] (`findBrowserSession`: read-only, from the `refresh_token` cookie,
verified user, `authTime` = later of createdAt and reauthenticatedAt; `sessionOf(userId, sessionId)`, the same for a route behind authenticateToken; `bindBrowser` → `{hash, setCookie}`, the cookie set only after the row is saved; `browserBindingHash(req)`; `browserBindingCookieName()`,
`__Host-oauth_binding` in production, `oauth_binding` on plain http; `PENDING_REQUEST_LIFETIME_SECONDS` 600),
`grant.ts` (shared by both controllers; `issueCode` answers 503 without usable keys: `CODE_LIFETIME_SECONDS` 60, `uuidFormat`, `GrantRequest`, `clientRedirectUrl` appends to
the registered text and always adds `iss`, `needsFreshSignIn(session, request, startedAt?)` (a sign-in after `startedAt`
counts as fresh), `needsConsent(userId, request)`, `holdApp(tx, request)` locks the app `FOR SHARE`, checks it again and returns the `HeldRequest` that `issueCode(executor, session, request)`, the one place a code is made, insists on; its grantId is a subquery on the covering consent, so none → the not-null column refuses),
`controller.ts` [120] (`OauthController.handleAuthorize`: client → redirect uri (both to `/authorize/error`, never the app)
→ params → session → prompt/max_age → consent → a code or a pending `oauth_requests` row
and `/sign-in?continue=` or `/authorize/consent?request=`; `handleAuthorizeFailure`, the `/authorize` route's own error
middleware (so the requests api keeps json errors): the limiter's 429 → `/authorize/error?error=temporarily_unavailable`,
a fault → `server_error`, to the app once `res.locals.authorizeAnswer` is set, else the error page; never json),
`requests-controller.ts` (`OauthRequestsController`: `handleShow`, `handleContinue`, `handleConsent`; one 404 for unknown,
expired, other browser's and disabled app's; `takePending` is DELETE … RETURNING inside the transaction; the consent upsert
is one INSERT … ON CONFLICT DO UPDATE … WHERE NOT (scopes @> excluded) RETURNING, so no row back = nothing changed = no event),
`models.ts` (`consentPayloadModel`), `prune.ts` (`pruneExpiredOauthRequests`; `pruneExpiredOauthGrants`: codes 24 h past expiry
(`SPENT_CODE_RETENTION_HOURS`, the reuse-detection window), refresh tokens past idle expiry; both hourly from `src/index.ts`, skipping rows someone has locked),
**M3a, `/oauth/token`:** `token-errors.ts` (`TokenError(code, description)`, `tokenBody` = urlencoded 8 KB/20 params +
`requireForm` (content type, repeated params, `no-store`), `formParam` (empty = absent), `handleTokenFailure`: rfc 6749 §5.2
json, 401 + `WWW-Authenticate` for `invalid_client`, 429/503 → `temporarily_unavailable`, body-parser errors →
`invalid_request`, else 500 `server_error`), `client-auth.ts` (`authenticateClient`: `client_secret_basic` (form-decoded) for
confidential, `client_id` in body for public, `client_secret` in body refused, one `invalid_client` for every failure,
old secret only until `previous_secret_expires_at` (db clock); sets `res.locals.oauthClient`, read by `clientOf(res)`),
`token-controller.ts` (`OauthTokenController.handleToken` → `exchangeCode` / `refresh`; each is one transaction whose
conditional UPDATE spends the code/token, after `holdPersonOf` has locked its person's row (an account deletion takes that row first too); refusals return `{ok: false}` so the spend or revocation commits, only a
too-wide refresh scope throws to roll back; `grantHolder` (both grants): verified user + the consent with the code's/family's grantId still covering its scopes; a transaction holding one row of a family never deletes the others (deadlock), so a dead grant's family goes after the commit; the key is fetched before
anything is spent), `issue-tokens.ts` (`signTokens(keys, idTokenAlg, grant)`: id token `typ JWT` aud = client 5 min, signed with the app's `idTokenAlg` (read in `client-auth.ts`), access token `typ at+jwt` aud =
issuer 10 min, always ES256; both carry a kid; `issueRefreshToken(executor, {…, rotatedFrom})` the one place a refresh token is made,
30 d absolute (copied in sql on rotation) / 14 d idle), `subjects.ts` (`subjectFor(executor, userId, sector)`: read, else
an upsert whose no-op DO UPDATE returns the race winner's sub).
**M4, revoking:** `revoke.ts` (`deleteFamily` repeats until nothing is left, so a token added by a refresh in flight goes too;
`revokeStolenFamily` = that + the event; `revokeAllApps(tx, req, userId, reason)`: every consent and refresh token on a
password change or reset, one CONSENT_REVOKED per app, **after** the sessions are deleted; `disconnectApp(tx, req, userId, clientId)`: one app, from the dashboard: holds the user's row and the app's (a deleted account's cascade and an admin's change both go codes → consents), then consent → unused codes → refresh tokens), `revoke-controller.ts` (rfc 7009:
refresh tokens only, unknown → 200, a JWT → `unsupported_token_type`). `browser.ts`'s `holdSession` locks the session during Allow, so a
password change waits for it. `cors.ts` (`allowBrowserApps`, `refuseOtherOrigins`, `hideFromOtherOrigins`) and `form-post.ts` are spec 02's. `needsConsent` always asks for a non-https redirect; `readIdTokenHint` also serves `prompt=none`. `logout-controller.ts` + `id-token-hint.ts` are `/oauth/logout` (spec 01): it only asks, and confirm checks the app and address again.
**M3b, `/oauth/userinfo`:** `bearer.ts` (`BearerError(code, description, noCredentials)`; `authenticateAccessToken`: the
Authorization header only (`?access_token` → invalid_request), jose `jwtVerify` with ES256 only, our `kid` only (key function, never
jwk/jku; the key is loaded before the try, so everything caught is a refusal), `typ at+jwt`, iss = aud = issuer, `maxTokenAge`
10 min, required sub/client_id/gid/scope/iat/exp/jti, `readClaims` (uuid client_id and gid, known scopes with openid); sets `res.locals.accessToken` (`accessTokenOf`) and `res.locals.oauthClient`
for `clientKey`; `handleBearerFailure`: 401 invalid_token / 400 invalid_request with rfc 6750 §3's challenge (bare
`Bearer realm="ckauth"` with no credentials), 429/503 temporarily_unavailable, else 500), `userinfo-controller.ts`
(`OauthUserinfoController.handleUserinfo`: one join clients → subjects (same sector) → users (verified) → consents
(the token's `gid` = the consent's `grant_id`, so a re-given consent doesn't revive older tokens, and covers the scopes), where
the client is active and still allowed the scopes; claims from `scopeClaims` (shared with the id token)), `routes.ts`
(`oauthRouter`, with `requestsRouter` at `/requests`; keep each limited route on one line for check-repo).

**`src/app/middlewares/`**: `rate-limit.ts` [306] (`createRateLimiter({name, windowMs, limit, key, failuresOnly, successesOnly})`,
keys `ipKey`/`emailKey`/`emailFromKey`/`browserOrEmailFromKey`/`userKey`/`clientKey`/`clientIpKey`, `skip: isKnownBrowser`/`isNewBrowser` (check-repo's `browsersCounted`; async: the account is read once per request, and only for a good cookie), `refusalIsFree` (a later per-email count's refusal uses up no earlier one), `givesBackLaterRefusals` (counts every request but those), `message`, `ipAndOriginKey` (unregistered origins counted apart: `res.locals.unknownOrigin`) and `visitKey` (images and frames counted apart); a new key goes in check-repo.js's `keyKinds` (`res.locals.oauthClient`, after `authenticateClient`), Redis store with `passOnStoreError` + in-memory counts without `REDIS_URL` (`withoutLoading`: scripts are sent with each count, never loaded; the library's messages are logged as `rate limit not counted`; a failed give-back is logged, never thrown), `rateLimits` object at 240,
`closeRateLimitStore`, `watchRedis`: a `PING` every 30 s with 5 s to answer, and the start-up line for a production without `REDIS_URL`), `request-logger.ts` [72] (`routeOf`, `requestFields` allow-list, `logLevelFor`, `requestLogger`; a request refused by a limit in `rate-limit.ts` logs `limit` = the limit's name, never its key, at `warn` whatever the status),
`upload-multer.ts` [87] (`AVATAR_MAX_FILE_SIZE` 2 MB, memory storage, magic-byte sniff), `error-handler.ts` [21],
`refuse-cross-site.ts` [25] (`refuseCrossSite`: a non-GET/HEAD/OPTIONS request with `Sec-Fetch-Site` other than `same-origin`, or
without it an `Origin` other than `FRONTEND_URL`'s, is a 403; neither header passes; test `cross-site`). A new cookie-authenticated
router is mounted behind it; `/oauth/token`, `/revoke`, `/userinfo` (called by other sites on purpose) are not.

**`src/app/mail/`**: the only way an email is sent (`check-repo.js`, `scripts/checks/email-sending.js`). `kinds.ts`: the 16 kinds, each
with its class (`link`, `notice`, `courtesy`), what its text needs, and what must still be true later (`needs`). `deliver.ts`:
`deliver(log, mail)` makes the first try (`mail failed` once, at `error`), saves a failure in `failed_emails`, and tries links again
from memory after 10, 40 and 160 s (500 at most; the token's hash must still be the person's). `retry.ts`: `retryEmails(log)`
every minute for notices (22 h, 25 h after a quota) and courtesy emails (20 min); it never sends a link, it marks one whose process
died `failed`. `failed-emails.ts`: one try, the schedule (`nextTry`), `pruneFailedEmails()` hourly. A lost notice logs `security notice
not delivered`. A changed text gets a new idempotency key, saved before it's used. Every write matches id, attempts and key.

**`src/app/photos/deletions.ts`**: the only way a photo is deleted. `queuePhotoDeletion(tx, fileId)` in the transaction that lets go
of it (replaced, removed, account deleted by its owner, an admin or `manage-users`), then `deletePhotoSoon(log, pending)` after the
commit; `deleteUnsavedPhoto(log, userId, fileId)` for an upload whose save failed; `retryPhotoDeletions(log)` every 5 minutes: a
claim with a 5-minute lease, hourly for a day, then daily for good (`photo deletion delayed`, then `photo deletion failed`). Every
write matches the row as claimed, so its times are JS dates, never `now()`. A photo a person uses is never deleted.

**`src/utils/`**: `api-error.ts` (`ApiError.badRequest/unauthorized/forbidden/notFound/conflict/internal`),
`api-response.ts` (`ok`, `created`), `inserted-row.ts` (`insertedRow(rows, what)`: the `.returning()` row or
`ApiError.internal`, so the never-empty check isn't an uncovered branch in each caller), `validate.ts` (`parseOrThrow`, the one error format), `logger.ts` (pino),
`crash.ts` (the first import of `src/index.ts`: loads `.env`, logs an uncaught error or rejection as `api crashed`, exits 1), `schedule.ts`
(`runEvery(ms, job)`: first run a minute after start, then on the interval; `auth/utils/prune.ts` holds the expired-session and
email-change prunes; `src/db/index.ts`'s `createDatabase` makes both pools: the API's `db`, statements stopped at 30 s, and
`createMigrationDatabase()`, one connection, 5 s `lock_timeout`, no statement limit),
`mail.ts` [93] (Resend client at import; `outbox` + `MAIL_TRANSPORT=memory`; `@mail-fails.test` fails on purpose;
`sendEmail` is one try, 20 s at most, rejecting with a `MailError` whose `reason` is ours, never Resend's words), `emails.ts` [174] (`emails.<name>(...)` → `{subject, content}`),
`email-layout.ts` [206] (`EmailContent`, `EmailIcon`, `emailThemes`, `renderEmailHtml` 78, `renderEmailText` 178),
`imagekit.ts` (`uploadImage`, `deleteImage`, lazy client; `deleteImage` is called only by `src/app/photos/deletions.ts`), `device.ts` (`describeDevice(userAgent)`).

**`src/db/`**: `schema.ts` [120], `index.ts` (`db` from `DATABASE_URL`), `migrate.ts` (production migrations, then `ckauth_api`'s login; `test/migrate.test.ts` runs it as its own process).
**`src/scripts/`**: `manage-users.ts` [193] (promote/demote/delete admins, `mfa` sets up a second factor; the only path to either),
`seed-activity.ts` [157] (dev data, `--clear`), `oidc-public-key.ts` (private key on stdin → public JWK).

Env vars (`.env.sample`; prod: `deploy/api.env.sample`): PORT, NODE_ENV, DATABASE_URL, ACCESS_/REFRESH_TOKEN_SECRET_KEY,
ACCESS_/REFRESH_TOKEN_EXPIRY, REDIS_URL, APP_NAME, RESEND_API_KEY, EMAIL_FROM, FRONTEND_URL, IMAGEKIT_PRIVATE_KEY, TOTP_ENCRYPTION_KEY (64 hex characters; bad: admins with a second factor get 503, the rest works), OIDC_ENABLED (`false` in
production until the Beta), OIDC_SIGNING_KEY (ES256 PKCS #8 PEM on one line with `\n` escapes), OIDC_RSA_SIGNING_KEY (RSA 2048 to 4096 bits, exponent 65537, same format; both keys needed), OIDC_EXTRA_PUBLIC_KEYS (one-line JSON list of public JWKs, at most 3, only during a key change); prod only: API_DB_PASSWORD;
test/dev only: MAIL_TRANSPORT, LOG_LEVEL, TEST_DATABASE_URL.

## 4. Data model

`src/db/schema.ts`. Seven account tables (`pending_photo_deletions` and `failed_emails` are last in the file), then six for Sign in with CKAuth (OIDC, from line ~126):

| Table (line) | Key columns | Notes |
|---|---|---|
| `users` (8) | id uuid, email unique (322), emailVerified, role `user_role` enum, password (bcrypt), emailVerificationToken/Expiry, resetPasswordToken/Expiry, pendingEmail + emailChangeToken/Expiry, avatarUrl/avatarFileId, accountExistsMailSentAt, signupSource, age | token columns hold sha256 hashes, partial indexes on each. `refresh_token`, `reauthenticated_at` unused (rollback leftovers) |
| `sessions` (60) | id, userId → users cascade, refreshTokenHash unique, previousRefreshTokenHash (the one replaced at the last renewal; null before the first), userAgent, ipAddress, reauthenticatedAt (sudo mode), mfaVerifiedAt (a code was accepted when it started; null otherwise), lastUsedAt, expiresAt | one row per device; delete row = sign out |
| `user_totp` | PK userId → users cascade, secret (encrypted), lastUsedStep, failedAttempts (0 to 5), lockedUntil (set exactly at 5), createdAt | admins only. A table of its own, so no select on `users` can return the secret. Lock order everywhere: `users` → `user_totp` → `sessions` |
| `audit_events` (86) | action varchar(40), actorId, targetId (no FKs), details jsonb, source 'api'/'cli', ipAddress, requestId | append-only; pruned by retention |
| `pending_photo_deletions` (near the end) | PK fileId, attempts, nextTryAt, createdAt (when it was let go of) | no user and no FK, so it outlives the account; the row goes once the file is gone |
| `failed_emails` (last) | id, kind, userId (no FK; null for `email-taken`), toEmail, details jsonb (never a link), status retrying/failed, reason, attempts, idempotencyKey, occurredAt, firstTryAt, nextTryAt | no FK, so deleting an account doesn't delete its warnings; gone when sent, 8 days at most |
| `referral_visits` (114) | PK (day, source), visits | no IP/user |
| `oauth_clients` (139) | id uuid = public client_id, name, type `oauth_client_type`, secretHash + previousSecretHash/ExpiresAt, redirectUris[], postLogoutRedirectUris[], allowedScopes `oauth_scope[]`, allowedOrigins[], sector, idTokenAlg `oauth_id_token_alg`, status `oauth_client_status`, registeredBy → users set null | checks: secret matches type, sha256 hex, old secret always expires, ≥1 redirect, openid allowed, origins only for public, lowercase sector. `test/oauth-schema.test.ts` pins its exact column list (rule 27) |
| `oauth_requests` (182) | id (the `continue=` id), clientId → clients cascade, browserBindingHash, redirectUri, scopes, state, nonce, codeChallenge, prompt, maxAge, expiresAt | ≤ 10 min; consumed with DELETE … RETURNING; challenge is S256 format (43 base64url) |
| `oauth_codes` (214) | PK codeHash, clientId, userId → cascade, familyId, grantId, redirectUri, codeChallenge, nonce, scopes, authTime, expiresAt, usedAt | ≤ 60 s; redeemed with conditional UPDATE … WHERE used_at IS NULL; reuse revokes the family |
| `oauth_consents` (243) | PK (userId, clientId), scopes, grantId (random, kept on widening, new on re-grant) | always includes openid; codes, refresh tokens and access tokens (`gid`) name the grantId |
| `oauth_refresh_tokens` (258) | id, tokenHash unique, familyId, grantId, clientId, userId → cascade, scopes, authTime, expiresAt (abs), idleExpiresAt, usedAt | only with offline_access; ≤ 30 d absolute, ≤ 14 d idle, idle ≤ absolute |
| `oauth_subjects` (286) | PK (userId, sector), subject unique (43 base64url) | the pairwise sub; kept when an app is deleted |

OIDC tables use `timestamptz` (the account tables don't) and enums from `src/app/oidc/constants.ts` (`oidcScopes`,
`oauthClientTypes`, `oauthClientStatuses`; discovery uses the same list). Their lifetime checks compare with
`created_at` (= the transaction's `now()`), so endpoints must set `expires_at` with the database clock
(`sql\`now() + interval …\``), never a JS `Date`. Signing keys aren't a table: the private keys are `OIDC_SIGNING_KEY`
and `OIDC_RSA_SIGNING_KEY`, and each public JWK and `kid` is derived from them (`keys.ts`).

Migrations: `drizzle/<timestamp>_<name>/migration.sql` (+ snapshot.json), 24 so far, newest
`20261230122112_failed_emails`; before it `20261230113354_pending_photo_deletions` and before it `20261229141526_slim_pyro` (`oauth_clients.id_token_alg`, enum `oauth_id_token_alg`, default `ES256` for good; the register endpoint always names its value). Config: `drizzle.config.js`.

## 5. Frontend file map

`frontend/` is its own pnpm package. Entry: `src/main.tsx` (browser, `captureReferral()`, preload-error reload) and
`src/entry-server.tsx` (prerender); both render `App` from `src/app.tsx`.

**Routes** (`src/app.tsx` 33; mirror in `frontend/Caddyfile` line 17 `@app`):

| Path | Page file | Guard |
|---|---|---|
| `/` | pages/home.tsx (+ home-copy.ts) | none, prerendered, eager |
| `/sign-up`, `/sign-in` | pages/sign-up.tsx, sign-in.tsx | `GuestOnly` (lets a signed-in person through when `?continue=` is set) |
| `/authorize/consent`, `/authorize/logout`, `/authorize/error` | pages/oauth-consent.tsx, oauth-logout.tsx, oauth-error.tsx (+ `lib/oauth.ts`) | none (the consent page sends a signed-out person to `/sign-in?continue=`) |
| `/verify-email`, `/forgot-password`, `/reset-password`, `/confirm-email` | pages/<same>.tsx | none (email-link targets, `useUrlToken`) |
| `/privacy`, `/terms` | pages/legal.tsx (`PrivacyPolicy` 208, `Terms` 348) | none |
| `/dashboard` | pages/dashboard.tsx | `RequireAuth` |
| `/admin` | pages/admin.tsx (`Admin`, which sends everyone but admins to the dashboard, then `UsersPage`) | `RequireAuth`; `MFA_ENROLL_REQUIRED` / `MFA_REQUIRED` show `AdminLocked` |
| `/admin/apps` | pages/oauth-apps.tsx, through `<Admin apps />` (one entry and one chunk for both, with the role check inside: the home page's first download has no room for more) | the same; `components/admin-frame.tsx` |
| `/dev/emails`, `/dev/oauth-consent` | pages/dev-emails.tsx, dev-oauth-consent.tsx | dev / `VITE_DESIGN_LAB=1` only |
| `*` | pages/not-found.tsx | |

**Inside the big pages** (component → line):
- `dashboard.tsx` [552]: `Dashboard` 27, `ProfileCard` 89 (avatar upload/remove), `EditProfileForm` 217,
  `ChangeEmailForm` 248, `useSessions` ~285, `SessionsCard` 303, `RecentSessions` 351, `ConnectedAppsCard` (its own file), `DeleteAccountCard` 416,
  `ConnectWebsiteCard` 463, `ChangePasswordCard` 493.
- `admin.tsx`: `Admin`, `UsersPage`, `UsersSection`, `StatTiles`, `ReferralsCard`, `PeriodPicker`, `DeleteUserButton`, `InviteUserForm`.
  `components/admin-frame.tsx` is what both admin pages share: `AdminFrame` (heading, Users | Apps, `AdminLocked`) and sudo mode
  (`useReauth()` runs a write and asks for the password and a code when the api says so). Activity log UI: `components/admin-activity.tsx`.
  Data hooks: `lib/admin.ts` (`useAdminData`, `activityActions` labels, `useActivity`), `lib/oauth-apps.ts` (`useApps` and the writes).
- `oauth-apps.tsx`: `AppCard` (one row, one open panel, which can't be closed while its request runs and stays listed on any page), `RenewPanel`, `SwitchPanel`, `CreatedDialog` (the secret, in memory only; several wait in a queue). `lib/leave-guard.ts` holds the back button and links while a secret is unseen; it isn't react-router's `useBlocker`, which would join the home page's download.
  Forms: `components/admin-app-forms.tsx`; `keepFocus` stops an error from pushing a button away (Q13).
- `home.tsx` [386]: `Hero` 69, `SignInPreview` 110, `Ticker` 139, `Features` 174, `Steps` 203, `Business` 235,
  `Developers` 260, `Pricing` 281, `Faq` 325, `FinalCall` 367. All words: `home-copy.ts`; writing rules:
  `frontend/content/landing-page.md`.
- `legal.tsx` [365]: `PRIVACY_UPDATED`/`TERMS_UPDATED` date at line 10 (bump on any policy change); Privacy sections 54–203 (what we collect 64,
  cookies 101, sharing 127, retention 147); Terms 230+.

**lib/**: `api.ts` (`ApiRequestError` with `.code`, `User` type 21, `onSessionEnded`, `api`), `auth.tsx`
(`AuthProvider`, `useAuth`: `user`, `reloadUser`, `sessionEnded`), `validation.ts` (`validate*` per field mirroring
models.ts, `PASSWORD_MIN/MAX` 8/72, `parseInvalidFields`, `describeError` 80), `use-form.ts` (`useForm`), `theme.tsx`,
`design-lab.tsx` (`looks`: `guard` only, so the panel is hidden), `referral.ts`, `device.ts`, `time.ts`
(`timeAgo`), `password-strength.ts`, `oauth-scopes.ts` (`describeScopes`, `scopeLabels`), `use-url-token.ts`, `use-document-title.ts`.

**components/**: `layout.tsx` (`Layout` 14, `SiteHeader` 77, `SiteFooter` 120, guards 143–162), `auth-shell.tsx`
(`AuthShell`, `badge` prop), `form.tsx` (`TextField`, `PasswordField` with strength, `FormAlert`), `resend-email.tsx`,
`avatar-cropper.tsx`, `avatar-lightbox.tsx`, `user-avatar.tsx`, `user-menu.tsx` (lazy, default export), `pager.tsx`,
`brand.tsx` (`Crest`, `Logo`, `Spinner`), `theme-toggle.tsx`, `design-lab-panel.tsx`, `oauth-consent.tsx`
(`ConsentScreen`), `oauth-connected-apps.tsx` (`useConnectedApps`, `ConnectedAppsCard`; hidden while OIDC is off and the list is empty), `when.tsx` (`When`), `beta-badge.tsx`, `ui/` (shadcn).

**Build scripts** (`frontend/scripts/`): `prerender.js` (renders `/` → `dist/index.html`, writes `dist/app.html` and `dist/llms.txt`), `llms-txt.js`,
`critical-css.js` (home-page CSS subset), `check-dist.js` (built-site rules, §7), `email-icons.mjs`.
Styles: `src/index.css` (tokens, `.bg-grid`, `.bg-wall`). Head/meta/OG: `frontend/index.html`.

## 6. Change recipes

The files that must move together. Each list is in the order you'd edit them.

**New API endpoint**
1. `src/app/<area>/models.ts`: `<thing>PayloadModel` from the shared field models.
2. `controller.ts`: `handleX` (validate → query → check → act → respond); `recordEvent(tx, …)` if it changes an account.
3. `routes.ts`: limiter from `rateLimits` if it checks a password, mails, or takes a token (add the limiter in
   `middlewares/rate-limit.ts`).
4. New audit action → `auditActions` in `utils/constants.ts` + label in `frontend/src/lib/admin.ts` `activityActions`.
5. `test/<area>.test.ts` (+ `rate-limits.test.ts` for the limiter), break the code once to see it fail.
6. `docs/API.md`: endpoint section, Contents line 12–26, rate-limit table at 112. `frontend/` caller via `api()`.
7. If user-visible: `frontend/index.html` search copy, `legal.tsx` if it stores or shares new data.

**New user column / profile field**: `schema.ts` → `pnpm db:generate` → review SQL → `pnpm db:migrate` →
`user-columns.ts` (if clients may see it) → `models.ts` (`updateProfilePayloadModel`) → `handleUpdateProfile` →
`frontend/src/lib/api.ts` `User` type → `lib/validation.ts` → `dashboard.tsx` `EditProfileForm` / `ProfileCard` →
`legal.tsx` "What we collect" + `PRIVACY_UPDATED` → `docs/API.md` (`GET/PATCH /auth/me`) → `test/account.test.ts`.

**New email**: `src/utils/emails.ts` (content) → `email-layout.ts` `EmailIcon` if a new icon → icon SVG in
`frontend/email-icons/` + `frontend/scripts/email-icons.mjs` → PNG in `frontend/public/email/` → a kind in
`src/app/mail/kinds.ts` → `deliver(req.log, {kind, …})` after the transaction → sample in
`src/app/dev/routes.ts` `samples` → `every` in `test/failed-emails.test.ts` + `test/mail-failure.test.ts`.

**New frontend route**: page in `pages/` (with `useDocumentTitle`) → lazy import + route inside the `RouteError`
pathless route in `app.tsx` → `frontend/Caddyfile` `@app` list (check-repo fails otherwise) → if an email links to it,
`docs/API.md` "Frontend pages the emails link to" (150). UI look: `/ui-change` + `design-lab.tsx` `looks`.

**New rate limit**: `rateLimits` entry in `middlewares/rate-limit.ts` → `routes.ts` → `docs/API.md` table (112; `check-repo.js` fails until it matches) and
`docs/DEPLOYMENT.md` "Rate limits" → `test/rate-limits.test.ts`.

**New audit action**: `auditActions` → `recordEvent(tx, …)` in the transaction → retention bucket in
`pruneAuditEvents` (`audit.ts`) if routine → frontend `activityActions` label → `test/activity.test.ts` →
Privacy Policy retention if it changes.

**New referral tag**: `src/app/metrics/sources.ts` `referralSources` → `frontend/src/pages/admin.tsx` `referralNames`.

**New env var**: `.env.sample` → `deploy/api.env.sample` → `docs/DEPLOYMENT.md` (Step 6 at 249, "Changing a setting"
487) → `test/env.ts` if tests need it → put it on the VPS (`/opt/ckauth/api.env`) before the deploy.

**New security header / CSP change**: `deploy/ckauth.caddy` (CSP line 35). Inline script changes need the new
`theme-init.js` hash there (the build prints it).

**Brand image change**: edit the SVG (`frontend/og-image.svg`, `frontend/brand/*.svg`) → `pnpm brand:images` →
commit the PNGs (check-dist compares the embedded SHA-256) → `docs/BRAND.md` "Brand files" (87).

## 7. Tests, checks and CI

**API tests** `test/` (run only via `pnpm test`, narrowed with a pattern; never `tsx --test` directly: it skips
`test/env.ts` and wipes the dev database). Helpers `test/helpers.ts`: `startApp` 17, `resetDatabase` 34, `Client` 46,
`createUser` 127, `signIn` 143, `lastMailTo` 151, `tokenFrom` 158, `findUser` 165, `signUp` 171, `sha256` 177,
`sessionsOf`, `mailsTo`. `createUser({role: 'admin'})` has no second factor, so `/admin` refuses it; `createAdmin()` has one and `signIn` types its code (`freshCode` first forgets the used one). Setup: `test/env.ts`, `test/global-setup.ts` (`prepareDatabase`), `test/database-url.ts`.

| Area | File |
|---|---|
| sign-up, sign-in, verify | sign-up, sign-in, verify-email |
| an admin's confirmation (sudo mode): the new session, its races | admin-confirm; the page's turns between tabs: `frontend/test/api.test.ts` |
| sessions, refresh, devices | session; a replaced token coming back: session-reuse |
| profile, avatar removal, self-delete, resend, change email | account |
| forgot/reset/change password | password |
| what a reset or change of password does to requests in flight, and to what was waiting | password-races (held compares, held row locks) |
| answering before the database is touched (forgot, resend, wrong password) | answer-first |
| sign-in counts, the known-browser cookie, the two mailing routes' counts | sign-in-limits |
| avatar upload | upload-avatar; photos deleted and tried again (a fake ImageKit over http): photo-deletions |
| emails that fail | failed-emails (the real Resend client on the fake network of `test/resend.ts`), mail-failure |
| every limiter | rate-limits, sign-in-limits, and both again with counts in a real Redis (`-redis`); Redis down: redis-down; starting late or restarting: redis-restarts; frozen (the 30 s check): redis-watch; production without `REDIS_URL`: redis-missing |
| expired sessions and email changes; when the prunes run | prune, prune-schedule |
| a crash's one log line | crash |
| admin endpoints | admin; audit log: activity; referrals: metrics |
| an admin's second factor | second-factor (sign-in, sudo, changing email or password, marks, races), second-factor-redis-down (lockout), totp (algorithm, encryption, key), manage-users (the real command on a real database); browser: e2e/admin-code |
| mail failures don't fail requests | mail-failure; email rendering: emails |
| OIDC tables: every check constraint, enum, cascade, the one-time code redemption race, ckauth_api access | oauth-schema |
| `/oauth/authorize`: every error path, redirect matching, prompt/max_age, consent, binding cookie, hostile input | oauth-authorize; seeded property tests (replay a failure with `FUZZ_SEED=<n> pnpm test:only oauth-authorize-fuzz`): oauth-authorize-fuzz |
| `/oauth/requests/*`: binding, expiry, disabled app, cross-site, strict body, single use and races, consent widening + event, freshness after sign-in, switch account, rate limit | oauth-consent |
| `/oauth/token`: client auth (basic, public, rotation), form rules, code exchange (one try, reuse → family revoked + event, races), refresh rotation, narrowing, theft by another app, grant re-check, pairwise sub, both limits, 503/500, prune | oauth-token |
| CORS, foreign origins refused before a code is spent, what another site can use up | oauth-browser-apps; a single-page app with `openid-client` and a cross-site form post in four browsers: e2e/oauth-browser-app.spec.ts (clear the fixture's X-Forwarded-For there, or chromium preflights) |
| `/oauth/revoke`, apps cut off by a password change or reset, and the races (forced with held row locks, `untilBlocked`) | oauth-revoke |
| `/auth/apps`: the list, disconnecting, its races with a refresh, a code exchange, an Allow, a second tab and the account's deletion | connected-apps; the card in four browsers: e2e/connected-apps.spec.ts |
| `/admin/apps`: who may, what may be entered, versions, secrets, what a change ends, events, mails | admin-apps; every address rule and 10,000 generated ones: app-addresses; the forced races of A19 and the deadlocks: oauth-app-locks (shared helpers: test/oidc-app.ts); in four browsers: e2e/admin-apps.spec.ts (e2e/admin.ts makes an admin) |
| `/oauth/logout`: changes nothing by itself, hints (forged, expired, wrong type), return addresses, the page's two calls, a sign-out racing a renewal | oauth-logout; the page in four browsers: e2e/oauth-logout.spec.ts |
| OIDC discovery, JWKS, signing key, `OIDC_ENABLED` switched off | oidc (`withSwitchedOffApp` builds a second app; it closes its own server, since `startApp`'s `after` also ends the db pool) |
| changing the signing key (spec 03): the planned steps and the leak through `openid-client`, bad `OIDC_EXTRA_PUBLIC_KEYS`, unusable keys at every endpoint, nothing private in logs or the command's output | oidc-keys (`restartWith(signing, extras)`) |
| RS256/ES256 per app (spec 09): both `openid-client` versions, key and algorithm mixing, old hints, discovery | oidc-rs256; keys: oidc-keys; the setting: admin-apps, e2e/admin-apps.spec.ts; the log's `limit`: request-logger |
| units | models, jwt-token, error-handler, request-logger; `test.todo` gaps: known-gaps |

**Frontend unit tests** `frontend/test/` (`cd frontend && pnpm test`): api, device, time, validation, oauth-scopes,
critical-css. **Browser tests** `e2e/` (`pnpm e2e`): sign-up.spec, sign-in.spec; `fixtures.ts`, `start-api.ts`,
`playwright.config.ts` (API :8090, preview :4180).

**`pnpm check:pr`** (`scripts/check-pr.js`) runs in order: api build → knip → audit → test types → test:coverage →
web build → web tests → web knip → web audit → `frontend/scripts/check-dist.js` → `scripts/check-repo.js` →
docs-artifact build (`DOCS_STRICT=1`) → no leftover `TODO(human)`.
- `check-repo.js` [83]: secrets in added lines; no `bcryptjs`; every `jwt.verify`/`jwtVerify` names `algorithms`;
  no `res.status(4xx/5xx).json(` in controllers; no `console.` in `src/` outside `src/scripts/` and `migrate.ts`;
  docs/API.md's rate-limit table = the limiters in every `routes.ts` (endpoint, limit, window, key, failures-only);
  committed docs never link to or name an ignored (local-only) file, and `build.js` bundles only committed docs;
  compares against `origin/main`; Caddyfile `@app` = app.tsx routes; `deploy/ckauth.caddy` keeps COOP off the sign-in
  chain (`/sign-in`, `/sign-up`, every `/authorize…` route), CORP `cross-origin` on `/email/*` and `/og.png`, and the
  `/index.html` → `/` 301 (`scripts/check-live-headers.js` checks the same live after each deploy); `deploy/backup.sh`'s `KEEP_DAYS` < the days in `legal.tsx`; schema.ts needs a drizzle/ change;
  warnings: code without DEVLOG, routes/models without API.md, pages/routes without `frontend/index.html`, and
  routes/schema/app.tsx/constants/rate-limit/check scripts without `.claude/CONTEXT.md`.
- Proof numbers: the home page's "How we know it's safe" ledger states `proofNumbers` (`home-copy.ts`: tests, linesCovered,
  verified). `check-pr.js`'s test step runs `scripts/checks/proof-numbers.js` on the `test:coverage` output: fails if a
  claim is above the measured value, more than 10% below it, or `verified` is over 45 days old. Tests: proof-numbers.test.js.
- OIDC coverage: `pnpm test:coverage` also writes `coverage/lcov.info` and runs `scripts/check-coverage.js`, which needs
  100% lines and branches in `src/app/oidc/` and `src/app/oauth/`.
- Rule 27 (docs/OIDC.md, no trusted / skip-consent flag): `scripts/checks/oidc-flags.js` (`scopeOf`, `flagReason`, `tokenize`,
  `findOidcFlags`), called from `check-repo.js`. It splits every identifier, name-like string, env key and SQL name into
  words and matches those, so camelCase and word order don't slip past; comments and prose are never read. Every rule
  runs in OIDC files (paths with oauth/oidc/openid/consent/connected-apps, `src/app/admin/`, `src/scripts/`, admin pages,
  `schema.ts`, `drizzle/*.sql`, `OIDC_*` env keys); elsewhere only consent/pkce/pairwise and auto-approve. Its own tests:
  `scripts/checks/oidc-flags.test.js` (`node --test 'scripts/checks/*.test.js'`, a `check:pr` step before check-repo).
- Public addresses and CORS (spec 02, R1, R2, R9): `scripts/checks/oidc-routes.js`, called from `check-repo.js`; `oidc-routes.test.js`
- What each spec hands to the next: `scripts/checks/specs.js` (a built spec needs "What building it taught", an unbuilt one "Carried forward"), called from `check-repo.js`; `specs.test.js`
  breaks the real files. `caddy.test.js` runs both real caddy files in front of a stand-in api, only when `caddy` is on the PATH or
  in `CADDY_BIN` (skipped otherwise); `live-headers.test.js` and `live-limits.test.js` break a stand-in site for `check-live-headers.js` and `check-live-limits.js` (API deploys only).
- Proof (spec 07): `scripts/checks/oidc-proof.js` (every rule in OIDC.md's "Proof of the rules" and every spec row in OIDC-PROOF.md
  names a test that exists and runs; renaming a test means renaming it there), `unlimited-routes.js` (every route without a limiter before its
  handler, listed by router, method and path with its reason; no `.use()` on a router but admin's guard; `src/app/index.ts` mounts only
  its `MOUNTS`, each router from a `routes.ts` that was read, so a new mount is added there;
  a router is made as `export const xRouter: Router = express.Router()` and never handed to a function or used in another file), both called from `check-repo.js`; `proof-answers.js` (reads CodeQL's SARIF; what counts as an explained finding or a known conformance failure).
- Backups: `deploy/backup.sh` (dump → restic upload → cleanup by date → check → heartbeat); tests with stand-in commands in
  `scripts/checks/backup.test.js`.
- Log messages: `scripts/checks/log-messages.js`, called from `check-repo.js`; `log-messages.test.js`. Fails on a logger message in
  `src/` that isn't fixed text of letters and spaces (60 at most: the monitoring drops the rest), on a log call through an unknown
  name, and when a message an alert reads (`ALERTED`) is no longer logged at its level.
- Certificate: `scripts/checks/certificate.js` (the quarter-of-lifetime rule) + `scripts/check-live-certificate.js`;
  `certificate.test.js`. `deploy.sh`: `scripts/checks/deploy.test.js`, with stand-in `docker` and `mv`.
- Session length: `scripts/checks/session-length.js`, called from `check-repo.js`; `session-length.test.js`. Fails when
  `legal.tsx` (twice) or `sign-in.tsx` states other days than `REFRESH_TOKEN_EXPIRY` in `deploy/api.env.sample`, or is reworded
  so the pattern no longer matches.
- `security.txt` (RFC 9116): `scripts/checks/security-txt.js`, called from `check-repo.js`; `security-txt.test.js`. Fails when
  `frontend/public/.well-known/security.txt` misses a field, expires within 30 days or is over a year out. `frontend/Caddyfile`
  serves it as `text/plain`. `repo.yml`'s Monday run notices the expiry (GitHub stops it after 60 quiet days).
- Deploys can't go backwards (spec 08, B11): `deploy.yml`'s "Refuse to go backwards" step, before the upload, runs
  `scripts/deploy-direction.js` (rules in `scripts/checks/deploy-direction.js`, tests beside it, which also run the step as
  written). `api.yml` and `web.yml` pass `rollback`. The run must be on `main` and contain the server's `API_TAG`, `WEB_TAG`
  and `/opt/ckauth/.last-run` (the last run's commit, written by the step before the upload; `LAST_RUN_ABSENT` when there is none);
  an image other than the run's own needs a deliberate rollback.
- After a restore: `deploy/after-restore-oidc.sql` and `-no-events.sql` (run by hand as the owner; they leave the transaction
  open and only read `audit_events`), run from the files by `test/after-restore.test.ts`. A new table that holds something a
  person can withdraw or an admin can switch off goes into both.
  A false positive: fix the detector and add the name to the test's "left alone" list; never add an exemption.
- `check-dist.js` [133+]: title 50–60 chars with "sign-in", description 140–160, OG tags, one h1, prerendered home,
  empty app.html shell, robots/sitemap (no named crawler group), `llms.txt` (written by `prerender.js` through `scripts/llms-txt.js`; its "doesn't do yet" section is hand-written), maker Person in JSON-LD, og.png 1200×630, brand PNG hashes, no render-blocking CSS/JS, size budgets
  (`budgets` near line 18: initialJs 127 KiB, homeHtml 19.25 KiB), critical-CSS coverage, no dev pages shipped.

**CI** `.github/workflows/`: `api.yml` / `web.yml` (path filters at line 5) → reusable `deploy.yml` →
`deploy/deploy.sh` on the VPS. `proof.yml` (pull requests touching the code, Wednesdays, by hand; no secrets, no deploy) →
`scripts/proof/`: `breaks.js` + `break-list.js` (each rule taken out: its test must fail; the `find` texts must match the code),
`log-search.js`, `stryker.config.js` + `mutation-score.js` + `survivors.js` (a surviving change is killed or explained; `STRICT` files; on a pull request only when `mutation-needed.js` says so; a new file in `src/app/oauth/` goes into a part of `proof.yml`'s matrix, a new `oauth*`/`oidc*` test onto `stryker.config.js`'s list),
`codeql.js` (counts the SARIF files the analyze step writes, not GitHub's alert list; the job turns diff-informed analysis
off, or a pull request is judged on its changed lines only), `zap.js`, `site.js` (the built app behind the real Caddy files), `conformance.js`. Big counts by env: `RACE_ROUNDS`, `FUZZ_CASES`,
`TEST_LOG_LEVEL`. Its `e2e` jobs are the only CI run of the browser suite, one per Playwright project (text report only on
failure, never traces). `perf.yml` weekly → `scripts/perf/`, then `scripts/check-live-certificate.js` on the live site (run even if measuring failed). `repo.yml` (every pull request, Mondays, by hand) →
`scripts/checks/*.test.js`, then `check-repo.js`; no install, so a check may use only node's own modules.

## 8. Docs map

| Question | Doc (line) |
|---|---|
| Endpoint contract, response format, errors, rate-limit table | `docs/API.md`: Basics 29, rate limits 113, email-link pages 157, endpoints 172, metrics 673, Sign in with CKAuth 696, admin 967, health 1203, flows 1225 |
| Production, VPS, deploy, rollback, secrets, backups | `docs/DEPLOYMENT.md`: how it works 53, first-time setup 117, everyday ops 497 (deploy 501, rollback 516, settings 531, OIDC runbooks 652, migrations 771, admins 781, logs 856, restore 886), troubleshooting 1150, reference 1206; off-site backups (restic → R2, `/opt/ckauth/backup.env`) in step 10, 423 |
| SSH, GitHub deploy keys | `docs/VPS-ACCESS.md` |
| OIDC design (being built, Beta) | `docs/OIDC.md`: decisions 24, flow 56, tokens 167, endpoints 217, storage 233, the 33 security rules 247, code impact 307 |
| Adding Sign in with CKAuth to an app | `docs/OIDC-GUIDE.md` (quickstarts, every error and limit); change it with `src/app/oauth/` |
| The OIDC launch: checklist, alerts, legal wording, steps | `docs/OIDC-LAUNCH.md`; runbooks and restore repair in `docs/DEPLOYMENT.md` 652 and 886 |
| Reporting a security problem | `SECURITY.md`, `frontend/public/.well-known/security.txt` |
| A term | `docs/GLOSSARY.md` (sections: web 21, security 80, OIDC 160, database 280, server 328, frontend 388, hosting 428, logs 491, email 527, SEO 541, legal 630) |
| SEO scores, tests, plan | `docs/SEO-AUDIT.md` (tests 51, plan 168) |
| Name, colours, voice, brand files | `docs/BRAND.md` (colours 40, files 87, emails 120) |
| Why something is the way it is | `LEARNINGS.md` (passwords 13, tokens 22, enumeration 42, email verification 51, concurrency 68, uploads 79, tooling 87, testing 134, performance 190, logging 220, SEO 229, languages 244, frontend UX 254, process 282) |
| When something changed | `DEVLOG.md` (dated entries, history only) |
| What's next | `ROADMAP.md` ("Next up", then "Future scope") |
| Setup, scripts, structure for humans | `README.md` |
| Skills | `.claude/skills/ship-pr/SKILL.md` (commit/PR), `.claude/skills/ui-change/SKILL.md` |

## 9. Traps

- The home page's size budgets in `frontend/scripts/check-dist.js` are tight (about 0.25 KiB of headroom on 7 Nov 2026):
  new code on the home page's first load can fail the build.
- **Work after the answer** (`src/utils/background.ts`): forgot-password, resend and a wrong password's event run after the response. A test
  must wait for `settled()` before asserting that something was (or wasn't) written or mailed; `Client.request` and `resetDatabase` already do.
  Awaiting a `Client` request while the test holds a lock that the background work needs will hang: start it, then await after the transaction.
- **A password compared is not a password still current:** every write the right password allows must be conditional on the compared hash
  (`where password = …`, or `withFactor`).
- **An admin's codes** (spec 06): a wrong code is `403 MFA_INVALID`, and the frontend tells the many `403`s apart by `code`, never by text. `sign-in`'s
  failures-only limiters skip answers sent after the password was accepted (`res.locals.passwordAccepted`). A new way to start a session must decide
  its `mfaVerifiedAt`; `startSession` refuses an account with a second factor when it's null.
- Sign-up writes no audit event on purpose (dropped 6 Nov 2026); every other account change does (§2, Audit column).
- `handleSignin` sends the verification mail again for an unverified user (line ~176), not only sign-up.
- Admin delete mails only verified users; admins can't delete admins or themselves (controller line ~190).
- `/dev/*` exists only when `NODE_ENV !== 'production'`; `/dev/outbox` also needs `MAIL_TRANSPORT=memory`.
- Sign in with CKAuth's routes exist only when `OIDC_ENABLED` is exactly `true` (tests set it in `test/env.ts`); unset or
  anything else is a 404, not a 503. Seven exact addresses reach the api without `/api`, listed three times: `@oidc` in
  `deploy/ckauth.caddy`, `frontend/vite.config.ts` (dev and e2e) and `publicOidcRoutes` in `src/app/index.ts` (no json parsing
  there). `scripts/checks/oidc-routes.js` compares them. A new public address goes in all three; other `/oauth/…` routes stay under `/api`.
- `src/db/index.ts` gives every connection its own `error` listener on the pool's `connect` event: the pool listens
  only while a connection is idle, so a connection Postgres drops during a `db.transaction()` would otherwise crash the
  API. It also gives up on a connection after 10 s.
- The API's pool stops a statement after 30 s (a wait for a lock counts). The timeouts are `pg`'s `statement_timeout` and
  `lock_timeout` fields, not `options`: an `options` in `DATABASE_URL` would replace the config's.
- A log message is fixed text of letters and spaces, with the details as fields; one an alert reads is listed in
  `scripts/checks/log-messages.js`. An unhandled rejection ends the process (`crash.ts`), so every promise made in a timer has a
  rejection handler (`.then(done, failed)`, never a bare `.finally`).
- Errors are logged through `errorSerializer` (`logger.ts`), an allow-list, set on both the base logger and pino-http
  (which otherwise puts pino's default back on its child): never log an error's values another way, e.g. `{err, params}`.
- `src/db/index.ts` pins `TimeZone=UTC` on every connection: the account tables' timestamps have no zone, and
  `auth_time` is read from `sessions.created_at`.
- `/oauth/authorize` answers with redirects, not JSON or `ApiError`s: test it with `Client.navigate()` (`test/helpers.ts`,
  manual redirects, gives `location`). Express's `res.redirect` runs the URL through `encodeurl`, which rewrites non-ASCII
  and stray `%` in a registered redirect uri, so M6 registration must accept ASCII-only URIs with valid percent-encoding
  and no `code`/`state`/`iss`/`error` in their query.
- `resetDatabase()` (`test/helpers.ts`) truncates without CASCADE on purpose, so a new table with a foreign key to
  `users` or `oauth_clients` must be added to its list, or every test fails with "cannot truncate a table referenced
  in a foreign key constraint".
- Production stack lives in `/opt/ckauth`, not `~/Authentication` (that's just a clone) on the VPS.
- The user's dev server is on 8080; use `PORT=8081` for manual runs. Docker commands hang locally: probe ports instead.

## 10. Maintaining this file

Rules learned from building it (the first draft was a plain file list and failed every test task):
- **Index couplings, not files.** The cost is finding every file one change touches; §2 and §6 are the point of this
  file. A new endpoint, table, route or check updates them.
- **Don't repeat CLAUDE.md.** It's loaded every session; duplicated rules cost tokens twice and drift apart.
- **Symbols first, lines second.** Lines are hints; keep the symbol name next to every line number.
- **Only what stays true.** §9 holds traps, never "in progress" notes: those go stale with the next commit (one did, 7–11 Nov 2026).
- **Test it:** pick a real task, answer "which files?" from this file alone, then grep to see what it missed.

Regenerate the tables:
```bash
grep -nE 'public async handle' src/app/*/controller.ts              # §2 handler lines
grep -nE 'recordEvent\(|send[A-Z][A-Za-z]+Mail\(' src/app/*/controller.ts src/scripts/*.ts   # §2 audit + mail
grep -nE "^### \`" docs/API.md                                      # §2 API.md lines
grep -nE '^export ' -r src frontend/src | sed 's/{$//'              # §3/§5 symbols
grep -nE '^function [A-Z]|^export function [A-Z]' frontend/src/pages/*.tsx   # §5 page sections
grep -nE '^#{2,3} ' docs/*.md LEARNINGS.md DEVLOG.md                # §8 doc lines
git ls-files | xargs wc -l | sort -n | tail -30                     # file sizes
```

## 11. Subsystem details

Moved here from CLAUDE.md on 11 Nov 2026, word for word, so the file loaded every session holds only the rules (CLAUDE.md →
"Where things live" keeps one line per rule). Read the bullet for the part you're changing.

**Test setup.** (`test/`, Node's built-in `node:test` run through `tsx`, no test framework): one file per area (`sign-up`, `verify-email`, `sign-in`, `session` (incl. the device list), `session-reuse` (a replaced refresh token coming back), `password-races` (a password reset or changed while another request is in flight), `answer-first` (forgot, resend and a wrong password answer before the database work), `sign-in-limits` (the counts and the known-browser cookie), `account` (profile, avatar removal, self-delete, resend, change email), `mail-failure` (every mail-sending endpoint still answers when its mail fails: any address at `@mail-fails.test` fails in memory mode), `password`, `upload-avatar`, `rate-limits`, `admin`, `activity` (every audit event, the rollback guarantee, `/admin/activity`, pruning), `metrics` (referral tags, the visit counter, sign-up sources, the stats' `referrals`), `redis-down`, `health`, `cross-site` (writes from another origin or as a form body are refused)), plus unit tests for the Zod models, JWT helpers, error handler and `request-logger` (route templates, the allow-list, log levels), and `known-gaps.test.ts` (a `test.todo` for each known gap in `README.md` → "Known limitations" that a test can describe). `pnpm test:coverage` fails below 95% lines / 83% branches / 85% functions; CI runs it (`api.yml`, with a Postgres service) before building an image. Frontend unit tests (`frontend/test/`, run by Node directly) cover `validation.ts`, `device.ts`, `time.ts`, `oauth-scopes.ts`, `scripts/critical-css.js` and `api.ts`'s single-flight refresh and session-ended signal. **Browser tests** (`e2e/`, Playwright, `pnpm e2e`; sign-up and sign-in so far, not in CI yet): `playwright.config.ts` starts the API on 8090 through `e2e/start-api.ts` (its own `ckauth_e2e` database made by `prepareDatabase` from `test/global-setup.ts`, `MAIL_TRANSPORT=memory`, no Redis) and `vite preview` on 4180, and runs chromium, firefox, webkit and a Pixel 7 project. `e2e/fixtures.ts` gives each test a fake `X-Forwarded-For` (so per-IP limits don't trip), a fresh `email`, a `verifiedUser` and an `inbox` that reads the dev-only `GET /dev/outbox?to=` (404 unless `MAIL_TRANSPORT=memory`). Every integration test drives the real Express app over HTTP against separate `ckauth_test_1` to `_4` databases (four files run at once; `claimTestDatabase` in `test/database-url.ts` takes a free one with an advisory lock held until the process ends, never by `NODE_TEST_WORKER_ID`, which two running files can share), which `test/global-setup.ts` creates and migrates; `TEST_DATABASE_URL` overrides it. `test/env.ts` fixes the environment first: `MAIL_TRANSPORT=memory` keeps mails in `outbox` (`src/utils/mail.ts`) so a test reads the link a user would click, no Redis (fresh in-memory rate limits per file; `rate-limits-redis`, `sign-in-limits-redis` and `redis-restarts` count in a real one through `test/redis.ts`, which `redis-watch` puts a proxy in front of, `TEST_REDIS_URL` overrides its address), no ImageKit, fixed secrets, `LOG_LEVEL=silent`. Helpers in `test/helpers.ts`: `Client` (cookies, plus its own IP per client so per-IP limits behave), `createUser`, `signIn`, `signUp`, `lastMailTo`, `tokenFrom`, `findUser`, `sessionsOf`. Call `startApp()` at a test file's top level, never inside a hook. Output goes through `test/quiet-reporter.ts`: one summary line when everything passes, full detail for each failure plus the stderr of its file, and every `todo` (known gap) and skipped test by name; `CI=1` (set by GitHub Actions) gives Node's full spec output instead. `pnpm test <file>` does not narrow the run (the file is added to the full glob); use `pnpm test:only`. Two runs at once (two sessions) are safe but slower: each file waits until a database is free. A new endpoint or rule gets tests in the same change, and a check that can't fail proves nothing: break the code once and watch the test fail.

**Layout, area by area.**

- `src/app/auth/routes.ts`: route → middleware → `authController.handleX.bind(authController)`
- `src/app/auth/controller.ts`: `AuthController` class, one `handleX` method per endpoint
- `src/app/auth/models.ts`: Zod schemas named `<thing>PayloadModel`
- `src/app/auth/middleware.ts`: `authenticateToken` (sets `req.user`, including `role`, and `req.sessionId`, read from the database on every request; 401 once the token's session row is gone; rejects unverified users) and `authorizeRoles(...roles)` (403 unless `req.user.role` is listed; always after `authenticateToken`)
- `src/app/auth/utils/sessions.ts`: `startSession(executor, userId, req, mfaVerifiedAt)` is the only way to start a session (one `sessions` row per device, max 10 per user, the access token carries its `sid`); `setSessionCookies`/`clearSessionCookies`; `endBrowserSession` is the one sign-out (by token hash **or** the refresh token's signed `sid`, so a cookie another tab just replaced still signs out). A replaced token coming back to `/refresh`, sign-in, verify or an admin's confirmation ends its session (`endReusedSession`), except the previous one for 60 s. Ending a session = deleting its row. `user-columns.ts`'s `safeUserColumns` is the one list of user fields a client may see (`req.user`, profile edits, the admin list); select through it, never by hand. `users.refresh_token`/`reauthenticated_at` are unused leftovers kept for rollbacks; sudo mode lives on `sessions.reauthenticated_at`
- `src/app/auth/utils/constants.ts`: `userRolesEnum` (`user`, `admin`) is the single source of the role values; `schema.ts`'s `user_role` Postgres enum and the Zod models are built from it. `PASSWORD_HASH_ROUNDS` lives here too
- `src/app/admin/`: same layout as `auth/` (routes, controller, models, `middleware.ts` with `requireRecentReauth`), mounted at `/admin`; `router.use(authenticateToken, authorizeRoles('admin'), requireSecondFactor)` guards every route, reads included. Endpoints: stats, users (paged, `?search=`), `reauth` (sudo mode), invite (`POST /users`, a 72-hour set-password link through the reset flow) and delete (emails a verified user). Admins can't delete themselves or other admins through the API. `GET /activity` reads the audit log (filters `?action=`, `?userId=`; never returns IPs)
- `src/app/metrics/`: `POST /metrics/visit` (no auth) counts visits from our own tagged links (`?ref=x`) in `referral_visits`, one counter per tag per day, with no IP, cookie or user. `sources.ts`'s `referralSources` is the only list of tags and `normalizeRefSource` the only way in: unknown tags are dropped, never stored. Sign-up's optional `ref` sets `users.signup_source` on insert only. The frontend half is `frontend/src/lib/referral.ts` (`captureReferral()` in `main.tsx`)
- **Audit log:** `audit_events` (`schema.ts`), written only through `recordEvent(tx, req, event)` (`src/app/auth/utils/audit.ts`) with the transaction that makes the change, so the row commits or rolls back with it; failures with nothing to roll back (`sign_in_failed`, `admin_reauth_failed`) use `db`. Actions are `auditActions` in `constants.ts`. The table is **append-only in the database**: triggers (`20261107063859_audit_events_append_only`) refuse `UPDATE` always and `DELETE`/`TRUNCATE` outside `withAuditMaintenance` (`audit.ts`; `seed:activity --clear` and the tests' `resetDatabase`, as the owner), and in production the API connects as **`ckauth_api`** (`20261107081824_api_database_role`), which has only `SELECT`/`INSERT` on `audit_events` and can't drop triggers. Pruning calls `prune_audit_events()`, a `SECURITY DEFINER` function with the retention periods written in (keep them equal to `audit.ts`'s constants). `ensure_api_role()` (re)creates the role and its grants; `migrate.ts` runs it on every deploy and sets the role's password from `API_DB_PASSWORD`. Never edit or delete an event any other way, and a new append-only table needs its own `REVOKE` in `ensure_api_role()`. An event that writes on every call needs a rate limit on its endpoint (`PATCH /auth/me` has one for `profile_updated`), or one session can flood a year-long table. Actor and target are plain ids (no foreign keys) so rows outlive accounts; a deleted account's email goes in `details`. `pruneAuditEvents` (90 days for `sign_in`/`sign_in_failed`/`admin_reauth`, a year for the rest; the Privacy Policy states both) runs at start-up and daily from `src/index.ts`. `src/scripts/seed-activity.ts` fakes data for development
- `src/scripts/manage-users.ts` (`pnpm admin …` locally, `docker exec ckauth-api-1 node dist/scripts/manage-users.js …` on the VPS, from any folder; `~/Authentication` there is only a git clone, the stack is `/opt/ckauth`): the only way to make, demote or delete an admin, on purpose (see `docs/DEPLOYMENT.md`, "Admins"). `mfa <email>` is the only way to set up or replace an admin's second factor; it asks for a code, so it needs `docker exec -it`
- `src/app/middlewares/`: cross-cutting Express middleware (error handler, uploads, `rate-limit.ts`, `request-logger.ts`: pino-http, mounted first, one line per request at a level from `logLevelFor`, `X-Request-Id` on every response; the error handler hands 5xx errors to it as `res.err`). Every endpoint that checks a password, sends an email or takes a single-use token gets a limiter in `routes.ts`, keyed per IP, email, known browser or user; keep `docs/API.md`'s rate-limit table in sync
- `src/utils/`: `ApiError`, `ApiResponse`, `logger.ts` (the one pino logger: JSON lines always, `LOG_LEVEL`, default `info`; `pnpm dev` pipes it through pino-pretty; `errorSerializer`, the allow-list every logged error goes through, tested in `test/log-errors.test.ts`), `mail.ts`, `imagekit.ts` (third-party clients live here). `mail.ts` has a `MAIL_TRANSPORT=memory` switch for the tests; production never sets it
- Emails are three files: `emails.ts` (what each says, as data), `email-layout.ts` (one HTML layout for all, with dark mode: `prefers-color-scheme` plus Outlook's `[data-ogsc]`; Gmail ignores both and recolours on its own, so the light palette must survive inversion) and `mail.ts` (sending). Icons are PNGs in `frontend/public/email/`, rendered from `frontend/email-icons/*.svg`, which `frontend/scripts/email-icons.mjs` builds from lucide (Gmail strips SVG). The design is "spotlight" (a tinted top with a big centred icon and title, a pill button); the colour theme is `midnight` (the site's own slate and ember, picked 6 Nov 2026); `emailThemes` stays a list so a new candidate can be compared on `/dev/emails`
- `scripts/perf/` (`measure.js`, `report.js`) + `.github/workflows/perf.yml`: weekly real-world speed measurement of production, results on the orphan `perf-data` branch; read-only against production
- `src/app/dev/routes.ts`: development-only routes (email previews, and `/dev/outbox` for the browser tests), mounted only when `NODE_ENV` isn't `production`; `frontend/src/pages/dev-emails.tsx` (`/dev/emails`) shows them. `check-dist.js` fails a build that ships it, and `check-repo.js` leaves `/dev/` routes out of the Caddyfile comparison
- `frontend/src/components/oauth-consent.tsx`: the Sign in with CKAuth consent screen (`docs/OIDC.md`, step 4), drawn in `AuthShell` with its `badge` prop. The card design, picked 25 Nov 2026 over a two-tile "handshake" and a one-sentence "Continue as …" (both deleted). Every name can be at its database maximum without breaking a 320 px screen: the title takes `AuthShell`'s `titleClassName="wrap-anywhere"`, scope values wrap instead of truncating, and app and person names are isolated (`\u2068…\u2069` / `<bdi>`) for right-to-left scripts. The preview's three "Stress:" samples are those cases. `lib/oauth-scopes.ts`'s `describeScopes` turns scopes into rows (fixed order, throws on an unknown scope). `beta-badge.tsx` (`BetaBadge` + `BetaNote`, the explaining line) goes on every OIDC page and nowhere else. `pages/dev-oauth-consent.tsx` (`/dev/oauth-consent`, beside `/dev/emails`) previews it with sample apps until the `/oauth` endpoints exist; `check-dist.js` fails a build that ships it
- `src/db/schema.ts` → migrations in `drizzle/`; `src/db/migrate.ts` applies them in production
- `frontend/src/lib/api.ts`: the only place that calls `fetch`; `/api` prefix, `credentials: 'include'`, single-flight refresh on 401 for `authed` requests. Requests whose answer changes the session's cookies (`COOKIE_CHANGES`) take turns between tabs (`inTurn`, the Web Locks API, 5 s at most); a new endpoint that sets or clears them is added there
- `frontend/src/components/resend-email.tsx`: "resend the verification email" (sign-up's inbox screen, unverified sign-in, expired verify link), with the API's 60 s cooldown as a countdown. `avatar-cropper.tsx`: crops a picked photo (up to 15 MB) to a 512 px JPEG in the browser before upload, behind a round mask (the corners are still saved, dimmed, for the square full-size viewer). `lib/time.ts` (`timeAgo`) for relative times
- `frontend/src/lib/api.ts`'s `onSessionEnded`: fires when a refresh fails for a browser that had a session (anything but `"code": "NO_SESSION"`; `SESSION_RENEWED`, another tab won the race, is retried first, and a failed refresh never calls `/auth/logout`); `auth.tsx` turns it into `sessionEnded`, which the sign-in page explains
- `frontend/src/components/avatar-lightbox.tsx`: every avatar that may have a photo (dashboard, `/admin`); with a photo it's a button opening a Radix `Dialog` that grows the photo into a big rounded square (tap anywhere or Escape closes it)
- `frontend/src/components/ui/`: shadcn components (edit freely, they're ours); `form.tsx` (fields, password reveal and strength), `auth-shell.tsx`, `brand.tsx`. No illustrations: backdrops are CSS only (`.bg-grid`, `.bg-wall` in `index.css`), and any themed art must stay original (no copyrighted art). Colours are tokens in `src/index.css`; `dark:` follows the `.dark` class set by `lib/theme.tsx` and `public/theme-init.js`
- `frontend/src/lib/design-lab.tsx` + `components/design-lab-panel.tsx`: dev-only switcher for comparing candidate designs on the real pages (Alt+1…9, Alt+T, `?look=<id>`). The panel hides while `looks` has one entry. Production always renders the first look
- `frontend/src/pages/home.tsx` + `home-copy.ts`: the landing page, written for anyone running a website or app (examples span shops, clinics, startups and communities) and built to turn visits into sign-ups: one primary CTA, repeated, with the "no card required" reassurance under it. Every word is in `home-copy.ts` (English only; Hindi was removed on 7 Nov 2026, and a translation that comes back must load on demand, not in the first-load bundle); the source copy and its writing rules are in `frontend/content/landing-page.md`
- `frontend/src/lib/use-form.ts` + `validation.ts`: every form's state, inline errors (mirroring `models.ts`) and API error → field mapping
- `frontend/src/pages/legal.tsx`: the Privacy Policy (`/privacy`) and Terms (`/terms`). Every statement in them describes what the code does today (stored fields, cookies, rate-limit counters, processors, backup retention), so a change to any of those must update the policy in the same change, and bump its date
- `frontend/src/pages/admin.tsx` + `lib/admin.ts`: the `/admin` page (stat tiles, the referral card (hidden until a `?ref=` tag has a visit; tag names in `referralNames`), search, one card per user, an "invite a user" card that opens the form, two-click delete) for admins only (`Admin` checks the role, inside `RequireAuth`). `ReauthProvider` there catches `REAUTH_REQUIRED` (`ApiRequestError.code`), asks for the password once in a Radix `Dialog` (focus trap, scroll lock, focus return) and retries the action. `reset-password.tsx` shows "Choose your password" for `&invite=1` links
- `frontend/src/pages/`: one file per route; routes for email links are fixed by the API (`/verify-email`, `/reset-password`, `/sign-in`, `/forgot-password`). `/confirm-email` (email change) confirms only on a button press, never on load, because mail scanners open links. Each page sets its tab title with `useDocumentTitle()`
- `frontend/src/app.tsx`: the routes and provider tree, shared by `main.tsx` (browser) and `entry-server.tsx` (build). Every page except home is lazy-loaded. A new route must also go in the `@app` list in `frontend/Caddyfile`, and inside the pathless route that carries `errorElement: <RouteError />` (`pages/route-error.tsx`), so a crash keeps the header. `main.tsx` reloads once on `vite:preloadError` (a tab older than the deploy)
- `frontend/src/components/layout.tsx`: the skip link, `<ScrollRestoration />`, and focus moved to `<main>` on every route change; `AuthShell` moves focus to its heading when a page swaps views. The header renders the signed-out buttons until `/auth/me` answers (never a blank), and on phones shows only the one of Sign in / Sign up you're not on
- **SEO / prerender:** `pnpm build` also renders `/` in Node (`scripts/prerender.js`) into `dist/index.html`, and writes `dist/app.html`, the empty shell every other route gets. So anything the home page renders must work without `window`/`document`, and must render the same on the first client pass: no theme-, auth- or date-dependent markup, since React doesn't fix mismatched attributes when it hydrates. Only `/` is indexed (`public/robots.txt`, `sitemap.xml`); the meta/OG tags are in `index.html`, and the brand images are SVG sources rendered by `pnpm brand:images` (`scripts/brand-images.mjs`, Chromium through Playwright, so CSS variables and Inter work; `class="light"` switches the theme): `og-image.svg` → `public/og.png` (link previews, dark) and `docs/brand/ckauth-{dark,light}.png` (README banner, GitHub social preview); `brand/icon.svg` → `public/apple-touch-icon.png`, `icon-{192,512}.png` (in `public/manifest.json`) and the social avatars; `brand/social-header.svg` → the X and LinkedIn headers in `docs/brand/social/`. Each PNG stores its source's SHA-256 in a `tEXt` chunk, and `check-dist.js` fails when `og.png` or an app icon is older than its SVG. `docs/BRAND.md` lists them all. The build also inlines `public/theme-init.js` into both pages (the CSP allows it by the SHA-256 hash in `deploy/ckauth.caddy`; the build fails with the new hash if they differ) and inlines into the home page only the CSS it uses (critical CSS, `scripts/critical-css.js`): the rules whose classes appear in its markup or first-load JS. The full sheet is preloaded in `<head>` and linked at the end of `<body>`; module scripts wait for it, so React hydrates only once every class is styled, which is what keeps lazy UI (the user menu) and in-app navigation styled. `check-dist.js` fails if a class in the home markup lost its rule, or the full sheet isn't linked or preloaded, and prints the page's CSS/markup split. When a budget is tight, read that split before naming a cause, and never inline the whole sheet again. Signed-in-only UI that pulls in big libraries (like `user-menu.tsx`) is lazy-loaded
- `Dockerfile` (api image), `frontend/Dockerfile` + `frontend/Caddyfile` (web image: internal static server on :8080, no TLS; app routes → `app.html` + `noindex`, unknown paths → real 404)
- `deploy/compose.yml` (CKAuth stack; `db` only on the `internal` network, `api`/`web` also on the external `edge` network), `deploy/deploy.sh` (runs on the VPS), `deploy/ckauth.caddy` (public routing + security headers), `deploy/edge/` (shared proxy)
- `.github/workflows/api.yml`, `web.yml` → reusable `deploy.yml`
