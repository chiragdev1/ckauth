# Spec 02: Public routes, browser apps and `/authorize` gaps

**Milestone:** M5 · **Needs first:** spec 01 · **Migration:** none · **Rules:** 5, 9, 11, 16, 22–25; ASVS 5 10.7.1; RFC 8252 §8.6, RFC 10017

**Built:** 27 Dec 2026

## Goal

The OIDC addresses answer at `https://ckauth.chiragdev.com`, apps that run in the browser can call them, and three gaps in `/oauth/authorize` are closed. It all stays invisible while `OIDC_ENABLED` is off.

## Behaviour

### Routing (`deploy/ckauth.caddy`)

| # | CKAuth must |
|---|---|
| R1 | Send **exactly these paths** to the API, with nothing stripped: `/.well-known/openid-configuration`, `/.well-known/jwks.json`, `/oauth/authorize`, `/oauth/token`, `/oauth/userinfo`, `/oauth/revoke`, `/oauth/logout`. Everything else under those prefixes stays with the web container, so `/.well-known/security.txt` can be a plain file |
| R2 | Leave `Cross-Origin-Opener-Policy` off `/oauth/authorize` and `/oauth/logout`. It would cut a sign-in popup off from its app (rule 9) |
| R3 | Keep every other security header, and the log filter that removes queries and `Location` |
| R4 | Answer `404` on all seven while the switch is off |

### `POST /oauth/authorize`

| # | CKAuth must |
|---|---|
| R5 | Accept a form `POST` (OIDC Core 3.1.2.1 requires it) and answer `303` to the `GET` form, as in spec 01, L2. Form bodies are parsed on this route only, at most 8 KB. The `GET` does all the checking and counting, so there is one set of checks. A bad or oversized body ends on CKAuth's error page, as in spec 01, L2 |

### Browser apps (CORS)

*CORS* is how a server tells a browser which other sites' pages may read its answers.

| # | CKAuth must |
|---|---|
| R6 | On `/oauth/token`, `/oauth/userinfo` and `/oauth/revoke`, answer a preflight (`OPTIONS`) with permission only if the `Origin` is registered to **some active public app**. A preflight doesn't say which app is calling |
| R7 | On the real request, once the app is known, allow the origin only if it is registered to **that** app. A public app's request from any other origin is refused (`invalid_request`) **before a code or refresh token is spent**. Until the app is known (a body that can't be read, failed authentication, a `429`), R6's rule decides, so its developer can read the error. `/oauth/userinfo` spends nothing, so there the header is just left out. A confidential app's answer never carries an allow header |
| R8 | Let a permitted origin read errors too, so a developer sees `invalid_grant`, not a vague "CORS error" |
| R9 | Always send `Vary: Origin` on these three. Never send `Access-Control-Allow-Credentials`, `*` or an unregistered origin. `Origin: null` is never allowed |
| R10 | Allow only the methods each route has, the request headers `Authorization` and `Content-Type`, and expose `WWW-Authenticate` and `Retry-After`. Preflights may be cached for 10 minutes |
| R11 | Leave requests without an `Origin` header exactly as they are today: servers and mobile apps don't send one |
| R11a | Count another site's requests apart, so its page can't use up its visitor's limits: at `/oauth/token` and `/oauth/revoke`, requests from an origin no active public app registered; at `/oauth/authorize` and `/oauth/logout`, requests the browser marks as an image or a frame (`Sec-Fetch-Dest`). Added while building: browser apps share their visitor's IP address with every page the visitor opens |

### Gaps in `/oauth/authorize` found while writing this

| # | CKAuth must |
|---|---|
| R12 | **Always show consent when the code goes to a private scheme or `127.0.0.1`**, even if the person allowed the app before. Any program on the device can claim those addresses and pose as the app. `prompt=none` answers `consent_required`. Today a remembered consent skips the screen for these too |
| R13 | Honour `id_token_hint` with `prompt=none`: if the hint isn't a valid ID token for this app, or names someone other than the signed-in person, answer `login_required`. Hints are checked as in spec 01, L5 (expiry ignored). The check only reads: it never creates a `sub`. Today the hint is ignored, so an app could silently get a different account. Without `prompt=none` it is still ignored, and the docs tell apps to compare `sub` |

## It must not

- Send all of `/oauth/*` or `/.well-known/*` to the API.
- Put CORS headers on `/auth`, `/admin`, `/metrics`, `/oauth/authorize`, `/oauth/logout` or the consent API.
- Treat CORS as authentication. It protects browsers; PKCE, secrets and single-use codes protect tokens.

## Pass or fail

| # | Passes when | Fails if |
|---|---|---|
| 1 | With the real Caddy file in front of the API: seven paths reach it, `/oauth/requests/x` and `/.well-known/anything-else` don't | one path too many or too few |
| 2 | Switch off: all seven are `404`, the rest of the site is unchanged | any of them answers, or sign-in to CKAuth itself changes |
| 3 | `POST /oauth/authorize` from another site, signed in and already allowed: a code, no sign-in page, in three browser engines | the person is asked to sign in |
| 4 | `POST` with `client_id` twice: refused like the `GET` | either copy wins |
| 5 | App A's origin calling with app B's `client_id` and valid code: refused, and **the code still works** for B | code spent, or tokens returned |
| 6 | Preflight from an unregistered origin, a disabled app's, a confidential app's, `null`, `https://app.example.evil.com`, and the right host on `http`: no allow header | any is allowed |
| 7 | A single-page app on another site completes sign-in, refresh, userinfo and revoke in a real browser | any step needs a proxy |
| 8 | Every answer on the three routes has `Vary: Origin`, errors and `429` included | one is missing |
| 9 | A loopback app allowed yesterday: consent is shown; `prompt=none` gives `consent_required`. An `https` app allowed yesterday: no screen | either behaves like the other |
| 10 | `prompt=none` with Asha's hint while Ravi is signed in: `login_required` | a code for Ravi |
| 11 | `check-live-headers.js` and `check-repo.js` cover R1, R2 and R9, and each fails on a broken file | a check that can't fail |

## Touches

`deploy/ckauth.caddy`, `scripts/check-repo.js`, `scripts/check-live-headers.js`, `src/app/oauth/{routes,controller,grant}.ts`, a new `cors.ts`, README ("Known limitations": CORS), API.md. The staging setup generates its site file from this one and must be updated with it.

## Decisions

| Choice | Why | Instead of |
|---|---|---|
| **A list of exact paths** | A new internal route is never public by accident | `/oauth/*`, one line shorter |
| **Refuse a wrong origin (R7)**, not just omit the header | Without it the code is spent and tokens are made before the browser hides the answer | Header only |
| **No limiter on preflights** | One small query and no secret. A limiter would break sign-in behind shared office addresses | A per-IP cap. Revisit if preflights show up in monitoring |

**Known limit:** silent sign-in in a hidden iframe doesn't work, because browsers don't send the session cookie there. The docs point to refresh tokens, one refresh at a time: two tabs refreshing at once look like a stolen token. The planned grace period for browser apps stays on the roadmap, after the Beta.
**Undo:** the switch, or the previous `ckauth.caddy`.

## What building it taught

- **A new kind of caller changes old rules.** The limits were right for servers and wrong once pages could call (Q4). R11a wasn't in the draft. The per-app limits were still wrong when this shipped, and were fixed the same day.
- **CORS hides an answer; it doesn't stop the request.** The refusal had to come before the code is spent (Q6).
- **A list kept in three files needs a check that compares them**, and the live site needs one that says "on", "off" or "half on" (Q11).
