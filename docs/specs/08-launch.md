# Spec 08: Launching the Beta

**Milestone:** M8 · **Needs first:** specs 01–07, staging, the demo app · **Migration:** none · **Rules:** 12, 24, 33

**Built:** 27 Dec 2026, in part: what needs no server (the developer guide, `SECURITY.md` and `security.txt`, the runbooks and restore repair, the wording and alert conditions), and B11's check in the deploy job, not yet seen on a real deploy. **Nothing is switched on and the launch isn't cleared.** Where each row stands: [OIDC-LAUNCH.md](../OIDC-LAUNCH.md#the-checklist)

## Goal

Turn `OIDC_ENABLED` on in production, safely and reversibly, with words that match what the code does.

## Before the switch

| # | Must be true |
|---|---|
| B1 | Every blocker in [spec 07](07-proof.md) is green on the exact commit being deployed; for P6, [its first step](07-proof.md#p6-in-two-steps) is enough, for the demo app only. On 27 Dec 2026 three weren't: P5 (no RS256: the owner decides), P6 (ordinary sign-in against ASVS chapters 6 and 7) and P12 (the drills). A green `proof.yml` isn't enough: it doesn't know about those |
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

> **Replaced by [spec 09](09-rs256.md)** (29 Dec 2026): RS256 was added. The current state of B1 is in [OIDC-LAUNCH.md](../OIDC-LAUNCH.md).

## The steps

| Step | What | Go on when | Go back if |
|---|---|---|---|
| 1 | Deploy with the switch **off**. API first, then web | Both services run the commit that was merged, all seven paths are `404`, the site is normal | anything changed for users |
| 2 | On `/admin/apps`, no app is on before the switch, except the demo and apps that have been through step 4. Switch on, and read the first log lines: bad keys are reported once, at start. Register **only the demo app**, already named in the policy: it's now the only app that is on. No announcement | Sign-in, refresh, disconnect and logout work from outside, and the live header check passes | any blocker test fails live |
| 3 | Leave it for 7 days | No severe incident, no unexplained `5xx`, no false reuse alarms | one data exposure, or sign-in down for 10 minutes |
| 4 | First outside app, and every one after, with written terms | P6's [second step](07-proof.md#p6-in-two-steps) is done, decision G3 (access-token format) has had its second look, the app is in the policy, its owner integrated from the docs | the owner needed undocumented help: fix the docs first |
| 5 | Announce: home page, search text, articles | A week of step 4 without trouble | |

**Switching off:** set `OIDC_ENABLED=false`, then `docker compose up -d api`. Apps can't sign anyone in, refresh or read profiles; people already inside an app stay until its own session ends. CKAuth's own sign-in is untouched. People can still see and disconnect their apps on the dashboard. Nothing is deleted, so switching on again resumes.

## B11: a deploy can't go backwards

The deploy job gets one step, **Refuse to go backwards**, after it can reach the server and **before it copies any file**. The step reads only the `API_TAG` and `WEB_TAG` lines of `/opt/ckauth/.env`: the commits that are live. It compares them with the run's commit and the image's commit, using Git's history. "Contains" means the same commit, or a later one that includes it.

| Rule | A deploy goes on only if | Why |
|---|---|---|
| 1, the stack files | the run's commit contains the live commit of **both** services | `compose.yml`, the site file and the deploy scripts come from the run's commit, so an older run would put them back |
| 2, the image | the image is the run's own commit (so rule 1 covers it), or this is a **deliberate rollback** | an older image is a step back |

A rollback is deliberate when someone starts the workflow by hand with a tag typed in, and it's that run's **first attempt**. Re-running an old rollback isn't deliberate. Rule 1 applies to a rollback too.

A live tag of exactly `latest` passes: it's what `.env` holds before the first deploy. Anything else that isn't a commit Git knows stops the deploy, and so does a failure to read the server or the history. The message says what to do: start a new run of the workflow on `main` with the tag empty, or type the tag to roll back on purpose.

**Tests** (`scripts/checks/deploy-direction.test.js`): forward, the same commit, an older commit, a commit on another line, a rollback's first and second attempt, the other service being newer, `latest`, a value that isn't a commit, an empty one, and Git or the server failing. The workflow's own step is run with a stand-in server.

A run started before this change has its own old workflow file, so re-running it isn't guarded.

### The run's commit is written down

**Status:** designed and reviewed 29 Dec 2026. The live tags don't say which run copied files last. After a rollback, the tag is the older image's, while the files came from the newer run that rolled back. After a failed deploy, the tag stays the old one, while the files were already replaced. In both cases an older run contains every live tag and passes. So the server keeps the commit of the last run that started to change it, and a third rule reads it.

| Rule | A deploy goes on only if | Why |
|---|---|---|
| 0, the branch | the run is on `main` (`GITHUB_REF` is `refs/heads/main`) | a run on another branch would write down a commit `main` may never contain, and every later deploy would be refused |
| 3, the last run | the run's commit contains the commit in `/opt/ckauth/.last-run` | that run's files are on the server, or some of them are, whatever the tags say |

1. **Reading.** The guard's one SSH command prints the two tag lines, then the file with `LAST_RUN=` in front of **every** line, or the line `LAST_RUN_ABSENT` when there is no such file. A file that exists and can't be read fails the step.
2. **`LAST_RUN_ABSENT` passes** rule 3, and the log says that nothing was written down yet. It's the state before the first deploy with this rule, so no server step is needed. The other rules still apply. No text inside the file can look like it.
3. **Anything else** that isn't exactly one line with one full commit Git knows stops the deploy: no line at all, an empty file, two lines, a short commit. The message names the file and never repeats its text.
4. **No exception.** Rules 0 and 3 hold for a deliberate rollback too: started by hand on `main`, its run contains every earlier one.
5. **Writing.** A step of its own, **Write down this run's commit**, comes after the guard and **before the upload**. It writes the run's commit (`GITHUB_SHA`), never the image's tag. It removes any leftover temporary file, writes a new one that both server users can read, and renames it into place: never half written, and it works whoever owned the old one. If it fails, the job stops before anything is copied.
6. **Never cleared by a deploy**, whether it passes or fails. A failed deploy leaves its commit there, so the way on is a new run, or a re-run of that same one.
7. **What a refusal says to do:** start a new run on `main`, tag empty, or type the tag to roll back on purpose. After a rollback, the bad commit is fixed or reverted on `main` first: every later commit contains it until then, so any newer run of that service brings it back. The guard can't know that.

**Must not:** read or print any other line of `.env`; change `.env`; add a permission, a secret or an input.

| Passes when | Fails if |
|---|---|
| After a rollback (tag A, last run C), a run of B is refused, and a run of C or later goes on | B goes on |
| After a failed deploy (tags A, last run C), a run of B is refused | B goes on |
| A deliberate rollback on its first attempt goes on when its run contains the last one, and is refused when it doesn't | rule 3 is skipped for a rollback |
| A run on another branch, or with no branch, is refused, with or without a typed tag | it goes on |
| A re-run of a rollback is refused, even when its image is newer than the live one | it goes on |
| `LAST_RUN_ABSENT` goes on. A file that is empty, unreadable, two lines long, short, unknown to Git or says `LAST_RUN_ABSENT` or `none` stops | a value that can't be compared passes |
| The two steps as written, run in order for a **rollback** (tag A, run C) against a stand-in server: the file then holds C, before the upload | it holds A |
| A refused run leaves the file as it was; a failed write stops the job; a leftover temporary file doesn't | the file changes on a refusal, or the job goes on without it |
| Neither step has an `if:` or `continue-on-error` | one can be skipped |

**Decisions.** A file of its own, not a line in `.env`: that file holds the passwords, and a deploy shouldn't rewrite it earlier than it must. Written before the upload, not after: a run that dies halfway has already changed files. Refusing every re-run was the alternative, but a re-run is also how a flaky check gets its first deploy.

**Known limits.**
- Re-running the very run that was rolled back from goes on, until a later run has reached the server: it's the same commit as the last run, and looks like a deliberate new deploy.
- One deploy job runs at a time (the `production` concurrency group), so nothing changes the file between the check and the write. But if GitHub's machine dies or someone cancels the run in the middle, `deploy.sh` may still be finishing on the server when the next job starts. Look at the server before starting another run then.

**Undo:** revert the change. The file left on the server does nothing by itself.

## It must not

- Claim certification, "secure" without saying how, or anything not live yet.
- Go live on a Friday, or on a day nobody can watch it.
- Let an outside app in before step 3 ends and P6's [second step](07-proof.md#p6-in-two-steps) is done.

## Pass or fail

| Passes when | Fails if |
|---|---|
| B1–B11 ticked, each with a link to its proof; B1 may rest on P6's first step, for the demo only | one is ticked from memory |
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
- **The private reporting that B6 points to is a switch on GitHub,** not something the repository can set. It's checked before the file goes live.
- **A guard in a workflow doesn't reach old runs.** A re-run uses its own run's workflow file, so B11 protects only runs started after it.
- **The expiry check ran only with the other repo checks,** which no workflow ran. A date a year away needs a reminder that doesn't depend on someone working on the code. Since 29 Dec 2026 `repo.yml` runs them on every pull request and every Monday. GitHub stops scheduled runs after 60 days without activity in a public repository, so the date also belongs in a calendar.
- **What's live isn't what ran last.** After a rollback or a failed deploy the live tags name an older commit than the files on the server, so a guard that read only the tags let an older run through (B11, rule 3).
