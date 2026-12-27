# Spec 07: Proving it is safe

**Milestone:** M7 · **Needs first:** specs 01–06 · **Migration:** none · **Rules:** 26 and all the others

## Goal

Evidence, not opinion, that the 33 rules hold and that ordinary client software works. The result is one table in [OIDC.md](../OIDC.md): rule → code → test → result.

## The gates

**A blocker that fails stops the launch.** Everything else is written down with a reason and a date.

| # | Gate | Passes when | Blocker |
|---|---|---|---|
| P1 | **One test per rule** | Every rule names at least one refusal test that was seen to fail with the rule removed. Rules about process, which no test can reach (26, 33), name their evidence instead | yes |
| P2 | **Threat model** (STRIDE) for authorize, consent, token, refresh, userinfo, revoke, logout, app registration, plus a stolen registrar, GitHub or inbox | Every threat names its control and test, or an accepted risk with a reason | yes |
| P3 | **An independent client** (`openid-client`) | Sign-in, refresh, userinfo, revoke and logout, for a server app and a browser app, with no CKAuth-specific code | yes |
| P4 | **Browser tests** | Sign-in → consent → app, cancel, switch account, returning person, popup, logout, disconnect; in Chromium, Firefox, WebKit and a phone size | yes |
| P5 | **OpenID conformance** | "Config OP" passes. Every "Basic OP" failure is listed with its cause; only two causes are allowed (PKCE required, `client_secret_post` refused). Any other failure is a fault to fix. See decision G1 in the [index](README.md#the-four-big-decisions) | yes |
| P6 | **Checklists:** RFC 9700, RFC 10017, ASVS 5 level 2 (chapter 10, plus the authentication, session and token chapters) | Every item is met with a link to the test, or not applicable with a reason | yes |
| P7 | **Race tests** | Code, refresh, Allow, disconnect, disable and password change against each other: 100 rounds each, no survivor, no deadlock | yes |
| P8 | **Generated input** (`fast-check`) on addresses, PKCE values, scopes, the Basic header, `state`, `nonce`, hints and origins | 10,000 cases each: no crash, no `500`, no wrong accept | yes |
| P9 | **Mutation testing** (Stryker: a tool breaks the code in many small ways and sees whether a test notices) on `src/app/oauth/` and `src/app/oidc/` | At least 90% caught, and **every** survivor in client login, PKCE, address, signature or grant checks killed or explained | yes |
| P10 | **Scans:** CodeQL, secret scanning, `pnpm audit`, OWASP ZAP baseline | No open high or critical finding | yes |
| P11 | **Reviews:** `/security-review` and `/code-review` on each spec's PR | Every finding fixed or answered in writing | yes |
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
