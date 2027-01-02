# Spec 07: Proving it is safe

**Milestone:** M7 · **Needs first:** specs 01–06 · **Migration:** none · **Rules:** 26 and all the others

**Built:** 27 Dec 2026. The results are in [OIDC-PROOF.md](../OIDC-PROOF.md): P1 to P4, P7 to P11 and P14 pass; **P5 and P6 failed; P12 and P13 aren't done** (they need staging). P5 passes since 29 Dec 2026 ([spec 09](09-rs256.md)). So the launch isn't cleared

## Goal

Evidence, not opinion, that the 33 rules hold and that ordinary client software works. The result is one table in [OIDC.md](../OIDC.md): rule → code → test → result.

## The gates

**A blocker that fails stops the launch.** One exception, for P6 and for our demo app only: [P6 in two steps](#p6-in-two-steps). Everything else is written down with a reason and a date.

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

## P6 in two steps

**In force with the owner's written yes, kept in the pull request that added this section.** P6 asks for every item, and some fixes come after the switch. So what it stops is split by who is at risk. **The gate says "Failed" until every item is met.**

| Before | What P6 needs |
|---|---|
| the switch, **for the demo app only** | Every item is met, doesn't apply, or is one of these 17, each with its reason in [OIDC-PROOF.md](../OIDC-PROOF.md#checklists): 6.1.2, 6.2.1, 6.2.4, 6.2.5, 6.2.8, 6.2.11, 6.2.12, 6.3.3, 6.5.5, 7.1.1, 7.2.4, 7.3.2, 7.4.5, 7.5.2, 9.2.1, 10.4.1, 10.4.2. Eight rows of the RFCs count as answered by their reason, for the part named here. Two are required: signing the person in before a faulty request goes back to the app (RFC 9700 4.11.2), and encrypting the link from the proxy to the API (4.13). Six are advised: noticing a constant challenge (2.1.1), tokens bound to one sender (2.2.1, 4.9.3, 4.10), `private_key_jwt` (2.5), ending the access token of a code used twice and no third-party photo on the consent screen (4.2.4), letting an app's page frame CKAuth's (4.16), and ending refresh tokens with the session (RFC 10017 6.3.2.3). The rest of those rows must be met. Any other item that isn't met stops the switch |
| **any other app** | The seven password items (6.1.2 and the six of 6.2) are fixed and **seen working on the live site**. For 6.2.8 that means new passwords: what is typed after 72 bytes is still ignored at sign-in. The other reasons are read again with an outside site in mind: each must still hold there, and the owner says yes in writing. An item whose reason no longer holds is fixed first. This holds for registering an app and for switching one on again |

**The demo app** is one app, run by us, at one `https` address, which keeps nothing about a person once they sign out. Any other app is an outside app: a trial, a friend's, another site of ours, and any on `127.0.0.1` or a private scheme.

The list is closed: adding an item takes the owner's written yes and a security review. The reasons are read again 90 days after the switch at the latest. No other gate is split.

## It must not

- Count a test that was never seen to fail, or loosen a rule to make a tool pass.
- Run scans or load against production, or against anyone else's site.
- Use real people's data.

## Order

P1, P7, P8 and P14 grow with each spec rather than at the end. Then P3 and P4, P5, P9, P10, P6, P2's final pass, P12, P13.

## Fails as a whole if

any blocker is red (P6: [except as written here](#p6-in-two-steps)), any blocker was skipped, or a result can't be reproduced from a written command.

## What building it taught

- **Two tabs, again (Q2).** The consent screen in one tab went on showing the first person after a second one signed in, and Allow shared the second one's details. No spec had asked what the screen promises. An answer to a question now names what the person was shown.
- **A check of the checks.** The independent review found four proofs that could pass without checking anything: a planted secret whose absence changed nothing, a mutation part that could crash unnoticed, a scan of a page that never answered, and results still to be filled in. Every proof now fails when it has seen nothing (Q10).
- **An exception for a whole file hides the next fault in it.** Scanner findings are explained by exact number, a known conformance failure by the one condition that fails, and every route without a rate limit is listed by name.
- **Read the plan before promising to pass it.** G1 allowed two causes for a failed conformance test. There is a third: OpenID Connect asks every provider for RS256. Only running the suite showed it.
- **A refused request isn't always the safe answer.** `max_age=` with nothing after it was refused as malformed; the standard says it means "not sent", and some libraries send it.
- **A check has other doors.** The list of routes without a rate limit could be passed by a `use()`, a router from another file, a limiter in a comment or after the handler, or a second router borrowing an excuse. Each now has a test.
- **A pull request is judged on its own lines.** On one, CodeQL looks only at what changed unless told otherwise, so exact counts of the whole code could never match there.
- **A test nothing runs goes stale.** The browser tests ran only on the author's machine. `proof.yml` now runs them.
- **"Undefined" is a word.** Most harmless mutants were a pattern reading `undefined` as nine letters. Where the pattern would have let them through, that was a real gap.

## Where the questions led

| From | Here |
|---|---|
| 01 | The independent review was done by an agent that wrote none of the code. It found ten things the author's rounds had missed |
| Q2 | Two tabs, in P4 and P7 |
| Q4 | Every limit and its key is in [API.md](../API.md). One case is an accepted risk in P2: a window sent to CKAuth's pages again and again |
| Q7 | P14 starts the API with each secret setting broken. A mistyped `REDIS_URL` printed the password written in it (production's has none) |
| Q9 | Mutation testing found 37 changes in the strict files that a new test now notices; 22 more are harmless, each with its reason |
| Q10 | The Caddy tests run in the proof workflow, with production's own Caddy |
| Q12 | Pairs that delete or insert the same rows are forced with a held lock, in `test/oidc-races.test.ts` |
