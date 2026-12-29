# Specs: Sign in with CKAuth, up to the Beta

One spec per feature, written and reviewed **before** any code. The design and the 33 security rules stay in [OIDC.md](../OIDC.md); a spec says how one piece must behave and how we'll know it does.

**Status (27 Dec 2026):** designed and reviewed twice. Built: 01 to 07 (27 Dec 2026). Two of 07's gates fail and two wait for staging, so **the launch isn't cleared**: [the results](../OIDC-PROOF.md). Of 08, the parts that need no server are built: [the checklist](../OIDC-LAUNCH.md). 09 (RS256 ID tokens) was built on 29 Dec 2026.

## The order

| # | Spec | What it adds | Needs | Migration |
|---|---|---|---|---|
| 01 | [Sign out at CKAuth](01-logout.md) | `/oauth/logout` and its page | revoke merged | no |
| 02 | [Public routes and browser apps](02-public-routes.md) | Caddy routes, `POST /oauth/authorize`, CORS, two consent and hint gaps | 01 | no |
| 03 | [Changing the signing key](03-signing-keys.md) | Several published keys, and a runbook | none | no |
| 05 | [Connected apps](05-connected-apps.md) | See and disconnect apps on the dashboard | none | no |
| 06 | [Second factor for admins](06-admin-mfa.md) | A code at admin sign-in, set up on the server | none | **yes** |
| 04 | [Registering apps](04-admin-apps.md) | The admin pages and their rules | 02, 06 | no |
| 07 | [Proving it](07-proof.md) | 14 gates, 13 of them blockers | 01–06 | no |
| 08 | [Launch](08-launch.md) | Checklist, steps, and how to go back | 07, staging, demo | no |
| 09 | [RS256 for ID tokens](09-rs256.md) | An RSA key, and a per-app signing setting | 03, 04, 07 | **yes** |

Staging and the demo app have their own plan, outside this repository.

## How a spec becomes code

1. **Read one spec**, "What building taught us" below, and the files in its "Touches". That is what keeps a session small.
2. **Name the tests first:** each "Pass or fail" row becomes a `test.todo`.
3. **Build** until every row passes and each test was seen to fail once.
4. **If the code must differ, change the spec first**, with the reason.
5. **Review in rounds:** gaps against the spec, then bugs and security, then the fixes. At least two rounds, until one is clean. Say who did each: a session reviewing its own code misses what it assumed.
6. **Carry it forward**, in the same pull request. Add "Built: date" and a "What building it taught" section to the spec. Turn each lesson into the strongest of these that fits: a check that runs by itself, a test, a question in the list below. Then **reread every spec not built yet** and correct the lines this one made untrue.

`check-repo.js` fails if a built spec has no "What building it taught", or an unbuilt one no "Carried forward" (`scripts/checks/specs.js`).

**A feature passes** when every row in its "Passes when" column is true, every "must not" holds, coverage of the OIDC code stays at 100%, and `pnpm check:pr` is green.
**It fails** if any "Fails if" happens, even once in a hundred race rounds; if a test was never seen to fail; or if a rule was loosened to get there.

**A new spec has:** goal, behaviour (numbered), what it must not do, pass or fail, touches, decisions with their alternatives, known limits, how to undo it, and "Carried forward": its own answers to the questions below.

## What building taught us

Ask these of every spec, before building and again in review. Each comes from a real mistake, told in [LEARNINGS.md](../../LEARNINGS.md).

| # | Ask | Because |
|---|---|---|
| Q1 | **Who else calls this?** When an action gets stronger, read every caller | Sign-out learned to match the session, and an automatic clean-up that called it began signing people out (01) |
| Q2 | **What if two tabs do it at once**, or the same request arrives twice? | Two tabs renewing one session: one ended the other's (01) |
| Q3 | **Can the caller tell the failures apart?** One code per cause it must handle differently | "Just renewed" and "over" were the same `401` (01) |
| Q4 | **Who shares this limit's key**, and can a stranger use it up? Refuse before counting | Other sites could lock a visitor out of sign-in and sign-out (01, 02), and one person a whole app (after 02) |
| Q5 | **When the check fails, is there still a way out?** | The sign-out page offered only "Try again" (01) |
| Q6 | **Is anything used up before the refusal?** | Hiding an answer with CORS would still have spent the code (02) |
| Q7 | **What if a setting is wrong or missing?** Only this feature stops, the log says why once, and never quotes the value | A parser's message would have logged part of a private key (03) |
| Q8 | **What is already in progress when this changes?** An open page, a waiting request, a refresh | Waiting consents could still get codes nobody could redeem (03) |
| Q9 | **Is each refusal test wrong in one way only**, and was it seen to fail? | A test stayed green with the rule removed, because its token was wrong twice (03) |
| Q10 | **Did the test really run, as a real browser would?** A skipped test proves nothing, and a race that passes once may be luck: force the bad order | An extra header made one browser behave differently, and the Caddy test is skipped in CI (02) |
| Q11 | **Is what is live what was merged?** | A re-run of an older deploy put the API back a version (27 Dec 2026) |
| Q12 | **What else locks or deletes these rows, and in what order?** Two orders can block each other. Count the cascades, and count inserts: each locks the row it points to | Disconnecting an app while the account was being deleted ended in a deadlock (05), and so did redeeming a code (04) |
| Q13 | **Does the page stay still, and go where it promised?** Leaving a field, or a redirect guard, can act before the click or the form does | An error pushed a link from under the pointer, and a guard sent people to the wrong page after sign-in (06) |
| Q14 | **What did the person see when they pressed it?** The answer names it, and the server compares | A second account signed in, in another tab, and Allow shared their details under the first one's name (07) |
| Q15 | **Can this check pass without checking anything?** Take away what it looks at, and it must fail | Four of the proof's own checks could (07) |

## The four big decisions

**Decided 20 Dec 2026: all four recommendations accepted.** Each is cheap to change until its deadline.

| # | Question | Decision | Change it |
|---|---|---|---|
| G1 | Conformance: CKAuth can't pass "Basic OP" while it requires PKCE from everyone and refuses `client_secret_post` | **Keep the rules.** Pass "Config OP" and explain each Basic OP failure. Certification isn't possible this way. **Open again (27 Dec 2026):** "Config OP" fails too, because it asks for RS256 (G2). Either accept that as a third exception, or add RS256 for ID tokens: [gate P5](../OIDC-PROOF.md#p5-conformance). **Closed (29 Dec 2026):** RS256 added ([spec 09](09-rs256.md)) | before spec 07 |
| G2 | Signing against future quantum computers | **Launch with ES256.** Spec 03 makes adding a key easy. What changed: ML-DSA for tokens became a standard in May 2026 ([RFC 9964](https://www.rfc-editor.org/rfc/rfc9964)), so "wait for the standard" no longer holds; "wait until client libraries support it" does. Since 29 Dec 2026, ID tokens use RS256 by default, with ES256 as each app's other choice ([spec 09](09-rs256.md)) | before launch |
| G3 | Access tokens: signed, or random strings looked up in the database | **Keep signed ones** and look again before anyone outside connects; afterwards a change breaks apps | before the first outside app |
| G4 | When the Beta ends | **The proposed exit criteria:** every rule proved by a test, an outside security test with high findings fixed, 30 days without a severe incident, 99.5% uptime, 3 outside apps with 100 real sign-ins, one integration from the docs alone, the legal texts published, and at least 60 days | before launch |

## What the reviews found

### Already in the code when the specs were written (off in production, so nobody is affected)

Rows naming specs 02, 04 and 05 were fixed on 27 Dec 2026.

| Severity | Gap | Fixed in |
|---|---|---|
| High | Two unrelated apps on `127.0.0.1` would share a *sector*, so they could match their users by `sub`. Nothing sets the sector yet, so there is nothing to repair | 04, A8 |
| High | A remembered consent skips the screen for apps on private schemes and `127.0.0.1`, which any program on the device can pose as (RFC 8252 §8.6, ASVS 10.7.1) | 02, R12 |
| Medium | Nothing checks the app again when a code is made, so an admin's change could miss a sign-in in progress | 04, A19 |
| Medium | `id_token_hint` is ignored, so a silent sign-in could return a different person | 02, R13 |
| Medium | The restore runbook doesn't know about consents, disabled apps or old client secrets | 08, B9 |
| Low | The consent screen doesn't say how long "Stay connected" lasts (ASVS 10.7.2) | 05, C10 |

### Review 1: the drafts against the code and the standards

- **Admin code:** a password change starts a new session and would have dropped the second-factor mark (M7). Asking for the code counted as a failed sign-in (M4).
- **Apps:** the obvious row lock would have deadlocked with a refresh in progress (A19). The Privacy Policy rule was missing (A24). Renewing a secret while disabled was undefined (A15).
- **Logout:** a large form could exceed Node's header limit once moved into an address (L2). The app lookup could have revealed app names.
- **Keys:** with a broken key, `/oauth/authorize` would still have handed out codes nobody could redeem (K6).
- **Launch:** the first restore plan relied on events that the restore itself erases (B9).

### Review 2: the corrected specs, read as the builder

- **Admin code:** guesses sent in parallel would have passed the lockout together. Tries are now taken before the check (M6).
- **Apps:** removing a hostile address left its stolen tokens working, and now says what to do (A17). Which origins are derived was vague (A10).
- **Logout:** review 1's own test contradicted L5 on large hints. "Stay signed in" with nowhere to return to was undefined (L9).
- **Proof:** P1 asked for a refusal test of rules that no test can reach.
- **Launch:** apps registered after a backup weren't mentioned (B9).

### Checked, not assumed

Chromium, Firefox and WebKit: a cross-site `POST` carries no `SameSite=Lax` cookie, and the `GET` after its `303` does. Specs 01 and 02 depend on it.

**Not proven yet:** everything else. These are designs; the tests prove them. The locking in A19 and the popup behaviour in R2 deserve the first tests.

## Standards used

OIDC Core and RP-Initiated Logout 1.0 · RFC 6749, 7009, 7636, 8252, 9068, 9207, [9700](https://www.rfc-editor.org/rfc/rfc9700) · [RFC 10017](https://www.rfc-editor.org/rfc/rfc10017) (OAuth for browser-based apps, August 2026) · RFC 6238 · [OWASP ASVS 5.0](https://github.com/OWASP/ASVS) level 2. ASVS level 3 asks for PAR and sender-bound tokens, which [OIDC.md](../OIDC.md#later-not-in-the-first-version) leaves for later.
