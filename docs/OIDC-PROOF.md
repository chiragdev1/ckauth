# Proof that Sign in with CKAuth is safe

{{INTRO}}

## The gates

{{GATES}}

## Every row of the specs

Each spec ends with a table of what must be true ("Pass or fail"). `03-6` is row 6 of [spec 03](specs/03-signing-keys.md). Every row was seen to fail when its spec was built; the tests are named as in [OIDC.md](OIDC.md#proof-of-the-rules), and `scripts/checks/oidc-proof.js` fails if one is missing or skipped.

| Row | Test |
|---|---|
| 01-1 | `oauth-logout: row 1: get and post from another site change nothing` |
| 01-2 | `oauth-logout: row 2: an address one character off, on another app or on a disabled app` |
| 01-3 | `oauth-logout: row 3: a hint ckauth did not sign as an id token` |
| 01-4 | `oauth-logout: row 4: a genuine hint proves the app though it expired` |
| 01-5 | `oauth-logout: row 5: an unregistered address never comes back` |
| 01-6 | `oauth-logout: row 6: refused from a sibling or another site` |
| 01-7 | `oauth-logout: row 7: sign out ends this device only` |
| 01-8 | `oauth-logout: staying signed in changes nothing and still returns; row 8` |
| 01-9 | `oauth-logout: row 9: the request log names the route and never the query`<br>`checks/caddy: the log keeps neither the query nor the Location`<br>`oidc-log-search: after everything an app and a person can do` |
| 01-10 | `e2e/oauth-logout: sign out: asked first, then back at the app`<br>`e2e/oauth-logout: stay signed in, by keyboard`<br>`e2e/oauth-logout: fits a 320 px screen`<br>`e2e/oauth-logout: opens in a popup that keeps its opener` |
| 01-11 | `oauth-logout: row 11: a body that is too long, not a form` |
| 01-12 | `oauth-logout: a cookie that was just renewed in another tab`<br>`oauth-logout: signing out with a cookie renewed a moment earlier` |
| 01-13 | `oauth-logout: the front door's limit, which any site can use up`<br>`oauth-logout: the page's own limit never blocks the sign-out` |
| 01-14 | `e2e/oauth-logout: an app with its own link type` |
| 01-15 | `e2e/oauth-logout: two tabs opening after the access token expired` |
| 01-16 | `e2e/oauth-logout: when the check fails, signing out is still offered` |
| 01-17 | `e2e/oauth-logout: an address naming two apps` |
| 02-1 | `checks/caddy: row 1: exactly the seven addresses reach the api` |
| 02-2 | `oidc: docs/specs/02, row 2: all seven public addresses are a 404` |
| 02-3 | `oauth-authorize: row 3: a 303 to the same request as a GET`<br>`e2e/oauth-browser-app: row 3: a form post from another site` |
| 02-4 | `oauth-authorize: row 4: a parameter sent twice is refused exactly as on the GET` |
| 02-5 | `oauth-browser-apps: a code: refused from anywhere else before it is spent` |
| 02-6 | `oauth-browser-apps: every other origin gets nothing` |
| 02-7 | `e2e/oauth-browser-app: row 7: a single-page app on another site` |
| 02-8 | `oauth-browser-apps: a permitted origin reads each error`<br>`oauth-browser-apps: a broken json body and a method the route doesn't have vary too`<br>`oauth-browser-apps: a 429 on /token and /revoke is readable`<br>`oauth-browser-apps: a 429 on /userinfo too` |
| 02-9 | `oauth-authorize: consent again, and prompt=none gives consent_required`<br>`oauth-authorize: an app with both kinds: its https address still goes straight back` |
| 02-10 | `oauth-authorize: someone else's hint: login_required` |
| 02-11 | `checks/live-headers: each way of breaking it is reported`<br>`checks/oidc-routes: caught in the caddy file`<br>`checks/oidc-routes: caught in the code` |
| 03-1 | `oidc-keys: the planned change: every sign-in works` |
| 03-2 | `oidc-keys: a leaked key: once it's replaced and not listed` |
| 03-3 | `oidc-keys: 503 on sign in with ckauth, one clear log line`<br>`oidc-keys: four keys: refused, though each is good` |
| 03-4 | `oidc-keys: prints the public half on one line`<br>`oidc-keys: anything else: an error that repeats none of it`<br>`oidc-keys: the signing key missing, garbage, doubled or on another curve` |
| 03-5 | `oidc-keys: a published extra key is accepted; an unknown kid` |
| 03-6 | Not done: needs staging. The steps are under P12 below |
| 04-1 | `app-addresses: row 1: at least 60, each with the expected answer`<br>`app-addresses: whatever is accepted is stored as typed` |
| 04-2 | `admin-apps: signed out, not an admin, no second factor, no sudo mode` |
| 04-3 | `admin-apps: row 3: two local apps know the same person by different subs` |
| 04-4 | `admin-apps: row 4: a scope removed and added back` |
| 04-5 | `admin-apps: row 5: 20 Allows, 20 refreshes, disconnects and deletions` |
| 04-6 | `admin-apps: row 6: the old secret works for as long as chosen` |
| 04-7 | `admin-apps: row 7: a secret appears in one answer` |
| 04-8 | `admin-apps: row 8: when the event can't be written, the change is undone`<br>`admin-apps: row 8, the other way round` |
| 04-9 | `admin-apps: row 9: two admins with the same copy` |
| 04-10 | `e2e/admin-apps: row 10: register, copy the secret, sign in with a real client library` |
| 04-11 | `admin-apps: row 11: a browser app's addresses decide at once` |
| 04-12 | `admin-apps: row 12: pressed twice at once: one app`<br>`e2e/admin-apps: two presses make one app` |
| 05-1 | `connected-apps: row 1: at once, refresh, /userinfo and an unused code are refused` |
| 05-2 | `connected-apps: row 2: another person's consent to the app` |
| 05-3 | `connected-apps: row 3: refreshes running while the app is disconnected`<br>`connected-apps: row 3, forced: a refresh that commits during the disconnect` |
| 05-4 | `connected-apps: row 4: two at once both succeed, with one event` |
| 05-5 | `connected-apps: row 5: connecting again asks again, finds the same sub` |
| 05-6 | `connected-apps: row 6: from a sibling site, or signed out` |
| 05-7 | `connected-apps: row 7: an unknown app and one never allowed` |
| 05-8 | `e2e/connected-apps: row 8, by keyboard`<br>`e2e/connected-apps: row 8, at 320 px` |
| 05-9 | `connected-apps: with the feature switched off: said so`<br>`e2e/connected-apps: with sign in with ckauth switched off the card is hidden` |
| 05-10 | `connected-apps: deleting the account at the same moment` |
| 06-1 | `totp: row 1: the rfc 6238 test values` |
| 06-2 | `second-factor: row 2: the right password without a code` |
| 06-3 | `second-factor: row 3: the same code a second time is refused`<br>`second-factor: rows 3 and 15: the same code twice at once` |
| 06-4 | `totp: row 4: one step early or late passes` |
| 06-5 | `second-factor-redis-down: row 5: after five wrong codes the sixth is refused` |
| 06-6 | `second-factor: row 6: an admin without a second factor gets nothing`<br>`second-factor: row 6: nor does a session from before` |
| 06-7 | `second-factor: row 7: a wrong password answers the same` |
| 06-8 | `second-factor: rows 8 and 14: wrong, missing, short or malformed`<br>`totp: row 8: another key does not open it` |
| 06-9 | `totp: row 9: copied to another user's row` |
| 06-10 | `second-factor: row 10: a password reset keeps the second factor` |
| 06-11 | `second-factor: row 11: after a password change, /admin works on that device` |
| 06-12 | `second-factor: row 12: seven correct sign-ins in 15 minutes` |
| 06-13 | `second-factor-redis-down: row 13: of 200 different codes sent at once` |
| 06-14 | `second-factor: rows 8 and 14: wrong, missing, short or malformed`<br>`totp: row 14: a missing, short or malformed key is one log line` |
| 06-15 | `second-factor: rows 3 and 15: the same code twice at once` |

## Threat model

{{P2}}
