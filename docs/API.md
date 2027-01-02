# API Reference

Everything a client needs in order to use the Authentication API. New to some of the terms (endpoint, status code, `httpOnly` cookie, refresh token)? They're defined in the [glossary](GLOSSARY.md).

- **Base URL (production):** `https://ckauth.chiragdev.com/api`. The proxy strips `/api`, so `POST https://ckauth.chiragdev.com/api/auth/sign-in` reaches `POST /auth/sign-in`.
- **Base URL (local):** `http://localhost:8080`, or `http://localhost:3000/api` through the frontend's dev proxy.
- **Endpoints** are under `/auth`, and the [admin endpoints](#admin-endpoints) under `/admin`.
- **Request bodies** are JSON (`Content-Type: application/json`), except avatar upload, which is `multipart/form-data`.

---

## Contents

- [Basics](#basics): response format, authentication, errors
- [Frontend pages the emails link to](#frontend-pages-the-emails-link-to)
- **Endpoints**
  - [Sign up](#post-authsign-up) · [Verify email](#post-authverify-emailtoken) · [Sign in](#post-authsign-in) · [Refresh](#post-authrefresh) · [Log out](#post-authlogout)
  - [Resend verification email](#post-authresend-verification)
  - [Get current user](#get-authme) · [Edit profile](#patch-authme) · [Change email](#post-authchange-email) · [Confirm new email](#post-authconfirm-emailtoken) · [Upload avatar](#post-authupload-avatar) · [Remove avatar](#delete-authavatar) · [Delete account](#delete-authme)
  - [List devices](#get-authsessions) · [Sign out a device](#delete-authsessionsid) · [Sign out other devices](#delete-authsessions)
  - [List connected apps](#get-authapps) · [Disconnect an app](#delete-authappsclientid)
  - [Forgot password](#post-authforgot-password) · [Reset password](#post-authreset-passwordtoken) · [Change password](#post-authchange-password)
- [Metrics](#post-metricsvisit): count a visit from a tagged link
- [Sign in with CKAuth (Beta)](#sign-in-with-ckauth-beta): [discovery](#get-well-knownopenid-configuration) · [signing keys](#get-well-knownjwksjson) · [authorize](#get-oauthauthorize) · [calling from a browser](#calling-from-a-browser-cors) · [the pending request: consent](#the-pending-request-consent-and-sign-in)
- [Admin endpoints](#admin-endpoints): [stats](#get-adminstats) · [list users](#get-adminusers) · [activity log](#get-adminactivity) · [confirm password](#post-adminreauth) · [invite user](#post-adminusers) · [delete user](#delete-adminusersid) · [apps](#apps)
- [Health](#get-health): for an uptime monitor
- [Typical flows](#typical-flows)

---

## Basics

### Response format

Every response has the same shape.

**Success**

```json
{
  "success": true,
  "message": "User signed in successfully",
  "data": { "id": "7a95b874-5c81-4cf8-8c88-33f6015c7aa5" }
}
```

`data` is `null` when there is nothing to return.

**Error**

```json
{
  "success": false,
  "message": "Invalid email or password"
}
```

A few errors also carry a **`code`**, a stable name for the reason that a client can act on without reading the message (messages are written for people and may change). The ones about signing in, changing the email or password, and the admin pages: `MFA_REQUIRED`, `MFA_INVALID`, `MFA_LOCKED` and `MFA_UNAVAILABLE` ([sign-in](#post-authsign-in)), `MFA_ENROLL_REQUIRED` ([admin endpoints](#admin-endpoints)) and `REAUTH_REQUIRED` ([`POST /admin/reauth`](#post-adminreauth)). Others are listed with their endpoint.

```json
{ "success": false, "message": "Confirm your password to continue", "code": "REAUTH_REQUIRED" }
```

### Request IDs

Every response, success or error, carries an **`X-Request-Id`** header: a random UUID (a 36-character unique identifier) for that one request. The API's logs and the [activity log](#get-adminactivity) record the same ID, so quoting it when reporting a problem finds exactly that request's [log lines](GLOSSARY.md#logs-and-monitoring). The API always makes its own; one sent by a client is ignored.

```
X-Request-Id: f9de846b-2052-4ccb-9665-c5a63edc764e
```

### Authentication

Sessions use two **`httpOnly` cookies** that the API sets on sign-in and on email verification. Your code never reads, stores or sends tokens by hand.

| Cookie | Purpose | Lifetime |
|---|---|---|
| `access_token` | Proves who the user is on every request | Short (`ACCESS_TOKEN_EXPIRY`, e.g. 15 min) |
| `refresh_token` | Gets a new access token when the old one expires | Longer (`REFRESH_TOKEN_EXPIRY`, 7 days in production) |

A third cookie, `known_browser` (`__Host-known_browser` in production), says that this browser has been signed in to an account before. It is **not** a session and signs nobody in: all it does is pick which [rate limit](#rate-limits) counts a sign-in, so that someone guessing passwords elsewhere can't lock the owner out. It holds a random ID, a keyed hash of the email address (not the address) and a mark that changes when the password does (never the password), is `httpOnly`, lasts 180 days and is kept when you sign out. It counts only while the password it was set for is still the account's. It is set by a successful sign-in, a verified email, a password reset or change, and by a refresh that finds none for the account's address and current password. After an email or password change it stops counting until it is set again.

What this means for a browser client:

- Send cookies with every request: `fetch(url, { credentials: 'include' })`, or `axios` with `withCredentials: true`.
- When a protected endpoint returns **`401`**, call [`POST /auth/refresh`](#post-authrefresh) once, then retry the original request. If refresh also fails, send the user to sign in.
- **In production, the frontend and API must be on the same site.** The cookies are `SameSite=Lax`, so browsers won't send them from a different site. CKAuth uses one origin (`ckauth.chiragdev.com` + `/api`), so no CORS is involved. Locally, `localhost:3000` → `localhost:8080` works, because ports don't count as different sites.
- **Every device has its own session.** Signing in on a phone doesn't sign out the laptop. A user can have up to **10** sessions; an 11th sign-in ends the one used least recently. [`GET /auth/sessions`](#get-authsessions) lists them.
- **"Signed out" takes effect at once.** Each access token names its session, and every protected request checks that the session still exists. When a session ends (logout, signing out a device, a password reset or change, a deleted account), both of its tokens stop working on the next request.

#### How long a session lasts

**7 days without use** in production (`REFRESH_TOKEN_EXPIRY`). Each renewal starts the 7 days again. That is long enough that someone who comes back within a week isn't asked for the password, and short enough that a forgotten device doesn't stay signed in for long. There is **no longest life** yet, so a session in regular use doesn't end by itself ([known limitations](../README.md#known-limitations)).

#### Ways to sign in

Every way that proves who someone is with a password or an emailed link, side by side. "Code" is the six digits from an authenticator app, asked only of an account with a **second factor** (every admin, nobody else today).

| Way | What is asked | Limits on guessing | Starts a session? |
|---|---|---|---|
| [Sign in](#post-authsign-in) | Email and password, and the code | 5 failed tries in 15 minutes for a known browser, or for an email and IP address together; 20 for an email from all new browsers, and 20 from all known ones. 100 tries of any kind in 15 minutes per IP address. 5 wrong codes in a row lock the codes for 15 minutes | Yes, in place of the one this browser had |
| [First confirmation of the email](#post-authverify-emailtoken) | The emailed link (15 minutes, works once) and the password chosen at sign-up. No code: an account can't have a second factor before this | A wrong password cancels the link; 20 tries in 15 minutes per IP address | Yes, in place of the one this browser had |
| [Changing the password](#post-authchange-password) | A session, the current password, and the code | 5 tries in 15 minutes per person. Wrong codes share sign-in's count | Yes: every session ends, and a new one starts on this device |
| [Resetting the password](#post-authreset-passwordtoken), or accepting an invitation | The emailed link (15 minutes, an invitation 72 hours; works once) and a new password | 20 tries in 15 minutes per IP address. The link is a random value of 64 characters | No. Every session ends, and the person signs in, where an account with a second factor is asked for the code |
| [An admin's confirmation](#post-adminreauth) | An admin's session, the password and the code | 5 wrong passwords in 15 minutes per admin. Wrong codes share sign-in's count | Yes, in place of the one that confirmed |

Signing in to an app through [Sign in with CKAuth](#sign-in-with-ckauth-beta) uses these same ways. [Changing the email](#post-authchange-email) and [deleting the account](#delete-authme) also ask for the password (and, for the email, the code), for that one request: they start no session. All the limits, with what each one counts: [Rate limits](#rate-limits).

Endpoints marked **🔒 Auth required** need a valid `access_token` cookie, and the user's email must be verified.

### Validation errors

Invalid input returns **`400`** with every problem listed in the message, as `field: problem`:

```json
{
  "success": false,
  "message": "Invalid input fields: email: Invalid email address, password: Too small: expected string to have >=6 characters"
}
```

### Common errors

| Status | Meaning |
|---|---|
| `400` | Invalid input (see above). |
| `401` | Not signed in, the session has expired, or the credentials are wrong. |
| `403` | Signed in correctly, but the email isn't verified yet, or (on `/admin` endpoints) the user isn't an admin. Also `Cross-site request refused` for any write (`POST`, `PATCH`, `DELETE`) under `/auth`, `/admin` or `/metrics` that a browser sends from another origin: the browser's `Sec-Fetch-Site` header must be `same-origin`, or, without it, `Origin` must be the web app's own. A request with neither header (curl, a server) isn't affected. Request bodies are JSON only. |
| `404` | The link or token is invalid or has expired. |
| `429` | Too many attempts. See [Rate limits](#rate-limits). |
| `500` | Server error. Usually `Internal Server Error`, sometimes a more specific message (e.g. `Could not save refresh token in db`). Safe to retry. |

> **Known issue:** a JSON body that is malformed or larger than 50 KB currently returns `500` instead of `400`/`413`.

### Rate limits

Endpoints that check a password, send an email or use a single-use token are rate limited. Over the limit, the API returns **`429`**:

```json
{ "success": false, "message": "Too many requests, please try again later" }
```

Every response from a limited endpoint carries the standard `RateLimit-Policy` and `RateLimit` headers (IETF draft 8). They say how many requests are left and when the window resets, so a UI can show "try again in N minutes".

| Endpoint | Limit | Counted per |
|---|---|---|
| `POST /auth/sign-in` | 100 per 15 min | IP address |
| `POST /auth/sign-in` | 5 **failed** attempts per 15 min | Known browser, or email address and IP address. Successful sign-ins don't count; any failure does (`401` wrong password, `403` unverified). |
| `POST /auth/sign-in` | 20 **failed** attempts per 15 min | Email address, browsers that are new to the account, all together. |
| `POST /auth/sign-in` | 20 **failed** attempts per 15 min | Email address, known browsers of the account, all together. |
| `POST /auth/sign-up` | 10 per hour | IP address |
| `POST /auth/sign-up` | 5 per hour | Email address and IP address. Sign-up's emails also have a 15-minute cooldown each. |
| `POST /auth/resend-verification` | 10 per hour | IP address |
| `POST /auth/resend-verification` | 3 per hour | Email address and IP address. Every request counts, except one refused by the count below. |
| `POST /auth/resend-verification` | 3 per 15 min | Email address. Stops one inbox being flooded from many IPs. |
| `POST /auth/forgot-password` | 10 per hour | IP address |
| `POST /auth/forgot-password` | 3 per hour | Email address and IP address. Every request counts, except one refused by the count below. |
| `POST /auth/forgot-password` | 3 per 15 min | Email address. Stops one inbox being flooded from many IPs. |
| `POST /auth/verify-email/:token` | 20 per 15 min | IP address |
| `POST /auth/reset-password/:token` | 20 per 15 min | IP address |
| `POST /auth/refresh` | 60 per minute | IP address |
| `POST /auth/change-password` | 5 per 15 min | Signed-in user |
| `PATCH /auth/me` | 30 per hour | Signed-in user |
| `POST /auth/upload-avatar` and `DELETE /auth/avatar` | 10 per hour, shared | Signed-in user |
| `DELETE /auth/me` | 5 **wrong passwords** per 15 min | Signed-in user |
| `POST /auth/change-email` | 5 per hour, right password or not | Signed-in user |
| `POST /auth/confirm-email/:token` | 20 per 15 min | IP address |
| `DELETE /auth/apps/:clientId` | 30 per hour | Signed-in user. Each app disconnected writes an activity-log event kept for a year. |
| `POST /admin/users` and `DELETE /admin/users/:id` | 30 per 15 min, shared | Signed-in admin |
| `POST /admin/apps` and `PATCH /admin/apps/:id` and `POST /admin/apps/:id/secret` and `POST /admin/apps/:id/disable` and `POST /admin/apps/:id/enable` | 30 per 15 min, shared | Signed-in admin. The same counter as inviting and deleting users. |
| `POST /admin/reauth` | 5 **wrong passwords** per 15 min | Signed-in admin |
| `POST /metrics/visit` | 30 per hour | IP address. A real visitor posts once per tab; this only stops a script inflating the counts. |
| `GET /oauth/authorize` | 100 per 15 min | IP address. A real person passes through once per app sign-in; this stops a script filling the pending-request table. Requests from an image or a frame on another page (`Sec-Fetch-Dest`) are counted apart, so a page can't use up its visitor's allowance. `POST /oauth/authorize` isn't counted: it only redirects to the `GET`. |
| `GET /oauth/requests/:id` and `POST /oauth/requests/:id/continue` and `POST /oauth/requests/:id/consent` | 60 per 15 min, shared | Signed-in user. Each sign-in to an app makes two or three of these calls; an answer can write an activity-log event kept for a year. |
| `GET /oauth/logout` | 100 per 15 min | IP address, with images and frames counted apart, as for `/oauth/authorize`. `POST /oauth/logout` isn't counted: it only redirects to the `GET`. |
| `GET /oauth/logout/request` | 100 per 15 min | IP address, counted apart. Another site's request is refused before it counts, so it can't use this up. `POST /oauth/logout/confirm` has no limit, like `POST /auth/logout`: signing out must always work. |
| `POST /oauth/token` | 50 **failed** requests per 15 min | IP address. An app's server exchanges every user's code from one address, so its successful calls never count; only refusals (a wrong secret, a dead code) do. Requests from a page on an origin no app registered are counted apart, so another site can't lock its visitor out of real apps. |
| `POST /oauth/token` | 600 **successful** requests per 15 min | App; a public app is counted per app **and** IP address. Without a server, each person's own browser or phone calls, and one stuck refresh loop mustn't stop everyone else's sign-ins. Only tokens issued count. Over either limit the answer is `429` with `{"error": "temporarily_unavailable"}`. |
| `POST /oauth/revoke` | 50 **failed** requests per 15 min | IP address. The same counter as `/oauth/token`'s failures, so the two add up. |
| `POST /oauth/revoke` | 600 per 15 min | App and IP address. An unknown token answers `200`, so a count per app alone would let a stranger who knows a public app's `client_id` block its sign-outs. Over either limit the answer is `429` with `{"error": "temporarily_unavailable"}`. |
| `GET /oauth/userinfo` and `POST /oauth/userinfo` | 1200 per 15 min, shared | App and IP address (the app is the `client_id` inside the access token, once its signature has been checked). Every call counts; a token CKAuth didn't sign never reaches the counter. Over it the answer is `429` with `{"error": "temporarily_unavailable"}`. |

- **The per-email limits apply whether or not the account exists,** with the same `429`, so they can't be used to find out who's registered.
- **While a sign-in is limited, even the right password gets `429`.** Show "too many attempts, try again later" rather than "wrong password".
- **A stranger's wrong guesses don't lock the owner out.** Each address has its own count for an email, and a browser that has signed in to the account before (a *known browser*, see [Authentication](#authentication)) is counted apart from all the others. An owner on a new browser who is held up anyway can reset the password by email: the reset makes that browser known. A request refused by one of the two counts over several browsers doesn't use up the browser's own five. A browser is known only while the password it signed in with is still the account's, so after a change or a reset the owner's other devices count as new ones until they sign in again. All known browsers share one count of 20.
- **`forgot-password` and `resend-verification` answer `429` with their own message** when a count for the email refuses (per email, or per email and IP address): `Too many requests. Use the newest email we sent, or try again later`. A link has normally just been sent and still works. The count per email lasts 15 minutes, the one per email and IP address an hour.
- IPv6 addresses are grouped by `/56` subnet, because one user usually controls a whole block of them.

---

## Frontend pages the emails link to

The API sends emails with links to **your frontend** (`FRONTEND_URL`), not to the API. Your frontend needs these pages:

| Page | Linked from | What it should do |
|---|---|---|
| `/verify-email?token=…` | Verification email | Ask for the user's password, then call [Verify email](#post-authverify-emailtoken). |
| `/reset-password?token=…` | Password reset email | Ask for a new password, then call [Reset password](#post-authreset-passwordtoken). |
| `/sign-in` | "Account already exists" email | Your sign-in page. |
| `/forgot-password` | "Account already exists", "new sign-in" and "email change requested" emails | Your forgot-password page. |
| `/confirm-email?token=…` | "Confirm your new email" email | Show a button that calls [Confirm new email](#post-authconfirm-emailtoken). Don't call it on page load: mail scanners open links to check them. |
| `/dashboard#devices` | "New sign-in" email | The device list, where the user can sign the new device out. |

---

## Endpoints

### `POST /auth/sign-up`

Creates an account and sends a verification email.

**Body**

| Field | Type | Rules |
|---|---|---|
| `firstName` | string | Required, 2–45 characters |
| `lastName` | string \| null | Optional, up to 45 characters |
| `age` | integer | Optional, 18 or more |
| `email` | string | Required, valid email. Spaces are trimmed and it's stored in lowercase. |
| `password` | string | Required, 6–72 characters |
| `ref` | any | Optional. The `?ref=` tag of the link the visitor arrived through (see [Count a visit](#post-metricsvisit)). A known tag is stored on a new account as its sign-up source; anything else is ignored and never fails the sign-up. A repeat sign-up keeps the first account's source. |

```json
{ "firstName": "Ada", "lastName": "Lovelace", "email": "ada@example.com", "password": "s3cret-pass" }
```

**Response: `201`**

```json
{ "success": true, "message": "Check your email to finish creating your account", "data": null }
```

> **The response is the same whether or not the email is already registered.** This stops anyone using sign-up to find out who has an account. The difference is explained by email instead: new users get a verification link, and existing users get a note telling them how to sign in.
> **Frontend:** after sign-up, always show a "check your inbox" screen.

**Errors:** `400` for invalid input.

---

### `POST /auth/verify-email/:token`

Verifies the user's email. `:token` comes from the `?token=` in the verification link.

**Body**

| Field | Type | Rules |
|---|---|---|
| `password` | string | Required. The password chosen at sign-up. |

```json
{ "password": "s3cret-pass" }
```

**Response: `200`**

```json
{ "success": true, "message": "Email verified successfully", "data": { "id": "7a95b874-5c81-4cf8-8c88-33f6015c7aa5" } }
```

**The user is now signed in:** the response sets the `access_token` and `refresh_token` cookies (and `known_browser`), exactly like [Sign in](#post-authsign-in), so send them straight to the app. If this browser already held a session, on this account or another, it is replaced, as at sign-in. A welcome email is sent.

**Errors**

| Status | Message | What to show |
|---|---|---|
| `400` | `Invalid input fields: …` | The password is missing. |
| `401` | `Incorrect password, this verification link has been cancelled. Sign up again or sign in to get a new link` | **The link no longer works.** Send the user to sign up or sign in, which emails them a new link. |
| `404` | `Invalid or expired email token` | The link has expired or was already used. Signing in sends a new one. |

> **Why ask for the password?** It proves that the person who owns the inbox is also the person who signed up. This stops someone registering *your* email with *their* password and getting it verified.

---

### `POST /auth/sign-in`

Signs the user in and sets the session cookies.

**Body**

| Field | Type | Rules |
|---|---|---|
| `email` | string | Required |
| `password` | string | Required, at least 6 characters |
| `code` | string | Optional: the six digits an admin's authenticator app shows. Spaces are ignored. Leave it out until the API asks for it; for an account without a second factor it is ignored |

**Response: `200`** (sets the `access_token`, `refresh_token` and `known_browser` cookies)

```json
{ "success": true, "message": "User signed in successfully", "data": { "id": "7a95b874-…" } }
```

**Errors**

| Status | Message | What to show |
|---|---|---|
| `400` | `Invalid input fields: …` | Fix the form. |
| `401` | `Invalid email or password` | Same message for an unknown email or a wrong password. |
| `403` | `Please verify your email before signing in, check your inbox for the verification link` | The email isn't verified. If the last link had expired, a new one has just been sent. Offer [Resend verification email](#post-authresend-verification) too. |
| `403` | `Enter the six-digit code from your authenticator app`, with `"code": "MFA_REQUIRED"` | The password is right and this account has a second factor. Show a field for the code, then send the email, the password and the `code` again. |
| `403` | `That code is wrong or was already used. …`, with `"code": "MFA_INVALID"` | Each code works once, so wait for the app to show the next one. |
| `429` | `Too many wrong codes. Try again in 15 minutes. …`, with `"code": "MFA_LOCKED"` and `Retry-After` | Five wrong codes in a row. No code is accepted until then, not even a right one. |
| `503` | `"code": "MFA_UNAVAILABLE"` | The server can't check codes, because its `TOTP_ENCRYPTION_KEY` is missing or isn't the one the second factor was saved with. Nothing is used up. Accounts without a second factor aren't affected. |

> **The second factor of an admin.** Admins sign in with a password and a six-digit code ([TOTP](GLOSSARY.md#sign-in-and-security), RFC 6238: a new one every 30 seconds, and one step early or late is accepted). It is set up only on the server ([DEPLOYMENT.md](DEPLOYMENT.md#the-second-factor-of-an-admin)): no endpoint sets up, shows or removes one. A wrong password gets the same `401` whether or not the account has one. Tries are counted per account in the database, so they are limited even when Redis is down, and sign-in, [`POST /admin/reauth`](#post-adminreauth), [change email](#post-authchange-email) and [change password](#post-authchange-password) share the count. The code answers above don't use up any of the [counts of failed attempts](#rate-limits).

> **New-device email.** When the browser signing in has no other live session on this account (judged by its user agent), the owner is emailed "New sign-in to your account", naming the browser and IP with a link to the device list. Signing in again on the same browser sends nothing. The user agent is a hint, not proof: a different device that sends the same one is treated as known, so no email goes out (see [known limitations](../README.md#known-limitations)).

> **Signing in again on a signed-in browser** (an app asked for a fresh sign-in, or switching account) replaces that browser's session: the session its `refresh_token` cookie names is deleted in the same transaction that starts the new one, so the device list never shows the same browser twice. Only a right password does this; a wrong one leaves the old session working. If that cookie holds a token replaced long ago, it is also treated as [reuse](#post-authrefresh): recorded, and the owner of that session is told.

> **A password changed at the same moment** wins. If it is reset or changed while the one typed is being checked, the sign-in answers `401` as for any wrong password, and no session is started.

---

### `POST /auth/refresh`

Gets a new access token using the `refresh_token` cookie. **Both cookies are replaced**, and the old refresh token stops working.

**Body:** none.

**Response: `200`** (sets new cookies)

```json
{ "success": true, "message": "Refresh token validated successfully", "data": { "id": "7a95b874-…" } }
```

**Errors**

| Status | Message |
|---|---|
| `401` | `Refresh token not provided` (with `"code": "NO_SESSION"`: this browser was never signed in) / `Invalid or expired refresh token` / `Invalid refresh token payload` (the session existed but has ended: say "you've been signed out"). Both cookies are cleared; send the user to sign in. |
| `401` | `This session was just renewed, please try again`, with `"code": "SESSION_RENEWED"`: another tab sent the same refresh token less than a minute ago and won. The session is alive and no cookie is touched. Wait a moment for the other tab's cookies, then call this again. |
| `403` | `Please verify your email before signing in` |

> Never call [log out](#post-authlogout) because a refresh failed: another tab may have just renewed the session, and it would end.

> **A replaced token that comes back ends the session.** This is called *reuse detection*. Each refresh token works once. If one that was already replaced is sent again, two parties may hold the same sign-in (a copied cookie, or a browser that never received the new one), and there is no telling which is the owner. So the session is ended: the answer is `401` `Invalid or expired refresh token` with no `code`, and both cookies are cleared. The only exception is the token replaced last, for one minute (`SESSION_RENEWED` above). A `session_reuse_detected` event is recorded, and the owner is emailed "We signed one of your devices out", unless the request came from the same browser and IP address as the session's last refresh. Other devices stay signed in.

> Only this device's session is renewed; other devices are untouched. The session's "last active" time, browser and IP address are updated.

> **Frontend:** if two refresh calls run at the same time, the second one fails because the first has already replaced the token. Make sure only one refresh runs at a time, and have other requests wait for it.

---

### `POST /auth/logout`

Ends this device's session and clears both cookies. Other devices stay signed in. Works even after the access token has expired.

**Body:** none.

**Response: `200`**

```json
{ "success": true, "message": "User logged out successfully", "data": null }
```

---

### `GET /auth/me`

🔒 **Auth required.** Returns the signed-in user.

**Response: `200`**

```json
{
  "success": true,
  "message": "User details fetched successfully",
  "data": {
    "id": "7a95b874-5c81-4cf8-8c88-33f6015c7aa5",
    "firstName": "Ada",
    "lastName": "Lovelace",
    "age": null,
    "email": "ada@example.com",
    "emailVerified": true,
    "role": "user",
    "avatarUrl": "https://ik.imagekit.io/…/avatars/….png",
    "createdAt": "2026-10-21T09:12:00.000Z"
  }
}
```

`lastName`, `age` and `avatarUrl` can be `null`. `createdAt` is when the account was made ("member since"). `role` is `user` or `admin`; a UI can use it to show admin links, but the API checks it again on every admin request.

**Errors**

| Status | Message |
|---|---|
| `401` | `Token not provided` / `Invalid or expired token` / `Invalid token payload` / `Session has ended`. Try [refresh](#post-authrefresh). |
| `403` | `Please verify your email before signing in` |

`Session has ended` means this device was signed out, or the account was deleted. A refresh will fail too, so send the user to sign in.

---

### `PATCH /auth/me`

🔒 **Auth required.** Edits the signed-in user's profile. Only the fields you send change. A save that changes a stored value writes a `profile_updated` event naming the changed fields; a save that changes nothing records nothing. Limited to 30 per hour ([Rate limits](#rate-limits)), because each event is kept for a year.

**Body** (at least one field)

| Field | Type | Rules |
|---|---|---|
| `firstName` | string | 2–45 characters |
| `lastName` | string \| null | Up to 45 characters. `null` or `""` removes it. |
| `age` | integer \| null | 18 or more. `null` removes it. |

Any other field (`email`, `role`, …) is refused with `400`, so a profile edit can't change who the user is or what they can do.

**Response: `200`**: the updated user, in the same shape as [`GET /auth/me`](#get-authme).

```json
{ "success": true, "message": "Profile updated successfully", "data": { "id": "7a95b874-…", "firstName": "Ada", "lastName": "Lovelace", "…": "…" } }
```

**Errors**

| Status | Message |
|---|---|
| `400` | `Invalid input fields: …` (an unknown field, a name that's too short, or an empty body) |
| `401` / `403` | Same as [`GET /auth/me`](#get-authme) |

---

### `DELETE /auth/me`

🔒 **Auth required.** Deletes the signed-in user's account for good: their profile, photo and every session. They're signed out on every device at once, and sent a short "your account was deleted" email. Backups forget the account within 14 days.

**Body**

| Field | Type | Rules |
|---|---|---|
| `password` | string | Required. Asked again because there is no undo, so a stolen session alone can't delete the account. |

**Response: `200`** (clears both cookies)

```json
{ "success": true, "message": "Account deleted successfully", "data": { "id": "7a95b874-…" } }
```

**Errors**

| Status | Message |
|---|---|
| `400` | `Invalid input fields: …` / `Password is incorrect` (a `400`, not a `401`, so a client doesn't try to refresh) |
| `403` | `Admin accounts can only be deleted on the server` (see [Admin endpoints](#admin-endpoints)) |
| `429` | 5 wrong passwords in 15 minutes |
| `401` | `Session has ended`: also when the password was reset or changed elsewhere while this request was being checked. Nothing is deleted. |
| `401` / `403` | Same as [`GET /auth/me`](#get-authme) |

---

### `POST /auth/change-email`

🔒 **Auth required.** Starts changing the account's email. Nothing changes until the link sent to the **new** address is opened; the **current** address is told at once.

**Body**

| Field | Type | Rules |
|---|---|---|
| `newEmail` | string | Required, valid email, not the current one. Trimmed and lowercased like sign-up. |
| `password` | string | Required. Asked again, so a stolen session alone can't move the account to another inbox. |
| `code` | string | Optional: the six digits an admin's authenticator app shows. Spaces are ignored. Leave it out until the API asks for it; for an account without a second factor it is ignored |

**Response: `200`**

```json
{ "success": true, "message": "Check new@example.com for a link to confirm it", "data": null }
```

> **An account with a [second factor](#post-authsign-in)** confirms the change with a code. A refused request doesn't change the email, sends no link and doesn't use the code up. Setting up or replacing the second factor cancels a change of email that is waiting.

> **No enumeration.** If the new address already has an account, the response is the same; that address gets a "this email already has an account" notice instead of a link, and nothing changes. A new request replaces an earlier one, so only the latest link works. Links last **60 minutes**; an unconfirmed change is then cleared from the account, usually within the following hour.

**Errors**

| Status | Message |
|---|---|
| `400` | `Invalid input fields: …` / `Password is incorrect` / `That is already your email` |
| `429` | 5 requests in an hour, counting the one that was asked for a code |
| `401` | `Session has ended`: also when the password was reset or changed elsewhere while this request was being checked. Nothing is sent or changed. |
| `403` | `Enter the six-digit code from your authenticator app`, with `"code": "MFA_REQUIRED"`: the password is right and this account has a second factor. Show a field for the code, then send everything again with `code`. It isn't a wrong code, so it takes none of the five tries |
| `403` | `"code": "MFA_INVALID"`: a wrong or already used code. Each code works once, so wait for the app to show the next one |
| `429` | `"code": "MFA_LOCKED"` with `Retry-After`: 5 wrong codes in a row, counted together with [sign-in](#post-authsign-in) and [`POST /admin/reauth`](#post-adminreauth) |
| `503` | `"code": "MFA_UNAVAILABLE"`: the server can't check codes, as at [sign-in](#post-authsign-in) |
| `401` / `403` | Same as [`GET /auth/me`](#get-authme) |

---

### `POST /auth/confirm-email/:token`

Finishes an email change. `:token` comes from the `?token=` in the link sent to the new address. No auth needed: the link may be opened on another device.

**Body:** none.

**Response: `200`**

```json
{ "success": true, "message": "Email changed successfully", "data": { "email": "new@example.com" } }
```

The user signs in with the new address from then on. Sessions stay signed in. The **old** address is emailed that the change happened, and any password reset link still in the old inbox stops working.

**Errors**

| Status | Message |
|---|---|
| `404` | `Invalid or expired email change link` (expired, already used, or replaced by a newer request) |
| `409` | `That email now belongs to another account, so it could not be used` (someone signed up with it after the request; the request is cancelled) |
| `429` | See [Rate limits](#rate-limits) |

---

### `GET /auth/sessions`

🔒 **Auth required.** Every device signed in to this account, most recently active first. A session that has expired is deleted automatically, usually within the following hour.

**Response: `200`**

```json
{
  "success": true,
  "message": "Sessions fetched successfully",
  "data": [
    {
      "id": "0f3c…",
      "userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/130.0.0.0 Safari/537.36",
      "ipAddress": "203.0.113.7",
      "createdAt": "2026-11-01T09:12:00.000Z",
      "lastUsedAt": "2026-11-02T08:01:00.000Z",
      "expiresAt": "2026-11-03T08:01:00.000Z",
      "current": true
    }
  ]
}
```

`current` marks the device making the request. `userAgent` is whatever the browser sent, so treat it as a hint ("Chrome on Windows"), not proof. `userAgent` and `ipAddress` can be `null`. The browser and IP are updated each time the session is refreshed. `createdAt` is when the session started: at sign-in, or later when a password change or an admin's [confirmation](#post-adminreauth) started a new one on that device.

---

### `DELETE /auth/sessions/:id`

🔒 **Auth required.** Signs one device out. Its access and refresh tokens stop working on its next request. Ending this device's own session also clears its cookies, like [log out](#post-authlogout).

**Response: `200`**

```json
{ "success": true, "message": "Session ended successfully", "data": { "id": "0f3c…" } }
```

**Errors**

| Status | Message |
|---|---|
| `400` | `Invalid input fields: id: …` (not a UUID) |
| `404` | `Session not found`. Also the answer for another user's session, so session IDs can't be probed. |

---

### `DELETE /auth/sessions`

🔒 **Auth required.** Signs out **every other device**; this one stays signed in.

**Response: `200`**

```json
{ "success": true, "message": "Other sessions ended successfully", "data": { "count": 2 } }
```

---

### `GET /auth/apps`

🔒 **Auth required.** The apps this account allowed through [Sign in with CKAuth](#sign-in-with-ckauth-beta), newest first. Only the account's own: admins have no way to see someone else's.

**Response: `200`**

```json
{
  "success": true,
  "message": "Connected apps fetched successfully",
  "data": {
    "available": true,
    "apps": [
      {
        "clientId": "3f0c…",
        "name": "Shop",
        "kind": "web",
        "host": "shop.example",
        "status": "active",
        "scopes": ["openid", "email", "offline_access"],
        "allowedAt": "2026-12-20T09:12:00.000Z",
        "changedAt": null
      }
    ]
  }
}
```

| Field | Meaning |
|---|---|
| `available` | Whether this server has Sign in with CKAuth switched on (`OIDC_ENABLED`). While it's off, both `/auth/apps` endpoints still work, so permissions given earlier can be seen and withdrawn; use this to hide an empty list. |
| `kind`, `host` | Where the app is. `web`: a site, and `host` is its host name. `mobile`: an app on a phone, and `host` is its private scheme (`com.example.app`). `device`: a program on this device, and `host` is `127.0.0.1`; show words such as "an app on this device" instead. |
| `status` | `disabled` when CKAuth has switched the app off: it can't sign anyone in, but what was allowed is kept. |
| `scopes` | Everything the app may see or do now. |
| `allowedAt`, `changedAt` | When the app was first allowed, and when it was last allowed something more (`null` if never). |

---

### `DELETE /auth/apps/:clientId`

🔒 **Auth required.** Disconnects one app. Its permission (consent), its unused codes and its refresh tokens are deleted together, so its next refresh gets `invalid_grant` and its next `/oauth/userinfo` call gets `401`. The next sign-in to it shows the consent screen again. No password is needed: less access is always safe.

**Response: `200`**, also when there was nothing to disconnect, so a second click isn't an error and an ID doesn't reveal which apps exist:

```json
{ "success": true, "message": "App disconnected successfully", "data": { "clientId": "3f0c…" } }
```

> **What it can't do:** the app keeps what it already received, and may keep the person signed in on its own site until its own session ends. The person's ID (`sub`) for the app is kept too, so an app they come back to recognises them.

**Errors**

| Status | Message |
|---|---|
| `400` | `Invalid input fields: clientId: …` (not a UUID) |
| `429` | See [Rate limits](#rate-limits) |

---

### `POST /auth/upload-avatar`

🔒 **Auth required.** Uploads or replaces the user's profile picture.

**Body:** `multipart/form-data` with **exactly one file in a field named `avatar`** and no other fields.

| Rule | Limit |
|---|---|
| Formats | JPEG, PNG, WebP (checked from the file's contents, not its name) |
| Max size | 2 MB |

```js
const form = new FormData();
form.append('avatar', fileInput.files[0]);

await fetch('/auth/upload-avatar', { method: 'POST', body: form, credentials: 'include' });
// Don't set Content-Type yourself; the browser adds the multipart boundary.
```

**Response: `200`**

```json
{ "success": true, "message": "Avatar uploaded successfully", "data": { "avatarUrl": "https://ik.imagekit.io/…/avatars/….png" } }
```

The previous avatar is deleted automatically. If the image service can't be reached, the upload still succeeds and the API keeps trying until the old file is gone.

**Errors**

| Status | Message |
|---|---|
| `400` | `Request must be multipart/form-data` |
| `400` | `Avatar file is required in the 'avatar' field` |
| `400` | `Avatar must be sent in the 'avatar' field` / `Only the 'avatar' file can be sent` / `Only one file can be uploaded` |
| `400` | `Only JPEG, PNG and WebP images are allowed` |
| `413` | `Avatar must be at most 2 MB` |
| `401` / `403` | Same as [`GET /auth/me`](#get-authme) |
| `502` | `Failed to upload image`. The image service is unavailable; try again. |

---

### `DELETE /auth/avatar`

🔒 **Auth required.** Removes the profile picture; the UI goes back to showing initials. Removing it when there is none is still a `200`, so a retry is safe.

**Response: `200`**

```json
{ "success": true, "message": "Avatar removed successfully", "data": { "avatarUrl": null } }
```

**Errors:** `401` / `403` as for [`GET /auth/me`](#get-authme), and `429` (shared with upload, see [Rate limits](#rate-limits)).

---

### `POST /auth/resend-verification`

Sends a new verification link to an account that signed up but hasn't confirmed its email yet. The newest link replaces the old one.

**Body**

| Field | Type | Rules |
|---|---|---|
| `email` | string | Required, valid email |

**Response: `200`**

```json
{ "success": true, "message": "If this email is waiting to be confirmed, a new link has been sent", "data": null }
```

> The response is the same for an unconfirmed account, a confirmed one and no account at all, so it can't reveal who has signed up. Only an unconfirmed sign-up gets a mail. Invited users don't: they finish with the link in their invite.

> **The answer comes first.** It is sent before the account is looked up, so it takes the same time for every address. The link is made and mailed straight afterwards, and a failure there is logged on the server, not returned.

> **60-second cooldown.** If the last link was sent less than a minute ago, nothing is sent (with the same response), and that link keeps working. After that, a new link replaces the old one even if it hasn't expired. A link cancelled by a wrong password can be replaced straight away. Show a countdown on the button rather than letting it be pressed again at once.

**Errors:** `400` for invalid input, `429` (see [Rate limits](#rate-limits)).

---

### `POST /auth/forgot-password`

Sends a password reset email. The link is valid for 15 minutes.

**Body**

| Field | Type | Rules |
|---|---|---|
| `email` | string | Required |

**Response: `200`**

```json
{ "success": true, "message": "If an account with this email exists, a reset password email has been sent", "data": null }
```

> The response is the same whether or not the account exists, and it is sent before the account is looked up, so it takes the same time too. The link is made and mailed straight afterwards.

**Errors:** `400` for invalid input, `429` (see [Rate limits](#rate-limits)).

---

### `POST /auth/reset-password/:token`

Sets a new password. `:token` comes from the `?token=` in the reset link. Afterwards the account is emailed a "your password was reset" notice, except when an invited user sets their first password.

**Body**

| Field | Type | Rules |
|---|---|---|
| `newPassword` | string | Required, 6–72 characters |

**Response: `200`**

```json
{ "success": true, "message": "Password reset successfully", "data": { "id": "7a95b874-…", "appsDisconnected": 0 } }
```

> **Every device is signed out, and every app is disconnected.** The user has to sign in again with the new password, and allow each app they use through Sign in with CKAuth again. `appsDisconnected` says how many there were.

> **A waiting change of email is cancelled,** so its link stops working. The response also sets the `known_browser` cookie, so the browser that opened the link is remembered for the new password and can sign in even while [the counts for that email](#rate-limits) are full.

> **It also verifies the email.** The link was opened from the inbox, which proves the address just as the verification link does. This is how an [invited user](#post-adminusers) finishes setting up: the invite is a reset link for an account that has no password yet.

**Errors**

| Status | Message |
|---|---|
| `400` | `Invalid input fields: …` |
| `404` | `Invalid or expired reset password token`. Ask the user to request a new link. |

---

### `POST /auth/change-password`

🔒 **Auth required.** Changes the password of the signed-in user. Afterwards the account is emailed a "your password was changed" notice with a reset link (never the password), so a change the owner didn't make doesn't go unnoticed.

**Body**

| Field | Type | Rules |
|---|---|---|
| `currentPassword` | string | Required |
| `newPassword` | string | Required, 6–72 characters, different from `currentPassword` |
| `code` | string | Optional: the six digits an admin's authenticator app shows. Spaces are ignored. Leave it out until the API asks for it; for an account without a second factor it is ignored |

**Response: `200`** (sets new cookies, and `known_browser` for the new password)

```json
{ "success": true, "message": "Password changed successfully", "data": { "id": "7a95b874-…", "appsDisconnected": 0 } }
```

> **Other devices are signed out**, and this one stays signed in. **Every app is disconnected** (`appsDisconnected` says how many): each one asks for permission again at the next sign-in. A waiting change of email and an unused password reset link are cancelled.

> **An account with a [second factor](#post-authsign-in)** confirms the change with a code, and the new session counts as started with that code. [Sudo mode](#post-adminreauth) ends with the change. A refused request changes nothing and signs nobody out. With codes locked, the [reset by email](#post-authforgot-password) still works.

**Errors**

| Status | Message |
|---|---|
| `400` | `Invalid input fields: …` / `Current password is incorrect` |
| `401` | `Session has ended`: also when the password was reset or changed elsewhere while this request was being checked. Nothing is changed. |
| `403` | `Enter the six-digit code from your authenticator app`, with `"code": "MFA_REQUIRED"`: the password is right and this account has a second factor. Show a field for the code, then send everything again with `code`. It isn't a wrong code, so it takes none of the five tries |
| `403` | `"code": "MFA_INVALID"`: a wrong or already used code. Each code works once, so wait for the app to show the next one |
| `429` | `"code": "MFA_LOCKED"` with `Retry-After`: 5 wrong codes in a row, counted together with [sign-in](#post-authsign-in) and [`POST /admin/reauth`](#post-adminreauth) |
| `503` | `"code": "MFA_UNAVAILABLE"`: the server can't check codes, as at [sign-in](#post-authsign-in) |
| `429` | 5 requests in 15 minutes, counting the one that was asked for a code. See [Rate limits](#rate-limits) |
| `401` / `403` | Same as [`GET /auth/me`](#get-authme) |

---

## Metrics

### `POST /metrics/visit`

Counts one visit that arrived through one of our own tagged links, such as `https://ckauth.chiragdev.com/?ref=x` in a post on X. No authentication. Nothing about the visitor is stored: no IP address, no cookie, no account, only a total per tag per day (the IP is only counted briefly by the rate limiter, like every limited endpoint).

**Body**

| Field | Type | Rules |
|---|---|---|
| `ref` | any | Required. Trimmed and lowercased, then matched against the known tags (`x` today, in `src/app/metrics/sources.ts`). Anything else, including a non-string, is ignored. |

**Response: `200`**, for a known tag and an unknown one alike, so the endpoint doesn't reveal which tags exist:

```json
{ "success": true, "message": "Visit recorded", "data": null }
```

> **Frontend:** `captureReferral()` (`frontend/src/lib/referral.ts`) posts this once per tab when the page opens with `?ref=`, removes the tag from the address bar, and keeps it in session storage so [Sign up](#post-authsign-up) can send it as `ref`.
> **Adding a tag:** add it to `referralSources` before posting links with it; until then its visits aren't counted.

---

## Sign in with CKAuth (Beta)

This section is the contract, endpoint by endpoint. To add CKAuth sign-in to an app, start with [the developer guide](OIDC-GUIDE.md). It isn't open to apps yet ([the launch](OIDC-LAUNCH.md)).

These endpoints are the start of the OpenID Connect provider (OIDC: the standard that lets other sites sign their users in through CKAuth; design in [OIDC.md](OIDC.md)). They exist only when the `OIDC_ENABLED` kill switch is `true`; otherwise they answer `404`. It is off in production until the Beta launches. Their paths are fixed by the standards, so they sit under `/.well-known` and `/oauth`, not `/auth`. The two `/.well-known` documents are public: no authentication, no rate limit, and no database read. They answer with the plain JSON their standards define, **not** the `{ success, message, data }` envelope, because client libraries read the fields at the top level. Those two send `Cache-Control: public, max-age=300` and `Access-Control-Allow-Origin: *` (CORS, so a browser app on another site can read them).

### `GET /.well-known/openid-configuration`

The discovery document (OpenID Connect Discovery 1.0): a client library needs only the issuer URL and reads every endpoint and option from here. The `issuer` is the site's origin from `FRONTEND_URL` with no trailing slash, never the request's `Host` header.

**Response: `200`**, abridged:

```json
{
  "issuer": "https://ckauth.chiragdev.com",
  "authorization_endpoint": "https://ckauth.chiragdev.com/oauth/authorize",
  "jwks_uri": "https://ckauth.chiragdev.com/.well-known/jwks.json",
  "response_types_supported": ["code"],
  "code_challenge_methods_supported": ["S256"],
  "subject_types_supported": ["pairwise"],
  "id_token_signing_alg_values_supported": ["RS256", "ES256"]
}
```

**Seven addresses are public without `/api`**, because the standards and this document fix them: the two `/.well-known` documents and [`/oauth/authorize`](#get-oauthauthorize), [`/oauth/token`](#post-oauthtoken), [`/oauth/userinfo`](#get-oauthuserinfo), [`/oauth/revoke`](#post-oauthrevoke) and [`/oauth/logout`](#get-oauthlogout). The edge proxy sends exactly these to the API. Every other `/oauth/…` route below is for CKAuth's own pages and is reached under `/api`, like the rest of the API.

### `GET /.well-known/jwks.json`

The JWKS (JSON Web Key Set, RFC 7517): the public half of every key a valid CKAuth token can be signed with. Each key's `kid` (key ID) is its RFC 7638 thumbprint, and `alg` names the one algorithm it signs with. Usually there are two signing keys: **RS256** (RSA) first, then **ES256** (elliptic curves). While CKAuth changes a key there are more, listed after those two. **Pick the key by the token's `kid`, never by its position,** and fetch the list again when you meet a `kid` you don't know. Client libraries do both.

**Response: `200`**

```json
{ "keys": [
  { "kty": "RSA", "n": "…", "e": "AQAB", "kid": "…", "alg": "RS256", "use": "sig" },
  { "kty": "EC", "crv": "P-256", "x": "…", "y": "…", "kid": "…", "alg": "ES256", "use": "sig" }
] }
```

**Errors**

| Status | When |
|---|---|
| `503` | The server's keys are unusable (`Sign in with CKAuth is not available right now`): `OIDC_SIGNING_KEY` is missing or isn't an ES256 (P-256) private key in PKCS #8 PEM format, `OIDC_RSA_SIGNING_KEY` is missing or isn't an RSA private key of 2048 to 4096 bits with exponent 65537 in the same format, or `OIDC_EXTRA_PUBLIC_KEYS` has a mistake. Both keys are needed: with either unusable, all of Sign in with CKAuth answers `503`, and the rest of CKAuth works. The reason is in the API's log, once, at start (`oidc keys unusable`), never in the answer. Keys are read once per process, so fix `/opt/ckauth/api.env` and run `docker compose up -d api`. |

### `GET /oauth/authorize`

The authorization endpoint (RFC 6749 §4.1, OpenID Connect Core 3.1.2): where an app sends a person's browser to sign in with CKAuth. It's a browser navigation, not an API call, so every answer is a **`302` redirect** with `Cache-Control: no-store`, never JSON. It isn't behind the cross-site guard, because it's meant to be reached from other sites. Limited to 100 per 15 minutes per IP ([Rate limits](#rate-limits)); over the limit, the browser goes to `/authorize/error?error=temporarily_unavailable` rather than getting a `429`.

**Query parameters.** Each may appear once; a repeated one is an error, and one sent with an empty value counts as left out (RFC 6749 §3.1).

| Parameter | Required | Rule |
|---|---|---|
| `client_id` | yes | The app's ID, from its registration. The app must be active. |
| `redirect_uri` | yes | Exactly one of the app's registered addresses, character for character, at most 2,048 characters. The one exception (RFC 8252 §7.3): a registered `http://127.0.0.1…` address (a native app's loopback) matches on any port. |
| `response_type` | yes | `code`, the only flow supported (no implicit or hybrid). |
| `scope` | yes | Space-separated. Must include `openid`; every other scope must be one the app is registered for, or the request is refused with `invalid_scope`. |
| `code_challenge` | yes | PKCE (Proof Key for Code Exchange): the base64url SHA-256 of a secret the app keeps, 43 characters. Required of every app, confidential ones too. |
| `code_challenge_method` | yes | `S256`. `plain` and an absent method are refused. |
| `state` | recommended | Up to 512 printable ASCII characters, returned unchanged. |
| `nonce` | no | Up to 512 printable ASCII characters; will be copied into the ID token. |
| `prompt` | no | Space-separated `login`, `consent`, `select_account` (treated as `login`), or `none` on its own. |
| `max_age` | no | Seconds since the person last typed their password; older than this means sign in again. `0` always asks. |
| `id_token_hint` | no | With `prompt=none` only: an ID token CKAuth issued to this app, expired or not, at most 4 KB. The answer is `login_required` unless the person signed in is the one it names. Without `prompt=none` it's ignored, because the person may pick another account: compare `sub` yourself. |
| `response_mode` | no | Only `query`. |
| `request`, `request_uri`, `registration` | no | Not supported: answered with `request_not_supported`, `request_uri_not_supported` or `registration_not_supported`. |

Other parameters are ignored, unless repeated.

**What it answers.** The checks run in a fixed order, so one request always gets one answer:

1. **Unknown or inactive app, or a `redirect_uri` it didn't register** → CKAuth's own error page, `/authorize/error?error=invalid_client` or `?error=invalid_redirect_uri`. Never back to the app: until both checks pass, there's no address it's safe to send the browser to.
2. **Any other invalid parameter** → back to the app: `redirect_uri?error=…&error_description=…&state=…&iss=…`. `state` comes back only if it was valid; `iss` (the issuer, RFC 9207) is on every answer so the app can tell which provider replied.
3. **Signed in, the person already allowed this app every scope asked for, and the `redirect_uri` is `https`** (single sign-on) → back to the app with `?code=…&state=…&iss=…`. The code works once, for 60 seconds, only with the same `redirect_uri` and the PKCE secret.
4. **Not signed in, or `prompt=login`, `select_account` or an exceeded `max_age`** → `/sign-in?continue=<request id>`.
5. **Signed in but not yet allowed** (no stored consent, a new scope, or `prompt=consent`), **or the code would go to `http://127.0.0.1` or a private scheme** → `/authorize/consent?request=<request id>`. Any program on a device can claim those two kinds of address and pose as the app, so there the person is asked every time (RFC 8252 §8.6).
6. **`prompt=none`** → never a page: a code as in 3, or back to the app with `error=login_required` or `error=consent_required`. If the person signed in isn't the one the `id_token_hint` names, the answer is the same `login_required` as when nobody is signed in. An app on `127.0.0.1` or a private scheme always gets `consent_required`.

If the server's signing keys are unusable, the app gets `error=temporarily_unavailable` right after step 2, before anyone is asked to sign in, because no code could be exchanged. If CKAuth itself fails (a database fault), the browser still gets a redirect: back to the app with `error=server_error` once steps 1's checks have passed, or to `/authorize/error?error=server_error` before. So CKAuth's error page shows one of five fixed codes: `invalid_client`, `invalid_redirect_uri`, `invalid_request` (a [posted form](#post-oauthauthorize) it couldn't read), `temporarily_unavailable`, `server_error`.

"Signed in" means the browser's `refresh_token` cookie names a session that hasn't expired, of a verified user. Nothing about the session is changed or extended.

In 4 and 5 the validated request is saved for 10 minutes (an hourly job deletes expired ones) and tied to this browser by the `oauth_binding` cookie (`__Host-oauth_binding` in production): a random value, `httpOnly`, `SameSite=Lax`, 10 minutes, of which only the hash is stored. Only the browser that started a request can finish it, and the pages receive just its ID, never an address to redirect to.

| `error` | When |
|---|---|
| `invalid_request` | A parameter is repeated (any parameter, even one CKAuth ignores), missing or malformed (`response_type`, `code_challenge`, `code_challenge_method`, `state`, `nonce`, `prompt`, `max_age`, `response_mode`) |
| `unsupported_response_type` | `response_type` isn't `code` |
| `invalid_scope` | No `openid`, or a scope the app isn't registered for |
| `request_not_supported` · `request_uri_not_supported` · `registration_not_supported` | The parameter of that name was sent |
| `login_required` · `consent_required` | `prompt=none` and the person would have to sign in or allow the app |
| `temporarily_unavailable` | Sign in with CKAuth is off for now because of a problem with its signing keys; try later |
| `server_error` | CKAuth failed while answering; try again |

`error_description` is a fixed English sentence from CKAuth, never text from the request.

**Silent sign-in in a hidden iframe doesn't work:** browsers don't send CKAuth's session cookie into another site's frame, so the answer is always `login_required`. Ask for `offline_access` and refresh instead.

#### `POST /oauth/authorize`

The same request as a form (`application/x-www-form-urlencoded`, at most 8 KB), for apps with parameters too long for a link; OpenID Connect Core requires it. The answer is a `303` to the `GET` with the same parameters, which does all the checking, so a repeated parameter is still refused. The parameters go in the body: a query string on the form's own address is dropped. A body that isn't a form, or is too large, ends on `/authorize/error?error=invalid_request`.

### The pending request: consent and sign-in

What happens between `/authorize` saving a request (steps 4 and 5 above) and the app getting its answer. CKAuth's own pages call these; an app never does.

| Page | Reached from | Does |
|---|---|---|
| `/sign-in?continue=<request id>` | step 4 | The usual sign-in form, with the Beta label, also shown to a person who is already signed in when the app asked for `prompt=login`, `select_account` or `max_age` (the sign-in then replaces their session, see [sign-in](#post-authsign-in)). After signing in it calls `POST …/continue` and goes wherever that says. |
| `/authorize/consent?request=<request id>` | step 5, or `…/continue` | The consent screen: the app's name and host, and what it will see. **Allow** and **Cancel** post to `…/consent`; **Switch account** signs out and goes to `/sign-in?continue=<request id>`. |
| `/authorize/error?error=<code>` | `/authorize`, or a failed call below | Fixed text for `invalid_client`, `invalid_redirect_uri`, `invalid_request`, `temporarily_unavailable`, `server_error`, `request_expired` and `invalid_logout` (from [`/oauth/logout`](#get-oauthlogout)); any other value gets a generic line. Nothing from the URL is shown. |

The pages live under `/authorize/`, not `/oauth/`, so a page never shares a prefix with the API's public `/oauth/…` addresses.

All three endpoints are 🔒 **Auth required** (like [`GET /auth/me`](#get-authme), so the page refreshes the session on a `401`), behind the cross-site guard (a write from any origin but CKAuth's own gets `403`), limited to 60 per 15 minutes per user ([Rate limits](#rate-limits)), and sent with `Cache-Control: no-store`. A request belongs to the browser that started it: the `oauth_binding` cookie must match. **An unknown or malformed id, an expired request, another browser's request and a request for an app disabled since all answer the same `404`**, `"This sign-in request has expired or was started in another browser"`, so nobody can learn which it was. The page sends the person to `/authorize/error?error=request_expired`.

If a call answers `401` (the session ended meanwhile, for example signed out in another tab), the page goes to `/sign-in?continue=<id>`: the request is still waiting.

Every answer that leaves CKAuth's pages is `{ "redirectTo": "<absolute URL>" }`, and the page navigates there itself (`window.location`), because a browser applies the CSP's `form-action 'self'` to a form's redirect.

#### `GET /oauth/requests/:id`

What the consent screen shows. Reading it uses nothing up.

```json
{ "success": true, "message": "Sign-in request found", "data": { "app": { "name": "Shop", "kind": "web", "host": "shop.example" }, "scopes": ["openid", "profile", "email"] } }
```

`kind` and `host` say where the code will go (see [`GET /auth/apps`](#get-authapps)); the screen shows the host in full. `scopes` are in a fixed order: `openid`, `profile`, `email`, `offline_access`.

#### `POST /oauth/requests/:id/continue`

No body. Called right after sign-in; the API decides what comes next:

| `redirectTo` | When |
|---|---|
| `/sign-in?continue=<id>` | The app asked for a fresh sign-in (`prompt=login`, `select_account` or `max_age`) and this session's last password entry is older than the request. A sign-in made **after** the request started always counts, so `max_age=0` doesn't loop. The code's `auth_time` is that sign-in, so it may be older than `max_age` by however long the person took on the consent screen (at most the request's 10 minutes); an app that checks `auth_time` against `max_age` should allow for that, as OIDC Core leaves the check to the app. |
| `/authorize/consent?request=<id>` | The person hasn't allowed every scope asked for, or the app sent `prompt=consent`. The request still waits. |
| `redirect_uri?code=…&state=…&iss=…` | Already allowed: a code as in step 3 of `/authorize`, and the request is used up. |

#### `POST /oauth/requests/:id/consent`

```json
{ "allow": true, "account": "<the user id the screen showed>" }
```

`allow` is a boolean. `account` is required to allow (not to cancel), and only compared with the person signed in: it never chooses one. Any other field is `400`. Both answers use the request up, so a second one gets `404`, and of two racing, exactly one wins.

- **`allow: true`** saves the consent (added to any scopes allowed before, never replacing them), records `consent_granted` when that let the app see more, and answers `redirect_uri?code=…&state=…&iss=…`, all in one transaction. If the app asked for a fresh sign-in and the screen sat open past it, the answer is `/sign-in?continue=<id>` instead and nothing is used up. If `account` is someone else (another account signed in, in another tab, after the screen was shown), the answer is `/authorize/consent?request=<id>`: the screen is shown again for the person signed in now, and nothing is saved, shared or used up.
- **`allow: false`** (Cancel on the screen) answers `redirect_uri?error=access_denied&error_description=…&state=…&iss=…`. Nothing is stored.

| Status | When |
|---|---|
| `400` | The body isn't exactly `{ "allow": true, "account": <uuid> }`, or `{ "allow": false }` with or without an account |
| `401` / `403` | Not signed in, or unverified (as for [`GET /auth/me`](#get-authme)); `403` also for a cross-site write |
| `404` | See above |
| `429` | See [Rate limits](#rate-limits) |
| `503` | The server's signing keys are unusable, so no code is made, here or in `…/continue`. Nothing is saved or used up; Cancel still works |

### `POST /oauth/token`

The token endpoint (RFC 6749 §3.2, OpenID Connect Core 3.1.3): the **back channel**. The app's server, or the app itself when it runs in the browser or on a device, swaps an authorization code, or later a refresh token, for tokens. It isn't behind the cross-site guard, because other sites call it on purpose, and it reads no cookie. Like the `/.well-known` documents it answers in its standard's own JSON, **not** the `{ success, message, data }` envelope, and every answer, refusals included, carries `Cache-Control: no-store` and `Pragma: no-cache`.

**The request** is a form (`Content-Type: application/x-www-form-urlencoded`, at most 8 KB and 20 parameters). A JSON body is refused. Each parameter may appear once, and one sent with an empty value counts as missing (RFC 6749 §3.1).

**Client authentication.** The app proves who it is before anything else is read:

| App type | How | Example |
|---|---|---|
| Confidential (has a server) | `client_secret_basic`: `Authorization: Basic base64(client_id:client_secret)`, each part form-urlencoded first (RFC 6749 §2.3.1). A `client_id` in the body is allowed only if it's the same. | `Authorization: Basic c2hvcF8xMjM6czNjcjN0` |
| Public (single-page or native app) | `none`: `client_id` in the body, no secret. It relies on PKCE alone. | `client_id=…` |

`client_secret` in the body (`client_secret_post`) is refused, and so is a public app that sends a secret. During a secret rotation the old secret works until its end date. An unknown, disabled or wrongly authenticated app always gets the same `401 invalid_client`, with `WWW-Authenticate: Basic realm="ckauth"`.

#### `grant_type=authorization_code`

```
POST /oauth/token
Authorization: Basic base64(client_id:client_secret)
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&code=…&redirect_uri=https://shop.example/callback&code_verifier=…
```

| Parameter | Rule |
|---|---|
| `code` | The code from the redirect. It works **once**, for 60 seconds. |
| `redirect_uri` | Character for character the one sent to `/authorize` (a loopback port included). |
| `code_verifier` | The PKCE secret behind the `code_challenge`: 43 to 128 characters of `A–Z a–z 0–9 - . _ ~` (RFC 7636). Required: every code has a challenge. |

A missing or malformed parameter is refused **without** using the code up. Once the request is well formed, the code is spent before it's checked, so it gets **one try**: a wrong verifier, a different `redirect_uri` or another app's code uses it up, and the app has to start again at `/authorize`. **A code presented a second time** (after a success or a failed try) is treated as stolen: CKAuth refuses it, revokes every refresh token issued from it, and records `token_reuse_detected` in the activity log. Two racing requests count too, so of two, both end up without a working refresh token.

#### `grant_type=refresh_token`

```
grant_type=refresh_token&refresh_token=…&scope=openid email
```

| Parameter | Rule |
|---|---|
| `refresh_token` | From an earlier answer. Only issued when the person allowed `offline_access`. |
| `scope` | Optional. Fewer scopes than the token carries, for this answer only (space-separated, must include `openid`). Asking for more, or for an unknown scope, is `invalid_scope`, and the token stays usable. |

Every refresh **rotates** the token: the old one is used up, and the answer carries a new one with the same scopes. The family (every token descended from one code) lives at most 30 days from the sign-in, and each token expires after 14 days unused. **An old refresh token presented again**, or a refresh token sent by an app it wasn't issued to, revokes the whole family and records `token_reuse_detected`. There is no grace period: an app that lost an answer to a network error and retries with the old token has to sign the person in again. A refresh also fails, and the family is deleted, if the account is no longer verified, or the person's consent is no longer the one the family was issued under (withdrawn, even if given again since) or no longer covers the token's scopes. The same goes for a code whose consent changed that way in its 60 seconds.

**Response: `200`**

```json
{
  "access_token": "eyJ…",
  "token_type": "Bearer",
  "expires_in": 600,
  "id_token": "eyJ…",
  "scope": "openid profile email offline_access",
  "refresh_token": "9f2c…"
}
```

- **`id_token`**: a JWT (`typ: JWT`, signed with the app's `idTokenAlg`, `RS256` or `ES256`, as set at the moment of this answer; the header's `kid` names a key in the JWKS), valid 5 minutes, for this app (`aud` = its `client_id`). Claims: `iss`, `sub` (the pairwise ID: the same for every app on one host, different across hosts, never the internal user ID), `aud`, `iat`, `exp`, `auth_time` (when the person last typed their password), `nonce` (if `/authorize` had one; not on a refresh), plus `name` with `profile`, and `email` and `email_verified: true` with `email`. Check it as [OIDC.md](OIDC.md#the-id-token) describes.
- **`access_token`**: **treat it as a meaningless string**: store it, send it back to CKAuth, and don't read what's inside, because its format may change without notice. Who signed in is in the `id_token`, and the profile comes from [`/oauth/userinfo`](#get-oauthuserinfo). Today it's a JWT in the RFC 9068 format (`typ: at+jwt`), always signed with ES256 whatever the app's `idTokenAlg`, valid 10 minutes, `aud` = the issuer, with `client_id`, `scope`, a unique `jti` and `gid` (the random ID of the consent it came from; an app can ignore it). It carries no profile data. The two `typ` headers differ, so neither token passes as the other.
- **`refresh_token`**: a random value, stored only as its SHA-256 hash. Only when `offline_access` was granted.
- **`scope`**: what the tokens cover, space-separated.

**Browser apps:** see [Calling from a browser](#calling-from-a-browser-cors).

**Errors** (RFC 6749 §5.2): `{ "error": "…", "error_description": "…" }`, where the description is a fixed English sentence, never text from the request.

| Status | `error` | When |
|---|---|---|
| `400` | `invalid_request` | A public app's request from an origin it didn't register ([CORS](#calling-from-a-browser-cors)), not a form body, a repeated, missing or malformed parameter, `client_secret` in the body, a body `client_id` that differs from the header, a body too large |
| `401` | `invalid_client` | No credentials, an unknown or disabled app, a wrong secret, a public app sending a secret |
| `400` | `invalid_grant` | The code or refresh token is unknown, expired, already used, another app's, or its verifier or `redirect_uri` doesn't match; the account isn't verified; the consent it was issued under is gone or no longer covers it |
| `400` | `unsupported_grant_type` | `grant_type` is anything but `authorization_code` or `refresh_token` |
| `400` | `invalid_scope` | A refresh asked for more scopes than the token has, an unknown one, or none without `openid` |
| `429` | `temporarily_unavailable` | See [Rate limits](#rate-limits) |
| `503` | `temporarily_unavailable` | The server's signing keys are missing or wrong. Nothing is used up. |
| `500` | `server_error` | CKAuth failed; nothing is half-issued, so trying again with the same code works |

### `GET /oauth/userinfo`

Also `POST /oauth/userinfo`, the same in every way (OpenID Connect Core 5.3.1 requires both). The person's profile, for an app holding an access token from [`/oauth/token`](#post-oauthtoken). Like `/token`, it isn't behind the cross-site guard and reads no cookie, and it answers in its standard's own JSON, never the `{ success, message, data }` envelope. Every answer, refusals included, carries `Cache-Control: no-store` and `Pragma: no-cache`.

**The request.** The access token goes in the `Authorization` header as a **bearer token** (RFC 6750 §2.1); the word `Bearer` may be in any case. A token in the URL (`?access_token=…`) is refused, because URLs end up in logs and browser history, and a token in a form body isn't read.

```
GET /oauth/userinfo
Authorization: Bearer eyJ…
```

**What's checked, on every call:**

1. **The token itself:** an ES256 signature from one of CKAuth's published keys (the one its `kid` names; a key the token names or links to, through `jwk` or `jku`, is never used), `typ: at+jwt` (so an ID token is refused), `iss` and `aud` both CKAuth's issuer URL, not expired, signed at most 10 minutes ago, and `sub`, `client_id`, `gid`, `scope`, `iat`, `exp` and `jti` all present.
2. **The grant behind it, in the database** ([OIDC.md](OIDC.md#security-requirements), rule 19). The app is still active and still allowed the token's scopes, the person is still verified, and their consent to the app still covers the token's scopes **and is the same consent the token came from** (its `gid`, matched exactly). So a token stops working the moment its consent is gone, the account is deleted or the app is disabled, not 10 minutes later, and allowing the app again doesn't bring back tokens issued before. (A way for people to withdraw consent themselves comes with "Connected apps"; until then, deleting the account is the way.)

**Response: `200`**

```json
{
  "sub": "k7q2v9…",
  "name": "Asha Rao",
  "email": "asha@example.com",
  "email_verified": true
}
```

- **`sub`**: always, the same pairwise ID as the ID token's `sub`. An app must check that they match (OpenID Connect Core 5.3.2).
- **`name`** only when the token has `profile`; **`email`** and **`email_verified`** (always `true`) only when it has `email`. The claims follow the **token's** scopes, so a token narrowed by a refresh shows less.
- The profile is read at the time of the call, so a changed name or email shows at once.

**Errors** (RFC 6750 §3): a `WWW-Authenticate: Bearer realm="ckauth", error="…", error_description="…"` header, and the same `{ "error": "…", "error_description": "…" }` in the body. Each description is a fixed English sentence.

| Status | `error` | When |
|---|---|---|
| `401` | `invalid_token` | No `Authorization` header (the header is then just `Bearer realm="ckauth"`, as RFC 6750 §3.1 asks); a token that fails any check above, all with the same description, so an app learns only that it must sign the person in again |
| `400` | `invalid_request` | Another scheme (`Basic …`), a malformed bearer value, or `access_token` in the URL |
| `429` | `temporarily_unavailable` | See [Rate limits](#rate-limits) |
| `503` | `temporarily_unavailable` | The server's signing keys are missing or wrong |
| `500` | `server_error` | CKAuth failed |

**Browser apps:** see [Calling from a browser](#calling-from-a-browser-cors).

### `POST /oauth/revoke`

Throws a refresh token away (RFC 7009), usually because the person signed out of the app. The [form body, client authentication](#post-oauthtoken) and headers are the same as `/oauth/token`'s.

```
POST /oauth/revoke
Authorization: Basic base64(client_id:client_secret)
Content-Type: application/x-www-form-urlencoded

token=9f2c…
```

| Parameter | Rule |
|---|---|
| `token` | A refresh token. One already used for a refresh works too, so an app that lost an answer can still sign the person out. |
| `token_type_hint` | Optional, and ignored. |

It ends **that one sign-in**: every refresh token descended from the same code. The person's other devices stay signed in to the app, and their consent stays, so signing in again doesn't ask for it.

**Response: `200`** with an empty body, also for a token that is unknown, expired or already revoked: either way it no longer works.

> **Access tokens can't be revoked one by one.** One already issued keeps working until it expires, at most 10 minutes later, so the app should delete its copy. Sending one here is an error, so it never looks revoked when it isn't.

**Errors** (the same JSON as `/oauth/token`)

| Status | `error` | When |
|---|---|---|
| `400` | `invalid_request` | A public app's request from an origin it didn't register, not a form body, or `token` is missing, empty or repeated |
| `401` | `invalid_client` | As for `/oauth/token` |
| `400` | `unsupported_token_type` | An access or ID token was sent |
| `400` | `invalid_grant` | The token was issued to another app. Treated as stolen: its family is revoked and `token_reuse_detected` is recorded |
| `429` | `temporarily_unavailable` | See [Rate limits](#rate-limits) |
| `500` | `server_error` | CKAuth failed; try again |

### Calling from a browser (CORS)

A single-page app runs on its own site, and a browser lets a page read another site's answer only if that site says so: **CORS** (Cross-Origin Resource Sharing). CKAuth says so on `/oauth/token`, `/oauth/userinfo` and `/oauth/revoke`, for the origins a **public** app registered. An *origin* is the scheme, host and port: `https://notes.example`. Discovery and the signing keys can be read from any origin.

- **The preflight** (the `OPTIONS` request a browser sends first when there's an `Authorization` header) is allowed for the origin of any active public app, because it doesn't say which app is asking. It allows the route's own methods and the headers `Authorization` and `Content-Type`, for 10 minutes.
- **The real request** must come from an origin registered to **that** app. At `/token` and `/revoke` any other origin gets `400 invalid_request` before the code or refresh token is used up, and `Origin: null` (a sandboxed frame, some app web views) is never accepted. At `/userinfo`, which uses nothing up, the header is left out and the browser hides the answer.
- **Errors can be read too**, with `WWW-Authenticate` and `Retry-After`. If the browser reports a "CORS error" instead, the page's origin isn't one this app registered.
- **No cookies:** these endpoints never read one, so don't send `credentials: 'include'`: the browser would refuse the answer.
- **Without an `Origin` header** (servers, mobile and desktop apps) nothing changes. A confidential app's answer never carries a CORS header once it has authenticated: its secret belongs on a server.

CORS only decides which pages may *read* an answer. PKCE and single-use codes protect the tokens, so keep using both.

> **One refresh at a time.** Two tabs that refresh with the same token look like a stolen token, and the whole sign-in is ended. Share one refresh between tabs, for example with `navigator.locks`.

---

### `GET /oauth/logout`

Sign-out at CKAuth, started by an app (OpenID Connect *RP-Initiated Logout* 1.0, the `end_session_endpoint` in discovery). The app ends its own session first, then sends the browser here. **This never signs anyone out by itself**: it leads to a page that asks.

| Parameter | |
|---|---|
| `id_token_hint` | Recommended. Any ID token CKAuth issued to the app, expired or not, at most 4 KB. It proves which app is asking, never who is signed in |
| `client_id` | The app, when it has no ID token. Must match the hint if both are sent |
| `post_logout_redirect_uri` | Where to return. Must equal one of the app's registered post-logout addresses, character for character, with no free port for `127.0.0.1` |
| `state` | Given back on return. At most 512 printable ASCII characters, or it's left out |

All are optional, and a wrong one is dropped rather than reported: the person can still sign out, but stays on CKAuth. A parameter sent twice, or a hint and `client_id` that disagree, means no app is recognised.

| Answer (`302`, `Cache-Control: no-store`) | When |
|---|---|
| `/authorize/logout`, with `client_id`, `post_logout_redirect_uri` and `state` if the app and address are valid | Normally. The hint is never passed on, since it holds a name and email |
| `post_logout_redirect_uri?state=…` | This browser has no CKAuth session cookie, and a valid hint proved the app |
| `/authorize/error?error=temporarily_unavailable` or `server_error` | Over the [rate limit](#rate-limits), or a fault |

**For app developers:** the person may choose to stay signed in to CKAuth, and the return address is called either way, so don't say "you're signed out of CKAuth" there. Signing out doesn't revoke your refresh token: call [`POST /oauth/revoke`](#post-oauthrevoke).

### `POST /oauth/logout`

The same request as a form body (`application/x-www-form-urlencoded`, at most 8 KB). Answers `303` to the `GET` above. A body that can't be read, or that is too long for an address, goes to `/authorize/error?error=invalid_logout`.

### The sign-out page: `/authorize/logout`

CKAuth's own page calls these two; an app never does. Neither needs a live access token, like [`POST /auth/logout`](#post-authlogout). Both check the app and the address again.

#### `GET /oauth/logout/request`

Takes `client_id` and `post_logout_redirect_uri`. `app` is `null` unless both are valid; `signedInAs` is `null` when nobody is signed in.

```json
{ "success": true, "message": "Sign-out request checked", "data": { "app": { "name": "Shop", "kind": "web", "host": "shop.example" }, "signedInAs": "asha@example.com" } }
```

#### `POST /oauth/logout/confirm`

```json
{ "clientId": "<uuid>", "postLogoutRedirectUri": "https://shop.example/signed-out", "state": "af0ifjsldkj", "signOut": true }
```

Only `signOut` is required. `true` ends this browser's session and clears its cookies; other devices, consents and apps' refresh tokens are untouched. Answers `{ "redirectTo": "<address with state>" }`, or `null` when there's no valid address.

| Status | When |
|---|---|
| `400` | `signOut` is missing, or there's an unknown field |
| `403` | A request from any origin but CKAuth's own, to either of the two calls |

---

## Admin endpoints

Every `/admin` endpoint is **🔒 Auth required** and also needs the signed-in user's `role` to be `admin`. The role is read from the database on each request, so a change takes effect immediately, not when the access token expires.

**Errors on every admin endpoint**

| Status | Message |
|---|---|
| `401` / `403` | Same as [`GET /auth/me`](#get-authme) |
| `403` | `You do not have permission to access this resource` (signed in, but not an admin) |
| `403` | `"code": "MFA_ENROLL_REQUIRED"`: this admin has no second factor yet. It is set up on the server ([DEPLOYMENT.md](DEPLOYMENT.md#the-second-factor-of-an-admin)) |
| `403` | `"code": "MFA_REQUIRED"`: this session was started without a code. Sign in again |

> **Reading needs the second factor too.** A stolen admin password isn't enough to see one user. The API looks at what the session records (that a code was accepted when it started), never at when it started.

> **Admins are made and removed only on the server.** The API can't create an admin, demote one or delete one, including yourself. Those changes are done with `manage-users` (see [DEPLOYMENT.md](DEPLOYMENT.md#admins)), so a stolen admin session can neither lock the real admins out nor add new admins of its own.

> **Writes need a recent confirmation ("sudo mode").** Inviting and deleting users, and every change to an [app](#apps), answer `403` with `"code": "REAUTH_REQUIRED"` unless the admin confirmed their password and a code with [`POST /admin/reauth`](#post-adminreauth) in the last 15 minutes. Ask for both, call that endpoint, then retry the request. Reading (stats, the user list, the apps, the activity log) never needs it.

> **Admin actions are recorded.** Confirming the password and code (right or wrong), inviting, deleting and changing an app each write an event to the [activity log](#get-adminactivity), in the same database transaction as the action itself, so an action can't happen without its record.

### `GET /admin/stats`

Counts for the admin dashboard. The user counts come from one query; `referrals` from two more.

**Response: `200`**

```json
{
  "success": true,
  "message": "Stats fetched successfully",
  "data": {
    "totalUsers": 42, "verifiedUsers": 37, "admins": 1,
    "newLast24Hours": 1, "newThisWeek": 5, "newThisMonth": 12, "newThisYear": 42,
    "referrals": [
      { "source": "x", "visits": 120, "signUps": 6, "verified": 4 }
    ]
  }
}
```

The four `new…` fields count accounts created within a **rolling window** back from the moment of the request (not since the start of a calendar week or month): the last 24 hours, 7 days, 30 days and 365 days. All four come from one pass over the table, so a client can switch between them without another request.

`referrals` covers the last 30 days, one entry per tag, sorted by tag, and is empty until a tagged link is used. `visits` are [counted visits](#post-metricsvisit); `signUps` are accounts created in the window with that sign-up source, and `verified` the ones among them that confirmed their email. A deleted account leaves its tag's `signUps` but its visit still counts, so `signUps / visits` is the tag's sign-up rate.

---

### `GET /admin/users`

One page of users, newest first, optionally filtered by a search.

**Query parameters**

| Parameter | Type | Rules |
|---|---|---|
| `page` | integer | Optional, ≥ 1, default `1` |
| `limit` | integer | Optional, 1–100, default `20` |
| `search` | string | Optional, up to 100 characters. Matches anywhere in the first name, last name or email, ignoring case. `%` and `_` are plain characters, not wildcards. `pagination.total` then counts only the matches. |

**Response: `200`**

```json
{
  "success": true,
  "message": "Users fetched successfully",
  "data": {
    "users": [
      {
        "id": "7a95b874-5c81-4cf8-8c88-33f6015c7aa5",
        "firstName": "Ada",
        "lastName": "Lovelace",
        "age": null,
        "email": "ada@example.com",
        "emailVerified": true,
        "role": "user",
        "avatarUrl": null,
        "createdAt": "2026-11-02T06:00:00.000Z",
        "lastActiveAt": "2026-11-02T09:41:00.000Z",
        "deviceCount": 2
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 42 }
  }
}
```

`lastActiveAt` is when any of the user's live sessions was last used, and `deviceCount` how many live sessions they have; `null` and `0` mean they aren't signed in anywhere. The device list itself (browser, IP) stays private to the user.

Passwords, token hashes and internal file IDs are never returned. A `page` past the end returns an empty `users` list.

---

### `GET /admin/activity`

One page of the **activity log** (an [audit log](GLOSSARY.md#logs-and-monitoring): who did what, to whose account, and when), newest first. Each event was written in the same database transaction as the action it records.

The log is **append-only**: the database refuses to edit any event, and refuses to delete one except when old events are pruned on schedule (90 days or a year, see the Privacy Policy). This is enforced by the database, not just by the code: the API connects as a [role](GLOSSARY.md#database) that may only add and read events, and a [trigger](GLOSSARY.md#database) on the table refuses edits from anyone. So a bug, a stray query or a stolen API database password can't rewrite history.

**Query parameters**

| Parameter | Type | Rules |
|---|---|---|
| `page` | integer | Optional, ≥ 1, default `1` |
| `limit` | integer | Optional, 1–100, default `20` |
| `action` | string | Optional, one of the actions below |
| `userId` | UUID | Optional. One person's log: everything they did **and** everything done to their account |

**Actions**

| `action` | Recorded when | `actorId` → `targetId` | `details` |
|---|---|---|---|
| `sign_in` | a sign-in succeeds | the user → themselves | `newDevice`: whether this browser had no live session |
| `sign_in_failed` | a wrong password for an **existing** account (an unknown email records nothing) | none → the account | |
| `email_verified` | a verify link is used | the user → themselves | |
| `password_changed` | `POST /auth/change-password` | the user → themselves | |
| `password_reset` | a reset link is used | the user → themselves | `firstPassword`: `true` when it finished an invite |
| `email_change_requested` | `POST /auth/change-email` with the right password, whether or not the new address is taken (so the log can't tell) | the user → themselves | none: the new address may belong to someone else |
| `email_changed` | a new email is confirmed | the user → themselves | `previousEmail` |
| `profile_updated` | `PATCH /auth/me` that changed a stored value | the user → themselves | `firstName`, `lastName`, `age`: `true` for each field whose value changed; never the values |
| `avatar_changed` | a photo is uploaded, or removed (removing one that's already gone records nothing) | the user → themselves | `removed`: `true` for a removal |
| `sessions_revoked` | `DELETE /auth/sessions/:id`, or `DELETE /auth/sessions` that signed at least one device out | the user → themselves | `count`: devices signed out; `current`: whether it was this device |
| `session_reuse_detected` | a refresh token that was already replaced came back, and its session was ended (see [refresh](#post-authrefresh)) | none → the user | `sameBrowser`: whether it came from the same browser and IP address as the session's last refresh |
| `account_deleted` | `DELETE /auth/me` | the user → themselves | `email`, kept since the account is gone |
| `admin_reauth` / `admin_reauth_failed` | `POST /admin/reauth`: password and code right / password wrong | the admin → themselves | |
| `mfa_enrolled` | `manage-users mfa` on the server set up or replaced a second factor | none → the admin | `replaced`: whether there was one before; `sessionsEnded`: devices signed out |
| `mfa_failed` | a wrong code after the right password. A right code used a second time records nothing | none at sign-in, otherwise the admin → the admin | `where`: `sign_in`, `sudo`, `email_change` or `password_change`; never the code |
| `mfa_locked` | the fifth wrong code in a row; no code is accepted for 15 minutes, and the admin is emailed once | as `mfa_failed` | `where` |
| `user_invited` | `POST /admin/users` | the admin → the new account | |
| `user_deleted` | `DELETE /admin/users/:id`, or `manage-users delete` on the server | the admin (none from the server) → the account | `email`, kept since the account is gone |
| `role_changed` | `manage-users role` on the server | none → the account | `role`; `secondFactorRemoved`: `true` when making an admin an ordinary user also removed their second factor |
| `app_registered` | `POST /admin/apps` | the admin → none | `clientId`, `name`, `type`, `scopes`, `idTokenAlg`, `redirectUrisAdded`, `postLogoutRedirectUrisAdded` |
| `app_updated` | `PATCH /admin/apps/:id` that changed something | the admin → none | `clientId`, `name`, and only what changed: `previousName`, `redirectUrisAdded`/`Removed`, `postLogoutRedirectUrisAdded`/`Removed`, `scopesAdded`/`Removed`, `idTokenAlg` with `previousIdTokenAlg`. Lists are space-separated. The addresses are kept because an extra one is what an investigation would look for |
| `app_secret_rotated` | `POST /admin/apps/:id/secret` | the admin → none | `clientId`, `name`, `overlapHours`; never the secret |
| `app_disabled` / `app_enabled` | an app was switched off / on. Switching off one that is off records nothing | the admin → none | `clientId`, `name` |
| `consent_granted` | `POST /oauth/requests/:id/consent` with `allow: true` that let an app see more than before (a first consent, or new scopes). Allowing scopes already allowed records nothing | the user → themselves | `clientId`: the app; `scopes`: everything the app may now see, space-separated |
| `consent_revoked` | an app was disconnected: by the person (`DELETE /auth/apps/:clientId`), or by a password change or reset (one event per app). Disconnecting an app that wasn't connected records nothing | the user → themselves | `clientId`: the app; `reason`: `user`, `password_changed` or `password_reset` |
| `token_reuse_detected` | `POST /oauth/token` was sent an authorization code or refresh token that was already used, or `/oauth/token` or `/oauth/revoke` was sent a refresh token by an app it wasn't issued to: someone copied it, and its refresh tokens were revoked | none → the user | `clientId`: the app the token was issued to; `grant`: `authorization_code` or `refresh_token`; `revoked`: refresh tokens deleted |

**Response: `200`**

```json
{
  "success": true,
  "message": "Activity fetched successfully",
  "data": {
    "events": [
      {
        "id": "0b7d…",
        "action": "user_invited",
        "source": "api",
        "details": null,
        "requestId": "f9de846b-2052-4ccb-9665-c5a63edc764e",
        "createdAt": "2026-11-02T12:02:00.000Z",
        "actorId": "a1f3…", "actorEmail": "chirag@example.com", "actorFirstName": "Chirag",
        "targetId": "7a95…", "targetEmail": "dev@example.com", "targetFirstName": "Dev"
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 93 }
  }
}
```

- `source` is `api`, or `cli` for `manage-users` on the server, which has no actor.
- `actorEmail`/`targetEmail` and the first names are looked up at read time, so they're `null` once that account is deleted; `details.email` then still says who it was.
- `requestId` is the request's [`X-Request-Id`](#request-ids), for finding its lines in the server logs.
- The **IP address is stored but never returned**, like the device list in [`GET /admin/users`](#get-adminusers): an admin needs to know what happened, not where people are.
- Events are kept for a limited time and then deleted automatically: `sign_in`, `sign_in_failed` and `admin_reauth` for **90 days**, everything else for **one year**.

**Errors:** `400` for an unknown `action`, a `userId` that isn't a UUID, or `limit` over 100.

---

### `POST /admin/reauth`

Confirms the signed-in admin's password and a new code from their authenticator app, which allows invites and deletes for the next **15 minutes**, **on this device only**: it's stored on the session, so another signed-in device has to confirm its own. Signing out, or changing or resetting the password, ends it early.

Confirming **starts a new session** on this device in place of the one the request came with, as signing in does. The response sets new `access_token` and `refresh_token` cookies, and tokens of the session before are refused (`401`). A browser stores them by itself; a client that keeps cookies by hand must use the new ones from then on, and shouldn't refresh while this request is under way. In the [device list](#get-authsessions), this device gets a new `id`.

If the request's refresh token belongs to this same session and had already been replaced, the same rule as at [refresh](#post-authrefresh) applies. When that rule finds reuse, `session_reuse_detected` is recorded, and the account is emailed unless this request comes from the same browser and IP address as the session's last refresh. The confirmation itself still succeeds.

**Body**

| Field | Type | Rules |
|---|---|---|
| `password` | string | Required |
| `code` | string | Required: six digits. The code used to sign in is used up, so right after signing in, wait for the next one |

**Response: `200`**

```json
{ "success": true, "message": "Password and code confirmed", "data": { "expiresAt": "2026-11-02T08:15:00.000Z" } }
```

**Errors**

| Status | Message |
|---|---|
| `400` | `Incorrect password` (a `400`, not a `401`: the session is fine, so a client shouldn't try to refresh it) |
| `401` | `Session has ended`: it was signed out, or confirmed in another tab, while this request was being checked. The code isn't used up, no cookie is set, and it doesn't count as a wrong password. If another tab confirmed, the browser already has the new cookies: refresh, then send this again |
| `403` | `"code": "MFA_INVALID"`: a wrong or already used code |
| `429` | 5 wrong passwords in 15 minutes. See [Rate limits](#rate-limits). Or, with `"code": "MFA_LOCKED"`, 5 wrong codes in a row |
| `503` | `"code": "MFA_UNAVAILABLE"`: the server can't check codes, as at [sign-in](#post-authsign-in) |

---

### `POST /admin/users`

**Invites** someone. The account is created without a password and unverified, and the person is emailed a link to choose their password. The link lasts **72 hours** and is a reset link (`/reset-password?token=…&invite=1`), so using it sets the password and verifies the email in one step. Nobody can sign in to the account before that. If the link expires, "Forgot password" sends a new one. The admin never knows the person's password.

🔑 Needs a recent password confirmation (`REAUTH_REQUIRED` otherwise).

**Body**

| Field | Type | Rules |
|---|---|---|
| `firstName` | string | Required, 2–45 characters |
| `lastName` | string \| null | Optional, up to 45 characters |
| `email` | string | Required, valid email, up to 254 characters |

Any other field, such as `role` or `password`, is refused with a `400`: invited accounts are always `user`.

**Response: `201`**: the new user (with `emailVerified: false`), in the same shape as one entry of [`GET /admin/users`](#get-adminusers).

**Errors**

| Status | Message |
|---|---|
| `400` | `Invalid input fields: …` (including an unknown field) |
| `403` | `Confirm your password to continue` with `"code": "REAUTH_REQUIRED"` |
| `409` | `A user with this email already exists`. Unlike sign-up, this endpoint says so: admins can already see every account. No mail is sent. |
| `429` | See [Rate limits](#rate-limits) |

---

### `DELETE /admin/users/:id`

Deletes a user and their profile picture. Their sessions end at once: the next request with their access token gets `401 Session has ended`. If their email was verified, they're sent a short "your account was deleted" email; an unverified address may belong to someone else, so it gets nothing. The delete is permanent: there is no soft delete, because the Privacy Policy promises deletion.

🔑 Needs a recent password confirmation (`REAUTH_REQUIRED` otherwise).

**Response: `200`**

```json
{ "success": true, "message": "User deleted successfully", "data": { "id": "7a95b874-…" } }
```

**Errors**

| Status | Message |
|---|---|
| `400` | `Invalid input fields: id: Invalid user id` |
| `403` | `Not to be deleted: an admin cannot delete their own account` / `Not to be deleted: an admin cannot delete another admin account` / `Confirm your password to continue` (`REAUTH_REQUIRED`) |
| `404` | `User not found` |
| `429` | See [Rate limits](#rate-limits) |

### Apps

The sites and apps that may use [Sign in with CKAuth](#sign-in-with-ckauth-beta). Only admins register them. These endpoints work while Sign in with CKAuth is switched off (`OIDC_ENABLED`), so apps can be prepared before it opens (every app that is on starts working the moment it does), and switched off after it closes.

- **Every write needs a recent confirmation** (🔑, `REAUTH_REQUIRED`), records one event in the same transaction, and shares one [rate limit](#rate-limits).
- **Every verified admin gets an email** when an app is registered, gains an address or scope, gets a new secret or is switched on.
- **Apps are never deleted, only switched off.** Deleting one would also erase what people allowed.

**An app** in every answer below:

```json
{
  "clientId": "3f0c8a52-…", "name": "Corner Shop", "type": "confidential", "status": "active",
  "kind": "web", "host": "shop.example",
  "redirectUris": ["https://shop.example/callback"], "postLogoutRedirectUris": ["https://shop.example/"],
  "allowedOrigins": [], "scopes": ["openid", "profile", "email"], "idTokenAlg": "RS256",
  "createdAt": "2026-12-27T10:00:00.000Z", "updatedAt": null, "version": "2026-12-27T10:00:00.000Z",
  "people": 12, "previousSecretEndsAt": null
}
```

| Field | Meaning |
|---|---|
| `type` | `confidential`: has a server that can keep a secret. `public`: runs in a browser, on a phone or on a computer, so it has no secret. It can't be changed later, and it decides how `/oauth/token` counts the app (see [Rate limits](#rate-limits)). |
| `kind`, `host` | As in [`GET /auth/apps`](#get-authapps). |
| `idTokenAlg` | `RS256` or `ES256`: how this app's ID tokens are signed. The app's library must accept the same one. Apps registered before 29 Dec 2026 have `ES256`. |
| `allowedOrigins` | The pages that may call `/oauth/token` from a browser. CKAuth works them out from a public app's redirect addresses: every `https` origin, and every `http://127.0.0.1` with a port. |
| `people` | How many people allow the app. Never who. |
| `previousSecretEndsAt` | Until when the secret before the last renewal still works, or `null`. |
| `version` | Which state of the app this is. Send it back with a change. |

#### `GET /admin/apps`

Newest first, paged like [`GET /admin/users`](#get-adminusers) (`page`, `limit`). `data` is `{ "available": true, "apps": [ … ], "pagination": { … } }`. `available` says whether Sign in with CKAuth is switched on.

#### `GET /admin/apps/:id`

One app. `404 App not found` if there is none.

#### `POST /admin/apps`

🔑 Registers an app.

| Field | Type | Rules |
|---|---|---|
| `clientId` | UUID, lowercase | Made by the caller, once per form. It is the app's `client_id`, and it makes a request that is sent twice register one app. |
| `name` | string | 1 to 80 characters, nothing invisible. |
| `type` | string | `confidential` or `public`. |
| `redirectUris` | string[] | 1 to 10. See below. |
| `postLogoutRedirectUris` | string[] | Optional, at most 10, on the same host or scheme as the redirect addresses. |
| `scopes` | string[] | `openid` and any of `profile`, `email`, `offline_access`. |
| `idTokenAlg` | string | Optional: `RS256` or `ES256`. `RS256` if left out. |
| `sharesHost` | boolean | Optional: the answer to `HOST_IN_USE`. |

Any other field is a `400`: no field skips a rule.

**Which addresses are accepted.** `/authorize` compares addresses as text, so one is stored exactly as typed or refused, and the error shows the form to copy.

- **A site:** `https://` with a public host name. No port, IP address, `#`, user name or password.
- **A program on a computer:** `http://127.0.0.1`, with or without a port. Any port then works when signing in.
- **A phone app:** a scheme in reverse-domain form with one slash, `com.example.app:/callback`. Public apps only.
- All addresses of a site are on **one host**. A host can't be changed later: people get one ID (`sub`) per host, so a new domain is a new app. A phone or computer app may mix `127.0.0.1` with one scheme, but never with `https`.
- `code`, `state`, `iss`, `error`, `error_description` and `error_uri` can't be in an address's query: CKAuth adds them.

> **A company's site and its phone app see different IDs for the same person**, unless the phone app also uses an `https` address on the site's host (universal links on iOS, app links on Android). Prefer those.

**Response: `201`**, with `Cache-Control: no-store`: `data` is `{ "app": { … }, "clientSecret": "ckauth_secret_…" }`. **The secret is in this answer and never again**; CKAuth keeps only its hash. A public app has no `clientSecret`.

| Status | Code | Meaning |
|---|---|---|
| `400` | | `Invalid input fields: redirectUris.1: Write it exactly like this: https://shop.example/, …`: the number is the address's place in the list, from 0 |
| `409` | `HOST_IN_USE` | Another app uses this host, so both would know each person by the same ID. If that is meant, send again with `sharesHost: true`. |
| `409` | `ALREADY_REGISTERED` | This `clientId` exists, usually from the same press sent twice. If the secret was never seen, renew it. |

#### `PATCH /admin/apps/:id`

🔑 Changes `name`, `redirectUris`, `postLogoutRedirectUris`, `scopes` or `idTokenAlg`; a list replaces the whole list. `version` is required. Answers with the app.

- **Changing `idTokenAlg`** applies from the next sign-in or refresh. Codes and refresh tokens stay, and no email is sent. Change it in the app too: an app that accepts only one algorithm fails until both agree.
- **Removing a scope** takes it out of everyone's permission and ends the codes and tokens of the people who had allowed it. Added back, they are asked again.
- **Removing a redirect address** ends the sign-ins and unused codes on their way to it. Tokens already issued stay: if the address was hostile, switch the app off and on as well.
- **`409 APP_CHANGED`**: someone changed the app since this `version`. Nothing was saved.

#### `POST /admin/apps/:id/secret`

🔑 A new secret. Body: `version`, and `overlapHours`, how long the current one goes on working: `24` (the default), `168` or `0`. At most two secrets work at a time, so an older one still in its overlap ends at once. Answers like registering, once, with `no-store`. `400` for a public app; `409 APP_CHANGED` as above. It works while the app is off: after a leak, renew first, then switch it on.

#### `POST /admin/apps/:id/disable` and `POST /admin/apps/:id/enable`

🔑 The off switch, and back. Switching off ends everything CKAuth gave the app: waiting sign-ins, codes, refresh tokens and access tokens. None of it works again after switching on. What people allowed is kept, so they aren't asked again. Doing it twice is a `200` that changes nothing.

---

## Health

### `GET /health`

Says whether the API can do its job, for an uptime monitor: it runs one small query against the database. (`GET /` only says that the process is running, so it stays `200` while the database is down.) No authentication and no rate limit. Calls within 5 seconds share one answer, so a flood of them can't reach the database. `HEAD` works too.

**Response: `200`**, with `Cache-Control: no-store`:

```json
{ "success": true, "message": "Healthy", "data": null }
```

**Errors**

| Status | Message |
|---|---|
| `503` | `Service unavailable`: the database refused the query or didn't answer within 2 seconds. The reason is only in the server's log. |

Redis isn't part of the answer: without it, sign-in still works but rate limits stop counting.

---

## Typical flows

### New user

```
POST /auth/sign-up                 → 201, show "check your inbox"
   (user clicks the email link → your /verify-email?token=… page)
POST /auth/verify-email/:token     → 200, with { password }, cookies set (signed in)
GET  /auth/me                      → 200
```

### Session expired

```
GET  /auth/me                      → 401
POST /auth/refresh                 → 200, new cookies
GET  /auth/me                      → 200 (retry)
   (if refresh returns 401 → go to sign in)
```

### Forgot password

```
POST /auth/forgot-password         → 200, show "check your inbox"
   (user clicks the email link → your /reset-password?token=… page)
POST /auth/reset-password/:token   → 200, with { newPassword }
POST /auth/sign-in                 → 200
```
