# Spec 04: Registering and managing apps (admin)

**Milestone:** M6 · **Needs first:** specs 02 and 06 · **Migration:** none · **Rules:** 5–8, 12, 20, 24, 27–33; ASVS 5 10.4.1, 10.4.11

**Built:** 27 Dec 2026

## Goal

An admin registers an app, changes it, renews its secret and can switch it off in seconds. Until now an app exists only if someone writes SQL.

## Endpoints

All under `/admin`, so only admins who signed in with a code. Every write also needs sudo mode (password and a new code), the shared admin write limit, and records an event in the same transaction.

| Endpoint | Does |
|---|---|
| `GET /admin/apps`, `GET /admin/apps/:id` | Settings, status, number of people connected, whether an old secret is still valid and until when. Paged like `/admin/users` |
| `POST /admin/apps` | Registers. Returns the `client_id` and, for a confidential app, the secret, **once** |
| `PATCH /admin/apps/:id` | Changes name, redirect addresses, post-logout addresses or scopes |
| `POST /admin/apps/:id/secret` | New secret. The old one keeps working for `0`, `24` (default) or `168` hours |
| `POST /admin/apps/:id/disable`, `…/enable` | The off switch, and back |

> **Replaced by [spec 09](09-rs256.md)** (29 Dec 2026): registering and changing an app also take `idTokenAlg`, how its ID tokens are signed.

## Behaviour

### What an admin may enter

| # | CKAuth must |
|---|---|
| A1 | Accept unknown fields never (`.strict()`). There is no field that skips a rule, and no field for the sector, the origins or the type after registration |
| A2 | Accept an address only if it is already in its **canonical form** (parsing and printing it gives the same text), uses only characters RFC 3986 allows, is at most 512 characters, and has no fragment, user name or password. The error shows the canonical form to copy |
| A3 | For `https`: a public host name with at least two labels. No IP addresses, ports, reserved names (`.localhost`, `.test`, `.invalid`, `.local`, `.internal`), and not CKAuth's own host. No address twice in one list |
| A4 | For local development and desktop apps: `http://127.0.0.1` with an optional port. For mobile apps: a reverse-domain scheme with one slash (`com.example.app:/callback`), public apps only, one scheme per app |
| A5 | In redirect **and** post-logout addresses, refuse `code`, `state`, `iss`, `error`, `error_description` and `error_uri` in an address's query. They would arrive twice |
| A6 | Not mix kinds: either every address is `https` on **one host**, or every address is local or private-scheme (those two may mix). Post-logout addresses follow the same host or scheme |
| A7 | Refuse a name that is blank, over 80 characters, or has invisible or direction-changing characters (the database already does) |

### What CKAuth works out itself

| # | CKAuth must |
|---|---|
| A8 | Set the **sector** (which decides the app's `sub` values) once, at registration: the host for `https` apps, and `<client_id>.invalid` for local and private-scheme apps. `.invalid` can never be a real host |
| A9 | Never change the sector. A new domain is a new app. Otherwise everyone's `sub` would change and people would lose their accounts there |
| A10 | Set a public app's **allowed origins** from its redirect addresses: the origin of each `https` address, and of each `127.0.0.1` address that names a port. Private schemes and port-less local addresses add none |
| A11 | Show on the consent screen the host for `https` apps, the scheme for mobile apps, and "an app on this device" for `127.0.0.1`. The same on the dashboard's Connected apps, which shows the sector today and would otherwise show `<client_id>.invalid` |
| A12 | Warn, before saving, when another app already has the same host: both will see the same `sub`. The server refuses (`409 HOST_IN_USE`) until the request says `sharesHost: true`, so the warning can't be skipped by accident |

### Secrets

| # | CKAuth must |
|---|---|
| A13 | Make 32 random bytes with a fixed prefix (`ckauth_secret_`), so leak scanners can spot it. Store only its hash |
| A14 | Send it once, with `Cache-Control: no-store`. The page keeps it in memory only and warns before it is closed |
| A15 | On a second renewal during an overlap, drop the oldest. `0` hours ends the old secret immediately. Refuse it for public apps, which have none. Allow it while an app is disabled: after a leak, renew first, then enable. Like a `PATCH`, it needs the `version` the page was showing: a second press would otherwise push out the secret the app is still using |

### Changes take effect everywhere

| # | CKAuth must |
|---|---|
| A16 | **Removing a scope:** remove it from every person's consent, give those consents a new grant ID, and delete their codes and refresh tokens. If it is added back, everyone is asked again (rule 29). Leave `updated_at` as it was here too: the person changed nothing |
| A17 | **Removing a redirect address:** delete pending requests and unused codes that name it. Tokens already issued stay. If the address was hostile, disable and enable the app too, which ends them all |
| A18 | **Disabling:** give every consent a new grant ID and delete the app's pending requests, codes and refresh tokens. People stay "allowed", so after enabling they sign in to an `https` app without the consent screen (local and private-scheme apps ask every time: spec 02, R12), but nothing issued before works again. Their dashboard shows the app as "Switched off", and its "changed" date must not move: leave `updated_at` as it was, which the schema's `$onUpdate` would otherwise set |
| A19 | **Every path that makes a code** first locks the app's row (`FOR SHARE`) and checks again that it is active, allows these scopes and has this address. That includes the direct path in `/oauth/authorize`, which runs outside a transaction today. The lock comes after the person's and the session's and before the pending request's. If the app changed meanwhile, `/oauth/authorize` shows CKAuth's own error page and never goes back to the app: its address may be what was removed. Admin changes lock it `FOR NO KEY UPDATE`. So a change and an "Allow" can't cross, and a refresh in progress can't deadlock with the change: its new row takes a key-share lock on the app, which `NO KEY UPDATE` permits and `UPDATE` would block |
| A20 | Refuse a `PATCH` based on an old copy (`409 APP_CHANGED`), so two admins don't undo each other. Every answer carries a `version`, and every change moves it on |

### Being seen

| # | CKAuth must |
|---|---|
| A21 | Record `app_registered`, `app_updated`, `app_secret_rotated`, `app_disabled`, `app_enabled` with the app's ID and name, the changed fields, and the **addresses added or removed**. Those are evidence, not personal data. A save that changes nothing records nothing. People's consents changing with the app (A16, A18) is one event on the app, not one per person |
| A22 | Email every admin when an app is registered, gains an address or scope, gets a new secret, or is enabled |
| A23 | Show the number of people connected, never who |
| A24 | Ask the admin to confirm that the Privacy Policy already names the app (rule 33). It is a reminder, not a lock: code can't read the policy's meaning. Spec 08 compares the two lists |

## It must not

- Return a secret or its hash after the first time, or log it.
- Delete apps. Disable them: deleting would also erase what people allowed.
- Let an admin consent for someone, or see who uses an app.

## Pass or fail

| # | Passes when | Fails if |
|---|---|---|
| 1 | A table of at least 60 addresses (good and bad) gives the expected answer, and 10,000 generated ones never store anything `/authorize` would compare differently | one mismatch |
| 2 | Without admin role, without a second factor, without sudo mode, or from a sibling site: refused, nothing written, no event | any write |
| 3 | Two local apps: the same person gets **different** `sub` values | the same one |
| 4 | Remove a scope, add it back: the person is asked again, and tokens from before are dead on `/userinfo` and `/token` | either works |
| 5 | Disable while 20 "Allow" and 20 refresh calls run: afterwards, and after enabling, no code or token from before works | one survivor, or a deadlock |
| 6 | Old secret works at 23 h 59 and fails at 24 h 01; with `0` it fails at once | otherwise |
| 7 | The secret appears in exactly one response, never in logs, events, emails or later answers | a second sighting |
| 8 | Every change has exactly one event in its transaction; force the event to fail and the change is undone | a change without its event |
| 9 | Two admins edit the same copy: the second gets `409` | a silent overwrite |
| 10 | In a browser: register, copy the secret, use it in a real client library, disable, sign-in stops | any step needs SQL |
| 11 | Changing a browser app's addresses changes who may call `/oauth/token` from a page at once, and disabling it stops them all | an old origin still allowed |
| 12 | "Register" pressed twice quickly: one app | two apps, or a secret nobody saw |

## Touches

`src/app/admin/` (a new `apps-controller.ts`, models, routes), `src/app/oauth/{requests-controller,controller,grant,redirect-uri}.ts` (A11, A19), `constants.ts`, `mail.ts`, `emails.ts`, the admin pages, `admin.ts`, `frontend/Caddyfile`, API.md, OIDC.md (rule 7 and "Pairwise `sub`"), the Privacy Policy. UI through `/ui-change`, with the Beta badge.

## Decisions

| Choice | Why | Instead of |
|---|---|---|
| **`<client_id>.invalid` as the sector of local apps** | Today all of them would share the sector `127.0.0.1`, so unrelated apps could match their users: pairwise IDs would be broken for them | The host, as for `https` |
| **New grant IDs instead of chasing tokens** | Anything issued a moment before the change dies too, without locking every token | Deleting rows only, which misses a refresh in progress |
| **Addresses go in the audit log** | A malicious extra address is the main thing an investigator would look for. This is a deliberate exception to "never the values typed", which protects people's data | Field names only |
| **No ports or IPs on `https`** | Fewer special cases. Nobody needs them in production | Allowing them |

**Known limit:** a company's website and its mobile app see different `sub` values unless the mobile app uses `https` links on the same host (universal links or app links). The docs recommend those. A local or mobile app registered a second time also gets new `sub` values.
**Undo:** redeploy the previous image. Registered apps stay and keep working.

## Carried forward

| From | So here |
|---|---|
| Q1 | Codes are made in one place, `issueCode`, with three callers: `/oauth/authorize`, "continue" and "Allow". A19's lock covers all three |
| Q2 | Row 12, and A20 for two tabs editing the same app |
| Q3 | "Someone else changed this", "confirm your password" and "type your code" each have their own code, and the form keeps what was typed |
| Q4 | A public app is counted per app and IP address on `/oauth/token`, an app with a secret as one. The type chosen at registration decides that, so the page explains the choice |
| Q5 | If the answer holding a new secret is lost, the page says what to do: renew it. Nothing has to be registered again |
| Q6 | Every address is checked before anything is written or any secret is made |
| Q8 | A16 to A19: consent screens already open, codes not redeemed yet, refreshes in progress |
| Q9 | Each bad address in row 1 breaks one rule only |
| 02 | A10 feeds `allowed_origins`, which decides who may call from a page (row 11). A local app's origin needs its port |
| Q12 | Disabling and removing a scope lock the admin who registered the app (deleting that admin changes the app's row), the app's row, then pending requests, the people with unused codes, codes, consents and refresh tokens: the order in which deleting an account removes them. A disconnect goes consents first, so it takes the app's row as well and the two take turns. Redeeming a code and refreshing take the person's row first. Run them against each other in row 5 |
| 06 | A write that needs sudo mode asks for a **new** code, which can take 30 seconds to appear. The form keeps what was typed while the dialog is open. New admin tests use `createAdmin()`, which has a second factor |
| Q13 | Errors on the address fields don't push "Register" away while it's being clicked |
| 05 | People can disconnect an app that is switched off, so an app may have fewer people after enabling than before |

## What building it taught

- **An insert locks too.** Saving a refresh token locks the person it points to. Redeeming a code did that last, while holding the code; deleting the account did the same two things the other way round, and one of them failed. It was there before this spec. All of them now start with the person's row (Q12 says so now).
- **A race test can pass by luck.** Row 5 was green, then failed three times in twelve runs. Each deadlock it found now has a forced test, which holds a lock of its own and fails every time without the fix.
- **This spec had the order wrong.** It said consents, then codes. Deleting an account goes codes, then consents, because of the order the foreign keys were made in. Read the cascade, not the other handler.
- **The second press isn't always harmless.** Registering twice makes two apps, and renewing twice pushes out the live secret. The page makes the app's ID, and renewing needs the version (Q2).
- **"Shown once" has many ways out.** The dialog asked before closing, but the back button, a second secret and a late answer all went round it. Reviews by someone who hadn't written the page found them, one round after another: the fixes needed reviewing too.
- **A confirmation remembers its question.** "Switch off?" was worked out from the live status, so after a reload a retry could switch the app back on.
- **Host warnings race too.** Two apps registered at the same moment each found the host free (A12). Registrations for one host now take turns.
- **A lost answer needs its own words.** If the answer with a new secret never arrives, the next renewal would end the one the app still uses. The page says so first (Q5).
