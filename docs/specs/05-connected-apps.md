# Spec 05: Connected apps (dashboard)

**Milestone:** M6 · **Needs first:** nothing in code; ships before the switch goes on · **Migration:** none · **Rules:** 18, 19, 24, 30, 33; ASVS 5 10.4.9, 10.7.3

**Built:** 27 Dec 2026

## Goal

People see which apps they allowed and can cut one off as easily as they let it in. India's DPDP Act and the GDPR both expect withdrawing consent to be as easy as giving it.

## Behaviour

| # | CKAuth must |
|---|---|
| C1 | `GET /auth/apps`: the signed-in person's own apps: client ID, name, host, scopes, when first allowed and last changed, and whether CKAuth has switched the app off. Newest first |
| C2 | `DELETE /auth/apps/:clientId`: in one transaction, delete the consent, then its unused codes and refresh tokens, and record `consent_revoked` with the reason `user` |
| C3 | Take effect at once: the next refresh and the next `/userinfo` call are refused |
| C4 | Answer the same success when there was nothing to remove, and record nothing |
| C5 | Ask for confirmation in the page, not for a password. Less access is always safe, and allowing needed no password either |
| C6 | Keep the person's `sub` for that app, so coming back later finds the same account there. It is deleted with the CKAuth account |
| C7 | Say honestly what disconnecting doesn't do: the app **keeps what it already received** and may keep them signed in until its own session ends. To have that deleted, ask the app |
| C8 | Show each scope in the same words as the consent screen, from the same source |
| C9 | List apps that are switched off too. Their consent still exists and can be withdrawn |
| C10 | Once this page exists, say on the consent screen how long "Stay connected" lasts (30 days at most) and that any app can be disconnected from the dashboard. Today it says only "Even after you close it", and ASVS 5 10.7.2 asks for the duration |
| C11 | Work while Sign in with CKAuth is switched off: what was allowed can still be seen and withdrawn. The answer says whether the feature is on, and the page hides an empty list when it isn't, so nothing is announced before the launch. Added while building |
| C12 | Take turns with an account being deleted at the same moment. That removes the same rows in another order (codes, then consents), so disconnecting holds the person's row first. Added while building |

## It must not

- Show or accept anyone else's apps, for admins either.
- Store anything new, such as "last used". It isn't needed, and it would be a record of people's habits.
- End the CKAuth session, or touch other apps.

## Pass or fail

| # | Passes when | Fails if |
|---|---|---|
| 1 | After disconnecting: refresh gives `invalid_grant`, `/userinfo` gives `401`, an unused code is refused | any still works |
| 2 | Another person's consent to the same app, and this person's other apps, still work | either breaks |
| 3 | Disconnect while a refresh is running, 50 times: no working token is left | one is |
| 4 | Two `DELETE` calls at once: both succeed, **one** event | two events, or an error |
| 5 | Connect again: the consent screen shows, and `sub` is the same | no screen, or a new `sub` |
| 6 | From a sibling site, or signed out: refused | anything removed |
| 7 | The ID of an unknown app and of one never allowed get the same success, with no event. A malformed ID is an ordinary `400` | a difference that shows which apps exist |
| 8 | In a browser at 320 px and by keyboard: empty list, one app, ten apps with the longest names | overflow, or a trap |
| 9 | With `OIDC_ENABLED` off: an allowed app is listed and can be disconnected, and an empty list shows no card | it can't be withdrawn, or the card shows in production before the launch |
| 10 | Disconnect while the account is being deleted: both succeed | a deadlock, or an error |

## Touches

`src/app/auth/` (routes, controller), `src/app/oauth/revoke.ts`, `rate-limit.ts` (30 per hour per user, since each call can write an event), `dashboard.tsx`, a new component (`oauth-connected-apps.tsx`), the consent screen (C10), `legal.tsx`, API.md. UI through `/ui-change`.

## Decisions

| Choice | Why | Instead of |
|---|---|---|
| **No "app connected" email in the Beta** | Every app already shows in this list, a password change cuts them all off, and the mail plan allows 100 a day | An email per first consent. Revisit when the mail limit is raised |
| **Keep the `sub`** | A person who returns expects their account | Deleting it: more private, but it silently loses their data in the app |
| **No switch per scope** | Apps ask for what they need, and a half-allowed app would simply ask again. To share less, disconnect and allow a smaller request | Editing a consent |

**Undo:** redeploy the previous image. Withdrawn consents stay withdrawn.

## Carried forward

| From | So here |
|---|---|
| Q1 | The delete is shared with password change, reset and token theft. If it changes for this page, check those three again |
| Q2, Q8 | Disconnect while the same app's consent screen is open in another tab: that screen still asks, and only pressing "Allow" connects the app again |
| Q4 | Another site's request is refused before the 30 an hour are counted, so nobody can use up someone's way to cut an app off |
| Q5 | If the list can't be loaded, or the limit is reached, the page says what still works: changing the password disconnects every app |
| Q9 | For row 1, the refused token is valid in every way except that its app was disconnected |
| 02, R12 | Apps on `127.0.0.1` or a private scheme are asked every time. The page and the consent screen must not promise them a quick return |

## What building it taught

- **Two ways to delete the same rows, in a different order, block each other.** Disconnecting while the account was being deleted could end in a database deadlock and an error. The forced test failed until the disconnect held the person's row first (new question Q12).
- **A "last changed" date can fill itself in.** The database library also set it on the first save, so every new permission looked changed. A test that compares the whole answer, field by field, found it; now one also goes through the real consent screen.
- **Both lists on the page depend on the password.** Changing it disconnects every app, so the list has to be loaded again too (Q1).
- **The web app can go live before the API.** For those minutes the list's address is a `404`, and the page shows nothing instead of an error (Q11).
