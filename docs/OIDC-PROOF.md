# Proof that Sign in with CKAuth is safe

The evidence behind [Sign in with CKAuth](OIDC.md): 14 **gates** (checks with a pass mark, set before the work began in [spec 07](specs/07-proof.md)), what each one found, and a table for every rule, threat and public checklist. It names what fails and what hasn't been done as plainly as what passes.

> **The launch is not cleared.** 13 of the 14 gates are blockers. One of those fails today (P6), and one hasn't been done (P12), because it needs a **staging** server: a copy of production to practise on. `OIDC_ENABLED` stays off in production until they pass, or until the owner changes a gate in writing.

Results are from 27 Dec 2026; the rows of [spec 09](specs/09-rs256.md) and what [P5](#p5-conformance) says about RS256 are from 29 Dec 2026. The heavy checks run on GitHub (`.github/workflows/proof.yml`): on every pull request that changes the code they cover, every Wednesday, and by hand. The logs are public, so a scanner there says how many problems it has, never which.

## The gates

| # | Gate | Result | How to run it again |
|---|---|---|---|
| P1 | One test per rule and per row of the specs | **Passed.** 31 rules have a test, and 57 deliberate breaks of the code were each caught by the test named for them. Rules 26 and 33 are about process. One row (03-6) needs staging | `node scripts/check-repo.js`, `node scripts/proof/breaks.js` |
| P2 | Threat model | **Passed.** Every threat [below](#threat-model) has a control and a test, or is an accepted risk with a reason | `node scripts/check-repo.js` checks that the tests exist |
| P3 | An independent client library | **Passed**, with `openid-client`, as an app with a server and as an app in the browser | `pnpm e2e oauth-server-app oauth-browser-app` |
| P4 | Browser tests, with two tabs | **Passed:** all 208 tests on GitHub, in Chromium, Firefox, WebKit and a phone size. It found a [real fault](#what-the-proof-found) | `pnpm e2e`, or the `e2e` jobs, one for each browser setup |
| P5 | The OpenID Foundation's conformance suite | **Passed** (29 Dec 2026). "Config OP" passes, and "Basic OP" fails only for the two causes decision G1 allows: [below](#p5-conformance) | The `conformance` job |
| P6 | Public checklists | **Failed.** RFC 9700 and RFC 10017 are answered in full. ASVS 10.4.2 is only partly met, and chapters 6 and 7, about ordinary sign-in, aren't met yet: [the lists](#checklists) | Read them again when the code or the standards change |
| P7 | Races, 100 rounds each | **Passed:** no survivor and no deadlock, also with the bad order forced. It found one fault | `RACE_ROUNDS=100 pnpm test:only oidc-races oauth-app-locks connected-apps` |
| P8 | Generated input, 10,000 cases each | **Passed:** no crash, no `500`, nothing wrongly accepted | `FUZZ_CASES=10000 pnpm test:only oidc-generated oauth-authorize-fuzz` |
| P9 | Mutation testing | **Passed:** 2,095 of 2,187 changes caught (95.8%; 90% is needed), and no survivor without a reason in the files where each must have one | The `mutate` and `mutation-score` jobs: weekly, by hand, and on a pull request that touches `src/app/oauth/`, `src/app/oidc/`, their tests or the mutation setup. **Skipped isn't passed:** before a launch, run `proof.yml` by hand on that commit |
| P10 | Scans | **Passed:** nothing high or critical left open. CodeQL's 28 were each read and explained, by exact number (`scripts/proof/codeql.js`, which counts them in the analysis files of the whole code, on a pull request too); ZAP's two of medium risk too (`scripts/proof/zap.js`). No secret in the whole history, no known vulnerability in the packages | The `codeql`, `secrets-and-packages` and `zap` jobs |
| P11 | Reviews | **Passed:** each spec was reviewed in rounds when it was built. Then an agent that had written none of it read all the OIDC code: ten findings, none critical or high. Eight were fixed and two accepted with a reason. It reviewed the fixes twice more, and the last round found nothing important | |
| P12 | Key change and restore drills | **Not done:** needs staging | [Steps](#p12-the-drills) |
| P13 | Load (not a blocker) | **Not done:** needs staging | [Steps](#p13-load) |
| P14 | Nothing leaks into the logs | **Passed:** over 16,000 lines from the whole test run, at the most detailed level, without a secret or an email; a planted secret is found first. It found one fault | `node scripts/proof/log-search.js` |

### What the proof found

Each was fixed with a test that failed first. Sign in with CKAuth is off in production, so nobody was affected.

- **Someone else's details could be shared** (P4). Two tabs: another account signs in in one, and Allow in the other, still showing the first person, shared the second person's name and email. Allow now names the account on the screen, and the screen is shown again if it changed.
- **A mistyped `REDIS_URL` with a password in it printed that password** in the log at start (P14). The address in `deploy/compose.yml` has no password, so that setup had nothing to leak. The message is now fixed text.
- **Changing the password while the account was being deleted answered `500`** (P7). It's now the usual `401`.
- **From the independent review** (P11): a double click could be steered onto Allow by a hostile app's window, so Allow ignores the first half second. Allow without an account skipped the check above, so it's now refused. Parameters sent without a value were refused, though the standard says to read them as left out. And four of the proof's own checks could have passed without checking anything.

### P5: conformance

The suite runs against CKAuth inside a GitHub runner. CKAuth refuses any app without PKCE, and most of the suite's apps send none, so a small program between the two (`scripts/proof/conformance.js`) adds it, as an app's library would.

The run of 29 Dec 2026, the first since CKAuth can sign with **RS256** (an RSA signature):

| Plan | Result |
|---|---|
| **Config OP** (the settings document) | **Passed** |
| **Basic OP** (the whole sign-in), 35 tests | 19 passed, 7 with a warning, 4 to judge by looking at the page (each was right on 27 Dec; not looked at again), 4 skipped as not offered, 1 failed |
| Basic OP's first test, without PKCE added | Refused, as rule 3 intends |

**Since 29 Dec 2026** ([spec 09](specs/09-rs256.md)) CKAuth signs ID tokens with RS256 by default, as [OpenID Connect Core, section 15.1](https://openid.net/specs/openid-connect-core-1_0.html#ServerMTI) asks of every provider. That was the one check **Config OP** failed on 27 Dec. Its known failure was removed from the list in `scripts/proof/conformance.js`, so the job turns red if it comes back.

**Basic OP still doesn't pass, by choice.** Its two failures:

- **A client secret in the body** (`client_secret_post`): refused on purpose ([decision G1](specs/README.md#the-four-big-decisions)).
- **An app without PKCE:** refused on purpose (G1).

G1 allows these two. The job is green while exactly these fail, each tied to the check that fails, so that anything new turns it red. **A green job isn't a passed gate.** CKAuth isn't certified, and can't be while it refuses these.

**The warnings:** the email is in the ID token as well as at `/oauth/userinfo` (two tests); the `claims` parameter is ignored, so a `name` asked for only there isn't given; a profile holds nothing but the name; no `acr` (how strong the sign-in was); a token sent in the body isn't read at `/oauth/userinfo`; and the access token of a code used twice works for the rest of its 10 minutes ([G3](specs/README.md#the-four-big-decisions)).

### P12: the drills

For the owner, once staging exists, with nothing but the runbooks open:

1. **Key change:** follow "Changing the OIDC signing key" in [DEPLOYMENT.md](DEPLOYMENT.md) while the demo app is signed in. Passes when no sign-in fails and the old key is gone at the end. Then once more as if the key had leaked: the old tokens must stop working.
2. **Restore:** take a backup, then disconnect an app, disable another, renew a secret and delete an account. Restore the backup and follow the runbook ([spec 08](specs/08-launch.md), B9, extends it first). Passes when none of the four has come back.
3. Write the date, how long each took and what the runbook got wrong here.

### P13: load

For the owner, on staging and never on production: 20 refreshes a second at `/oauth/token` for 5 minutes, from enough registered apps and addresses to stay under the rate limits. Passes with no errors, 95% under 300 ms, and ordinary sign-in at most 20% slower than without the load.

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
| 06-16 | `second-factor: without a code nothing changes`<br>`second-factor: a wrong code takes a try and is recorded`<br>`second-factor: a code already used is refused`<br>`second-factor: the right code makes the change`<br>`second-factor: an account without a second factor changes both without a code` |
| 06-17 | `manage-users: cancels a change of email that is waiting` |
| 09-1 | `oidc-rs256: row 1: an app on RS256 works with openid-client 5 and 6 on their default settings` |
| 09-2 | `oidc-rs256: row 2: both set to accept only ES256, they work with an app on ES256` |
| 09-3 | `admin-apps: row 3: an app's ID token algorithm is ES256 in a row without one, and RS256 registered without one` |
| 09-4 | `oidc-rs256: row 4: an app on either algorithm gets an ES256 access token` |
| 09-5 | `oidc-rs256: row 5: an access token in every claim and in its typ, but signed with the RSA key` |
| 09-6 | `oidc-rs256: row 6: the key finder matches the kid and the algorithm together` |
| 09-7 | `oidc-rs256: row 7: whichever algorithm the app is set to by then`<br>`oidc-rs256: row 7: the longest ID token CKAuth can make is still read` |
| 09-8 | `oidc-keys: row 8: the RSA key missing, garbage, doubled, of the wrong size or exponent`<br>`oidc-keys: row 8: an RSA key with one bit wrong`<br>`oidc-keys: row 8: the ES256 key missing, or an RSA key there` |
| 09-9 | `oidc-keys: row 9: an RSA public key listed as an extra is published`<br>`oidc-keys: row 9: a bad RSA entry refuses the whole list` |
| 09-10 | `oidc-keys: row 10: changing the RSA key in four steps breaks no sign-in` |
| 09-11 | `oidc-keys: row 11: prints an RSA key's public half ready to be listed` |
| 09-12 | `admin-apps: row 12: registered with either algorithm and changed`<br>`admin-apps: row 12: a code from before the change is redeemed after it`<br>`admin-apps: row 12: another value is refused, and so is a change without sudo mode` |
| 09-13 | `oidc-rs256: row 13: it lists exactly what an ID token can be signed with, RS256 first` |
| 09-14 | `request-logger: row 14: at /oauth/authorize, /oauth/logout and sign-in, one warn line with the limit's name` |
| 09-15 | `e2e/admin-apps: spec 09, row 15:` |

## Threat model

A **threat model** lists what an attacker could try before asking whether the code stops it. This one uses STRIDE, six kinds of attack: **S**poofing (pretending to be someone), **T**ampering (changing something), **R**epudiation (denying having done it), **I**nformation disclosure (reading what isn't yours), **D**enial of service (stopping others) and **E**levation of privilege (getting more rights). Every threat has a control and a test, or it's an **accepted risk** with the reason.

### `/oauth/authorize`: the front door

| Kind | Threat | What stops it | Test |
|---|---|---|---|
| S | A made-up or look-alike return address receives the code | Exact match with the app's own list; no match means our own error page | `oauth-authorize: an https redirect matches only character for character`<br>`oidc-generated: addresses: only the registered text itself` |
| S | An app pretends to be another by naming its `client_id` | The code goes only to the real app's address, and the person sees that address | `oauth-authorize: a redirect uri registered to another app is refused`<br>`admin-apps: the consent screen shows the address the code goes to` |
| S | Another server's answer is passed off as CKAuth's (a mix-up attack) | `iss` on every answer | `oauth-consent: cancel: access_denied back to the app with state and iss`<br>`oidc: offers only the safe options` |
| T | Two values for one parameter, so two programs read different ones | A repeated parameter is refused | `oauth-authorize: a repeated parameter with a hostile name is refused`<br>`oauth-authorize: row 4: a parameter sent twice is refused` |
| T | The request asks for a weaker flow (tokens in the address, no PKCE) | Only `response_type=code` with an S256 challenge | `oauth-authorize: the implicit flow (rule 1)`<br>`oauth-authorize: plain pkce (rule 2)` |
| I | Codes, states or hints leak through logs or the `Referer` header | Logs keep the route, never the query; a `Referrer-Policy` of `no-referrer` | `oidc-log-search: after everything an app and a person can do`<br>`checks/caddy: the log keeps neither the query nor the Location` |
| I | A hidden page learns whether someone has an account or uses an app | `prompt=none` gives the same answer for "signed out" and "someone else" | `oauth-authorize: someone else's hint: login_required, the same answer as signed out` |
| D | A flood fills the table of waiting requests | 100 per 15 minutes per address, 10 minutes of life, an hourly cleanup | `oauth-authorize: 100 requests per 15 minutes per IP address`<br>`oauth-authorize: expired pending requests are pruned` |
| D | A stranger's page uses up its visitors' limit | Requests from images, frames and unknown origins are counted apart | `oauth-browser-apps: images and frames pointed at /authorize`<br>`oauth-browser-apps: junk forms from an origin no app registered` |
| D | The same, by sending a window it opened to CKAuth 100 times | Nothing, at `/oauth/authorize` or at the consent screen (60 per person): to a server it looks just like an app sending someone to sign in | **Accepted risk:** it takes a click and a visible window, and ends after 15 minutes. CKAuth's own sign-in isn't affected |
| T | A sign-in older than the app's `max_age` when Allow is pressed | The age is checked when the request arrives; a sign-in made for this request then counts for its 10 minutes | **Accepted risk:** no access is gained, and `auth_time` tells the app. Asking again could go round forever with a small `max_age` |
| E | An unverified account signs in to apps | No unverified session counts | `oauth-authorize: an unverified user's session never counts` |

### The consent screen

| Kind | Threat | What stops it | Test |
|---|---|---|---|
| S | An attacker starts a sign-in and gets a victim to approve it | The request belongs to the browser that started it, by a random cookie | `oauth-consent: an attacker's request can't be answered by a victim` |
| S | A sibling `*.chiragdev.com` page presses Allow for the person | Only CKAuth's own pages may post the answer | `oauth-consent: a cross-site or same-site (sibling subdomain) post is refused` |
| S | The screen is drawn inside another site's page (clickjacking) | `frame-ancestors 'none'`, and an `X-Frame-Options` of `DENY` | `checks/caddy: COOP is off the sign-in chain only, the other headers stay` |
| S | A window on top asks for a double click and closes on the first, so the second lands on Allow | Allow does nothing for half a second after the screen appears, or its window or tab comes to the front | `e2e/oauth-consent: a click the moment the screen appears`<br>`e2e/oauth-consent: a click in the first half second of the screen`<br>A real window closing over the screen isn't tested: the test browser never tells the page it lost the front |
| T | The page is tricked into approving more than it showed | The answer holds only yes or no; what is granted comes from the saved request | `oauth-consent: the answer is allow and the account shown` |
| I | Someone signs in as another person in a second tab, and Allow in the first shares the wrong name and email | The answer says whose details were shown; if they changed, the screen is shown again. **Found by gate P4** | `oauth-consent: another account signed in since: the screen again`<br>`e2e/oauth-server-app: two tabs: the account changes in one` |
| R | "I never allowed that app" | The event is written in the same transaction as the permission | `oauth-consent: allow: one code for the request` |
| E | An app asks for more later, and an old permission covers it | A new scope shows the screen again | `oauth-authorize: a consent for fewer scopes than asked shows the screen again` |

### `/oauth/token`: codes and refresh tokens

| Kind | Threat | What stops it | Test |
|---|---|---|---|
| S | A stolen code is used by someone else | PKCE, the app's own login, the same return address, one use, 60 seconds | `oidc-generated: pkce: a code is redeemed by its own verifier`<br>`oauth-token: a wrong verifier, a redirect uri off by one character, or another app` |
| S | Guessing an app's secret | 256 random bits, and 50 failures per 15 minutes per address | `oidc-generated: the Basic header: only the app's own id and secret`<br>`oauth-revoke: failures from one address add up with /token's: 50` |
| S | A copied refresh token is used beside the real app | Each works once; a second use ends the whole family | `oauth-token: presenting a rotated-out token again revokes the whole family`<br>`oauth-token: another app presenting the token is treated as theft` |
| T | Two redemptions at the same instant both win | One conditional delete decides | `oauth-token: eight racing redemptions: exactly one wins`<br>`oidc-races: every action does what its name says` |
| T | Asking for wider scopes at refresh | Narrower only | `oauth-token: scope can narrow the answer but never widen it`<br>`oidc-generated: scopes: a refresh gives what was asked` |
| R | "Our token was stolen, and nobody noticed" | Reuse is recorded in the append-only log | `oauth-token: presenting a rotated-out token again revokes the whole family` |
| I | A leaked database gives working codes, tokens or secrets | Only SHA-256 hashes of 256-bit values are stored | `oauth-token: a good exchange: a verified id token` |
| D | One app's stuck loop, or a stranger naming an app, blocks everyone | Limits per app and per address, and a stranger's failures don't count for the app | `oauth-token: a public app: only issued tokens count` |
| D | Two requests wait for each other forever (a deadlock) | One order for locking rows, everywhere | `oauth-app-locks: a refresh finishes, no deadlock`<br>`oauth-revoke: two thefts of one family at once don't deadlock` |
| E | A code outlives the permission it came from | Both name the same permission, checked at redemption | `oauth-token: a code whose consent was withdrawn` |

### `/oauth/userinfo`

| Kind | Threat | What stops it | Test |
|---|---|---|---|
| S | A forged token, or one signed another way | An access token is ES256 only, checked with one of our published keys for that key's own algorithm, never a key the token names | `oauth-userinfo: algorithm confusion: HS256 signed with the public key`<br>`oidc-rs256: row 5: an access token in every claim and in its typ, but signed with the RSA key`<br>`oidc-rs256: row 6: the key finder matches the kid and the algorithm together`<br>`oauth-userinfo: a key the token points at (jwk, jku) is never used` |
| S | An ID token used as an access token | The type and audience are checked | `oauth-userinfo: the id token is refused` |
| I | Two apps compare IDs to follow one person | A different `sub` per host | `oauth-token: one per user and sector` |
| I | A token in an address ends up in logs | Refused in the address | `oauth-userinfo: a token in the query string is refused` |
| I | Another site's page reads the profile | The browser lets only the app's own page read the answer | `oauth-browser-apps: /userinfo: the app's own origin may read it` |
| E | A token goes on working after the person disconnects | The permission is looked up on every call | `oauth-userinfo: a withdrawn consent stops the token at once` |

### `/oauth/revoke` and `/oauth/logout`

| Kind | Threat | What stops it | Test |
|---|---|---|---|
| S | An app revokes another app's token | Refused, treated as theft, and recorded | `oauth-revoke: another app's token is theft` |
| T | A refresh at the same moment survives the revocation | They take turns | `oauth-revoke: a refresh that commits during the revoke` |
| I | "Unknown token" tells a guesser something | The same `200` either way | `oauth-revoke: an unknown or already revoked token is a 200` |
| D | Any site signs people out of CKAuth | It only asks; the person presses the button | `oauth-logout: row 1: get and post from another site change nothing` |
| E | `/logout` becomes an open redirect (a link on our domain that leads anywhere) | Only a registered address, and never on an app's unproven word | `oauth-logout: row 5: an unregistered address never comes back`<br>`oauth-logout: a client_id alone is never sent straight back` |

### Registering apps

| Kind | Threat | What stops it | Test |
|---|---|---|---|
| S | A thief with an admin's password registers an app | A code from the admin's phone to sign in, and again for each change | `admin-apps: signed out, not an admin, no second factor, no sudo mode` |
| T | A dangerous address is entered | A list of what an address may be | `app-addresses: row 1: at least 60, each with the expected answer` |
| R | An admin denies a change | One event per change, in the same transaction | `admin-apps: row 8: when the event can't be written, the change is undone`<br>`admin-apps: every verified admin is told when an app is given more` |
| I | The app's secret is seen again later | Shown once, stored as a hash | `admin-apps: row 7: a secret appears in one answer` |
| I | An admin looks up who uses an app | Numbers, never names | `admin-apps: newest first, paged, with numbers and never names of people` |
| E | An admin allows an app for somebody | No such endpoint exists | `admin-apps: rule 28: every admin endpoint is one of these` |

### Things outside the code

| Kind | Threat | What limits it | Answer |
|---|---|---|---|
| S | **The domain is stolen** at the registrar, so an attacker answers at CKAuth's address | Two-step sign-in and a transfer lock at the registrar, which only the owner can check. The thief has no signing key, but could show a false sign-in page and publish their own key | **Accepted risk:** no code of ours runs there. [Spec 08](specs/08-launch.md) has the check |
| T | **GitHub is taken over**, and a changed CKAuth is deployed | Deploys come only from `main`; the deploy user has no `sudo`; the `production` environment asks for the owner's approval | **Accepted risk:** the same account approves. Two-step sign-in on GitHub is the control |
| S | **The person's inbox is taken over**, and the password reset | The reset signs out every device and disconnects every app, and the owner is emailed. An admin's reset still needs the phone | `second-factor: row 10: a password reset keeps the second factor`<br>`password: a reset mails the account too`. **Accepted risk** for everyone else: email is the way back into an account, as on most sites |
| S | **An app is hacked**, with its secret and tokens | It holds only what its people allowed. Switching it off ends everything at once | `admin-apps: nothing issued before works, also after switching on` |
| S | **A signing key leaks** (RS256 or ES256) | Replace it; CKAuth accepts nothing signed with it afterwards. Every app's owner is told, to fetch the key list again. The drill on staging is gate P12 | `oidc-keys: a leaked key: once it's replaced and not listed`<br>`oidc-keys: row 10: changing the RSA key in four steps breaks no sign-in` |
| S | **Another program on the same device** poses as a mobile or desktop app | The person is asked every time, and told it's an app on this device | `oauth-authorize: consent again, and prompt=none gives consent_required` |
| I | **A copied access token** works for its last minutes at an app's own server | 10 minutes of life. CKAuth's own `/oauth/userinfo` refuses it at once | **Accepted risk**, looked at again before the first outside app ([G3](specs/README.md#the-four-big-decisions)) |
| D | **The whole server is flooded** | The limits above, and nothing in front of the server | **Accepted risk** for the Beta: one small server |

## Checklists

Three public lists of what a sign-in provider should do, read from their own sites on 27 Dec 2026: [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html) (current security practice for OAuth 2.0), [RFC 10017](https://www.rfc-editor.org/rfc/rfc10017.html) (OAuth for apps in the browser) and [OWASP ASVS 5.0](https://github.com/OWASP/ASVS/tree/v5.0.0/5.0/en), level 2 (a list for checking web applications). Duties of the app rather than of CKAuth are "for the app"; the developer docs that [spec 08](specs/08-launch.md) asks for (B5) will cover them.

### RFC 9700

| Section | Asks for | Answer |
|---|---|---|
| 2.1, 4.1.3 | Return addresses compared exactly; only a port on `127.0.0.1` may differ | `oauth-authorize: an https redirect matches only character for character`<br>`oauth-authorize: a registered http://127.0.0.1 redirect accepts any port` |
| 2.1, 4.11.2 | No open redirect | `oauth-authorize: a bad redirect uri wins over every other error` |
| 2.1.1 | PKCE supported, enforced and announced | `oauth-authorize: no pkce challenge (rule 3)`<br>`oidc: offers only the safe options` |
| 2.1.1 | Notice an app that uses one constant challenge (encouraged) | Not done: a careful app is protected anyway, and noticing it needs a store of old challenges. Look again when outside apps connect |
| 2.1.2 | No tokens in the authorization answer | `oauth-authorize: the implicit flow (rule 1)`<br>`oauth-authorize: a hybrid flow (rule 1)` |
| 2.2.1, 4.9.3, 4.10 | Access tokens bound to one sender (should) | Not done: apps hold ordinary bearer tokens, for 10 minutes. Accepted for the Beta; DPoP is on the roadmap's later list |
| 2.2.2, 4.14.2 | Refresh tokens rotate, a copy is noticed, and an unused one expires | `oauth-token: presenting a rotated-out token again revokes the whole family`<br>`oauth-token: an unknown, expired or idle token is refused` |
| 2.3, 4.10.2 | Access tokens limited to one audience and to their scopes | `oauth-userinfo: a wrong issuer, a missing typ, or an audience list`<br>`oauth-userinfo: claims follow the token's scopes` |
| 2.4 | No password grant | `oauth-token: grant_type is required, and only the two supported ones` |
| 2.5 | Apps with a server log in; asymmetric keys recommended | `oauth-token: no credentials, a wrong secret`. Secrets are 256 random bits stored as a hash, so a leaked database gives none; `private_key_jwt` isn't built |
| 2.6 | A metadata document | `oidc: names the issuer and every endpoint under it` |
| 2.6, 4.15 | An app can't choose its `client_id` or a claim | `admin-apps: what an admin may not enter`. IDs are random UUIDs, and `sub` is CKAuth's own |
| 2.6 | No `http` addresses, except loopback | `app-addresses: row 1: at least 60` |
| 2.6 | No CORS on the authorization endpoint | `oauth-browser-apps: nowhere else: /authorize, /logout, the consent api` |
| 4.2.4 | No third-party content or `Referer` on the sign-in pages; a code works once, and a second use revokes its tokens (should) | `checks/caddy: COOP is off the sign-in chain only, the other headers stay`<br>`oauth-token: a second redemption is refused`. The access token isn't revoked: see 10.4.2 below |
| 4.4 | A defence against mix-up: `iss` in the answer | `oauth-consent: cancel: access_denied back to the app with state and iss` |
| 4.8.2 | No PKCE downgrade | `oidc-generated: pkce: a code is redeemed by its own verifier`. Every code has a challenge: the column can't be empty |
| 4.11.2 | The person is signed in before being redirected | `oauth-authorize: signed out: login_required`. Before the address is checked, errors stay on our page |
| 4.12 | Never a 307 redirect | `oauth-authorize: every redirect is a 302, never a 307` |
| 4.13 | The proxy cleans incoming headers | `oidc: the issuer never comes from the Host`. Caddy drops a visitor's own `X-Forwarded-For` |
| 4.16 | No clickjacking | `checks/caddy: COOP is off the sign-in chain only, the other headers stay` |
| 4.3.2 | Access tokens never in an address | `oauth-userinfo: a token in the query string is refused` |
| 4.4.2, 4.5.3, 4.7.1 | The app checks `iss`, `nonce` and `state` | For the app. A real library does it against CKAuth: `e2e/oauth-server-app: an app with a server, using a real library` |
| 4.17 | Rules for answers sent between windows | Not applicable: CKAuth answers with redirects only |

### RFC 10017

| Section | Asks for | Answer |
|---|---|---|
| 6.3.2.1 | PKCE required for apps in the browser | `oauth-authorize: no pkce challenge (rule 3)` |
| 6.3.2.3 | Refresh tokens rotate, have a longest life, and rotating doesn't extend it | `oauth-token: a refresh gives new tokens and a new refresh token in the same family, keeping its absolute expiry` |
| 6.3.2.3 | Refresh tokens end with the person's session (should) | Not done on purpose: "Stay connected" means while the person is away, and the consent screen says for how long. Disconnecting, a password change and a reset end them: `connected-apps: row 1: at once, refresh, /userinfo and an unused code are refused` |
| 6.3.3.1 | No shared secret for an app in the browser | `admin-apps: a public app gets no secret`<br>`oauth-token: a public app sends client_id alone` |
| 6.3.3.2 | Always ask, unless the app's identity is sure | `oauth-authorize: consent again, and prompt=none gives consent_required`. An `https` address is sure: only its owner receives the code |
| 6.3.3.4 | CORS where the app needs it | `oauth-browser-apps: a registered origin may send each route's own methods` |
| 7.2, 7.3 | No implicit or password grant | `oauth-authorize: the implicit flow (rule 1)`<br>`oauth-token: grant_type is required, and only the two supported ones` |
| 9.1 | No claims in the ID token that the app doesn't use (should) | `oauth-token: claims follow the granted scopes` |
| 6.1, 6.2, 8 | How an app keeps its cookies and tokens | For the app |

### ASVS 5.0, chapter 10 (OAuth and OpenID Connect), level 2

| Item | Asks for | Answer |
|---|---|---|
| 10.1.1 | Tokens go only where they're needed | `oidc-log-search: after everything an app and a person can do`. They are only ever in the answer of `/oauth/token` |
| 10.1.2, 10.2, 10.5 | Checks by the app | For the app. CKAuth sends what they need: `e2e/oauth-server-app: an app with a server, using a real library` |
| 10.3.1 | The audience is checked | `oauth-userinfo: a wrong issuer, a missing typ, or an audience list` |
| 10.3.2 | Scopes decide what is given | `oauth-userinfo: claims follow the token's scopes` |
| 10.3.3 | The person is found by an ID that's never reassigned | `oauth-userinfo: a sub from another app's sector, or an unknown app, finds no one` |
| 10.3.4 | Strength of sign-in, if required | Not applicable: `/oauth/userinfo` asks for none |
| 10.4.1 | Exact return addresses per app | `oauth-authorize: a redirect uri registered to another app is refused` |
| 10.4.2 | A code works once, and a second use revokes every token it gave | **Partly met.** Refresh tokens end at once: `oauth-token: a second redemption is refused`. The access token lives out its 10 minutes: the price of signed tokens, accepted for the Beta ([G3](specs/README.md#the-four-big-decisions)). The conformance suite says the same, as a warning |
| 10.4.3 | Codes live 10 minutes at most | `oauth-token: an unknown or expired code is refused`. 60 seconds |
| 10.4.4 | Only the grants needed | `oauth-token: grant_type is required, and only the two supported ones` |
| 10.4.5 | Refresh replay is stopped | `oauth-token: presenting a rotated-out token again revokes the whole family` |
| 10.4.6 | PKCE required, never `plain` | `oauth-authorize: plain pkce (rule 2)`<br>`oauth-token: a missing code, redirect_uri or code_verifier` |
| 10.4.7 | Dynamic registration | Not applicable: only admins register apps |
| 10.4.8 | Refresh tokens end for good | `oauth-token: a refresh gives new tokens and a new refresh token in the same family, keeping its absolute expiry` |
| 10.4.9 | People can revoke | `e2e/connected-apps: allow an app, see it, disconnect it` |
| 10.4.10 | Apps with a server log in for tokens and revoking | `oauth-token: no credentials, a wrong secret`<br>`oauth-revoke: no credentials, a wrong secret` |
| 10.4.11 | Only the scopes an app needs | `oauth-authorize: a scope the app is not registered for` |
| 10.6.1 | No `token` answers | `oauth-authorize: the implicit flow (rule 1)` |
| 10.6.2 | No forced sign-out | `oauth-logout: row 1: get and post from another site change nothing` |
| 10.7.1 | Consent, and always when the app isn't sure | `oauth-authorize: consent again, and prompt=none gives consent_required` |
| 10.7.2 | The screen says what, for whom and how long | `oauth-consent: the app's name and host (rule 12)`<br>`e2e/connected-apps: allow an app, see it, disconnect it` |
| 10.7.3 | People can review, change and withdraw | `connected-apps: the person's own apps, newest first`. Changing one means disconnecting and allowing again |

### ASVS 5.0, chapter 9 (tokens that carry their own data), level 2

| Item | Asks for | Answer |
|---|---|---|
| 9.1.1 | The signature is checked | `oauth-userinfo: a changed payload breaks the signature`<br>`jwt-token: rejects an access token, an expired, tampered or userless token` |
| 9.1.2 | A list of algorithms, without `none` | `oauth-userinfo: algorithm confusion` |
| 9.1.3 | Keys only from our own settings | `oauth-userinfo: a key the token points at (jwk, jku) is never used` |
| 9.2.1 | Expiry is checked | `oauth-userinfo: expired, from the future, or older than an access token can live` |
| 9.2.2 | The right kind of token | `oauth-userinfo: the id token is refused`<br>`session: an access token sent as the refresh token is a 401` |
| 9.2.3, 9.2.4 | The right audience | `oauth-userinfo: a wrong issuer, a missing typ, or an audience list` |

### ASVS 5.0, chapters 6 and 7 (signing in, and sessions), level 2

Ordinary sign-in is older than Sign in with CKAuth, and **these two chapters aren't met yet**. Below is what is met, and what [README.md](../README.md#known-limitations) already lists as missing. Items that aren't in the table are still being assessed, and none of them is claimed.

| Item | Asks for | Answer |
|---|---|---|
| 6.2.1 | Passwords of 8 characters or more | **Not met:** 6 |
| 6.2.2, 6.2.3 | Changing a password needs the current one | `password: needs the current password` |
| 6.2.4, 6.2.12 | New passwords checked against known and leaked ones | **Not met** |
| 6.2.5 | No rules about kinds of characters | `models: passwords must be 6 to 72 characters`. Length is the only rule |
| 6.2.8 | The whole password counts | **Not met** beyond 72 bytes |
| 6.2.9 | 64 characters are allowed | `models: passwords must be 6 to 72 characters` |
| 6.3.2 | No default accounts | None exists: only `manage-users`, on the server, makes an admin: `models: an invite takes no role and no password` |
| 6.3.3 | A second factor for everyone | **Not met:** admins only: `second-factor: row 6: an admin without a second factor gets nothing` |
| 6.4.1 | First passwords are never handed out | `models: an invite takes no role and no password` |
| 6.4.2 | No hints or secret questions | None exists |
| 6.5.1 | A code works once | `second-factor: row 3: the same code a second time is refused` |
| 6.5.3, 6.5.4 | Random secrets | `totp: a new secret is 20 random bytes` |
| 6.5.5 | A code lives 30 seconds at most | `totp: row 4: one step early or late passes`. One step more is accepted each way, for phones whose clock is off (RFC 6238 §5.2 allows it) |
| 6.6, 6.8 | Codes by phone; other sign-in providers | Not applicable: neither exists |
| 7.1.2 | How many sessions, and what happens at the limit | `session: an 11th sign-in signs out the device used least recently` |
| 7.2.1–7.2.3 | Sessions checked on the server, with random IDs | `session: a correctly signed token that is not the stored one`<br>`jwt-token: every token is unique` |
| 7.2.4 | A new session at each sign-in | `sign-in: replaces that session instead of keeping two` |
| 7.3.1 | An unused session ends | `session: a session that is over` |
| 7.3.2 | A session has a longest life | **Not met:** one in regular use goes on |
| 7.4.1 | Signing out ends the session on the server | `session: clears both cookies and revokes the refresh token` |
| 7.4.2 | Deleting an account ends its sessions | `session: a valid token for a deleted user is a 401` |
| 7.6.1, 7.6.2 | Sessions at CKAuth and at apps behave as written, and none starts by itself | `oauth-logout: row 7: sign out ends this device only`<br>`oauth-authorize: max_age is measured from auth_time` |
