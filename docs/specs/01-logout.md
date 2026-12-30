# Spec 01: Sign out at CKAuth (`/oauth/logout`)

**Milestone:** M4, the last part · **Needs first:** the revoke work merged · **Migration:** none · **Rules:** [OIDC.md](../OIDC.md) 4, 5, 9, 11, 14; ASVS 5 10.6.2

**Built:** 27 Dec 2026

## Goal

An app that signed someone out can send them to CKAuth to sign out there too, then get them back. This is *RP-Initiated Logout*: the app (the relying party) starts it, CKAuth finishes it.

## Behaviour

| # | CKAuth must |
|---|---|
| L1 | Accept `GET /oauth/logout` with `id_token_hint`, `client_id`, `post_logout_redirect_uri` and `state`, all optional. Ignore `logout_hint`, `ui_locales` and unknown parameters |
| L2 | Accept the same request as a form `POST`, answered with a `303` to the `GET` form of the same address. A cross-site `POST` carries no `SameSite=Lax` cookie, but the `GET` after a `303` does (checked in Chromium, Firefox and WebKit, 20 Dec 2026). Repeated parameters must survive the rewrite, so L4 can refuse them. A body that isn't a form, is over 8 KB, or would make an address over 8 KB ends on CKAuth's error page (Node refuses requests with more than 16 KB of headers) |
| L3 | **Change nothing on `GET` or on that `POST`.** Only L7's button signs anyone out. Other sites can send a browser here at will |
| L4 | Work out which app is asking. From a valid `id_token_hint`: its `aud`. Otherwise: `client_id`. If both are sent and differ, the app is unknown. A repeated parameter, a disabled app or a bad ID also means unknown |
| L5 | Accept a hint only if it is an ID token CKAuth signed: ES256, a published key, `typ: JWT`, `iss` = CKAuth. **Expiry is ignored**, as the standard recommends (ID tokens live 5 minutes, sessions live days). At most 4 KB. An invalid hint counts as no hint |
| L6 | Accept a return address only if the app is known and active and the address is **exactly** one of its registered `post_logout_redirect_uris`. No loopback-port exception. `state` must match `/authorize`'s rule (512 printable characters) or it is dropped |
| L7 | Send the browser to a new page, `/authorize/logout`, which asks: **"Sign out of CKAuth too?"** with "Stay signed in" and "Sign out". It shows which account is signed in, and the app's name and host when the app and return address are both valid |
| L8 | On "Sign out": delete this browser's `sessions` row, clear the session cookies, return to the app. Same code path as `POST /auth/logout`, so it works with an expired access token, and with a cookie another tab renewed a moment earlier. The page then says "You're signed out" by itself, since an address that opens a phone or desktop app leaves the tab open |
| L9 | On "Stay signed in": change nothing, return to the app, or to the dashboard when there is no valid return address |
| L10 | With no valid return address: end on CKAuth's own "You're signed out" message, with a link to the home page |
| L11 | With nobody signed in: skip the question. Go straight back only if **a valid hint** proved the app and the browser sent no session cookie (a cookie that matches no session may be one that is being renewed, so the page decides); otherwise show "You're signed out" with a button back to the app |

> **Replaced by [spec 09](09-rs256.md)** (29 Dec 2026): in L5, a hint signed with RS256 is accepted as well as ES256.

**The API behind the page** (JSON, called through `lib/api.ts`):

- `GET /oauth/logout/request?client_id&post_logout_redirect_uri` → `{app: {name, host} | null, signedInAs: email | null}`. The app is `null` unless both values are valid, so the endpoint can't be used to look up app names. `no-store`; reads the session like `/oauth/authorize`, so an expired access token doesn't matter. Answers only CKAuth's own pages, so another site can't use up its limit.
- `POST /oauth/logout/confirm` `{clientId?, postLogoutRedirectUri?, state?, signOut: boolean}` → `{redirectTo: string | null}`. Behind `refuseCrossSite`. It **checks L4 and L6 again** from the database: the page's own address is never trusted.

The ID token hint contains a name and email, so it never travels further than the first request: L7's address carries only `client_id`, the return address and `state`.

## It must not

- Sign anyone out without a click, or from another site's request.
- Redirect to an address that isn't registered, or put one on the page as a link or text.
- End other devices' sessions, withdraw consents, or revoke apps' refresh tokens. Apps revoke their own (`/oauth/revoke`); `offline_access` means "while I'm away".
- Log the hint, or use an ID token as proof of *who is signed in*. Only the session cookie says that.

## Pass or fail

| # | Passes when | Fails if |
|---|---|---|
| 1 | `GET` and `POST` from another site, with a live session: the session still works afterwards | any row or cookie changed |
| 2 | A return address one character off, on another app, or on a disabled app ends on CKAuth's page | any redirect off CKAuth |
| 3 | A tampered hint, an access token used as a hint, HS256 signed with the public key, `alg: none`: all treated as no hint | any of them counts as proof |
| 4 | An expired but genuine hint still identifies its app | a normal sign-out an hour later can't return |
| 5 | `confirm` posted with an unregistered address: `redirectTo: null` | the address comes back |
| 6 | `confirm` from a sibling `*.chiragdev.com` origin: `403`, session alive | signed out |
| 7 | "Sign out" ends this device only; the other device and the app's refresh token still work | either stops |
| 8 | The return carries the exact `state`, also when the registered address already has a query | `state` missing, altered or doubled |
| 9 | The hint never appears in the API log, the Caddy log or the page's address | any trace |
| 10 | In a browser: full flow, both buttons, 320 px wide, keyboard only, and opened as a popup | the popup loses its link to the app |
| 11 | A 9 KB or JSON body on `POST` ends on CKAuth's error page; a 5 KB hint on `GET` counts as no hint | a `500`, a `431`, or a redirect to an app |
| 12 | Right after another tab renewed the session, an old cookie still leads to the question, and "Sign out" still ends the session | straight back to the app, or "signed out" with a live session |
| 13 | With the front door's limit and the page's limit used up, "Sign out" still works | a `429` on the sign-out |
| 14 | Returning to an app with its own link type: the tab says signed out, and its buttons work | the old email, or dead buttons |
| 15 | Two tabs open after the access token expired and renew at the same moment: both stay signed in (added by the review, 27 Dec 2026) | either tab signs the browser out by itself |
| 16 | When `/logout/request` fails, the page still offers "Sign out" | only "Try again" |
| 17 | A page that names no app never sends the person to one | an address nobody was shown |

Tests 1–9 and 11–13 go in `test/oauth-logout.test.ts`, tests 10 and 14–17 in Playwright. Each is seen to fail once.

## Touches

`src/app/oauth/` (new `logout-controller.ts`, ID-token-hint check), `routes.ts`, `rate-limit.ts` (per IP, 100 per 15 min, counted apart for the `GET` and for `/logout/request`, so a site that floods the first can't block the page; none on `/logout/confirm`, like `/auth/logout`; the `POST` only redirects, so the `GET` counts it), `app.tsx`, a new page, `frontend/Caddyfile` `@app`, API.md. UI through `/ui-change`, with the Beta badge.

## Decisions

| Choice | Why | Instead of |
|---|---|---|
| **Always ask** | Leaving a shop shouldn't silently end a sign-in used by five other apps. ASVS 10.6.2 and the standard (a SHOULD) agree | Signing out at once when the hint is valid: one click fewer, but any old ID token could sign people out |
| **No stored request** | Nothing here is secret and every value is checked again, so there is no table to fill or prune | A pending row like `/authorize`'s |
| **`client_id` alone may return, after a click** | The standard allows it when the target is confirmed another way: here an admin registered that exact address and a person pressed a button | Requiring the hint, which forces apps to keep ID tokens full of personal data |

**Known limit:** the app can't tell which button was pressed. The docs say so.
**Undo:** turn `OIDC_ENABLED` off, or redeploy the previous image. No data changes.

## What building it taught

- **A review after the merge found the worst bug:** two tabs could sign each other out without a click. Review before merging, and by someone who didn't write it (Q1, Q2, Q3).
- **"No limit on the sign-out" wasn't enough:** the page before it had one that other sites could use up, and then no button (Q4, Q5).
- **Rows 15 to 17** were missing from "Pass or fail". "What if two tabs…" and "what if the check fails…" belong in the first draft.
