# Spec 08: Launching the Beta

**Milestone:** M8 · **Needs first:** specs 01–07, staging, the demo app · **Migration:** none · **Rules:** 12, 24, 33

**Built:** 27 Dec 2026, in part: what needs no server (the developer guide, `SECURITY.md` and `security.txt`, the runbooks and restore repair, the wording and alert conditions). **Nothing is switched on and the launch isn't cleared.** Where each row stands: [OIDC-LAUNCH.md](../OIDC-LAUNCH.md#the-checklist)

## Goal

Turn `OIDC_ENABLED` on in production, safely and reversibly, with words that match what the code does.

## Before the switch

| # | Must be true |
|---|---|
| B1 | Every blocker in [spec 07](07-proof.md) is green on the exact commit being deployed. On 27 Dec 2026 three weren't: P5 (no RS256: the owner decides), P6 (ordinary sign-in against ASVS chapters 6 and 7) and P12 (the drills). A green `proof.yml` isn't enough: it doesn't know about those |
| B2 | The owner's accounts have a strong second factor: inbox, registrar, GitHub, hosting panel, mail, backups. Branch protection is on |
| B3 | The signing key and the encryption key are in an offline copy, and neither matches staging's |
| B4 | **Privacy Policy and Terms** say what each scope shares, name every registered app, how to disconnect, that apps keep what they received, and how long things are kept. Their date is new |
| B5 | **Developer docs:** a quickstart for a server app, a browser app and a mobile app; every error; what to check in an ID token; refresh one at a time per session; that a person can disconnect the app at any moment (`invalid_grant` or a `401`), and what to do then: end the session, ask them to sign in again, and delete their data if they ask; that apps on `127.0.0.1` or a private scheme ask for consent every time; the limits, and what a `429` means; compare `sub`; **ID tokens are signed with ES256 only**, so a library that accepts only RS256 won't work; treat the access token as opaque; the Beta note |
| B6 | `SECURITY.md` with private reporting on, and `/.well-known/security.txt` (RFC 9116) with a contact and an expiry under a year away |
| B7 | **Alerts** that were each seen to fire: reused tokens, a spike of `invalid_client` or `5xx` on `/oauth/*`, the key list unreachable from outside, the admin code lockout (the log line `mfa locked`) |
| B8 | **Runbooks**, each practised once: switch off, disable one app, leaked client secret, leaked signing key, and the legal clocks for a breach (CERT-In 6 hours, Data Protection Board 72 hours) |
| B9 | **Restore runbook extended.** DEPLOYMENT.md already replays deletions and signs everyone out after a restore. It also lists second factors to set up again. It doesn't know about apps yet. A restored backup also brings back withdrawn consents, disabled apps, removed addresses and **old client secrets**. So the repair must also: delete all codes and pending requests; withdraw again every consent in `consent_revoked` events since the backup; disable every app with an `app_*` event since then (`app_registered`, `app_updated`, `app_secret_rotated`, `app_disabled`, `app_enabled`; each has the `clientId`, and `app_updated` the addresses and scopes that changed), until an admin has checked it on `/admin/apps`. Apps registered since the backup are gone and must be registered again. If the events are lost too, delete **all** consents and disable all apps: people are asked once more, which is better than sharing against their wishes |
| B10 | The four decisions in the [index](README.md#the-four-big-decisions) have been looked at again and still hold |
| B11 | **A deploy can't go backwards by accident.** Re-running an old deploy is refused when a newer one of the same service is live; a deliberate rollback still works. Until then: approve in order, and never re-run an old one |

## The steps

| Step | What | Go on when | Go back if |
|---|---|---|---|
| 1 | Deploy with the switch **off**. API first, then web | Both services run the commit that was merged, all seven paths are `404`, the site is normal | anything changed for users |
| 2 | Switch on, and read the first log lines: bad keys are reported once, at start. Register **only the demo app**, already named in the policy. No announcement | Sign-in, refresh, disconnect and logout work from outside, and the live header check passes | any blocker test fails live |
| 3 | Leave it for 7 days | No severe incident, no unexplained `5xx`, no false reuse alarms | one data exposure, or sign-in down for 10 minutes |
| 4 | First outside app, with written terms | Decision G3 (access-token format) has had its second look, the app is in the policy, its owner integrated from the docs | the owner needed undocumented help: fix the docs first |
| 5 | Announce: home page, search text, articles | A week of step 4 without trouble | |

**Switching off:** set `OIDC_ENABLED=false`, then `docker compose up -d api`. Apps can't sign anyone in, refresh or read profiles; people already inside an app stay until its own session ends. CKAuth's own sign-in is untouched. People can still see and disconnect their apps on the dashboard. Nothing is deleted, so switching on again resumes.

## It must not

- Claim certification, "secure" without saying how, or anything not live yet.
- Go live on a Friday, or on a day nobody can watch it.
- Let an outside app in before step 3 ends.

## Pass or fail

| Passes when | Fails if |
|---|---|
| B1–B11 ticked, each with a link to its proof | one is ticked from memory |
| Switch-off practised in production in step 2, under 2 minutes from deciding to `404` | slower, or CKAuth's own sign-in is affected |
| A restore on staging leaves **no** old token or session, withdrawn consent, replaced secret or disabled app working | one works |
| Someone new to CKAuth integrates from the docs alone in under an hour | they had to ask |
| The policy's app list equals the registered apps | one is missing |

## When does the Beta end?

When every exit criterion in decision G4 of the [index](README.md#the-four-big-decisions) holds.

## Carried forward

| From | So here |
|---|---|
| Q4 | B7 also alerts on a rise in `429` at `/oauth/*`: the first sign that a limit is shared by the wrong people |
| Q5 | Every runbook in B8 names what still works while it is being followed |
| Q7 | B3 and step 2: a key with a mistake turns the feature off with one log line, so look for that line |
| Q11 | On 27 Dec 2026 two merges close together cancelled a waiting deploy, and re-running the older one put the API back a version. B11 and step 1 come from that |
| 02 | `check-live-headers.js` runs after each deploy and says whether Sign in with CKAuth is on, off or half on. Read that line in step 2 |
| 07 | The checklist items marked "for the app" in [OIDC-PROOF.md](../OIDC-PROOF.md#checklists) are what B5's docs must cover. The words of B4 and the announcement can't claim conformance with OpenID Connect while P5 fails |
| Q15 | Each alert in B7 is seen to fire, and each runbook in B8 to work, before it counts |
| 05 | Step 1: with the switch off, a dashboard without apps shows no "Connected apps" card. In step 2 it appears, empty |

## What building it taught

- **A restore can revive an access token.** B9 named consents, apps and codes. An access token names the permission it came from, so an unexpired one would work again wherever that permission survived. The repair gives every kept permission a new ID.
- **A removed scope that was added back can't be repaired by SQL safely.** The repair switches the app off and lists what changed; the admin removes the scope and adds it again, which takes it out of everyone's permission.
- **A file on the server isn't there by being in the repository.** A deploy copies four named files, so the restore steps fetch the SQL from the server's clone.
- **A limit can answer without saying so.** At `/oauth/authorize` and `/oauth/logout` a rate limit redirects (302), so no log line shows a `429`. Q4's alert can't see those two.
- **The private reporting that B6 points to is a switch on GitHub.** It's off until the owner turns it on, and until then both addresses lead nowhere.
- **The expiry check runs only with the other repo checks,** which no workflow runs. A date a year away needs a reminder that doesn't depend on someone working on the code.
