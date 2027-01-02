# Mistakes & Learnings

Every real mistake made while building CKAuth, grouped by topic, with the rule it taught us. For the timeline, see [DEVLOG.md](DEVLOG.md); for unfamiliar terms, see the [glossary](docs/GLOSSARY.md).

**How to read an entry:**

- **What went wrong:** the mistake, and why it mattered.
- **→ Fix:** what we changed. Codes like `ca53b11` are the commits.
- **Rule:** the habit that stops it from happening again. The rules are the part worth remembering.

---

## Passwords

- **Hand-rolled password hashing.** Passwords were hashed with HMAC-SHA256 plus a salt (`19553f4`). SHA-256 is built to be *fast*, so anyone holding a leaked database could test billions of guesses per second.
  → Switched to bcrypt, which is slow on purpose (`ca53b11`).
  **Rule:** hash passwords with a deliberately slow function (bcrypt or argon2), never a general-purpose hash.
- **Logged the raw password.** Sign-up ran `console.log("password", password, ...)` (`19553f4`). Logs get copied, stored and read by many people, so a password in a log is a leaked password.
  → Removed.
  **Rule:** never log passwords, tokens, secrets or full request bodies on auth routes.

- **A password that was just compared may not be the current one.** Comparing is slow on purpose, and the account can change meanwhile.
  → Each write it allows names the compared hash (`where password = …`); a sign-in holds the person's row `FOR SHARE` until its session is saved.
  **Rule:** treat "the password matched" as something to check again at the write. `FOR KEY SHARE` isn't enough to hold it: it lets an ordinary column be updated. And when a password changes, cancel everything that was waiting on the old one.

## Tokens & sessions

- **A replaced token coming back means two holders.** Rotation alone can't tell which one is the owner.
  → The session keeps the hash it replaced last, and an older one ends the session. The previous one gets a minute, for two tabs renewing together.
  **Rule:** make rotation say something when it's broken. End with one conditional `DELETE`, so ten at once record it once, and apply the same check wherever a new session replaces an old cookie.

- **Refresh tokens stored as plain text** (`95f7b62`). A database leak would have handed out working sessions.
  → Stored as SHA-256 hashes (`5c4c505`).
  **Rule:** store every long-lived token hashed (refresh, reset, verification), just like passwords. SHA-256 is fine here, unlike for passwords, because these tokens are long and random, so there's nothing to guess.
- **Unsafe cookie settings** (`95f7b62`). `SameSite` decides whether the browser sends a cookie when *another* site triggers the request:
  - Sign-in wrote its cookie options inline (`SameSite=None`, `Secure` always on) and ignored the shared `cookieOptions`.
  - `SameSite=None` sends cookies on every cross-site request, which invites CSRF (a malicious site making your browser act on another site where you're signed in).
  - The unused `cookieOptions` paired `None` with `Secure` off in development, a combination browsers reject.

  → One shared `cookieOptions`, with `SameSite=Lax`, `Secure` in production, and the expiry taken from the token (`ca53b11`).
  **Rule:** define cookie options in one place. Default to `httpOnly` + `SameSite=Lax` + `Secure` in production. Use `None` only for genuine cross-site setups, and only together with `Secure`.

- **One refresh token per user meant one device.** `users.refresh_token` held a single session, so every sign-in silently ended the last one, and logout couldn't stop an access token that was already issued.
  → A `sessions` table, and the access token carries its session ID, which `authenticateToken` checks on every request.
  **Rule:** model sessions as rows, not a column on the user. If the access token names its session, ending the session ends the token.
- **"Is this the same consent?" answered with a time.** `/userinfo` first checked `consent.created_at <= token.iat`, rounded to seconds. The consent's time came from Postgres and the token's from Node, so a database clock running ahead refused fresh tokens, and withdrawing and re-allowing in the same second let that second's old tokens back in.
  → A random `grant_id` on each consent, carried by every code, refresh token and access token (`gid`), matched exactly (`2ecaa18`).
  **Rule:** to ask "is this the same thing?", compare an identity, not a time. When times must be compared, take both from one clock.
- **A sign-out that matched nothing said it worked.** Logout deleted the session by the refresh token's hash. Another tab renewing the session had just replaced that hash, so nothing was deleted, the answer was "logged out", and the session stayed alive.
  → The refresh token carries the session ID, and signing out matches the hash or that signed ID.
  **Rule:** when a value can be replaced at any moment, don't use it alone to find what must be deleted. A security action that changed nothing must not look like success.
- **The page signed people out by itself.** After a failed renewal, the web app called `/auth/logout` to clear the dead cookie. With two tabs open after 15 minutes, both renewed with the same token, one lost, and its clean-up ended the session the other had just renewed. Making sign-out match the session ID (the lesson above) made this more likely, and no test had two tabs.
  → `/auth/refresh` tells a renewed session (`SESSION_RENEWED`: wait and ask again) from an ended one, whose cookies it clears itself. The page never signs anyone out without a click.
  **Rule:** clean-up code must not call an action that destroys something still in use. When you make an action stronger, look at every caller, not only the one you had in mind.

- **The second factor guarded the new pages, not the old ones.** Admins got a code for signing in and for admin actions. Changing the account's email or password was written earlier and still asked only for the password, although those two decide who can sign in and where a reset link goes.
  → Both ask an account with a second factor for a code, used up in the same transaction as the change (PR #55).
  **Rule:** when you add a stronger check, list every action the weaker one still allows, starting with those that change how the account is recovered. A new factor protects nothing that an older page can undo.

- **A rate limit that was safe for servers wasn't safe for browsers.** `/oauth/token` counts failures per IP address. That was fine while only apps' servers called it. Once pages call it too, they share the address with every other page the visitor opens, and a form post needs no permission: 50 junk posts from any site would have locked the visitor out.
  → Requests from an unregistered origin, and images or frames at `/oauth/authorize`, are counted apart.
  **Rule:** when a new kind of caller can reach an endpoint, ask again who else shares its limit's key.

- **CORS hides answers; it doesn't stop requests.** Leaving the header out would still have spent the code.
  → A wrong origin is refused before the transaction.
  **Rule:** on an endpoint that uses something up, check the origin before acting, not only when answering.

## Account enumeration (revealing who has an account)

- **Sign-in revealed which emails exist.** It returned 404 for an unknown user and 403 for a wrong password (`2623376`), so anyone could test an email list against it.
  → One `401 "Invalid email or password"` for both.
- **Sign-up revealed which emails exist.** It returned `409 "email already exists"`, plus the new user's `id` when it succeeded.
  → Always `201 "check your email"`; the real owner learns the difference by email (`83025f2`).

  **Rule:** every auth endpoint answers the same way whether or not the account exists: same status, same body, similar response time. Explain differences by email, where only the inbox owner can read them.
- **"Similar response time" is easiest to keep by not waiting.** Work done only for a real account takes time that can be measured.
  → Forgot-password and resend answer first, then look up, write and mail; a wrong password's event isn't awaited.
  **Rule:** put account-dependent work after the answer, give it one helper that logs failures and that tests can wait for (`settled()`), and test it by locking the table: the answer must still arrive.
- **A limit keyed by the account alone is shared with strangers.** Anyone who knows the address can use it up.
  → Sign-in counts per known browser or per address first, then per account, and a refusal by the wider count uses up nothing of the narrower one.
  **Rule:** for every rate limit, ask who else can spend it, and what the owner does then.

## Email verification

- **The verification link didn't match its route** (`09f6ed8`, `c50d2fb`):
  - The email linked to `GET /auth/verify-email?token=` on the API, but the route was `POST /verify-email/:token`.
  - The route also required the user to be signed in already, which they can't be before verifying.

  → The link now opens a frontend page, which sends the token to the API; no sign-in needed.
  **Rule:** test every email link end to end. Links should open a page, never perform an action on a plain GET, because email scanners open links automatically and would use up the token.
- **A failed email failed the request.** Sign-up and sign-in waited for the email to send (`09f6ed8`), so a Resend outage meant nobody could sign up.
  → Emails are now fire-and-forget (sent in the background, with errors logged instead of returned), and the user can ask for a new link.
  **Rule:** a side effect can run fire-and-forget only if it can be retried, and the response must not depend on it. Since 30 Dec 2026 `deliver()` does the retrying: until then a lost security notice was only a log line.
- **Sign-in sent a verification email every time** an unverified user tried to sign in.
  → Only when the last link has expired, checked and updated in one database statement.
- **Pre-account takeover.** An attacker could sign up with someone else's email and their own password. When the real owner clicked the verification link, the account was verified *with the attacker's password*.
  → Sign-in requires a verified email, verifying requires the sign-up password, and verifying signs out earlier sessions (`83025f2`).
  **Rule:** a verified email proves who owns the inbox, not who chose the password. Fix this before adding "Sign in with Google" or any login that links accounts by email.

## Concurrency (requests arriving at the same time)

- **Check, then insert.** "Look up the email, then insert if it isn't there" is the *check-then-act* pattern: two simultaneous requests can both pass the check and both insert, a race condition.
  → `onConflictDoNothing` on the unique email column (`ca53b11`).
- **Rate-limiting emails.** "Read when the last email was sent, then send" lets simultaneous requests both send.
  → One conditional update, `UPDATE … WHERE expired … RETURNING`, which changes the row only if the condition still holds and returns it if it did. Only the request that gets a row back sends.
- **Replacing avatars.** Two uploads at once could both read the same old file, leaving one orphaned file behind.
  → Lock the user's row (`SELECT … FOR UPDATE`, which makes other requests wait) in a transaction (a group of changes that succeed or fail together), and only after the ImageKit upload has finished.

  **Rule:** let the database decide races, with unique constraints, conditional updates and row locks, never with "check, then act" in app code. Keep slow network calls outside transactions, so locks are held briefly.
- **Revoking tokens while a refresh was running (M4, `POST /oauth/revoke`).** Three races, each reproduced by a test that forced the bad timing first:
  - A refresh in flight survived a revocation. One `DELETE` of a token family only sees rows that existed when it started, so the new token the refresh committed while the delete waited stayed alive.
  - An "Allow" in flight outlived a password change: its consent was saved after the password change had already deleted the user's consents.
  - Two thefts of one family at once each held one row of it while deleting the rest, and deadlocked into a `500`.
  → The family delete repeats until it finds nothing; "Allow" checks its session inside the transaction and holds it (`FOR KEY SHARE`), and the password change deletes sessions before consents, so it waits for an Allow still running; a theft no longer holds the presented token's row while it deletes the rest of the family.
  **Rule:** one `DELETE` misses rows committed while it waits, so repeat it until it deletes nothing. Check that a session is still alive inside the transaction that depends on it. Never hold one row of a group while deleting the rest of it: two requests doing that wait for each other.

- **Two deletes of the same rows in a different order (spec 05).** Deleting an account removes an app's codes and then its consents, because that is the order the foreign keys were made in. Disconnecting an app removed the consent first. At the same moment, each held what the other needed: a deadlock, and one of them failed.
  → Disconnecting first holds the person's row (`FOR KEY SHARE`), which deleting the account also needs, so they take turns. A test holds a lock of its own to force the bad order.
  **Rule:** a cascade is a delete too. Before adding a second way to delete the same rows, find every other one and either use the same order or lock one shared row first.

- **An insert that locks its parent (spec 04).** Saving a refresh token also locks the row of the person it belongs to, because of its foreign key. Redeeming a code held the code and then needed the person; deleting the account held the person and then needed the code. The off switch for apps, which waits for both, could be the one that failed.
  → `/oauth/token` and the admin's changes take the person's row first (`FOR KEY SHARE`), like everything else that touches an app's grants.
  **Rule:** list the locks a transaction takes, inserts included, and start every path with the same row. `KEY SHARE` locks don't block each other, so taking one early costs ordinary requests nothing.
- **A race test that passed by luck (spec 04).** Twenty sign-ins against one switch-off passed, then deadlocked in 3 of 12 later runs.
  → Each deadlock it found has a test that holds a lock of its own until Postgres says the others are waiting, so the bad order happens every time.
  **Rule:** use random load to find races and a forced order to prove they're fixed. Repeat a random race at least 20 times before believing it.
- **Two deletes of the same rows, in no fixed order (spec 04).** Neither the off switch nor a stolen token's cleanup said in which order it deletes refresh tokens, so each could hold what the other wanted. The hourly cleanup could do the same.
  → Those deletes lock the rows by id first. The cleanup skips locked rows (`FOR UPDATE SKIP LOCKED`) and takes them an hour later.
  **Rule:** a delete of many rows that something else may delete too locks them in a fixed order first. Background work never waits for a person's request.
- **A page that shows something once (spec 04).** The dialog with an app's secret asked before closing, but the back button skipped the question, a second secret replaced the first, and a reload of the list wiped a half-typed form.
  → The router holds back and links while a secret is unseen, secrets wait their turn, and a form keeps the version it was opened with.
  **Rule:** for anything shown once, list every way it can leave the screen: close, back, a link, a reload, another answer. For anything typed, ask what a late answer does to it. A panel whose request is running stays until it's answered, or nobody hears that it failed.
- **A question that changed its mind (spec 04).** The panel asked "switch off?" from the app's live status. After a lost answer and a reload, the same button in the same place said "switch on", so a retry would have turned a hostile app back on.
  → The panel keeps the question it opened with, and says so when it's already done.
  **Rule:** a confirmation remembers what it asked. Never work it out again from data that can reload.

## File uploads

- **Trusting the client.** The browser-reported file type and extension can be anything.
  → Check the real type from the file's first bytes, reject before saving, and check the session before reading the file at all.
- **User IDs in public URLs.** Avatar filenames were `<userId>.png`, which exposed internal IDs through public image URLs.
  → Random UUID filenames, with a `user:<id>` tag for searching in ImageKit's dashboard.
- **Orphaned files.** Every failure path must clean up files already uploaded to cloud storage: delete the new file if saving to the database fails, and delete the old one after a successful switch.

## Config & tooling

- **A key that loads isn't always a key that works.** An RSA private key with one bit wrong imported without an error, and signed ID tokens nobody could check.
  → Each signing key now signs once and is checked with its own public half as it loads.
  **Rule:** prove a key or credential by using it once at startup, not by parsing it.
- **`toISOString()` gave the wrong date.** The docs-page schedule used it for "today", which is UTC, so late evenings counted as tomorrow.
  → Dates are built from local parts.
  **Rule:** for a date a person reads, use local time; `toISOString()` is UTC.

- **`.env.sample` was ignored by git.** The `.env.*` pattern caught the template file too.
  → Added `!.env.sample`.
  **Rule:** after adding an ignore pattern, check it with `git check-ignore -v <file>`.
- **A real value in the sample file.** The production sender address was in `.env.sample`.
  → Replaced with placeholders.
- **Migration generated but not applied.** The code expected columns the database didn't have yet.
  → Running `pnpm db:migrate` is part of "done".
- **A typo in a route handler reached a commit** (`36e8342`).
  **Rule:** run `pnpm build` (the type check) before every commit.
- **The backend `tsconfig` compiled the frontend.** With no `include`, TypeScript picked up `frontend/**` as well.
  → Added `"include": ["src"]`.
  **Rule:** when one package sits inside another, the outer package's `tsconfig` must list what it compiles.
- **The frontend built locally but failed in CI.** `vite.config.ts` uses `process.env`, but only the root (API) package depended on `@types/node`. On the laptop, TypeScript found it in `../node_modules`; CI installs `frontend/` on its own, so it wasn't there.
  → Added `@types/node` to `frontend/package.json`.
  **Rule:** a nested package must declare every dependency itself. Check with a clean copy (`git archive`) that installs only that package, as CI does.
- **The first VPS script would have locked out the admin.** It turned off root SSH, but the only remaining user (`deploy`) had no `sudo`, so nobody could have administered the server.
  → A separate `chirag` admin user with `sudo`; `deploy` is for CI only.
  **Rule:** before turning off a way in, make sure another way in with the same powers exists, and test it from a new terminal.
- **SSH password logins stayed on after hardening.** The script wrote `PasswordAuthentication no` to `sshd_config.d/99-hardening.conf`, but `sshd` keeps the *first* value it reads, and Hostinger's `50-cloud-init.conf` loads earlier with `yes`. The server kept accepting passwords for `chirag`. It only came to light when a failed key login fell back to a password prompt.
  → Renamed the file to `00-hardening.conf`. The script now checks the settings actually in force (`sshd -T`) and fails if they're wrong.
  **Rule:** for `sshd`, unlike most programs, the first value wins, so settings that must win go in a file that loads first (`00-`). Verify the settings in force (`sshd -T`, or the login methods `ssh -v` reports), not just the file you wrote.
- **Piping data into `ssh host "sudo …"` can't work.** Without a terminal, `sudo` can't ask for the password; with `-t`, it reads the piped data *as* the password.
  → Put the data in the command itself (`ssh -t vps "echo '$(cat key.pub)' | sudo tee -a …"`), leaving the keyboard free for the password prompt.
  **Rule:** a remote `sudo` that may ask for a password gets `ssh -t` and nothing piped into it.
- **The edge proxy ignored `ACME_EMAIL`.** The docs said to put it in `/opt/edge/.env`, but Docker Compose only uses `.env` to fill `${...}` placeholders in `compose.yml`. Nothing passed the value into the container, so Caddy used its default address.
  → `environment: ACME_EMAIL: ${ACME_EMAIL:-…}` in `deploy/edge/compose.yml`.
  **Rule:** a value in a Compose `.env` file reaches a container only through `environment:` or `env_file:`. Check with `docker compose exec <service> env`.
- **The web container never started in production.** The official `caddy` binary carries a file capability (`cap_net_bind_service`, a piece of root's power attached to the program file). With `cap_drop: [ALL]` and `no-new-privileges`, the kernel refuses to run it, so the container looped on `exec /usr/bin/caddy: operation not permitted` and failed its health check on the first deploy. Its tmpfs mounts (in-memory scratch folders) were also owned by root, so Caddy (running as user 65534) couldn't write to them.
  → `RUN setcap -r /usr/bin/caddy` in `frontend/Dockerfile` (port 8080 needs no capability), and `uid=65534,gid=65534` on the tmpfs mounts.
  **Rule:** run an image once with its production `cap_drop`, `user` and `read_only` settings before the first deploy, and check the main program of any image you drop capabilities from with `getcap`.

- **The pre-PR checks were never committed.** They were written on 23 Oct, then stashed with "discarded work" and forgotten. For ten days nothing checked the site, and both its title rule and its JavaScript budget went stale before anyone noticed.
  → Restored from the stash, the stale rules updated, all of it committed.
  **Rule:** commit tooling (checks, scripts, configs) on its own as soon as it works, separately from the feature work around it. A stash is not storage.
- **`tsx` was in the lockfile but not installed.** `node_modules` had drifted from `pnpm-lock.yaml`, so the first test run failed with "Cannot find package 'tsx'".
  → `pnpm install --frozen-lockfile`.
  **Rule:** when a package that's in the lockfile can't be found, sync `node_modules` before you suspect the code.
- **`pnpm update` left two vulnerable packages.** `body-parser` and `qs` come in through Express, and `pnpm update <name>` only moves direct dependencies.
  → `pnpm update --depth Infinity body-parser qs`, then `pnpm audit` again.
  **Rule:** after updating for an audit, run the audit again. Indirect packages need `--depth Infinity`.
- **The backups never ran.** The script shipped with every deploy and the guide explained the cron job, so it looked done, but nobody had added the job: from October to 14 Dec 2026 production had no backup at all.
  → Schedule it and check the server; the script now logs every night whether the off-site copy was made.
  **Rule:** a manual setup step isn't done until you've seen its output on the server; check for the result (a dated file), not for the script.
- **restic's default cleanup would have kept every copy forever.** `restic forget` groups snapshots by host and path, and each dump has a new file name, so each was alone in its group and always "the latest".
  → First `--group-by tags`; then the script picks expired snapshots by date itself, because `--keep-within` counts back from the newest copy, not from today.
  **Rule:** test a retention rule with data old enough to be deleted; a fresh store can't show that nothing is ever removed.
- **"14 days" was really 15, and forever if backups broke.** `find -mtime +14` means *more than* 14 whole days, and cleanup ran only after a successful dump. A test with 10-, 15- and 20-day-old copies passed; a 14-day-23-hour one showed it.
  → Keep fewer days than promised, and clean up whether or not the dump worked.
  **Rule:** test a limit just inside and just outside its edge, and never make deletion depend on something else succeeding.

- **Drizzle's `$onUpdate` also runs on insert** when the column has no default. A consent nobody had changed carried a "last changed" date, a few milliseconds off its creation date, and the dashboard would have shown it.
  → The insert sets the column to `null` itself, tested through the real consent screen.
  **Rule:** when a nullable "updated at" column starts to be shown to people, check what the first save writes.

## Testing

- **A test for a full disk filled the memory.** It linked a file to `/dev/full`. With the rule deliberately broken, the next step read that device, which never ends, and the laptop ran out of memory.
  → A folder in the file's place makes the write fail just as well. The stand-in copies at most 1,000 bytes, and each step has a time limit.
  **Rule:** before breaking a rule on purpose, ask what the test does then. Never use an endless device in a test, and run the breaks under a memory limit.
- **"Nothing was sent" passed before anything had run.** Once work moved after the response, a check that no mail went out looked too early to see one.
  → The test client waits for background work before it returns.
  **Rule:** an assertion that something didn't happen must first wait for everything that could make it happen. Prove it by making it happen once.
- **"Ten at once" didn't catch a read-then-delete.** The requests arrived far enough apart to pass.
  → A test holds the row until all of them have reached it.
  **Rule:** a race test that has never failed with the protection removed proves nothing: force the order.
- **A new check flagged good input.** The rule against naming local-only docs fired on the new, legitimate `ROADMAP.md` because "ignored" was judged from what git already tracked.
  → "Committable" now means tracked, or new and not ignored.
  **Rule:** run a new check against good new input as well as bad, not only to see it fail.

- **A dev-only page shipped to production.** The route was gated on `LAB_ENABLED`, imported from `design-lab.tsx`. Vite replaces `import.meta.env` values only where they're written, and the bundler didn't fold the imported constant, so the page was bundled and the home page went over its JavaScript budget.
  → Write `import.meta.env.DEV || …` in place at the gate, and `check-dist.js` fails any build that contains the page.
  **Rule:** gate dev-only code on `import.meta.env` written in place, and add a build check that proves it's gone.
- **A dark-mode preview that wasn't dark.** Setting `color-scheme: dark` on an iframe didn't change `prefers-color-scheme` inside it, so the "dark" emails rendered light. Opening one email directly with dark mode emulated showed the CSS itself was fine.
  → The preview rewrites the email's `@media (prefers-color-scheme: dark)` to `@media all`.
  **Rule:** when a preview disagrees with expectations, test the thing being previewed on its own before trusting the harness.

- **A raw subquery in Drizzle matched against the wrong table.** `sql\`… where ${sessionsTable.userId} = ${usersTable.id}\`` printed bare column names, so `id` meant `sessions.id` and every admin row showed 0 devices. A second bug hid behind it: decoding the zone-less `timestamp` with `new Date(value)` read it as local time, 5½ hours off in India.
  → Hand-qualified names (`s.user_id = "users"."id"`) and `.mapWith(sessionsTable.lastUsedAt)` to reuse the column's own decoding.
  **Rule:** in raw SQL that mentions two tables, qualify every column yourself, and decode values with the column they came from.
- **State read once in a component that never unmounts.** The account-deleted notice read `location.state` in a `useState` initialiser inside the layout, which stays mounted across pages, so it read the state on the dashboard and never again. Behind it, clearing the user before navigating let `RequireAuth` redirect to sign-in first.
  → Watch the state in an effect, and navigate away before clearing the user.
  **Rule:** anything in a layout must react to navigation, not read it at mount; and leave a guarded page before removing what its guard checks.
- **Revoking an object URL in cleanup failed the image it was loading.** In development, React's strict mode runs effects twice: the first run's cleanup revoked the URL mid-load, its `onerror` fired, and the cropper said every photo "can't be opened".
  → Each effect run ignores its own events once cleaned up.
  **Rule:** async callbacks started in an effect must check that the effect is still current before setting state.

- **Cancel buttons needed a second click.** Pressing Cancel first blurred the focused, still-empty field; `useForm` shows a field's error on blur, the error pushed the button down, and the click landed beside it. Only a real browser run caught it.
  → Cancel buttons keep focus where it is on mouse down (`keepFocus` in `dashboard.tsx`); keyboard users still tab to them as normal.
  **Rule:** a button that sits below a field validated on blur must not move when the field blurs; either keep focus on press, or reserve the error's space.

- **The admin API could create admins it couldn't remove.** Removing an admin was deliberately server-only, but `POST /admin/users` accepted `role: "admin"`, so a stolen session could plant extra admins.
  → Invites are always `user`, and the payload is `.strict()`.
  **Rule:** guard granting a power at least as strongly as revoking it.

- **The test database's name clashed with another branch's.** The suite first used `<dev database>_test`, which another branch's tests already owned with a different schema. The run applied this branch's `role` migration to it, before a `TRUNCATE` without `CASCADE` stopped it from emptying that database's tables.
  → The suite uses its own fixed name, `ckauth_test`, and keeps `TRUNCATE` without `CASCADE` as a guard.
  **Rule:** give each suite a database name nobody else derives, and never point a migrator at a database you didn't create.
- **Every test failed on "Cannot use a pool after calling end".** `startApp()` registered its `after()` cleanup while running inside a `before()` hook, and `node:test` attaches an `after()` to whatever is running at the time. So the cleanup ran as soon as the hook finished, before any test.
  → `const baseUrl = await startApp()` at the top level of each file.
  **Rule:** register `after()` cleanups at a test file's top level (or inside the `describe` they belong to), never from inside another hook.
- **A concurrency test passed for the wrong reason.** "Two deletes at once, exactly one wins" would have passed without the role check, because a single `DELETE` is atomic anyway. The race that mattered (a promotion landing between a check and the delete) was never exercised.
  → The test now holds the promotion's row lock on a second connection, so the delete really has to wait, and it fails against a check-then-delete version.
  **Rule:** to test a race, force the bad timing (a held lock, a second connection), then show the test fails against the naive code.
- **An async function that finished before its promise was stored.** The health check shared one query with `running ??= ask()`, and `ask()` cleared `running` when done. A query that threw before returning a promise finished `ask()` synchronously, so it cleared `running` before the assignment, which then stored the finished "no" for good: `/health` would say 503 until a restart. Reading the code missed it; a test with a synchronous throw didn't.
  → `running ??= ask().finally(() => { running = null })`: the clean-up runs on a later tick, after the assignment.
  **Rule:** don't let an async function reset state its caller is about to set; an `async` body runs synchronously up to its first `await`.
- **A pool's error listener covered only half a connection's life.** The fix for "one dropped connection crashes the API" was `pool.on('error')`, and its test dropped an idle connection. But pg-pool removes its own listener while a connection is checked out, which is the whole of a `db.transaction()`, so a drop mid-transaction still crashed the process. Found by review, proved by a script that ended a connection inside `begin`.
  → A listener on every connection, added on the pool's `connect` event, and a test that ends one mid-transaction.
  **Rule:** every event emitter that can emit `error` needs a listener for its whole life; when a pool hands objects out, the listener goes on the object, and the test covers the handed-out state too.
- **One dropped connection logged two errors.** With the listener on every connection, a connection Postgres ended while checked out emitted `error` twice: "terminating connection due to administrator command", then "Connection terminated unexpectedly" when the socket closed. Every drop would have counted twice in an error-rate alert. Caught by a test that asserted exactly one line (it failed 2 !== 1).
  → The listener logs a connection's first error only; the pool's own `error` event, which re-emits an idle connection's error, is a no-op.
  **Rule:** log one line per failure, not per event, so the numbers an alert counts mean what they say; test the count, not just that something was logged.
- **"Fails open" hid a 5-second stall.** With Redis unreachable, the limiter did let requests through, but node-redis queued each command first, so every sign-in waited about 5 s.
  → `disableOfflineQueue: true`, and `test/redis-down.test.ts` asserts the request is fast as well as successful.
  **Rule:** when testing a fallback, assert how long it takes, not only that it works.
- **The fix for that stall switched the rate limits off, and failing open hid it.** With `disableOfflineQueue`, a command sent before Redis has connected is refused at once. Each limiter loads its counting script as it's made, which is before that, and the library keeps the failed load for good. So every count failed, even with Redis healthy, and every request was let through, from 2 Nov to 30 Dec 2026. The library reported it on the console, where no alert reads, and the test suite ran without Redis. The missing `RateLimit` header on the live site showed it.
  → The script is sent with every count, so nothing has to be loaded first (`2882b87`). The limits are also tested with counts in a real Redis, the library's messages go to our log, and every API deploy ends with a check that a limited address says how many requests are left.
  **Rule:** a fallback that hides a failure needs a check that the real path runs, in the tests and on the live site.
- **A new limiter broke an old test through its fallback key.** Adding a per-email limit to sign-up made "10 sign-ups per IP" fail at the 6th: the test sent empty bodies, and with no valid email `emailKey` falls back to the IP, so the per-email limit (5) counted them first.
  → The per-IP test sends a different valid email each time, like the forgot-password one.
  **Rule:** when two limiters guard one route, test each with input only it counts, and remember what a key falls back to.
- **A check that can't fail proves nothing.** → Every new test and check here was proven by breaking the code once on purpose: deleting the admin-role condition, removing `/admin` from the Caddyfile.
  **Rule:** before trusting a new test or check, make it fail once.
- **A test that waited past the boundary it was meant to test.** The re-allow test slept 1.1 s before allowing the app again, which is exactly what hid the same-second bug above. A second test ("signed 11 minutes ago is refused") passed for the wrong reason: the consent check refused the token before the age check could.
  → The re-allow test runs with no pause, and each check was broken on purpose until a test failed for *its* reason (`2ecaa18`).
  **Rule:** test the edge itself, never a comfortable distance from it; when a test passes against broken code, find which other check is covering for it.

- **A "break it once" check that didn't break anything.** To prove the audit row commits with its action, the event was written with `db` instead of `tx`, and the test still passed: the failing insert threw inside the transaction callback, so the transaction rolled back anyway. The way the guarantee really breaks is writing the record after the commit, and that version failed the test.
  → The proof now moves the write after the commit.
  **Rule:** break the code the way it would really go wrong, not just in some way; a break that leaves the test green proves nothing about the test.
- **A worker number that wasn't unique.** To run test files side by side, each took the database matching `NODE_TEST_WORKER_ID`. Node hands those numbers out in turn, not when a worker is free, so a long file and a later one shared a database and emptied each other's tables. A trial with files of equal length looked fine.
  → Each process claims a free database with a Postgres advisory lock and holds it until it exits.
  **Rule:** to share a limited thing, claim it; don't infer who has it from a number. Test parallel code with uneven work, since even work hides the overlap.
- **A refusal test wrong in two ways at once.** "A token with an unknown key ID is refused" used a token that a stranger's key had also signed, so code that fell back to CKAuth's own key still refused it, for the signature. Breaking the code on purpose showed it: the test stayed green.
  → The token is signed with the right key, and only its key ID is wrong.
  **Rule:** a negative test is correct in every way but the one it's about.

- **A test helper's extra header changed what the browser did.** The fixtures add `X-Forwarded-For` to every request; Chromium treated it as a custom header and sent a preflight no real visitor would, so discovery looked broken in one browser only.
  → The test clears the header before the app's page loads. The browser's own console message, in the trace, showed the cause.
  **Rule:** a cross-origin test must send only what a real browser sends.
- **A checklist row was marked met from the API's test alone.** "No rules about kinds of characters" named a test of the API's model, which passes, while the website's own form refused a password without a number. → Corrected on 2 Jan 2027. → **Rule:** before calling a requirement met, check every place a person meets it: the page as well as the API.

- **A mock timer that never fired.** Each test switched on its own mock clock (`mock.timers`). The Postgres client cleared a timer left from the clock before, and Node (seen in 24.22) then takes *another* timer out of the current clock's queue, because it goes by position. The retry under test never came, and only when the timing was a little different.
  **Rule:** a test clock ignores timers it didn't make (`clock()` in `test/failed-emails.test.ts`). When a deliberate break also fails a test that has nothing to do with it, find out why: that's how this was found.
- **"Caught" means nothing if the unbroken code fails too.** 52 deliberate breaks were all caught, and so was the control, an unchanged copy: one test failed on its own.
  **Rule:** every run of deliberate breaks includes unbroken copies, which must pass, and prints why each break was caught, not only that it was.

## Performance

- **Password hashing on the main thread capped the whole API.** `bcryptjs` is pure JavaScript, so each ~60 ms hash ran on Node's only JavaScript thread, the event loop, and blocked it. Sign-in topped out at 17 per second, and a burst of sign-ins delayed every other request.
  → Native `bcrypt`, which hashes on libuv's thread pool (Node's background worker threads).
  **Rule:** CPU-heavy work (hashing, image processing, compression) must run off the main thread: a native or async implementation that uses the thread pool, or a worker.
- **"Zero errors" hid a collapse.** At 2,000 people online every request still succeeded, but the p95 (the time within which 95% of requests finished) was 12 seconds: demand outran capacity, and the queue kept growing.
  → Judge load tests by p95/p99 response times, not by error rate.
  **Rule:** a load test passes on latency targets, not on success counts.
- **A smaller thread pool made things worse.** Limiting `UV_THREADPOOL_SIZE` (the number of libuv threads) to 1, to keep bcrypt to one core, slowed real users (p50 1.56 s vs 0.73 s), because database reconnects also look up hostnames on that pool.
  → Kept the default of 4.
  **Rule:** measure a tuning change before keeping it. The thread pool is shared by DNS lookups, file access and crypto.
- **A load test with fake emails missed both the cost and a leak.** Bots using made-up emails never reached bcrypt, because unknown emails returned early. That made the attack look cheap, and hid a timing difference (16 ms vs 60 ms) that revealed which emails had accounts.
  → Reran the test against real accounts.
  **Rule:** attack simulations must use realistic inputs (real usernames for credential stuffing, the attack that replays email/password pairs leaked from other sites). Response *time* must not depend on whether an account exists.
- **Default keep-alive timeouts would have caused random 502s.** Keep-alive reuses one connection for many requests. Node closes idle connections after 5 s, while Caddy reuses upstream sockets (its connections to the app) for much longer, so a POST could land on a socket Node had just closed.
  → `keepAliveTimeout` of 125 s in Node; Caddy closes idle connections after 60 s.
  **Rule:** behind a proxy, the app's idle timeout must be longer than the proxy's.
- **Email-link lookups scanned the whole users table.** Verify-email, reset-password and confirm-email find the user by a token column, and none of the three had an index, so each click read every row. Small tables hid it.
  → Partial indexes on each token column (`WHERE … IS NOT NULL`), holding only users with a pending link.
  **Rule:** every column a request filters on gets an index in the same change that adds the query. For optional values, a partial index keeps it small.
- **An explain plan on an empty database proved nothing.** On the empty test database Postgres chose a full scan even for `email`, which has a unique index, because scanning zero rows costs nothing.
  → Checked `pg_indexes` for what exists, and ran `EXPLAIN` with `enable_seqscan = off` to see whether an index *can* serve the query.
  **Rule:** judge indexes by what exists and what the planner can use, not by the plan it picks on a near-empty table.
- **A 0.5 KiB helper pushed the home page over its JavaScript budget.** The `?ref=` capture was imported in `main.tsx`, so every visitor downloaded it, though only visitors from a tagged link use it. The home bundle went from 127.0 to 127.1 KiB, over its 127 KiB budget, and `check-dist.js` failed.
  → `main.tsx` imports it with a dynamic `import()` only when the address has `?ref=` (938dd21).
  **Rule:** code that only some visits need loads behind the condition that needs it, not in the entry file. Don't raise a budget for it.
- **The home page paid for every page's CSS, and the cause was guessed wrong.** Tailwind builds one stylesheet from every source file and the home page inlined all of it, so the dashboard, admin and consent screen grew the landing page until it sat 8 bytes under its 22.5 KiB budget. The task list blamed the dev-only preview pages; measuring showed they were 1.3 of about 18 KiB of CSS the home page never uses. The budget gave no notice before it was used up.
  → Critical CSS (`scripts/critical-css.js`): the home page inlines only the rules its markup and first-load JavaScript use (22.5 → 19.0 KiB), and loads the full sheet at the end of `<body>`. `check-dist.js` proves no class lost its style, prints the CSS/markup split, and warns before a budget runs out. Compared pixel for pixel against the old page in Chromium and Firefox, light and dark, phone and desktop, signed in and out.
  **Rule:** budget what a page uses, not what the site has. Measure the breakdown before naming a cause. Every size optimisation gets a check that it can't cost behaviour, and every budget warns before it fails.

## Logging

- **The request log lost its route prefix exactly on errors.** The first version logged `${req.baseUrl}${req.route.path}`. When a handler throws, the error leaves the router and Express 5 resets `req.baseUrl` to `''`, so failed requests were logged as `/me` instead of `/auth/me`. The level rules match `/auth/me`, so the two routine `401`s of every signed-out visit came out at `info` instead of `debug`. Reading the code didn't show it; ten real requests did.
  → The mount prefix is taken from the URL itself: everything before the template's own segments.
  **Rule:** build a log line from what is still true when the response finishes, and check it against real requests, including failing ones, before trusting it.
- **The default access log would have written every session cookie.** pino-http's default `req` serializer logs all headers, and `cookie` holds the access and refresh JWTs. Logging `req.url`, as most examples do, would also have stored every single-use token, since they travel in paths (`/verify-email/:token`). Caught while writing the logger, before it shipped.
  → An allow-list of six fields, the route template instead of the URL, and `redact` as a second line of defence.
  **Rule:** a logger's fields are an allow-list; never log a whole request, headers object or URL on an auth server.
- **The proxy in front logged the tokens the API was careful not to.** Caddy's access log wrote every address in full, including `/reset-password?token=…` and `/api/auth/reset-password/<token>`, while the Privacy Policy said our logs never do. Found on 14 Dec 2026 by running the real site file locally with made-up tokens. A second log did it too: a request that fails (a `502` while the API restarts) also goes to Caddy's default logger, which the site's `log` block doesn't control.
  → The same filter on both logs (`deploy/ckauth.caddy`, `deploy/edge/Caddyfile`), and `check-repo.js` fails if either loses it.
  **Rule:** a "never log this" rule covers every program the request passes through, and its failure path. Test it by sending a fake secret and searching all the logs for it.
- **Every failed query logged the email it looked up.** Drizzle's `DrizzleQueryError` puts the values in its message (`params: a@b.com`), so in the stack too, and Postgres's `detail` quotes the clashing row. pino's default `err` serializer copies all of it. Fixing it in `logger.ts` alone wouldn't have reached the request line: pino-http makes a child logger and, given no `err` serializer, puts pino's default on it, which overrides the parent's. Found 14 Dec 2026; the second half by reading pino-http's source, then proved by a test that drives a real 500 and fails once the serializer is taken off pino-http.
  → An allow-list `errorSerializer`, set on both loggers (`src/utils/logger.ts`).
  **Rule:** a library's error carries what the library chose to put on it; log errors through an allow-list, and test it on the line a real failing request writes.
- **The email mask erased the stack traces.** The first version of that serializer also masked stack frames, and pnpm's install paths (`.pnpm/pg-protocol@1.16.0/…/parser.js`) look like an email, so every frame inside pg, Drizzle and Express became `[email]`. The tests only checked that the email was gone, never that nothing else was. Found by review before it shipped.
  → Frames are left alone (V8 writes them from code), and the pattern allows no `/` around the `@`.
  **Rule:** a mask goes only on fields that can hold user data, and its tests include a near-miss that must come out unchanged.
- **Alarm timings were misread while testing them.** A heartbeat (dead man's switch) only alarms after its period plus its grace (here 1 + 5 minutes), and a test alert's "resolved" waits for Alertmanager's next `group_interval`; adding the same test alert twice (same labels) extended it instead of making a new one, so its "resolved" came 10 minutes later instead of 5, and a 5 minute 38 second stop looked too short until the emails were checked.
  → The proof waited for both checks to email "down" and "back up", which exposed the gap that an alert-path outage shorter than about 5 to 6 minutes sends no alarm.
  **Rule:** work out each alarm's expected time from its settings before the test, run it longer than period + grace, add a test alert once, and judge by what arrived, not by the clock; an alarm you haven't seen fire is a guess.
- **A parse error would have logged part of a private key.** `JSON.parse` quotes the start of its input in its message (`"'MIGH…" is not valid JSON`), so logging it, even as a `cause`, writes a piece of whatever was pasted into the setting. Seen while writing the check for `OIDC_EXTRA_PUBLIC_KEYS`, where a private key is the likeliest wrong paste.
  → Every error about a key setting is fixed text that names the setting and the entry, without the original error.
  **Rule:** when a setting or input can hold a secret, never pass on a parser's own message; say which field is wrong, not what it held.
- **A deploy log was one failed query from printing a password.** `migrate` printed whatever it caught, and a failed query's error holds the SQL and its values. The step that sets the API's database password has that password in its SQL, and a deploy's log is public. A security review found it before it happened.
  → That step catches its own errors and prints fixed words and Postgres's error code, with no cause.
  **Rule:** a step that handles a secret catches its own errors.

## SEO

- **The SPA fallback answered 200 for every address.** A single-page app needs unknown paths to load `index.html`, so the router in the browser can draw them. But `try_files {path} /index.html` meant `/robots.txt`, `/sitemap.xml` and every misspelled URL returned the app with status 200. Search engines count those as "soft 404s", and the site had no way to say "this page doesn't exist".
  → List the app's routes in the Caddyfile and serve the app shell for them; everything else gets a real 404 that still shows the 404 page.
  **Rule:** a catch-all fallback must still return 404 for addresses the app doesn't know. Check with `curl -I` on a made-up URL.
- **A page drawn by JavaScript looks empty to most crawlers.** Only Google runs the JavaScript, and later than the rest; link previews never do.
  → Prerender the public page (render it to HTML at build time) and hydrate it (React takes over the finished HTML in the browser).
  **Rule:** anything meant to be found or shared (content, title, meta description, Open Graph tags, which control link previews) must be in the HTML the server sends. Check with `curl`, not in the browser.
- **A fade-in made the main heading count as late.** The hero started at opacity 0 and faded in over 700 ms. The HTML had arrived, but Chrome doesn't count text as painted until it's visible, so 80% of LCP (Largest Contentful Paint, when the main content appears) was waiting for the animation.
  → Keep the slide-in, drop the fade.
  **Rule:** the first screen's main text must be visible on the first frame. Animate position if you like, never opacity from 0.
- **"Unused JavaScript" was mostly a menu nobody signed-out could open.** The account dropdown pulled Radix and Floating UI (the library that positions popups) into the bundle every visitor downloads.
  → Lazy-load it (`React.lazy`), so only signed-in users fetch it.
  **Rule:** UI only some users see (signed-in menus, dialogs, editors) goes in a lazy chunk if it brings a library with it.
- **A blanket CORP header would have broken the emails.** `Cross-Origin-Resource-Policy: same-origin` on every response stops other sites loading our files, and mail apps load the email icons (`/email/*.png`) from their own pages, so every icon would have shown as broken.
  → `cross-origin` on `/email/*` and `/og.png`, `same-origin` elsewhere, with a static check that fails if the email icons leave the shared list.
  **Rule:** before a blanket security header, list who loads your files from other sites (mail apps, link previews, partners).

## Languages

- **Hindi was harder to read than the English beside it.** Same font size, line height and letter-spacing as English, with the system's fallback font. Devanagari letters hang from a top line and carry marks above and below, so at the same size they looked a size smaller, the lines crowded each other, and letter-spacing cut the top line into pieces.
  → Bundle Noto Sans Devanagari, scale it with `size-adjust: 112%`, load it only for Devanagari characters (`unicode-range`), and give `:lang(hi)` taller lines, no letter-spacing, slightly bigger small text and darker grey text.
  **Rule:** a second script needs its own typography, not just a translation. Mark the text with `lang`, and tune size, line height and spacing for that script.
- **Hindi cost every visitor, though few switched.** The Hindi copy shipped in the home page's first-load JavaScript for everyone (about 3.3 KiB gzip of the 4 KiB it saved, with the switch and its provider), and the home page sat at its 127 KiB budget.
  → Removed on 7 Nov 2026 (copy, switch, font, `:lang(hi)` styles), checked pixel for pixel against the English page before it.
  **Rule:** a translation that comes back loads on demand (a dynamic `import()` when the language is chosen), never in the first-load bundle.


## Frontend UX & accessibility

- **A placeholder shipped as a feature.** `scorePassword()` was left as a `TODO` that returned 2 for every password, and it reached production. The meter said "Holding" for `a` and for a 40-character passphrase alike, on every page with a new password, while the landing page promised "a meter shows how strong the password is".
  → A real scorer: length first, a bonus for mixing character types, and 0 for repeats, runs (`1234`) and leaked words (`password`).
  **Rule:** a stub must fail loudly (throw, or hide the feature), never return a plausible value. Search for `TODO` before every merge.
- **The reduced-motion reset made the ticker flicker.** The usual rule sets `animation-duration: 0.01ms`, but the marquee runs `infinite`, so it looped 100,000 times a second and landed on a random spot every frame, for exactly the users who asked for less motion.
  → `animation-iteration-count: 1` in the same rule, plus a pause button on the ticker (WCAG 2.2.2: anything that moves for more than 5 seconds needs a way to stop it).
  **Rule:** a "turn animations off" rule needs both duration and iteration count. Check every `infinite` animation with reduced motion on.
- **A deploy broke tabs that were already open.** Lazy pages are hashed files that each deploy replaces, and the router had no `errorElement`, so a visitor who opened the home page before a deploy and then clicked "Sign in" got React Router's raw "Unexpected Application Error!".
  → `pages/route-error.tsx` as the error element (inside the layout), and one automatic reload on `vite:preloadError`.
  **Rule:** with code-splitting, a missing chunk is a normal event, not a bug. Give the router an error screen, and reload once when a chunk is gone.
- **The page promised what a new sign-up couldn't find.** The FAQ said a shop owner needs no code, but the dashboard had nothing to connect a website to, so every conversion ended at a dead end.
  → An honest FAQ answer (a developer sets it up today; no-code is coming) and a "Connect your website · Coming soon" card on the dashboard.
  **Rule:** walk the funnel after every copy change: each promise on the landing page must be something a new account can find on the dashboard, or be labelled as coming.
- **An SPA forgets what a full page load does for free.** With no `<ScrollRestoration />`, a footer link opened the next page at the old scroll depth. Focus stayed on the clicked link, and when "Create account" swapped the form for "Check your inbox", focus fell to `<body>` without a word to screen readers.
  → `<ScrollRestoration />`, focus on `<main>` after each navigation, and focus on the new heading when an auth page swaps views.
  **Rule:** after any client-side navigation or view swap, decide where scroll and focus go. The browser only decides for you on a real page load.
- **The loudest pricing card was a dead end.** "Best value" highlighted the yearly plan, which is "Coming soon" and disabled.
  → The highlight follows the first plan you can pick ("Available now").
  **Rule:** visual emphasis goes to an action people can take today.

- **A long email widened the whole admin page on phones.** The users list was `grid` with columns only from `sm:` up, so on phones its single column was an automatic track, which grows to its widest item's content. `truncate` with `min-w-0` stopped the email overflowing its own box but not widening the track, so `walkthrough.invitee@seed.example.com` pushed the page 36–78 px sideways at 320 px. It only showed up once the seed data had long addresses.
  → `grid-cols-1` (`minmax(0, 1fr)`) on phones, and `break-all` on emails in running text.
  **Rule:** give every grid an explicit column template at every width, and test phone widths with the longest realistic data, not the shortest.
- **Fixed column widths left an empty strip.** Moving the activity table to `table-fixed` with set widths for When and Event made every filter look the same, but Details took all the rest, so short sentences left a wide blank on the right. The look the user liked (one person's log) came from the content: short, balanced cells that the browser's automatic layout spread evenly.
  → Back to automatic layout.
  **Rule:** uneven table spacing is a content problem first. Balance what each column holds before reaching for widths.

- **An error appeared as the button moved away.** The code box on the sign-in page is focused when it opens. Clicking "Use a different account" left the empty box first, which showed an error above the link and pushed it from under the pointer, so the click did nothing.
  → The box no longer checks itself when it is left, only on "Sign in". A browser test clicks the link.
  **Rule:** a check that runs when a field is left also runs on every click elsewhere. If its message moves the page, the click can miss.
- **Two pieces of code both sent the person on after sign-in.** The guard that keeps signed-in people off `/sign-in` acted before the form did, and sent them to the dashboard instead of the page they came from.
  → The guard now knows about that page too.
  **Rule:** when a guard and a page can both redirect, give the decision one source, and test the whole journey rather than the page.

## Process

- **The policy said a day, the server said a week.** The Privacy Policy, the sign-in page and the examples in the docs gave a session about a day. Production's setting was 7 days from the start. The home page also said every email link expires after 15 minutes, which stopped being true when longer links were added.
  → The words now match the code, and `check-repo.js` compares the stated session length with the settings file production's is copied from (`scripts/checks/session-length.js`).
  **Rule:** a number the site promises needs one source and a check that compares the two. "Change them together" in a comment isn't a check.

- **The same validation block was pasted into 16 handlers**, along with three copies of the "safe user fields" select and five of the token hash. The frontend parses that validation message to place field errors, and the field list decides what a client may see, so one copy drifting would have broken forms or leaked a column.
  → `parseOrThrow`, `safeUserColumns` and `tokens.ts`, each the only copy.
  **Rule:** when the same lines appear a third time, make them a helper, and sooner when other code depends on their exact output or they guard what leaves the server.

- **A design the user liked was overwritten before anyone committed it.** The activity table went through a redesign that replaced the chosen version; when the user asked for it back, git had nothing, and it had to be rebuilt by hand from the conversation.
  → Rebuilt, and the branch is committed before further experiments.
  **Rule:** commit (or at least stash) a version the user has approved before trying alternatives on top of it.

- **The commit phase of long sessions was the most expensive work.** Almost all tokens (97.8%) were the session being re-read on every call, and committing at the end of a long session re-read about 341k tokens each time.
  → The commit phase became the `/ship` skill, which runs in a fresh, cheaper context and is given a short summary instead of the whole conversation.
  **Rule:** when the cost is re-reading a long session, fork the commit phase into a fresh context.

- Commit messages for behaviour or security changes need a body explaining *why*, plus a `BREAKING CHANGE:` footer when the API changes. One-line messages are only for trivial commits.
- After a change, test the real flow end to end against the database and the external services, not just a successful build.

- **A memory holding an instruction never ended.** A note said to pop a stash after a merge, and went on saying it after the stash was gone.
  → The note was removed.
  **Rule:** a memory that holds an instruction needs an end condition, and gets deleted when it is met.

- **The author's review missed what the author assumed.** The sign-out work passed its tests, 14 checks and a read-through, and was merged. An independent review the same day found that one tab could sign another out.
  → Every spec is reviewed in rounds until one is clean, before the merge, and the report says who reviewed. One independent review of all the OIDC code is now a launch gate.
  **Rule:** tests prove what you thought of. Before merging security code, have someone who didn't write it ask "who else calls this, and what if two do it at once?"
- **Re-running a cancelled deploy put the API back a version.** GitHub keeps one waiting deploy per group, so two merges close together cancelled the first one's. Re-running it later deployed the older image over the newer one, and every step was green.
  → The version was found by checking behaviour only the new one has, and the newer deploy was run again.
  **Rule:** a green deploy says "this image runs", not "the newest image runs". Never re-run an old deploy when a newer one exists, and check the live version after deploying.
- **Lessons from new code weren't tried on old code.** Sign in with CKAuth was reviewed against a growing list of questions, while the ordinary sign-in, already live, never was. Asking it the same questions found gaps the same day.
  → The questions are in the [specs index](docs/specs/README.md#what-building-taught-us), and ordinary sign-in is now reviewed against them too.
  **Rule:** when a review teaches a new question, ask it of the code that is already live first.
- **Checks that could pass without checking.** The proof of Sign in with CKAuth planted a fake secret to show its scanner worked, but the script went on whether or not it was found. A crashed part of the mutation run, and a scan of a page that never answered, would also have looked fine. An independent review found them.
  → Each now fails when it has seen nothing, and was seen to fail.
  **Rule:** for every check, take away the thing it looks at. If it stays green, it isn't a check. In a shell script, `! command` never stops the script, and a pipe hides the first command's failure without `pipefail`.
- **A test that a check was never given.** Mutation testing changes the code in small ways and counts the changes no test notices. It runs a list of test files kept by hand, and the new RS256 tests weren't on it. So it reported a change as unnoticed although a test for it existed.
  → The file is on the list, and a repo check fails when an OAuth or OIDC test is neither listed nor left out by name.
  **Rule:** when a check reports a gap, first look at what the check was given. A list kept by hand needs a check that it's complete.
- **An exception was wider than its reason.** A scanner's false alarm was silenced for a whole file, so a real one in the same file would have been silenced too.
  → Exceptions now name the exact number, or the exact condition.
  **Rule:** an exception covers the case that was read, and nothing that comes later.
- **The screen promised one thing and the server did another.** The consent screen showed one person's name, and "Allow" shared whoever was signed in by then.
  → The answer says whose details were shown, and the server compares.
  **Rule:** when someone agrees to something, send back what they saw.
