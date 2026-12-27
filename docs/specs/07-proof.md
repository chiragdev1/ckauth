# Spec 07: Proving it is safe

**Milestone:** M7 · **Needs first:** specs 01–06 · **Migration:** none · **Rules:** 26 and all the others

## Goal

Evidence, not opinion, that the 33 rules hold and that ordinary client software works. The result is one table in [OIDC.md](../OIDC.md): rule → code → test → result.

## The gates

**A blocker that fails stops the launch.** Everything else is written down with a reason and a date.

| # | Gate | Passes when | Blocker |
|---|---|---|---|
| P1 | **One test per rule** | Every rule names at least one refusal test that was seen to fail with the rule removed. Rules about process, which no test can reach (26, 33), name their evidence instead. The same for every "Pass or fail" row of specs 01–06: a script compares the rows with the tests that name them. **A skipped test is not a pass** | yes |
| P2 | **Threat model** (STRIDE) for authorize, consent, token, refresh, userinfo, revoke, logout, app registration, plus a stolen registrar, GitHub or inbox | Every threat names its control and test, or an accepted risk with a reason | yes |
| P3 | **An independent client** (`openid-client`) | Sign-in, refresh, userinfo, revoke and logout, for a server app and a browser app, with no CKAuth-specific code | yes |
| P4 | **Browser tests** | Sign-in → consent → app, cancel, switch account, returning person, popup, logout, disconnect, and the same flows with two tabs open; in Chromium, Firefox, WebKit and a phone size | yes |
| P5 | **OpenID conformance** | "Config OP" passes. Every "Basic OP" failure is listed with its cause; only two causes are allowed (PKCE required, `client_secret_post` refused). Any other failure is a fault to fix. See decision G1 in the [index](README.md#the-four-big-decisions) | yes |
| P6 | **Checklists:** RFC 9700, RFC 10017, ASVS 5 level 2 (chapter 10, plus the authentication, session and token chapters) | Every item is met with a link to the test, or not applicable with a reason | yes |
| P7 | **Race tests** | Code, refresh, Allow, disconnect, disable, password change, account deletion, and CKAuth's own session renewal and sign-out against each other: 100 rounds each, no survivor, no deadlock | yes |
| P8 | **Generated input** (`fast-check`) on addresses, PKCE values, scopes, the Basic header, `state`, `nonce`, hints and origins | 10,000 cases each: no crash, no `500`, no wrong accept | yes |
| P9 | **Mutation testing** (Stryker: a tool breaks the code in many small ways and sees whether a test notices) on `src/app/oauth/` and `src/app/oidc/` | At least 90% caught, and **every** survivor in client login, PKCE, address, signature or grant checks killed or explained | yes |
| P10 | **Scans:** CodeQL, secret scanning, `pnpm audit`, OWASP ZAP baseline | No open high or critical finding | yes |
| P11 | **Reviews:** `/security-review` and `/code-review` on each spec's PR, and one review of all the OIDC code by someone who wrote none of it | Every finding fixed or answered in writing | yes |
| P12 | **Key change drill** and **restore drill** (spec 08, B9) on staging | Done from the runbook alone | yes |
| P13 | **Load** on `/oauth/token`, on staging | No errors at 20 a second for 5 minutes, 95% under 300 ms, ordinary sign-in not slowed by more than 20% | no |
| P14 | **Nothing leaks** | After the whole test run, a search of every log line finds no code, token, secret, hint or email | yes |

## It must not

- Count a test that was never seen to fail, or loosen a rule to make a tool pass.
- Run scans or load against production, or against anyone else's site.
- Use real people's data.

## Order

P1, P7, P8 and P14 grow with each spec rather than at the end. Then P3 and P4, P5, P9, P10, P6, P2's final pass, P12, P13.

## Fails as a whole if

any blocker is red, any blocker was skipped, or a result can't be reproduced from a written command.

## Carried forward

| From | So here |
|---|---|
| 01 | Its independent review found a serious bug that the author's checks had missed. The review rounds of 02 and 03 were done by the sessions that wrote them, so P11 now asks for one independent review of everything |
| Q2 | Two tabs, in P4 and P7 |
| Q4 | For every limit: who shares its key, and a test that a stranger can't use it up |
| Q9 | P9 (mutation testing) finds the tests that are wrong in two ways. Expect some: 3 of 31 breaks survived at first in spec 03 |
| Q10 | `scripts/checks/caddy.test.js` is skipped where Caddy isn't installed, CI included. Run it here with `CADDY_BIN` set, or install Caddy in CI. List every skipped test in the result |
| Q7 | P14 also starts the API with each secret setting broken, and searches those logs |
| Q12 | P7 includes pairs that delete the same rows, and pairs where one only inserts (redeeming a code against deleting the account deadlocked until spec 04). Force the bad order with a held lock, as `test/connected-apps.test.ts` does: luck rarely finds a deadlock |
