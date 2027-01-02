# Spec 06: A second factor for admins

**Milestone:** before M6 · **Needs first:** nothing · **Migration:** one table, one nullable column (both backwards-compatible) · **Standards:** RFC 6238 (TOTP), ASVS 5 chapter 6 · **Built:** 27 Dec 2026

## Goal

A stolen admin password must not be enough to register an app that collects people's data. Admins also type a six-digit code from an authenticator app.

## Behaviour

| # | CKAuth must |
|---|---|
| M1 | Set it up **only on the server**, for admins only: `manage-users mfa <email>`. It prints the secret and its `otpauth://` address, asks for a first code to prove the phone works, and only then saves. Running it again replaces the old one, which is also the recovery path for a lost phone |
| M2 | Follow RFC 6238: 20 random bytes, SHA-1, 6 digits, 30 seconds, one step of clock difference each way |
| M3 | Store the secret encrypted (AES-256-GCM, the user's ID bound in, a new random nonce each time) with `TOTP_ENCRYPTION_KEY` from the environment. A copy of the database alone reveals nothing. (The off-site backup also holds `api.env`, inside its own encryption) |
| M4 | At sign-in, after the password and the verified email both pass, answer `403` with the code `MFA_REQUIRED` if a second factor exists and no code was sent. The page then shows a code field and sends everything again. No session and no cookie until the code is right. That answer isn't a failed sign-in: it records no `sign_in_failed` and doesn't use up the 5 tries per 15 minutes |
| M5 | Accept each code once: a conditional update moves `last_used_step` forward, so two requests with the same code can't both win. The code typed during set-up counts as used |
| M6 | Count tries **in the database, before checking the code**: one conditional update takes a try or is refused, and a right code sets the count back to 0. Counting afterwards would let a thousand guesses sent at once all pass as "the first". After 5 wrong in a row, refuse codes for 15 minutes, record it and email the account once: whoever did this knows the password. (Redis limits let requests through when Redis is down, which is too weak for six digits.) Every place that asks for a code shares the count. Record each wrong code as `mfa_failed`. The way out is to wait, or M1 |
| M7 | Mark the session with the time the code was accepted (`sessions.mfa_verified_at`). A password change replaces the session, and the new one is marked with the code typed for the change (M13) |
| M8 | Refuse everything under `/admin`, reads included, unless the session has that mark (`403`: `MFA_ENROLL_REQUIRED` if none is set up, `MFA_REQUIRED` if the session is older: sign in again). The check reads the mark, never guesses from when a session started |
| M9 | Ask for a code as well as the password to enter sudo mode. Confirming starts a new session on that device |
| M10 | End all the account's sessions and email it when a second factor is set up or replaced. Record `mfa_enrolled` |
| M11 | Remove it when an admin is made an ordinary user |
| M12 | Keep it through a password reset or change |
| M13 | Ask for a code as well as the password to change the account's email or password, with the answers of M4 to M6. The code is used up in the same transaction as the change, so a refused change costs neither the code nor a try. The dashboard shows the code box only once the API asks for it |
| M14 | Cancel a change of email that is waiting when a second factor is set up or replaced (M10), and save nothing if the account's email changed while the command waited for a code |

## It must not

- Offer a web page or API that sets up, shows, replaces or removes a second factor.
- Have a setting that turns it off, in development either.
- Reveal that an account has one before the password is right.
- Log, email or put in an event any code or secret.

## Pass or fail

| # | Passes when | Fails if |
|---|---|---|
| 1 | The RFC 6238 test values pass | one differs |
| 2 | Right password, no code: no cookie, no session row | either appears |
| 3 | The same code twice, one after another and at once: one success | two |
| 4 | Codes one step early or late pass, two steps don't | otherwise |
| 5 | Five wrong codes **with Redis down**: the sixth is refused even when right, and one email is sent | guessing goes on |
| 6 | An admin without a second factor, or with a session from before: no `/admin` answer, not even a read | any data |
| 7 | A wrong password gives exactly the answer it gives today, whether or not a second factor exists | a visible difference |
| 8 | The wrong or missing encryption key: admins can't sign in, everyone else can | admins get in without a code, or others are stopped |
| 9 | A secret copied to another user's row doesn't decrypt | it does |
| 10 | Password reset, then sign-in: the code is still needed | it isn't |
| 11 | An admin changes their password: `/admin` still works on that device and nowhere else | locked out, or open elsewhere |
| 12 | Five correct sign-ins in 15 minutes all succeed | the limiter counts them as failures |
| 13 | 200 different codes sent at once: at most 5 are checked | a sixth is |
| 14 | The API starts, and ordinary people sign in, with `TOTP_ENCRYPTION_KEY` missing, too short or not a key. One log line names the setting and never its value | the API stops, or the value is in a log |
| 15 | "Sign in" pressed twice quickly with a right code: signed in, and no wrong try is counted | an error page, or a try used up |
| 16 | An admin changes their email or password: refused without a code, with a wrong one and with a used one, and done with a right one. Ordinary people are never asked | a change goes through, or an ordinary person is asked |
| 17 | A second factor is set up while a change of email waits: its link is refused | the address changes |

## Touches

`schema.ts` and a migration, `src/app/auth/{controller,models,middleware}.ts`, `src/app/admin/{middleware,controller,models,routes}.ts`, `manage-users.ts`, `deploy/api.env.sample`, the sign-in page and password dialog (`/ui-change`), test helpers, the Privacy Policy, README ("Known limitations"), DEPLOYMENT.md.

## Decisions

| Choice | Why | Instead of |
|---|---|---|
| **Set up on the server only** | Admins are already made only there, and a phished password can't enrol the attacker's phone. It also removes a page, an API and recovery codes | A setup page, needed when ordinary users get this |
| **Codes, not passkeys, for now** | Small, offline and well understood. Passkeys also stop phishing sites, which codes don't; they stay on the roadmap | Passkeys now |
| **Resend the password with the code** | Nothing half signed-in to store, steal or expire | A "password was right" token |

| **A right code used twice is given its try back** | Row 15: a second press isn't a wrong guess. It is refused all the same | Counting it, so five impatient presses lock an admin out |
| **The code's own answers** | `MFA_INVALID` (wrong or already used), `MFA_LOCKED` (`429` with the wait), `MFA_UNAVAILABLE` (`503`, no key), so the page can say what to do | One `403` for everything |
| **`startSession` refuses too** | The rule holds for every caller, today's and later ones, and for a second factor set up while a sign-in is running | Trusting each caller |
| **`/admin` needs the mark and an existing second factor** | Someone demoted and made an admin again has none, and an old session's mark mustn't stand in for it | The mark alone |

**Order on the day:** add the encryption key, deploy, run the command, sign in again. Between the deploy and the command, `/admin` is closed; the rest works.
**Known limits:** a fake sign-in page can still pass a code on within its 30 seconds. Someone who has the password can keep the code entry locked until the password is changed. They get 480 guesses a day, each right for 3 codes in a million: about 0.14% a day, with an email every 15 minutes. The answer is to change the password. Someone who only checks that a stolen password is right, and never types a code, causes no email and no event: every honest sign-in looks the same up to there. It leaves the log line `mfa code asked`. Entering sudo mode right after signing in means waiting for the next code.
**Undo:** the previous image ignores the new table and column.

## Carried forward

| From | So here |
|---|---|
| Q1 | Read every caller of `startSession()` and decide for each whether the mark (M7) is carried, set or left empty. Renewing a session keeps its row, so it keeps the mark |
| Q2 | The page sends a code once per press (row 15). M5 refuses a second use, and that answer says the code is wrong **or already used**, so wait for the next one |
| Q3 | `MFA_REQUIRED`, `MFA_ENROLL_REQUIRED`, "confirm your email" and "confirm your password" are all `403`. The page tells them apart by code, never by text |
| Q4 | The 5 tries are per account, and only someone who already has the password can use them up. Nobody else may |
| Q5 | A locked admin is told how long to wait, and that M1 on the server is the other way out |
| Q7 | Row 14. The same shape as a broken signing key: this feature stops, nothing else |
| Q8 | M10 ends sessions with other tabs open: each says "you've been signed out" and none calls sign-out itself |
| Q9 | A wrong-code test uses the right password, a real secret and a live session: only the code is wrong |
| Q11 | **The deploy can close `/admin`, so the order is the first line of the approval note:** key into `api.env`, deploy, run the command, sign in again |
| Q12 | M1, M10 and M11 change the second factor and delete sessions. Hold the person's row (`users`) first, as disconnecting an app does, so they take turns with an account being deleted |

## What building it taught

- **Leaving a field can move the button being clicked.** An error that appeared when the empty code box lost focus pushed the link away before the click landed (new question Q13).
- **A redirect guard acts before the page does.** Signing in again from `/admin` would have ended on the dashboard: the guard on `/sign-in` moved the person first (Q13).
- **The new lock order reached old code.** The command locks the person's row and then their sessions. "Allow" on the consent screen did it the other way round, so the two could have blocked each other. "Allow" now starts with the person's row (Q12).
- **Two checks that cover each other hide a missing one.** With the sign-in's own question removed, every test still passed, because `startSession` refuses as well. Each was removed alone and both together to know what each does.
- **The way a feature is tested for refusal changes the other tests.** Every admin test needs a second factor now, so the helpers make one, and only this feature's tests make an admin without.
