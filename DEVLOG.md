# Dev Log: CKAuth

The project's history, oldest first. Each entry opens with a one-line summary (**In short**), then the details. Terms are explained the first time they appear; the rest are in the [glossary](docs/GLOSSARY.md). Mistakes and the rules learned from them live in [LEARNINGS.md](LEARNINGS.md).

**Stack:** TypeScript · Express 5 · PostgreSQL 17 (in Docker) · Drizzle ORM · Zod · JWT · bcrypt · Resend · Multer + ImageKit

New entries go at the bottom, under a dated heading.

---

## 26–27 Sep 2026 · Foundations
**In short:** the project skeleton, the first database table, and working sign-up and sign-in.

- Set up the repo with pnpm (the package manager), a strict `tsconfig` (TypeScript's settings file, set to catch as many mistakes as possible), an Express app and an HTTP server on port 8080.
- Ran PostgreSQL in Docker and created the first `users` table with Drizzle (the ORM, a library that maps database tables to code): a UUID id (a random, unguessable identifier), names, `age`, a unique `email`, `email_verified`, and `password` + `salt`.
- Built **sign-up** and **sign-in**, with Zod checking the input. Two early mistakes, both fixed later (see LEARNINGS): passwords were hashed with a hand-rolled HMAC-SHA256 plus salt, which is far too fast to be safe, and one version printed the raw password to the console.

## 28 Sep 2026 · Sessions
**In short:** users stay signed in through two tokens kept in cookies.

- Added **JWT access and refresh tokens**: a short-lived token that proves who you are, and a longer-lived one that gets a new access token. Both are stored in `httpOnly` cookies, which page scripts can't read.
- Added the `authenticateToken` middleware (a function Express runs before a route's handler) to check the session on protected routes, and a `refresh_token` column.
- Created `ApiError` and `ApiResponse`, so every error and success response has the same shape.

## 30 Sep 2026 · First hardening pass
**In short:** proper password hashing, one place for errors, and safe duplicate sign-ups.

- **Switched to bcrypt**, a deliberately slow password hash, and dropped the `salt` column (bcrypt stores its own salt).
- Added one central error handler for the whole app.
- Sign-up now inserts with `onConflictDoNothing` on the email's unique constraint (a database rule that no two rows share a value). If two sign-ups for the same email arrive at the same moment, a race condition, the database lets exactly one through.
- Cookie lifetimes now match the token's own expiry time.

## 2–4 Oct 2026 · Email verification
**In short:** new accounts must confirm their email through a link.

- Connected Resend for sending email, with HTML and plain-text versions of each message.
- Verification tokens are 32 random bytes, **stored only as a SHA-256 hash**, and expire after 15 minutes. A database leak would not reveal working links.

## 7–8 Oct 2026 · Full account lifecycle
**In short:** logout, refresh, password reset and password change, all built safely.

- Added logout, refresh, `/me` (the signed-in user's profile), forgot/reset password and change password, plus welcome and reset emails.
- **Refresh tokens are now stored hashed.** A password reset signs out every session; a password change signs out the user's other devices.
- Forgot-password gives the same response whether or not the account exists, so nobody can use it to test which emails are registered.
- Email links now point to `FRONTEND_URL`. A `jwtid` claim (a *claim* is a fact stored inside a JWT; this one is a unique ID) makes every token different, even when two are issued in the same second.
- Sign-in only resends the verification email if the previous link has expired.

## 9 Oct 2026 · Avatars
**In short:** users can upload a profile picture, safely.

- `POST /auth/upload-avatar` checks the session *before* reading the file, then Multer (Express's file-upload middleware) holds the file in memory.
  - Max 2 MB, one file only, JPEG/PNG/WebP.
  - The **real file type is read from the file's first bytes** ("magic bytes"), so a renamed file can't pass as an image.
- The picture is uploaded to ImageKit (an image CDN) first, then the user's database row is locked (`SELECT … FOR UPDATE`, so other requests wait their turn) and updated.
  - If saving to the database fails, the new file is deleted.
  - The old picture is deleted after the switch.
  - No orphaned files (uploads nothing points to any more) are left behind, even with two uploads at once.
- Filenames are random UUIDs, tagged `user:<id>` in ImageKit, so public image URLs don't reveal user IDs.
- Added `.env.sample`, a template of the required environment variables with placeholder values, and stopped git from ignoring it.

## 9 Oct 2026 · Security pass (BREAKING CHANGE)
**In short:** the API no longer reveals who has an account, and nobody can take over an email address they don't own.

- **Sign-up no longer reveals which emails are registered:** it always returns `201 "check your email"`. If the account already exists and is verified, the owner gets an "account already exists" email instead, at most once every 15 minutes.
- **Closed the pre-account takeover gap** (taking over an account by registering it before its real owner). Before, an attacker could register someone else's email with their own password and keep access once the real owner verified it. Now:
  - Sign-in requires a verified email.
  - Verifying requires the sign-up password, and a wrong password cancels the link.
  - Verifying signs out any earlier sessions.
  - `/me` and `/refresh` reject unverified users.
- This changed how clients must behave, so it shipped as a breaking change (an update that can break existing clients until they adapt).

## 9 Oct 2026 · Documentation
**In short:** written docs for people setting up, building against and maintaining the API.

- Added `README.md` (setup, settings, how auth works, known limitations), `docs/API.md` (every endpoint with its requests, responses, errors and typical flows, for frontend developers) and `CLAUDE.md` (conventions and security rules for AI assistants).
- Writing the docs turned up two gaps: **no CORS configuration** (the API can't be called from another website) and **malformed JSON returns 500** instead of 400.

## 21 Oct 2026 · Frontend, hosting and CI/CD
**In short:** a web app for every flow, a production server, and automatic deploys from GitHub.

- **The CKAuth web app** in `frontend/`: a SPA (single-page application, where JavaScript draws each page in the browser) built with React 19 + Vite + Tailwind 4 + React Router, with pages for every flow (sign-up, verify with password, sign-in, forgot/reset, and a dashboard with avatar upload and change password).
  - One `api()` function makes every call: it sends everything to `/api/...` with cookies, and when a protected call gets a 401 it refreshes the session once and retries. If several concurrent calls fail at the same moment, they share one *single-flight* refresh instead of each starting their own.
  - Tokens from email links are read once, then removed from the address bar and browser history.
- **One address in production: `ckauth.chiragdev.com`.** `/api/*` goes to Express and everything else to the SPA. Because both share one origin (scheme + domain + port), the cookies stay first-party (belonging to the site you're on) and CORS isn't needed. Security headers: CSP (which scripts may run), HSTS (always use HTTPS) and `Referrer-Policy: no-referrer`, so tokens in email links never leak to other sites.
- **A shared server.** The Hostinger KVM 2 VPS will host other sites too, so one shared **edge Caddy** (`deploy/edge/`; Caddy is a web server that also works as a reverse proxy, forwarding requests to the right app) owns ports 80/443 and loads one settings file per project. CKAuth's database sits on a private Docker network; only `api` and `web` join the shared `edge` network, under project-prefixed network aliases (`ckauth-api`, `ckauth-web`) so projects can't clash.
- **Docker Compose stack** (`deploy/compose.yml`): Postgres with no public port, the API, and the web container. Database migrations (versioned SQL files that change the schema) run with Drizzle's runtime migrator (`src/db/migrate.ts`), so the `drizzle-kit` dev tool stays out of the production image.
- **Independent deploys** through CI/CD (continuous integration and deployment: automatic checks and releases on every change). Two GitHub Actions workflows, `api.yml` and `web.yml`, each run only when their own folder changes. On a pull request they check the build; on `main` they build a Docker image, push it to GHCR (GitHub's container registry) tagged with the commit SHA (the commit's unique ID), and call the shared `deploy.yml`. That runs `deploy/deploy.sh <service> <sha>` on the VPS over SSH, checking the server's identity against a pinned host key (a known fingerprint, so CI can't be tricked into deploying to an impostor).
  - Steps: apply migrations (API only) → restart only that service → wait for its health check → record which version is live → validate and reload the edge proxy → smoke test (a quick request to confirm the site answers).
  - Running a workflow by hand with an older SHA rolls back that service alone.
- `deploy/setup-vps.sh` prepares a fresh Ubuntu VPS: Docker, a firewall (ufw), fail2ban (bans IPs after repeated failed logins) and unattended upgrades (automatic security updates). It creates two users, `chirag` (admin, `sudo` with a password) and `deploy` (CI only, no `sudo`), and allows SSH by key only, with root login off. `docs/VPS-ACCESS.md` walks through the SSH keys, the `ssh vps` shortcut, a read-only GitHub key on the VPS, and the CI key.
- **Containers run without root powers:** the API as the `node` user and the web container as `nobody` on port 8080. All of them drop every Linux capability (`cap_drop: ALL`; capabilities are the individual pieces of root's power), set `no-new-privileges` (they can't gain powers later), and use read-only filesystems. The edge keeps only `NET_BIND_SERVICE`, the capability it needs to bind ports 80/443.
- The domain moved to **`ckauth.chiragdev.com`**.
- **Renamed the product to CKAuth** (emails, package names, docs). **`EMAIL_FROM` is now required:** there's no fallback to a hard-coded `dsaden.com` address any more, so changing the sending domain is purely a settings change (documented step by step).
- `deploy/backup.sh` dumps the database nightly (`pg_dump`) with 14-day retention. `/opt/ckauth` and `/opt/edge` are shared by `chirag` and `deploy` through the `deploy` group. They're setgid folders (new files automatically belong to the folder's group), so both users can work there.
- `docs/DEPLOYMENT.md` was rewritten as a first-timer's guide: 10 setup steps, each saying what to do, why, and how to check it, followed by day-to-day operations and troubleshooting tables.
- Tested end to end through the real frontend code and the Vite `/api` proxy: 24 checks, including 3 simultaneous 401s sharing one refresh. The migrator built the full schema on an empty database.
- Local fix: `main`'s development database had picked up two migrations from the `microservice-architecture` branch (a `sessions` table, `refresh_token` dropped). They were rolled back by hand.

## 21 Oct 2026 · Load testing, rate limiting and hashing off the main thread
**In short:** simulated heavy traffic and attacks, found three serious problems, and fixed them.

- **Load-tested** (simulating many users at once) on 2 pinned CPU cores, matching the KVM 2, with a stubbed Resend (a fake that accepts emails without sending them). The test used returning users' sessions and real client IPs passed in the `X-Forwarded-For` header, the way a proxy reports the original visitor. Response times below are percentiles: p50 is the typical request, and p95 means 95% of requests were at least that fast. Before the fixes:
  - 500 people online was fine.
  - **2,000 people online collapsed:** p95 of 12 seconds.
  - **32 password-guessing bots took the app down** for real users: p50 of 28 seconds.
  - The API only ever used one of the two cores.
- **Rate limiting** (capping requests per time window), ported from the `microservice-architecture` design: `express-rate-limit` with a Redis store (Redis is a fast in-memory database, so every API process shares the same counts).
  - Limits per IP, per email (failed attempts only) and per user, on every endpoint that checks a password, sends an email or uses a single-use token.
  - The same 429 response for known and unknown emails, so limits don't reveal accounts.
  - It *fails open*: if Redis is down, requests are allowed through rather than blocked, and the error is logged.
  - Redis was added to both compose files, with no saving to disk and a 48 MB memory cap.
- **Native `bcrypt`** instead of `bcryptjs`. Node runs JavaScript on a single main thread (the event loop), so `bcryptjs` froze every request while hashing. The native version hashes on libuv's thread pool (Node's background worker threads), uses both cores, and doesn't block the event loop. The hash format is unchanged, so existing passwords still work.
- **Keep-alive fix.** Keep-alive means reusing one connection for many requests. Node now keeps idle connections for 125 s (`keepAliveTimeout`, with `headersTimeout` at 126 s), and Caddy's upstream pool (its connections to the app) closes them after 60 s, so Caddy never reuses a socket Node has already closed. Before, that race would have caused random 502s (bad gateway) on POSTs.
- **CPU and memory caps** on every container: CKAuth as a whole is capped at about 1.4 GB of RAM, and the API at 1.5 vCPU.
- **After the fixes:**
  - 2,000 people online: p95 of about 100 ms.
  - Sign-ins about 42 per second (was 17); sign-ups about 39 (was 16).
  - One attacker: blocked, while real users keep a p95 of 46 ms.
  - A botnet using real emails: real users slow to about 0.8 s (was 28 s).
  - Memory: the API idles at about 270 MB, about 200 MB of it from loading `drizzle-orm@1.0.0-rc.4`'s Postgres driver.
- **Closed a sign-in timing leak** (a secret revealed by how long a response takes), found by the load test. Unknown emails were answered in about 16 ms and real accounts in about 60 ms, because bcrypt was skipped for unknown emails, so response time revealed who was registered. Sign-in now always runs bcrypt, against a dummy hash for unknown emails: 54.4 ms vs 54.5 ms, with identical responses.
- The API now sets Express's `trust proxy`, so `req.ip` is the visitor's real IP from `X-Forwarded-For` rather than Caddy's, which rate limiting needs. It also drops the `X-Powered-By` header, which advertised Express to attackers.

## 21 Oct 2026 · VPS SSH hardening fix
**In short:** password logins over SSH were still allowed by mistake; now only keys work.

- **SSH password logins were still on.** `setup-vps.sh` wrote its settings to `99-hardening.conf`, but Hostinger's `50-cloud-init.conf` loads first, and `sshd` keeps the *first* value it reads, so Hostinger's "passwords allowed" won. Fixed on the VPS by renaming the file to `00-hardening.conf`; the server now offers `publickey` authentication only.
- `setup-vps.sh` now writes `00-hardening.conf`, removes any old `99-` file, and fails unless the settings actually in force (`sshd -T`) show password and root logins off.
- Installed the GitHub Actions key for the `deploy` user. `docs/VPS-ACCESS.md` Part 3 now uses `ssh -t` with the key in the command, because the old piped version couldn't ask for the `sudo` password.

## 21 Oct 2026 · Edge proxy up
**In short:** the shared proxy is running with a real HTTPS certificate.

- Started the shared edge Caddy on the VPS. It got the Let's Encrypt certificate (free HTTPS certificates, requested over the ACME protocol) for `ckauth.chiragdev.com` (and returned 502 until the app was deployed, as expected).
- **`ACME_EMAIL` was ignored.** Docker Compose's `.env` file only fills `${...}` placeholders inside `compose.yml`; it isn't passed into the container, so Caddy used its default address. `deploy/edge/compose.yml` now passes it through, and the docs no longer suggest `you@example.com`, which Let's Encrypt rejects.
- Chose one shared sending domain, `mail.chiragdev.com`, for every project on the VPS (Resend's free plan verifies one domain). Receiving mail stays off.
- Fixed the failing `Web / check` CI job: `frontend/` now declares `@types/node` (Node's type definitions for TypeScript) itself instead of borrowing the API package's copy.

## 21 Oct 2026 · First production deploy
**In short:** the app is live; one container needed a fix to start under the security restrictions.

- Merged to `main`: the API, database and Redis deployed and are healthy on the VPS.
- **The web container failed its health check.** The official Caddy binary carries a file capability (a Linux capability attached to the program file) that `cap_drop: [ALL]` forbids, so it couldn't start (`operation not permitted`). The web image now removes that capability at build time, and its tmpfs folders (in-memory scratch space in an otherwise read-only container) belong to the non-root user. Both fixes were checked on the VPS under production restrictions before committing.

## 21 Oct 2026 · Web redesign and sign-in on verify
**In short:** verifying your email now signs you in, and the web app has a new look.

- **Verifying an email now signs the user in.** The link plus the sign-up password is the same proof sign-in asks for, so `/auth/verify-email/:token` sets the session cookies. The new refresh token is saved in the same conditional `UPDATE` that marks the email verified (`UPDATE … WHERE … RETURNING`, which changes the row only if it's still unverified and reports whether it did). If two verification requests race, only the winner gets a session.
- Rebuilt the web app on shadcn/ui (copy-in components built on Radix's accessible primitives, styled with Tailwind v4 design tokens, the named colours and sizes the whole UI shares), with an original "walls" theme, a self-drawn crest and a new landing page.
- Light, dark and system themes. `public/theme-init.js` applies the theme before React loads, so the page never flashes the wrong colours. It's a separate file because the CSP blocks inline scripts; fonts are self-hosted for the same reason.
- Forms now check input as you type (mirroring the API's Zod rules), show friendly messages instead of raw validation text, have a show-password button, and check new passwords against a requirement list and a strength meter. New passwords need 8+ characters with a letter and a number in the web app; the API still accepts 6.
- Compared three looks side by side with a temporary, development-only design lab, then chose **Dusk**: a Cinzel display font, ember and steel colours, and pill-shaped buttons. The two losing looks and their fonts were removed; the lab stays for future redesigns (its panel stays hidden until there are two or more looks).
- **The hero (the top of the landing page) is plain shadcn, with no illustrations.** A sky-and-walls drawing with a giant was tried and dropped as too heavy. The hero now pairs the headline with a card that walks a `GET /auth/me` request through the checks `authenticateToken` really runs: authentication (cookie, token, account; failures are 401) and authorization (verified email; failure is 403). The side panel on the auth pages, the closing call to action and the 404 page share a faint background grid. The theme control is a one-click toggle.
- Subtle nods in the copy: walls Maria/Rose/Sina, "104th Cadet Corps", "Year 850", "titan at the gate" in the 429 log line, and 心臓を捧げよ in the footer. No copyrighted art or logos are used.
- **The shadcn CLI imported `cn` from npm** instead of our own `@/lib/utils`, and installed an unrelated package called `cn`. Removed it and fixed the imports.

## 21 Oct 2026 · SEO
**In short:** search engines and link previews can now see the home page, the server answers like a proper website, and a strict audit shows what's left.

- **The home page is prerendered at build time.** Before, every address returned the same empty `<div id="root">` and JavaScript drew the page in the browser. Crawlers that don't run JavaScript (Bing in part, link previews in Slack/LinkedIn/X/WhatsApp, most AI crawlers) saw nothing, and Google only saw the content in its slower second pass. Now `pnpm build` renders `/` in Node (`src/entry-server.tsx` → `scripts/prerender.js`) and the browser *hydrates* it, meaning React takes over the finished HTML.
  - Every other page gets `dist/app.html`, an empty shell; otherwise `/sign-in` would receive the home page's HTML. `main.tsx` hydrates only when the HTML is marked as prerendered for the current address.
  - The theme toggle's label no longer depends on the theme. The prerender can't know a visitor's theme, and React 19 doesn't fix attributes that differ when it hydrates.
  - Checked by hydrating the built page in jsdom (a browser simulated in Node) with React's development build: no mismatches in light mode, dark mode or signed in. Changing one word of the HTML was reported, which proves the check works.
- **The web server now answers like a website, not only an app.** Before, every address fell back to `index.html` with status 200, including `/robots.txt` and misspelled URLs. Search engines call those "soft 404s". Now:
  - `/sign-in` and the other app pages get the shell plus an `X-Robots-Tag: noindex` header (keep out of search results).
  - Real files are served as files.
  - Anything else is a real **404** that still shows the 404 page.
  - Tested against the Caddyfile with Caddy 2.10.
- New files and tags:
  - `robots.txt` blocks only `/api/`, so crawlers can still see the app pages' `noindex`.
  - `sitemap.xml` lists only the home page.
  - A canonical URL and Open Graph/Twitter tags with a 1200×630 preview card (`public/og.png`, drawn from the crest; source `og-image.svg`).
  - `WebSite`/`WebApplication` structured data (JSON-LD). It reuses the meta description, so the two can't drift apart.
- **Strict audit** in `docs/SEO-AUDIT.md`: 64 pass/fail tests. The live site scores 14/100, this build 33, and about 80 after the phase-1 quick fixes. The code isn't the problem. The domain is (registered today, a parked page at the root, no links), there is only one page search engines can show, and nothing is measured.
- Smaller changes:
  - Each page sets its own browser-tab title (`useDocumentTitle`).
  - App pages load on demand. The main bundle went from 155.5 to 149.6 kB gzipped; React, the router and the header's Radix menu are most of what remains.
  - The two fonts on the first screen are preloaded, so they start downloading with the HTML.

## 23 Oct 2026 · Search copy, speed and contrast
**In short:** the home page now says what CKAuth is in search results, appears sooner, and every piece of its text is readable.

- **Search title and description** now lead with the topic: "Secure Email & Password Authentication Demo · CKAuth", plus a 151-character description that ends with "Try it live." They're kept in step with the features (the "Search copy" rule in CLAUDE.md).
- **Repo renamed** from `Authentication` to `ckauth` on GitHub, matching the product and domain; the local and VPS remotes point to the new URL. The README links the live demo.
- **PageSpeed fixes** (mobile, Lighthouse 12, same machine, before → after):
  - *Render-blocking requests* (files the browser must fetch before drawing anything) went from 2 to 0. The theme script is inlined and allowed by its SHA-256 hash in the CSP (the build fails if the hash in `deploy/ckauth.caddy` is stale), and the home page's CSS is inlined.
  - *LCP render delay* (time from having the HTML to showing the main heading) went from ~800 ms to ~100 ms: the hero slides in but no longer fades in from opacity 0.
  - *JavaScript on the landing page* went from 150 to 121 KiB gzip, and *unused JavaScript* from 79 to 56 KiB: the account menu (Radix dropdown + Floating UI) is lazy-loaded, since only signed-in users see it.
  - *Contrast failures* went from 10 to 0, so accessibility went from 96 to 100. The light theme's `--primary` and `--success` are slightly darker, and muted text no longer has opacity modifiers.

## 24 Oct 2026 · A landing page for small business owners, in English and Hindi
**In short:** the home page now speaks to small business owners in India instead of developers, in plain words and in Hindi as well as English.

- **New message.** CKAuth is introduced as "your website's security guard", with features named by what they do for the owner ("Stops anyone guessing passwords") and compared to things they already trust: a bank locker, an ATM PIN, an OTP. The messaging borrows from Devin's and Chai Prep's landing pages (the product as a team member; one clear path; promise the outcome). The full copy and its rules are in `frontend/content/landing-page.md`; the page reads it from `src/pages/home-copy.ts`.
- **New sections:** a demo sign-in screen in the hero (what a shop's customer sees, and what CKAuth checks), a section for web developers linking to the GitHub repo, placeholder pricing (Free, ₹99/month, ₹999/year, shown as "coming soon" under a "free for now" banner) and an FAQ built on `<details>`, so it works without JavaScript. Each answer starts with a short bold reply ("No, never.", "Free for now.") in a faint bubble under the question.
- **Hindi.** An English/हिंदी switch in the header (`lib/language.tsx`) changes the page, menu and footer. The page always renders in English first, so the prerendered HTML hydrates cleanly, then applies a saved choice.
- **Hindi readability.** Devanagari, the script Hindi is written in, at English settings looked small and cramped. The Noto Sans Devanagari font is now bundled, scaled up 12% with `size-adjust` and loaded only when Hindi appears (`unicode-range`). Hindi text also gets taller lines, no letter-spacing, slightly bigger small text and darker grey text.
- **Design.** Chosen from three looks in the design lab (Dusk, Guard and Chai): **Guard**, slate and ember, with Inter for headings. Cinzel, the old all-caps heading font, is gone. The app pages lost their soldier wording ("Enlist", "Take the oath", "Garrison HQ") for plain words, since shop owners land on them straight from the new page.
- **Search copy:** "Secure Website Login for Small Businesses in India · CKAuth" plus a matching description and share image (`og.png`).

## 27 Oct 2026 · A landing page for every website, a Privacy Policy and Terms
**In short:** the home page now speaks to anyone with users to protect, reads more professionally, is built to turn visits into sign-ups, and the site has a Privacy Policy and Terms of Service.

- **Broader audience, same message.** CKAuth is still "your website's security guard", with the same action-first headings and familiar comparisons (ATM PIN, bank locker, OTP). "Customers" and "shop" became "users" and "your website"; where a concrete picture helps, the copy lists a range (a shop, a clinic, a startup, a community) instead of one kind of business. The demo sign-in screen shows `yourwebsite.com` instead of a made-up store.
- **More professional tone.** No emoji, no "cup of chai" pricing line, an "early access" banner instead of a "launch offer", and a new FAQ question, "Who is CKAuth for?".
- **Built to convert** (turn a visit into a sign-up; terms in the [glossary](docs/GLOSSARY.md#growth-and-legal)):
  - One primary call to action everywhere: "Create your free account" (the header says "Get started free").
  - The hero's second button now scrolls to "How it works" instead of to the developer section, so the only way off the first screen is signing up.
  - A reassurance line under the hero and closing buttons answers "what's the catch?": Free during early access · No card required · Ready in under a minute.
  - A "What do you do with my data?" FAQ answer links to the Privacy Policy.
- **Privacy Policy (`/privacy`) and Terms of Service (`/terms`)** in `src/pages/legal.tsx`, lazy-loaded so the landing page's JavaScript doesn't grow, linked from the footer, and added to the `@app` route list in `frontend/Caddyfile` (so they're `noindex`, like the other app screens). The policy describes what the code really does: the stored fields in `schema.ts`, the two `httpOnly` cookies, local storage for theme and language, rate-limit counters (at most an hour), 14-day backups, and the three processors (Hostinger, Resend, ImageKit). It covers the rights India's DPDP Act gives. Neither page has been reviewed by a lawyer yet.
- **Reviewed both pages against the usual checklists** (GDPR, India's DPDP Act and Rules 2025, California's CCPA, standard SaaS terms, and India's IT Rules 2021, which apply because users upload photos) and filled the gaps:
  - **Privacy:** the legal basis for each use, where data comes from, international transfers, a business-transfer clause, "no profiling" (the only automatic decision is a temporary rate-limit block), EU/UK portability, objection and restriction rights, identity checks on requests, links to other sites, a Grievance Officer, and an "In short" summary at the top.
  - **Privacy, accuracy fixes found in the code:** the API accepts an optional `age`, unconfirmed sign-ups are never cleaned up, error logs can include an email address, and ImageKit sees a viewer's IP address when it serves a photo.
  - **Terms:** using CKAuth on behalf of an organisation, an early-access warning, intellectual property and feedback, other services, survival after an account ends, a limited indemnity, a Grievance Officer with the IT Rules' 24-hour and 15-day timelines, 15 days' notice of changes, and a "General" section (notices, whole agreement, severability, no waiver, transfer, force majeure).
- **Consent at sign-up:** a line under the button, "By creating an account, you agree to our Terms of Service and Privacy Policy", with both links opening in a new tab so the form isn't lost. A line rather than a required checkbox, since every extra click costs sign-ups; terms only bind if sign-up says so.
- **Search copy:** "Secure Sign-In and User Accounts for Your Website · CKAuth", with a description ending in "Free, no card. Get started now." The headline didn't change, so `og.png` stays.
- `frontend/content/landing-page.md` was rewritten to match, with a new "Written to convert" section listing the rules above.

## 27 Oct 2026 · Frontend review: UX, accessibility and honest copy
**In short:** a review of the web app against common UX and accessibility standards found a password meter that never worked, a landing page that promised more than the dashboard offers, and several gaps an SPA has to close on purpose; all the frontend findings are fixed. Lessons are in [LEARNINGS](LEARNINGS.md#frontend-ux--accessibility), new terms in the [glossary](docs/GLOSSARY.md#frontend).

- **Password strength meter.** `scorePassword()` had been a placeholder returning "Holding" for every password since the shadcn rebuild. It now scores length first (8 / 12 / 16 / 20 characters), adds a point for three or more character types, takes one off for mostly repeated characters, and gives 0 ("Breached") to one repeated character, a straight run (`abcd`, `4321`) or a password whose letters are a common leaked word (`Password123!`). There's no extra library: zxcvbn would add ~400 KiB.
- **Honest positioning.** The FAQ "Do I need to know how to code?" now says a developer sets CKAuth up today (from the README) and that a no-code way is coming; the business section says CKAuth helps "on your sign-in". The dashboard has a new **Connect your website · Coming soon** card with the setup guide and a "Tell us what you need" email. `content/landing-page.md` has the new copy and a new rule.
- **Deploys no longer break open tabs:** `pages/route-error.tsx` is the router's `errorElement` (inside the layout, so the header stays), and `main.tsx` reloads once on `vite:preloadError`.
- **Header on phones:** "Sign in" is visible again (it was hidden below 640 px), the phone header shows only the one of Sign in / Sign up you aren't on, the language button is icon-only, the controls are 40 px tall, and on 320 px screens the logo shows just the crest, so nothing scrolls sideways. The signed-out buttons render straight away instead of a blank that filled in after two API calls, and sign-in and sign-up no longer wait behind a spinner.
- **Accessibility:**
  - A skip link [A03].
  - `<ScrollRestoration />`, so new pages start at the top.
  - Focus moves to `<main>` after each navigation, and to the new heading when an auth page swaps views ("Check your inbox"; forgot-password got that title too).
  - Hints and password requirements are tied to their input with `aria-describedby`; only the strength word is a live region, so it's no longer read out on every keystroke.
  - The theme button reports its state (`aria-pressed`), and picking the system's own theme goes back to following the system.
  - The hero stats list puts each label before its number for screen readers.
  - The Terms and Privacy links say they open a new tab.
- **Motion:** the reduced-motion rule also sets `animation-iteration-count: 1` (the ticker used to flicker under it), and the ticker pauses on hover or with its own button.
- **Smaller fixes:** pricing highlights Free ("Available now") instead of the unavailable yearly plan; feature cards no longer lift on hover (they aren't links); the dashboard's "Service record" card is now "Profile"; the change-password form carries a hidden username field, so password managers save the new password to the right account.

## 29 Oct 2026 · The docs as one page, and an OpenID Connect plan
**In short:** every doc can now be read, searched and practised from one page, rebuilt from the Markdown after each major change; and the plan for OpenID Connect is written up.

- **`pnpm docs:artifact`** (`scripts/docs-artifact/`) bundles README, API, Conventions (CLAUDE.md), Deployment, VPS access, Glossary, SEO audit, DEVLOG and LEARNINGS into one HTML page with a sidebar, per-doc outlines and search across every doc. It has no dependencies: the Markdown is embedded as JSON and rendered in the browser.
  - **Journey** is a timeline of DEVLOG's dated entries and their "In short" lines.
  - **Practice** turns each LEARNINGS entry into a recall card (what went wrong → fix → rule), filterable by topic.
  - Both are generated from the docs, so they can't drift from them.
- **It checks links between docs.** Every relative link and `#anchor` is resolved with GitHub's heading rules, and its first run found two problems: VPS-ACCESS linked to a DEPLOYMENT heading that no longer exists, and a paragraph had split DEPLOYMENT's "Who logs in" table. Both are fixed.
- **OpenID Connect plan** (a separate page): CKAuth as an OpenID Provider for other apps (authorization code + PKCE on `oidc-provider`), plus Google and GitHub sign-in for CKAuth itself, with account-linking rules, schema, endpoints, build order and five open decisions. Nothing is built yet.

## 2 Nov 2026 · Roles and an admin panel
**In short:** every account now has a role, `user` or `admin`. Admins get a `/admin` page to see, add and delete users, and admins themselves are managed only from the server.

- **A `role` column** on `users`, a Postgres enum (`user_role`: `user`, `admin`) with default `user`. The values live once in `userRolesEnum` (`src/app/auth/utils/constants.ts`); the enum, the Zod models and the script all read them from there. The migration only adds a column with a default, so a rollback is safe.
- **`authorizeRoles(...roles)`** (`auth/middleware.ts`) runs after `authenticateToken`. That middleware already loads the user from the database on each request, so the role is always current and a demoted admin loses access immediately, not when their token expires. `/auth/me` now returns `role`.
- **Admin API** (`src/app/admin/`, mounted at `/admin`, every route behind both middlewares): `GET /stats` (four counts in one query), `GET /users` (paginated, newest first, safe fields only), `POST /users` (creates an already-verified account with a chosen role; a clear `409` on a taken email, since admins can see every account anyway) and `DELETE /users/:id` (also removes the avatar from ImageKit, after the delete). Writes share a per-admin rate limit, because creating a user runs bcrypt.
- **Admins can't delete themselves or each other through the API.** The "not an admin" condition is part of the `DELETE … WHERE`, so a user promoted between a check and the delete can't slip through. Making, demoting and deleting admins is done **out-of-band** with `src/scripts/manage-users.ts`, which ships in the API image (`docker exec ckauth-api-1 node dist/scripts/manage-users.js role you@x.com admin`, from any folder on the VPS). A stolen admin cookie can't lock the real admins out. No `owner`/`superadmin` role for now; if a second admin needs limits, the plan is a rank per role ("act only on lower ranks") rather than special cases.
- **`/admin` page** (`pages/admin.tsx` + `lib/admin.ts`): stat tiles, one card per user with pages, an "add a user" card that opens the form (with a role switch), and a two-click delete. Admin cards are marked "Protected". It's lazy-loaded, behind `RequireAdmin`, and linked from the account menu and the dashboard for admins only. Three layouts were compared in the design lab (a wide table, a side rail, cards); cards won and the other two were deleted.
- The Privacy Policy now lists the account role among stored data.

## 2 Nov 2026 · A test suite, and the pre-PR checks back
**In short:** 78 tests now cover every endpoint, and `pnpm check:pr` runs twelve checks before a pull request. Restoring the checks turned up four vulnerable dependencies, now updated.

- **The test suite** (`test/`) uses Node's built-in runner (`node:test`) through `tsx`, so it adds no test framework. Integration tests drive the real app over HTTP against a separate `ckauth_test` database, which the global setup creates and migrates on every run. Unit tests cover the Zod models, the JWT helpers and the error handler.
  - **No real email:** `MAIL_TRANSPORT=memory` makes `mail.ts` keep mails in an in-memory outbox. Tests read the verification and reset links from it, the way a user would click them.
  - **Real rate limits:** each test client sends its own IP, so per-IP limits behave as they would for separate visitors.
  - What it checks includes the security rules: no account enumeration (same response either way), only hashes stored, single-use links, token rotation, two sign-ups or deletes at once leaving one result, and the admin rules. Breaking the admin delete rule on purpose made exactly one test fail.
  - An unmerged `tests` branch from 8 Oct had a Vitest suite. The cases that still match today's behaviour were ported, so that branch can be deleted.
- **`pnpm check:pr`** (`scripts/check-pr.js`) runs everything and lists all failures at once: both builds, knip (dead code) for the API and the web app, `pnpm audit` for both, the test type check and the tests, the built site's SEO, speed and security rules (`frontend/scripts/check-dist.js`), the repo rules (`scripts/check-repo.js`: secrets, security rules from CLAUDE.md, the Caddyfile route list, files that must change together), docs links, and leftover `TODO(human)` placeholders.
  - The site and repo checks, and the knip configs, were written on 23 Oct but never committed. They survived only in a stash, and are now restored.
  - **Fixed what they found:**
    - four vulnerable packages: `zod` 4.6.7, `multer` 2.5.0, and through Express 5.3.0, `body-parser` 2.4.0 and `qs` 6.17.1;
    - an unused export (`errorMessage`), an unused import, and a `main` field pointing at a file that doesn't exist;
    - `noUnusedLocals` is now on.
  - **Two site checks had gone stale** while they sat in the stash: the title rule still asked for "authentication" (the landing page targets "sign-in" since 27 Oct), and `main` had grown to 127.0 KiB of home-page JavaScript against a 125 KiB budget. The budget is now 127, with the reason written next to it.

## 2 Nov 2026 · Admin hardening, and the test gaps closed
**In short:** checking the admin panel and the tests against industry practice (OWASP's access-control and admin guidance) found seven admin gaps and eight testing gaps. Five admin gaps are fixed here, the audit log is left to the upcoming logs feature, and soft delete was decided against.

- **The API can no longer create admins.** It used to accept `role: "admin"`, so a stolen admin session could create new admins that only the server could remove. Invites are always `user`, and any extra field is a `400`.
- **Invites instead of admin-chosen passwords.** The admin enters a name and email. The person gets a 72-hour link through the existing reset flow, and choosing a password there also verifies the email (a reset link proves the inbox the same way). The admin never knows the password, and nobody can sign in to the account before it's set.
- **Sudo mode.** Inviting and deleting need the admin's password confirmed in the last 15 minutes (`POST /admin/reauth`, limited to 5 wrong tries). A `403` with `"code": "REAUTH_REQUIRED"` makes the page ask for the password and retry. `ApiError` and the error handler gained that optional `code`.
- **Deleted users are told**, by email, if their address was verified.
- **Search** by name or email, with `%` and `_` treated as plain characters.
- **Not done, on purpose:**
  - **Soft delete:** the Privacy Policy promises deletion, and sudo mode makes a mistaken delete much harder.
  - **MFA:** a feature of its own, still in [ROADMAP.md](ROADMAP.md)'s Future scope.
  - **The audit log:** built, then removed, because the logs feature covers it.
- **Tests (103, plus 5 `test.todo`s, one per known gap):**
  - **Coverage minimum:** `pnpm test:coverage` fails below 95% lines, 83% branches and 85% functions. Today it's 97.7 / 85.9 / 87.6.
  - **Tests now run in CI:** `api.yml` runs them against a temporary Postgres before any image is built, and `web.yml` runs the frontend tests.
  - **New areas:** uploads (authenticate before parsing, magic bytes, 413), every rate limit, and the frontend's refresh-on-401 logic.
- **A race test that can fail.** The old "two deletes at once" test would have passed even without the role check. The new one holds a promotion's row lock from a second connection while the delete waits. It fails against a check-then-delete version of the code and passes against the real one.
- **Redis down no longer stalls requests.** The new test found that with Redis unreachable, every rate-limited request waited about 5 s, because node-redis queued the command, before failing open. `disableOfflineQueue: true` brings that to under 100 ms.
- **Security headers are checked after every deploy** (`scripts/check-live-headers.js`, on both `/` and `/api/`). Today's live site passes all of them.
- **Broken links between docs now fail `check:pr`** (`DOCS_STRICT=1`), while `pnpm docs:artifact` on its own still only warns.
- **Checked in a real browser** (headless Chromium through Playwright, against the real app with the in-memory outbox). A 21-step walkthrough passed in light, dark and at phone width: search, the invite and its password prompt (wrong password, cancel with Escape), delete, opening the invite link, choosing a password, signing in, and a non-admin being turned away. It found two problems, both fixed:
  - **The search box was cramped on phones**, so its placeholder was cut off. It now gets its own row.
  - **The password prompt wasn't a real modal:** Tab could reach the page behind it, and nothing hid that page from screen readers. It's now a Radix `Dialog`.

## 2 Nov 2026 · A session per device, and self-serve account basics
**In short:** each device now has its own session, so signing in on a phone no longer signs out the laptop, and signing a device out works at once. People can see their devices, edit their name, remove their photo, resend the confirmation email and delete their own account. Avatars open full size.

- **A `sessions` table** (one row per device: the refresh token's SHA-256 hash, user agent, last IP, created / last used / expiry, and that session's sudo-mode time). `src/app/auth/utils/sessions.ts` starts sessions for sign-in, verify-email and change-password, keeps at most 10 per user (an 11th sign-in drops the one used least recently) and prunes expired ones.
  - **The access token carries the session ID (`sid`),** and `authenticateToken` joins the session row on every request. Ending a session (logout, the device list, a password change or reset, a deleted account) now stops its access token at once, which closes two known gaps (a second device ending the first, and access tokens outliving logout).
  - **Sudo mode moved onto the session,** so confirming the password on one device doesn't unlock admin writes on another.
  - **Rollback-safe:** the migration only adds a table. `users.refresh_token` and `users.reauthenticated_at` stay, unused, so the previous API image still runs; they can be dropped in a later release. **Everyone is signed out once on the deploy** (old tokens have no `sid`), and once more on a rollback.
  - Refresh rotates the token with `UPDATE … WHERE refresh_token_hash = <old>`, so two refreshes racing with the same token can't both win. A reset link is now matched on its token in the same `UPDATE`, so it can't be used twice at once either.
- **New endpoints:** `GET /auth/sessions`, `DELETE /auth/sessions/:id` and `DELETE /auth/sessions` (all but this device); `PATCH /auth/me` (name and age, `.strict()` so it can't touch `email` or `role`); `DELETE /auth/avatar`; `DELETE /auth/me` (needs the password again, 5 wrong tries per 15 min; admins get a `403`, they're removed on the server); `POST /auth/resend-verification` (the same answer for every email, 10 per IP and 3 per email per hour).
- **Sign-up gained a per-email limit** (5 per hour). Before, only the per-IP limit stood between one inbox and many IPs sending it sign-up emails.
- **Frontend:** the dashboard has "Where you're signed in" (browser and system from the user agent, IP, last active, sign out one or all others), name editing, "Remove picture" and a "Delete account" card with the password step. Sign-up's "Check your inbox" has a resend button with a 60 s countdown. Tapping an avatar with a photo, on the dashboard or in `/admin`, opens it full size in a Radix `Dialog`; three viewers are in the design lab (Card, Stage, Zoom) for picking.
- The Privacy Policy and Terms now describe the device list data and self-serve deletion. The "account deleted" email has a variant for deleting your own account.
- **Tests:** 136 pass, plus 3 `test.todo`s for the remaining gaps. Removing the session check from `authenticateToken` on purpose made 4 of them fail.
- **Follow-ups the same day:**
  - **Resend has a 60 s cooldown, with no new column.** Every link lives 15 minutes, so its expiry says when it was sent: a link sent under a minute ago is kept and no mail goes out; after that a still-valid link is replaced. Turning the cooldown off made exactly its test fail.
  - **The dashboard's profile shows more:** age, member since (`/auth/me` now returns `createdAt`), account type, and how many devices are signed in, with a "Manage devices" link to the device list. "Edit profile" opens one form for first name, last name and age. Change password is a button that opens its form in place.
  - **The avatar opens as a big square,** like a profile picture in a messaging app. Three viewers were compared in the design lab (a card with the name under it, a black stage with the name above, and a rounded square that grows out of the avatar). **Zoom won** and the other two were deleted. The `homeHtml` budget is 22.5 KiB: the home page inlines every Tailwind class in the app, and the new dashboard added 0.1 KiB of them.
  - **IPv4 addresses are stored plainly** (`203.0.113.7`, not Node's `::ffff:203.0.113.7`).
  - **Checked in a real browser** (headless Chromium, desktop and 375 px, against the API on a spare port): 30 checks pass, from each viewer opening square, inside the screen, and returning focus on Escape, to the age edit and no sideways scrolling on phones. It found two problems, both fixed: the Cancel buttons needed two clicks (see LEARNINGS), and the page showed through the stage viewer on phones.

## 2 Nov 2026 · A UX pass: explain, confirm, and let people fix things themselves
**In short:** a review of the signed-in experience turned into twelve changes. CKAuth now says why someone was signed out, offers a new verification link wherever one can go missing, confirms what people did, lets them change their email and crop their photo, and emails them about sign-ins from a new browser.

- **"You've been signed out on this device."** `api.ts` reports when a refresh fails for a browser that *had* a session, and the sign-in page says why. `/auth/refresh` now answers `"code": "NO_SESSION"` when there's no refresh cookie at all, so the frontend tells "never signed in" from "signed out" without reading the message text, and a visitor who never signed in sees nothing. The dead cookie is cleared, so the notice shows once.
- **A new verification link wherever one can go missing:** sign-up's inbox screen, sign-in when the email isn't confirmed, and the verify page when a link has expired or was cancelled (which asks for the email, since the link only carries its token). One shared component (`resend-email.tsx`) with the API's 60 s cooldown as a countdown.
- **Smaller fixes:**
  - Each device's "Sign out" button names the device for screen readers.
  - "Profile saved" confirms an edit.
  - Times read "2 hours ago", with the exact time on hover.
  - Deleting your account ends on the home page with a one-time "Your account has been deleted".
- **Change email** (`POST /auth/change-email` with the password, then `POST /auth/confirm-email/:token` from a link to the new address, on a new `/confirm-email` page):
  - The old address is told at once, and again when the change is done.
  - A taken address gets the same response, and a notice instead of a link.
  - Confirming cancels any reset link still in the old inbox, since people often move because they lost that inbox.
  - The page confirms on a button press, never on load, because mail scanners open links.
  - Three nullable columns (`pending_email`, `email_change_token`, `email_change_token_expiry`), so a rollback is safe.
- **New sign-in emails:** when the browser signing in has no other live session on the account, the owner gets its name and IP, with a link to the device list. Signing in again on the same laptop sends nothing.
- **Every mail-sending endpoint is tested with a failing mail** (`test/mail-failure.test.ts`; any `@mail-fails.test` address fails in memory mode), proving CLAUDE.md's "a failed email never fails the request". Making one mail awaited on purpose failed exactly its test.
- **Search copy** now mentions new-device alerts (the description is 152 characters).
- **Admin user cards** show when each user was last active and on how many devices (`lastActiveAt`, `deviceCount`), never the browsers or IPs themselves.
- **Design lab candidates** (pick one each, then delete the other): the device list as **A** "this device and the 3 most recent, then Show all" or **B** "grouped by browser"; the new **photo cropper** with **A** a square frame and a dashed circle guide, or **C** a round mask. The cropper makes a 512 px JPEG in the browser, so a 15 MB phone photo uploads as a few KB and never hits the 2 MB limit.
- **Decided the same day:**
  - **The round crop mask won.** The square-with-guide frame is deleted.
  - **The recent-first device list won** (this device and the 3 most recent, then "Show all"). Grouping by browser is deleted, and the design lab is back to one look, so its panel is hidden.
  - **Age is off the profile again.** It was shown and editable earlier today; now neither. `age` stays in the API (`PATCH /auth/me`, sign-up) and the database, so nothing breaks, but the dashboard no longer invites people to give it. The Privacy Policy no longer lists age among what you can edit.
- **Not done, on purpose:** Hindi past the home page. It needs every app string, the form messages, the API's English errors and the emails translated together, plus a stored language per user, and a review by a Hindi speaker. Half-translated pages would be worse than English. Age stays on the profile, as asked.
- **Checked in a real browser** (25 new checks plus the 30 from before, desktop and 375 px). It found four bugs, all fixed:
  - The cropper said every photo "can't be opened" in development.
  - The account-deleted notice never showed, and the delete actually ended on the sign-in page.
  - The policy's email list read "and and".
  - The admin activity query counted nothing.

## 2 Nov 2026 · Emails: one layout, dark mode, and three designs to choose from
**In short:** every email now shares one layout with a dark mode, icons and the CKAuth shield, and a development-only page shows them all side by side in three candidate designs, in light, dark and an approximation of the Gmail app.

- **Why they looked wrong in dark Gmail:** every template declared `color-scheme: light only` and had no dark styles, and four of the eleven emails were 150-line hand-written copies of the same layout. `mail.ts` went from 1,062 lines to 94: what each email says is in `emails.ts`, how it looks in `email-layout.ts`.
- **Dark mode:** the layout declares `light dark`, and a `prefers-color-scheme: dark` block (plus Outlook.com's `[data-ogsc]`/`[data-ogsb]`) recolours page, card, text, links and dividers. Apple Mail, iOS Mail and Outlook follow it. **Gmail doesn't support it in any app:** the web app shows the light version, and the phone apps recolour light backgrounds and dark text themselves. So the light palette is chosen to survive that, and the icons are images (never recoloured) with their own solid circle.
- **More graphic:** an icon per kind of email in one of three tones (ember for the brand, red for a security warning such as a new sign-in, slate for a plain notice), the shield logo, numbered steps in the welcome mail, and ember buttons instead of indigo, matching the site. The icons come from lucide (`frontend/scripts/email-icons.mjs` → `email-icons/*.svg` → `public/email/*.png`), because Gmail strips SVG.
- **Wording changes:** a few links became buttons: welcome → "Go to your dashboard", account exists → "Sign in" plus "Forgot your password? Reset it here", email change requested → "Reset your password", and the new sign-in mail moved its reset link under the button.
- **Three designs, compared at `/dev/emails`:** **A · Banner** (an ember band with the name), **B · Accent** (the calm card with a coloured stripe and the icon beside the title), **C · Spotlight** (a tinted top with a big centred icon and a pill button). Each shows in light, dark, and a Gmail-app approximation (the light version inverted, images kept), at phone or desktop width.
  - **The page is development only.** The API's `/dev` router is mounted only when `NODE_ENV` isn't `production`, and a test proves it's absent in production. The frontend route exists only in dev builds, and `check-dist.js` now fails a build that ships it.
  - The first try did ship it: the route was gated on the imported `LAB_ENABLED`, which the bundler doesn't fold across modules. Writing `import.meta.env.DEV` in place fixed it.
- **Three colour themes on top** (asked for as "change the theme a little"), switchable on the same page: **Ember** (cool grey page, white card), **Midnight** (the site's slate and ember: a slate banner and headings, a blue-grey page) and **Warm** (cream page, warm off-white card, sand borders, soft brown text). Each has its own dark palette; the brand ember stays the same in all three, because the icons are drawn in it.
- **Spotlight won** the same day; Banner and Accent are deleted, and `/dev/emails` now shows Spotlight in the three themes side by side.
- **Tests:** every theme renders every email with dark mode, each has its own light and dark colours, user-supplied values are escaped, the text part keeps the steps and links, and the preview route works in development and is absent in production (166 API tests).

## 2 Nov 2026 · Cleanup: one copy of each rule, and a performance check
**In short:** a pass for repeated code and leftovers, with no change in behaviour (all 170 API and 21 frontend tests pass), plus a performance review of the request paths.

- **One validation helper.** The six lines that turn a Zod failure into a 400 were pasted into 16 handlers. They're now `parseOrThrow(model, input)` (`src/utils/validate.ts`), the only place that writes the `Invalid input fields: …` message the frontend parses.
- **One list of safe user fields.** `authenticateToken`, the profile update and the admin list each spelled out the same nine columns; they now share `safeUserColumns`, so a new secret column can't leak through a copy that was missed.
- **One token module.** The SHA-256 line was written out five times plus `hashRefreshToken`; `tokens.ts` now holds `hashToken` and `createTempToken` (no longer needlessly `async`), and the admin controller no longer imports from the auth controller.
- **Shared Zod fields:** names, existing and new passwords and link tokens are named models instead of retyped rules.
- **Leftovers removed:** a commented-out `console.log`, about 30 comments that restated the next line, a wrong copy-pasted comment, unnamed `15*60*1000`s, an unused `ApiResponse.noContent`, and `express.static('public')`, which served a folder that doesn't exist. The auth controller went from 886 lines to 763.
- **Frontend:** a `UsernameHint` component replaces four copies of the hidden input password managers need, and the device list's `revoke()` takes one target instead of an array it never used.
- **Performance check:** the token columns used by verify-email, reset-password and confirm-email had no index, so every link click read the whole `users` table. Each now has a partial index (`WHERE … IS NOT NULL`, migration `20261102123652_ambiguous_nova`). It holds only users with a link waiting in their inbox, so it stays small however many accounts there are. Postgres uses it for the handlers' `token = $1` lookups unchanged, since equality implies not null. A plain `CREATE INDEX` briefly blocks writes to `users`, which takes milliseconds at today's size.
  - Everything else on the hot paths already used an index: every signed-in request (including `/auth/me`) is one indexed join, refresh and logout find the session by its unique hash, and the admin list's device counts use `sessions_user_id_idx`.
  - Left for later: admin search's `ilike '%…%'` can't use an index (a trigram index, `pg_trgm`, would fix it once there are many users).

## 2 Nov 2026 · Observability: structured logs and an activity log
**In short:** the API now writes structured logs (one JSON line per request, with a request ID) instead of scattered `console.error` calls, and every account change and admin action is recorded in an **audit log**, shown to admins as an activity table in `/admin`. The admin stats gained a 24-hour / 7-day / 30-day / 1-year switch.

- **Structured logs** ([pino](docs/GLOSSARY.md#logs-and-monitoring) + pino-http, `src/utils/logger.ts`, `src/app/middlewares/request-logger.ts`):
  - One `request completed` line per request: `reqId`, `method`, `route`, `status`, `ms`, `ip`, `userId`. The ID is returned as `X-Request-Id`, so a user can quote it.
  - **Route templates, never URLs:** one-time tokens travel in paths (`/auth/verify-email/:token`), and `/admin/users?search=` holds what an admin typed, so the line names a request by its Express route template. An unmatched path is logged with segments of 32+ characters masked.
  - **An allow-list, plus redaction as a backstop:** pino-http's default serializer logs every header, cookies (the JWTs) included, so it's replaced by six named fields; `redact` still strips `password`, `token`, `cookie`, `authorization` and `body` if someone logs a whole object.
  - **Levels as text** (`"level":"warn"`, not pino's default `40`), which is what Loki, Datadog and OpenTelemetry expect. `logLevelFor` picks one per request: `error` for 5xx, `warn` for 429s and refused `/admin` requests, `debug` for the two `401`s every signed-out visit makes (`/auth/me`, `/auth/refresh`), `info` otherwise. Production runs at `info` (`LOG_LEVEL`).
  - **The 37 `console` calls** became `req.log.error({err, mail, userId}, 'mail failed')` and similar: fixed messages with the details as fields, and **no email addresses**, which the privacy review had flagged on 27 Oct. A 5xx's stack trace goes on the request's own line (`res.err`), so a fault is one line, not two.
  - **Cost:** about 0.5–1 ms per request on an empty route at ~6,000 requests a second; under 2% of a real endpoint.
- **The activity log** (`audit_events`, migration `20261102130423_worthless_lyja`, `src/app/auth/utils/audit.ts`):
  - 12 actions: sign-in (and whether from a new browser), a wrong password for a real account, email verified, password changed or reset (or set from an invite), email changed (keeping the old address), self-delete, admin password confirmed or wrong, invite, admin delete, and `manage-users` role changes and deletes.
  - **Written in the same transaction as the action**, so an action can't happen without its record; a test makes the insert fail and checks the password change rolled back. Five single-statement actions (sign-in, self-delete, email change, invite, admin delete) were wrapped in transactions for this.
  - Actor and target are **plain ids without foreign keys**, so a record outlives the account; a deleted account's email is kept in `details`. Wrong passwords for **unknown** emails aren't recorded: nobody to show them to, and storing the guess would keep data about someone who never signed up.
  - **Retention:** `pruneAuditEvents` runs at start-up and daily: sign-ins, wrong passwords and admin confirmations after 90 days, everything else after a year. The Privacy Policy now states both, and that the old "error log includes your email" line is gone.
  - **`GET /admin/activity`** (filters `?action=`, `?userId=` for everything a person did *or* had done to them) joins names at read time and **never returns IP addresses**, like the users list. Tested at 500,000 rows: every page query under 1 ms; deep pages and the pager's `count(*)` 30–50 ms.
- **`/admin`:** an Activity table (When · Event · a sentence in Details) with an event filter, first names (the email on hover), and the filtered person's name dropped from their own rows; clicking a name or a card's **Activity** button filters to them. Several redesigns were tried in the design lab (a timeline, a feed, a four-column table, burst grouping); the plain table won. The **New users** tile switches between rolling windows (24 h, 7 d, 30 d, 1 y), all counted in the stats query's one pass; `newThisWeek` keeps its name so the deployed web keeps working. The Admins tile lost its "Set on the server" note.
- **`pnpm seed:activity`** fills a development database with six fake users and a month of events that tell small stories (a password-guessing burst, an invite, an email change), and refuses to run in production.
- **Tests:** 199 API tests (29 new: `activity`, `request-logger`, stats windows), coverage 98.2% lines / 88.7% branches; each new guarantee was broken once to watch its test fail.
- **Browser walkthrough** (Playwright on spare ports 8081/3001, a temporary admin, removed afterwards): 15 checks on `/admin` at 1280, 390 and 320 px in light and dark, including an invite through the sudo-mode prompt appearing at the top of the log. It found three phone-width overflows the tests can't see: the users grid (from before this branch) grew to the longest email on the page, the new period picker was wider than a 320 px tile, and the invite confirmation's email couldn't wrap. Fixed with `grid-cols-1`, a 4-column picker that fills its tile, and `break-all` on shown emails. It also caught the seed script dating some of today's events in the future.

## 6 Nov 2026 · Dev tooling: `/ship` and `/ui-change` skills, and a shorter CLAUDE.md

- Added two Claude Code skills (a skill is a saved set of instructions the assistant loads on demand) under `.claude/skills/`. `/ship` finishes a branch (tests, docs, `pnpm check:pr`, docs artifact, commits, PR and merge text) in a fresh, cheaper context, with a stop rule: a failed security check or an irreversible change stops everything, other code problems are reported and not fixed, and docs-only work gets two review rounds. `/ui-change` agrees a UI direction with ASCII sketches first, then builds design-lab looks.
- Trimmed `CLAUDE.md` (24.8 KB to 22.4 KB): the shipping-only Workflow bullets now live in `/ship`, and the SEO known-gaps list points to `docs/SEO-AUDIT.md`, keeping only the rules it doesn't cover.
- Why: a token-usage report showed 97.8% of tokens were cache re-reads, and the commit phase of long sessions was the costliest task (about 29 M tokens at roughly 341k tokens of context per call). Forking that phase into a fresh context avoids paying to re-read the whole session.
- No API or web changes.

## 6 Nov 2026 · Browser end-to-end tests and a weekly speed measurement

- **End-to-end (E2E) tests** with Playwright (a tool that drives a real browser): `pnpm e2e` builds both apps, starts the API on its own `ckauth_e2e` database and the built site, then signs up (reading the verification link from the dev-only `GET /dev/outbox`) and signs in. One test checks that a wrong password and an unknown email give the identical API response and identical on-page message (the no-account-enumeration rule), and it was proven to fail when the unknown-email message was changed. 9 of 9 pass on Chromium, Firefox and a Pixel 7 profile. WebKit needs system libraries installed first (`sudo pnpm exec playwright install-deps webkit`), not yet done here.
- Each test sends its own fake `X-Forwarded-For`, because every browser shares one IP and the per-IP rate limits would otherwise trip during a full run. `test/global-setup.ts` now exports `prepareDatabase(url)` so both suites reuse the same create-and-migrate step.
- **Weekly performance measurement** (`.github/workflows/perf.yml`, Mondays): Chromium loads the home page and `/sign-in` seven times cold, on a desktop profile and on a phone on slow 4G, and times 20 API calls. One line per run goes to `perf-data/results.jsonl` on an orphan `perf-data` branch (so it never touches `main` or triggers a deploy), and `scripts/perf/report.js` turns it into a report with trend charts. Read-only against production. GitHub pauses scheduled workflows after 60 days without a commit to the repo; re-enable it in the Actions tab.
- Why: "no browser end-to-end tests yet" was a known gap, and the SEO audit's speed numbers were one-off lab runs; a weekly series shows whether a deploy made the site slower.
- `package.json` and the lockfile changed, so the API workflow runs on merge (nothing in the image changes). Not done: E2E in CI, and tests beyond sign-up and sign-in.

## 6 Nov 2026 · Counting visits and sign-ups from our own links

- **Referral tags:** the links in our posts end with `?ref=x` (X today). When a page opens with one, `captureReferral()` (`frontend/src/lib/referral.ts`) removes it from the address bar, keeps it in session storage and posts it once per tab to the new `POST /metrics/visit`. `main.tsx` loads that code only when the address has `?ref=`, because adding it to the home bundle pushed it 0.1 KiB over its 127 KiB budget. The API adds one to a daily counter per tag (`referral_visits`: day, source, visits) with a single `INSERT … ON CONFLICT DO UPDATE`, so visits at the same moment all count. No IP, cookie or account is stored with a visit.
- **Sign-ups:** sign-up sends the tag as `ref`, and a new account stores it in `users.signup_source`. Only the insert sets it, so a repeat sign-up keeps the first source (first-touch attribution). `GET /admin/stats` now returns `referrals`: visits, sign-ups and verified accounts per tag over the last 30 days.
- **Only known tags count:** `normalizeRefSource` (`src/app/metrics/sources.ts`) trims and lowercases the tag and matches it against a fixed list; anything else, including non-strings, is dropped, with the same response, and never fails a sign-up. A pattern would let anyone create rows by editing a link. A new place to post needs its tag added to `referralSources` first.
- Tests: `test/metrics.test.ts` (tags, the counter under 20 concurrent visits, sign-up sources, the stats), a rate-limit case, and an E2E test that a tagged link is counted once, leaves the address bar and goes with the sign-up; each was proven to fail once. WebKit still needs its system libraries here.
- `POST /metrics/visit` is limited to 30 per hour per IP. The Privacy Policy (now dated 6 Nov) describes the counters and the stored tag, and no longer says there is no measurement at all; it still uses no analytics service, cookie or pixel.
- Why: the build-in-public posts carry `?ref=x`, but nothing read it, so there was no way to tell whether posts brought sign-ups. Partly covers M02 in the SEO audit.
- Migration `20261106074228_small_the_santerians` adds a nullable column and a new table, so it's backwards-compatible.
- **On `/admin`:** a "Where sign-ups come from" card under the stat tiles, one row per tag (busiest first) with visits, sign-ups, verified and the sign-up rate (sign-ups ÷ visits). A table from `sm` up, a short block per tag on phones. Hidden until a tagged link has been used, and fixed at 30 days (picked over a fifth tile and funnel bars, which hold one tag or make a 5% rate a sliver).

## 6 Nov 2026 · A brand image
**In short:** one picture that shows what CKAuth does, used for link previews, the README and GitHub.

- **The image:** "Every sign-in, guarded." beside a sign-in card and the "new device signed in" alert, with three checks (email-confirmed sign-ups, password guessing blocked, new-device alerts). It replaces the crest-and-slogan card, which named CKAuth but didn't show what it does. Picked over a centred "spotlight" card like the emails and a bold poster. Everything in it is drawn from shapes and real product copy, so there's no illustration and no made-up claim.
- **One source, three outputs:** `frontend/og-image.svg` holds both themes as CSS variables copied from `index.css`. `pnpm brand:images` (`scripts/brand-images.mjs`) renders it in Chromium through the Playwright install the E2E tests already use, with Inter embedded: `public/og.png` (1200×630, dark) and `docs/brand/ckauth-{dark,light}.png` (1280×640). The larger size crops the design slightly (`preserveAspectRatio="xMidYMid slice"`) instead of stretching it.
- **Where it's used:** link previews (dark only, because a preview can't follow the reader's theme), the top of the README (a `<picture>` that follows GitHub's theme) and GitHub's social preview (uploaded by hand). `og:image:alt` describes the new image.
- **App icons:** `public/` had only `favicon.svg`, so an iPhone "Add to Home Screen" showed a screenshot. `brand/icon.svg` (the crest on the navy background, full-bleed, inside the maskable safe zone) now renders `apple-touch-icon.png` (180), `icon-192.png` and `icon-512.png`, and `public/manifest.json` lists them for Android. The manifest is `.json`, not `.webmanifest`, so Caddy serves it with a type browsers accept without extra config. Adding the two `<link>` tags put the home page 8 bytes over its 22.5 KiB gzip budget, so their comment went instead of raising the budget.
- **Social profile kit:** `brand/social-header.svg` renders the X header (1500 × 500) and LinkedIn banner (1584 × 396, cropped from the same design), and the icon gives a 400 × 400 avatar, each dark and light, in `docs/brand/social/`.
- **Stale images fail the build:** each PNG stores the SHA-256 of its SVG in a `tEXt` chunk, and `check-dist.js` fails when `og.png` or an app icon doesn't match its current source. File dates can't do this, because a git checkout resets them. Proven to fail once by editing `icon.svg` without re-rendering.
- **Brand guide:** `docs/BRAND.md` covers the name, the crest, colours, type, voice and taglines, imagery, every brand file with where it's used and how to upload it, and the email colours.
- **Email theme picked: midnight,** over ember (cool grey) and warm (cream), after comparing two real emails in all three, light and dark. Its colours are the site's own (the dark card is `--card`, `#111827`), so an email looks like the product. The other two palettes are deleted; `emailThemes` stays a one-entry list, so `/dev/emails` can still compare a new candidate. A new test keeps the emails on the site's slate and card colours, proven to fail once.

## 7 Nov 2026 · The activity log's missing events
**In short:** every change to an account now shows in the activity log.

- **Four new activity-log events:** `profile_updated` (one `true` per field sent, such as `{firstName: true}`, never the new value), `avatar_changed` (`removed` for a removal), `sessions_revoked` (`count`, and whether it was this device) and `email_change_requested`. These account changes wrote nothing, although CLAUDE.md says every one does. Each is written in the transaction that makes the change; the profile edit, device sign-outs and email request were single writes, so they moved into one. Removing a photo that's already gone, or "sign out other devices" with none, records nothing. An email request is recorded the same whether or not the new address is taken, and keeps no address, so the log can't be read as a list of who has an account. Sign-up stays unrecorded, as decided on 6 Nov.
- **Why field names and not values:** the log is kept for a year and admins read it. A name change is a common sign of a takeover, so which field changed is worth keeping; the age or name itself isn't.
- **Tests:** one per event in `test/activity.test.ts` (the profile one checks that only field names are kept), plus a rollback test for the profile edit; the device one proven to fail once by removing its write. Photo uploads can't be tested while ImageKit is off in the tests, so only removal is covered.
- **Policy and docs:** the Privacy Policy's activity-log line lists the new events ("which fields, not what you typed"); `docs/API.md` has them in its actions table; the admin panel's filter has their labels.

## 7 Nov 2026 · Hardening the activity log
**In short:** the activity log can't be rewritten, can't be flooded, and a password change now tells the account owner.

A review of the new events against OWASP's logging guidance, NIST SP 800-92 and 800-63B found nine gaps; these went in now, the rest are in [ROADMAP.md](ROADMAP.md)'s Next up.
- **Append-only, in the database.** Three triggers on `audit_events` refuse every `UPDATE`, and refuse `DELETE`/`TRUNCATE` unless the transaction opted in with `set local ckauth.audit_maintenance = 'on'`, which only `withAuditMaintenance` does (pruning, `seed:activity --clear`, the tests' reset). `set local` ends with the transaction, so the opt-in can't leak onto a pooled connection. A bug or an injected query can no longer rewrite history. Older API images keep working: their pruning is refused and logged. Proven by dropping the triggers in a throwaway database and watching three tests fail.
- **The API has its own database role, `ckauth_api`,** instead of the owner `ckauth` (a superuser in the Postgres image). It can read and write every table, but on `audit_events` only `SELECT` and `INSERT`, and not owning the table it can't drop the triggers. So a leaked API password or code running in the API container can add events but never remove one. Pruning moved into `prune_audit_events()`, a `SECURITY DEFINER` function with no arguments and the retention periods written in, so the API can delete only what was due. `ensure_api_role()` makes the role and its grants; `migrate.ts` runs it on every deploy (roles belong to the Postgres server, so a backup restored onto a new one gets the role back) and sets its password from the new `API_DB_PASSWORD`. Checked with tests that act as the role (what it may and may not do, proven by over-granting it in a throwaway database), a real run of every account flow and `manage-users` as the role on port 8081, and a `check-repo.js` rule that the compose file's API connects as `ckauth_api` (proven once).
- **`PATCH /auth/me` is rate-limited** (30 per hour per user). Each saved edit now writes a row kept for a year, so without a limit one session could fill the table and bury the account's real history.
- **`profile_updated` names only fields whose value changed,** compared against the row locked inside the transaction; saving the same name again records nothing. It used to name every field sent, which didn't match `docs/API.md`.
- **"Your password was changed" email** after a password change or reset (not for an invited user's first password), with a reset link and never the password. Every other security change already mailed the owner. Sent after the commit, fire-and-forget, and covered by `mail-failure.test.ts`.
- **Tests:** limit, no-op save, the notice (and when it isn't sent), the mail failing, and the append-only rules; each new check was broken once and failed. The `/dev/emails` test now compares its count with `emails.ts`, so a new email can't ship without a preview.
- **Docs:** `docs/API.md` (limits, the notice, append-only), `docs/DEPLOYMENT.md` (removing events by hand), the glossary (trigger), the Privacy Policy (the new notice; records can't be edited) and CLAUDE.md.

## 7 Nov 2026 · Lighter home page, Hindi removed

- **Critical CSS:** `frontend/scripts/critical-css.js` inlines only the rules the home page's markup and first-load JavaScript use (`index.html` 22.5 → 19.0 KiB gzip); the full stylesheet is preloaded in the head and linked at the end of `<body>`. `check-dist.js` proves no class lost its style, prints the CSS/markup split and warns before a budget runs out; budgets tightened (first-load JS 127 → 123.25 KiB, home HTML 22.5 → 18.75 KiB).
- **Hindi removed:** the copy, the language switch, `lib/language.tsx`, the Noto Sans Devanagari font and the `:lang(hi)` styles (home JS 127.0 → 123.0 KiB). It cost every visitor though few switched. The Privacy Policy no longer mentions a stored language choice (dated 11 November 2026).
- **Tests:** a quiet reporter (one summary line when everything passes, full detail for failures; `CI=1` gives the full list) and `pnpm test:only <names>` to run chosen files with the same environment and database as `pnpm test`. Critical CSS has its own unit test.
- **Docs:** glossary (lazy rehashing, trickle migration), BRAND, SEO-AUDIT, CLAUDE.md, an "Import an existing user database" idea in [ROADMAP.md](ROADMAP.md)'s Future scope.

## 7 Nov 2026 · A codebase index
**In short:** AI assistants get a map of the code instead of searching it.

- **The index:** `.claude/CONTEXT.md` lists, for each endpoint, its handler, rate limits, model, audit event, emails, frontend caller, test and `docs/API.md` section, plus "change recipes" naming every file one kind of change touches, and what's in progress or stale. The first draft was a plain file list; tried on five real tasks, it found the right files for none of them, because the slow part is finding everything one change touches. CLAUDE.md points to it, and `check-repo.js` warns when routes, the schema, `app.tsx`, the audit actions, the rate limits or the checks change without it (proven once by moving the file away).
- **The activity log's missing events** went out on their own branch first (`fix/audit-events`, see its entry); the index's audit column already lists them. The glossary's Devanagari and `lang` entries now say Hindi was removed.

## 11 Nov 2026 · Repo hygiene: fewer copies, more checks
**In short:** each fact now lives in one place, and `pnpm check:pr` catches the drift that crept in.

- **New `check-repo.js` rules:** (a) a committed doc may not link to or name (as a backticked `.md` path) a local-only file, and `docs:artifact` bundles only committable docs (tracked, or new and not ignored); (b) no `console.` in `src/` outside `src/scripts/` and `migrate.ts`; (c) `docs/API.md`'s rate-limit table must equal the limiters used in every `routes.ts` (endpoint, limit, window, key, failures-only), in both directions, with guards for an empty parse and for routes the parser can't read; (d) the branch is compared with `origin/main` when it exists, because local `main` lagged. Each was proven to fail once and pass after reverting.
- **CLAUDE.md halved** (28.8K to 15.9K characters): the Layout bullets and the Tests paragraph moved word for word into `.claude/CONTEXT.md` section 11, and CLAUDE.md keeps only the rules. The email example now uses `req.log.error`, not `console.error`.
- **One list of known gaps:** README's "Known limitations" (now with Redis fail-open and no MFA); CLAUDE.md, the index, OIDC rule 25 and the known-gaps test point to it.
- **ROADMAP.md** created from this file's "Next up" and "Future scope", so DEVLOG is history only. Eight finished items were struck after checking the code.
- **README:** a "Start here, by what you want to do" table; the stale test count ("103 tests") and an unsafe single-file `tsx --test` command replaced by `pnpm test:only`.
- **Docs page schedule:** `pnpm docs:artifact` prints when the docs page was last published and when the next republish is due (3-day gap), from a local, ignored `published.json`; `--published` records a publish. The `/ship` skill uses it.
- **Docs page rule is change-based:** `--published` also saves a copy of every doc (`published-docs.json`, local, ignored). Each build diffs the docs against it and prints "up to date", "republish now" or "republish due <date>", listing each changed doc with lines added and removed. A change to a contract doc (README.md or docs/API.md, what other developers build against) means republish now; anything else waits for the 3-day gap so small edits batch together.

## 30 Nov 2026 · Sign in with CKAuth: the authorize endpoint (M2a)
**In short:** `GET /oauth/authorize`, the front door of Sign in with CKAuth, is built and tested, but off in production.

- **The endpoint:** checks the client, then the redirect URI (exact match; only `http://127.0.0.1` may vary its port). Those two failures show CKAuth's own error page, because redirecting to an unverified address would be an open redirect. Every other problem (bad `response_type`, scope, missing PKCE `S256`, bad `state`/`nonce`/`prompt`/`max_age`) redirects back to the app with `error` and `iss`. A signed-in, consented user gets a hashed 60-second code; anyone else gets a 10-minute pending request tied to the browser by a `__Host-oauth_binding` cookie, and is sent to sign-in or consent. `prompt=none` answers `login_required` or `consent_required`.
- **Rate limit:** `oauthAuthorizePerIp`, 100 per 15 minutes; a 429 or any fault becomes a redirect too.
- **Off by default:** mounted only when `OIDC_ENABLED=true` (false in production), and Caddy doesn't route `/oauth` yet, so nothing user-visible ships.
- **Two changes that do run in production:** the database pool now sets `TimeZone=UTC` (timestamps without a time zone were read back wrongly on a server set to another zone, which would skew `auth_time` and `max_age`), and expired pending requests are pruned hourly.
- **Tests:** `test/oauth-authorize.test.ts` and a fuzz test of the parameter parser. No schema change; the tables came with the previous OIDC migration.

## 30 Nov 2026 · Sign in with CKAuth: consent and the pending request (M2b)
**In short:** the consent screen and the endpoints behind it are built and tested, but off in production.

- **Three endpoints:** `GET /oauth/requests/:id` (app name, host, scopes), `POST .../continue` (after sign-in the server decides: sign in again, show consent, or issue the code) and `POST .../consent` (`allow` true or false). Allowing deletes the pending request, saves the consent and issues the code in one transaction, so a request can be used once; a widened consent records a `consent_granted` event. Unknown, expired, other-browser and disabled-app requests all answer the same 404. Limiter: `oauthConsentPerUser`, 60 per 15 minutes per user.
- **Shared code:** `src/app/oauth/grant.ts` holds what `/authorize` and the new endpoints both need. A sign-in made after the request started counts as fresh, so `prompt=login` and `max_age=0` don't loop.
- **Pages moved:** `/oauth/error` and `/oauth/consent` are now `/authorize/error` and `/authorize/consent`, because `/oauth/*` will belong to the API once Caddy routes it.
- **Runs in production:** `POST /auth/sign-in` now deletes the session named by the browser's `refresh_token` cookie in the same transaction as the new one, so signing in as someone else no longer leaves the old session behind (a wrong password changes nothing).
- **Frontend and policy:** consent page, error page, a "continue" mode on sign-in with the Beta badge; the Privacy Policy (30 Nov) covers the binding cookie, the new counters, the consent record and retention.
- **Tests:** `test/oauth-consent.test.ts` (30), sign-in replacement tests, and 5 browser tests in `e2e/oauth-consent.spec.ts`. No schema change, no new env var.

## 30 Nov 2026 · Sign in with CKAuth: the token endpoint (M3a)
**In short:** `POST /oauth/token`, where an app's server swaps a sign-in code or a refresh token for tokens, is built and tested, but off in production.

- **Code exchange:** the app proves who it is (`client_secret_basic` for apps with a server, `client_id` alone for public apps), then presents the code, the same `redirect_uri` and its PKCE verifier. One conditional `UPDATE` spends the code before anything is checked, so a code gets one try. A code sent a second time revokes every refresh token issued from it and records `token_reuse_detected`.
- **Tokens:** an ES256 ID token (5 minutes; `name` and `email` only for the scopes allowed), an RFC 9068 access token (`typ: at+jwt`, 10 minutes, no profile data), and, with `offline_access`, a refresh token stored only as its hash.
- **Refresh:** every use rotates the token inside its family, keeping the 30-day absolute expiry (14 days idle). An old token sent again, or one sent by another app, deletes the whole family. A refresh can narrow the scopes but never widen them, and it fails if the account is no longer verified or the consent no longer covers it.
- **Pairwise `sub`:** one random ID per person and host (`oauth_subjects`), made on the first token and shared by apps on the same host.
- **Rate limits:** `oauthTokenPerIp` counts only failures (50 per 15 minutes), so an app's busy server is never capped; `oauthTokenPerClient` counts only tokens issued (600 per 15 minutes per app), so strangers can't use up a public app's allowance. `rate-limit.ts` gained `successesOnly` and a per-app key, and check-repo reads both.
- **Errors:** RFC 6749's `{error, error_description}` JSON with `no-store`, never the usual envelope; a form body on this route only.
- **Housekeeping:** an hourly job deletes codes a day past expiry and refresh tokens past their idle expiry. The Privacy Policy (30 Nov) now says what a site you allow receives, and how long codes, refresh tokens and per-site IDs are kept.
- **Tests:** `test/oauth-token.test.ts` (33), with 16 injected bugs, all caught except one with no visible effect (the `sub` read before the upsert, which only saves a write). OIDC coverage is 19 of 19 files at 100%. No schema change, no new env var.

## 30 Nov 2026 · Sign in with CKAuth: the userinfo endpoint and grant IDs (M3b)
**In short:** `GET`/`POST /oauth/userinfo`, where an app reads the profile of the person who signed in, is built and tested, but off in production. Every token now names the exact consent it came from.

- **The token:** read from the `Authorization: Bearer` header only; a token in the URL is refused (URLs end up in logs). Verified with ES256 and CKAuth's own key only, `typ: at+jwt` (so an ID token can't pass), CKAuth as both issuer and audience, at most 10 minutes old.
- **The grant, on every call (rule 19):** the app is still active, the person still verified, and their consent still covers the token's scopes. So a token stops working as soon as its consent, account or app is gone, not when it expires.
- **Grant IDs:** each consent now has a random `grant_id` (migration `oauth_grant_id`), kept when the consent is widened and new when it's withdrawn and given again. Codes, refresh tokens and access tokens (`gid`) carry it, and `/token` and `/userinfo` match it exactly. The first version compared the consent's time with the token's, which depended on two clocks agreeing; the code review caught it. The same change stops an old refresh token from working after the person withdraws and re-allows an app, a gap left from M3a.
- **Answer:** `sub` (the same pairwise ID as the ID token), plus `name` and `email` only for the scopes granted, read fresh from the database; errors in RFC 6750's form (a `WWW-Authenticate` header and the same code as JSON), always `no-store`.
- **Rate limit:** 1,200 calls per 15 minutes per app, counted only after the signature checks out, so a stranger can't use up an app's allowance.
- **Privacy Policy:** says what the grant ID is for. CORS for browser apps waits for M5.
- **Tests:** `test/oauth-userinfo.test.ts` (26) plus grant-ID cases in the token, consent and schema tests; every check was broken once on purpose and caught. A security review and a code review ran before shipping.

## 4 Dec 2026 · Frontend router security update
**In short:** `react-router` moved from 8.5.0 to 8.5.3 to clear two high-severity advisories, with no behaviour change.

- **Why:** GHSA-2rq8-3rm6-2w8f and GHSA-qhgm-jj2j-75wj describe prototype pollution (an attacker-controlled input changing the base properties every object inherits) in the copy of `turbo-stream`, a data decoder, bundled inside the router. Both are fixed from 8.5.1, and `pnpm audit --prod` now reports nothing.
- **Scope:** `frontend/package.json`, its lockfile and one budget line. The new router adds about 0.6 KiB to the home page's JavaScript (123.8 to 124.4 KiB; even 8.5.1, the lowest patched version, measured 123.94), so the owner approved raising the first-load budget in `frontend/scripts/check-dist.js` from 124.0 to 124.65 KiB, with a dated comment. Everything else is unchanged.

## 4 Dec 2026 · SEO audit re-run
**In short:** the SEO audit was re-run against the live site: score 14 → 49/100 (D); 81 (B) once phase 1 is done.

- **Method:** curl, dig, RDAP (the registry lookup for domain data), Lighthouse 12.8.2 (median of 3 runs) and web search. The columns are now "21 Oct" and "4 Dec", both measured on the live site.
- **Now passing:** the search title and description [O01, O02], the PNG icons and web manifest [O09], the `chiragdev.com` portfolio linking to CKAuth [D02], every accessibility test, the crawl basics (robots.txt, sitemap, real 404s, noindex, canonical) [C01–C06, C09], and mobile LCP/FCP at 1.3 s [P02, P03].
- **Regressed:** total blocking time is 56 ms (limit 50) [P04]. The JavaScript is flat since 7 Nov, so the cause is unproven.
- **Measuring fixes:** the page weight [P06] is now measured as `check-dist.js` does (gzip's default level): 123.8 KiB on main, 124.4 after the router update above; the server sends about 129 KiB because Caddy compresses lighter. The uptime-check fix says `/api/`, since there is no `/api/health`. The name-clash tests name CrossKnowledge CKAuth and ContentKeeper CK-Auth [D04, D09].
- **Docs:** the plan's phase 1 lists only what is left; ROADMAP items struck to match; glossary gained RDAP and post-quantum key exchange; CONTEXT.md's docs index line numbers fixed; OIDC is described as "being built, Beta".

## 4 Dec 2026 · Cross-origin headers and one home URL
**In short:** the site file now sends COOP and CORP headers and redirects `/index.html` to `/` (SEO audit B07, C07).

- **Redirect:** `redir /index.html / 301` lives in `deploy/ckauth.caddy`, not the web Caddyfile, because `api.yml` and `web.yml` both deploy on a change to that file and both run the live header check; one shared file means whichever finishes first still passes.
- **COOP** (Cross-Origin-Opener-Policy, cuts window links to other sites) is `same-origin` everywhere except `/api/*`, `/sign-in`, `/sign-up` and `/authorize/*`: a popup sign-in (oidc-client-ts and similar) needs the chain to keep its link to the opener (OIDC.md rule 9).
- **CORP** (Cross-Origin-Resource-Policy, stops other sites embedding our files) is `same-origin`, except `cross-origin` for `/email/*` and `/og.png`, which mail apps and link previews load from other sites.
- **Checks:** `check-repo.js` has a static check for all three (each proven to fail once); `check-live-headers.js` checks per path. The live check passes only after this deploys.
- **Not validated locally:** no Caddy binary here; `deploy.sh` runs `caddy validate` on the VPS before reload.
- **Docs:** OIDC.md rule 9, DEPLOYMENT, glossary (COOP, CORP), SEO-AUDIT, ROADMAP struck, CONTEXT.md.

## 14 Dec 2026 · Backups that run, and leave the server
**In short:** the nightly backup had never been scheduled in production. It is being scheduled now, and each dump will also go to Cloudflare R2, encrypted.

- **Found:** every deploy uploaded `backup.sh`, but the server had no `backups` folder and no cron job, so there was no dump of production. Scheduling it, and the first off-site run, are checked on the server after the deploy (`crontab -l`, then `bash /opt/ckauth/backup.sh`).
- **Off-site copy:** after the local dump, `backup.sh` encrypts it, `.env` and `api.env` with restic, uploads them and checks the store. The credentials are in `/opt/ckauth/backup.env` (your user only), not in the API's settings. Each step logs its own failure and the rest still run.
- **Retention:** 13 days, so the policy's 14 hold even after a missed night. Cleanup goes by today's date and runs after a failed dump too (before, a broken backup also stopped the deletion), but never removes the newest copy. Failed dumps no longer leave `.partial` files.
- **Alert:** a heartbeat (`BACKUP_PING_URL`) after each fully successful run; the outside service alerts when the calls stop. A missing `backup.env` is now a failure.
- **Restoring:** the guide now repairs what a restore undoes (deleted accounts, changed passwords, signed-out sessions) from the activity log, and `--local-only` keeps a damaged database out of the off-site store.
- **Checks:** `scripts/checks/backup.test.js` runs the real script with stand-ins for docker, restic and curl (11 injected bugs, all caught); `check-repo.js` compares the script's days with the policy's.
- **Tested** by hand with restic 0.16.4 and a local store, restore included. The upload to R2 itself needs the bucket, so it's checked on the server after the deploy.
- **Privacy Policy** (14 Dec) names Cloudflare and the encrypted copy.
- **Server:** a 2 GB swapfile with `vm.swappiness=10`, so a memory spike doesn't make Linux stop Postgres; `setup-vps.sh` now makes it.
- **Proven on the server, later that day:** the cron job is in place, the first off-site backup succeeded, and the Healthchecks.io alert is on. A copy fetched from R2 loaded into a throwaway database without errors, with the same number of users as production.
- **Dependencies:** `cross-spawn` 7.0.6 → 7.1.2 in the lockfile, which clears three GitHub alerts (one critical, two high). They affect Windows only, and the package is only used by `tsc-watch` in development.

## 14 Dec 2026 · Caddy's logs hid no tokens
**In short:** Caddy wrote the one-time tokens in email links to its logs in full. Both logs now mask them. Production changes only after the manual steps in the PR.

- **Found** by running the real site file locally with made-up tokens: `/reset-password?token=...` and `/api/auth/reset-password/<token>` appeared whole in the site's access log and, for failed requests (a `502` while the API is down), in the shared proxy's default log. The Privacy Policy says our logs never record full addresses. Severity medium: readable only with access to the server's Docker logs; reset links last 15 minutes, admin invites 72 hours.
- **Fix:** the same `format filter` on `log` in `deploy/ckauth.caddy` (console) and on `log default` in `deploy/edge/Caddyfile` (json): the query string and path segments of 32+ characters become `:redacted`, and `Referer` and `Location` are deleted. The access log is kept, masked, because it is still needed for debugging. The proxy filter also masks other sites' error logs.
- **Check:** `check-repo.js` fails if either file loses the filter or it is not on `log default` (all three cases proved by breaking them).
- **Tested** with Caddy 2.11.9, both files together, 7 requests (two with the API down): 8 log lines with a token before, 0 after.
- **Docs:** DEPLOYMENT.md has "The shared proxy's own config" (deploys don't copy `deploy/edge/Caddyfile`; install it by hand, then recreate the container to erase old logs); LEARNINGS.md has the lesson.

## 14 Dec 2026 · A health check for the uptime monitor
**In short:** `GET /health` (`/api/health` in production) answers 200 only if the database answers, so an outside monitor can tell "the site is up" from "the site works".

- **Why:** `GET /` answers 200 even while the database is down, so a monitor pointed at it would stay green during an outage.
- **How:** `/health` runs `select 1` on the app's own connection pool and answers 503 `Service unavailable` if the database refuses or takes more than 2 seconds. The response never says what failed; the log does. A passing check is logged at debug, a 503 as an error.
- **No login, no rate limit:** a monitor calls for ever and a 429 would be a false alarm. Callers share one running query and its answer for 5 seconds instead.
- **Redis is not checked:** limits fail open and sign-in still works without it.
- **Docker's healthcheck and the deploy smoke test stay on `/`:** otherwise a database outage would mark a working API unhealthy and block the deploy that might fix it.
- **Tests:** `test/health.test.ts` plus one in `request-logger.test.ts`; six deliberate breaks, each caught. Also run on a real server with a working, a refusing and a hanging database. Gap: the 10 s `query_timeout` that clears a stuck query was added after those runs and has no test of its own.
- **After the deploy:** point the uptime monitor at `https://ckauth.chiragdev.com/api/health`; before, it reports a 404.

## 17 Dec 2026 · API resilience: dropped connections, logged errors
**In short:** a database connection that Postgres drops no longer crashes the API, and a failed query no longer writes the email it looked up into the log.

- **Crash:** `src/db/index.ts` puts an `error` listener on every connection for its whole life (the pool listens only while a connection is idle, so a drop inside a `db.transaction()` still crashed the process). One dropped connection logs one line, `database connection failed`, though it emits two errors. A connection attempt now gives up after 10 seconds instead of the operating system's minutes.
- **Leak:** `src/utils/logger.ts` has an allow-list `errorSerializer`: no query values, no Postgres `detail`/`hint`/`where`, emails in free text become `[email]`, stack frames untouched. It is set on both the app logger and pino-http, which otherwise puts pino's default back on the line every failed request writes.
- **Health check:** `ask()` always answers yes or no even if the error report throws, and the shared query is cleared in `.finally()`, so a query that throws at once can't leave a stale "unhealthy" answer cached until a restart.
- **Docs:** the deploy smoke test for the API now calls `/api/health`; DEPLOYMENT.md has step 11 (uptime checks) and what an error line keeps; OIDC.md notes the conformance-suite conflict with PKCE; LEARNINGS.md has four new rules.
- **Dependency:** `semver` 7.8.5 → 7.8.6 (lockfile only) for GHSA-rfgr-cjwv-66j6, a ReDoS in range parsing; not reachable, since `jsonwebtoken` only checks the Node version against a fixed range at load.
- **Tests:** `database-pool.test.ts`, `log-errors.test.ts`, more in `health.test.ts`; the mid-transaction test failed (2 lines, not 1) before the log-once fix.

## 17 Dec 2026 · Vite 8.3.7 (security update)
**In short:** the frontend's build tool, Vite, moves from 8.3.4 to 8.3.7 for GHSA-p4f5-76q4-ffq7 (Dependabot alert #9, critical).

- **The flaw:** in Vite 8.3.0 to 8.3.6 the dev server could be made to run attacker code through unescaped module IDs in two virtual modules, but only when the dev server is exposed to the network (`--host` or `server.host`).
- **Not reachable here:** `pnpm dev` is plain `vite` on localhost, `vite.config.ts` only sets a proxy, Playwright runs `vite preview` on localhost, and production serves built files through Caddy and never runs Vite.
- **Fix:** the floor is raised in `frontend/package.json` (not only the lockfile), so a fresh install can't pick 8.3.4 to 8.3.6. Not 8.4.x on purpose: a minor release can change the build output that prerendering, critical CSS and the `check-dist.js` size budgets depend on.
- **Checked:** `cd frontend && pnpm build`, `pnpm e2e` (36 passed), `pnpm audit` in `frontend/` (no known vulnerabilities).

## 17 Dec 2026 · Self-hosted monitoring: Privacy Policy and roadmap
**In short:** monitoring moves from Grafana Cloud to the VPS itself, and the Privacy Policy now describes the cut-down log copy it keeps.

- **Decision:** self-hosted over Grafana Cloud, so no monitoring company receives data, no processor agreement is needed and retention is ours. The stack (Alloy, Prometheus, Loki, Alertmanager, ntfy phone alerts, Grafana through an SSH tunnel) lives outside this repo and is not deployed yet. A `Watchdog` alert that always fires is pinged to Healthchecks.io every minute, so silence means the monitoring or the VPS is down.
- **Privacy Policy** (`legal.tsx`, dated 17 December 2026): Server logs now say the monitoring copy holds the action, result, duration, kind of email, kind of error and a random reference number, never an IP, email, account ID, browser or typed input, and stays on our server; it is kept 180 days, then deleted automatically. No new processor: only fixed alert summaries go to ntfy.sh and only Watchdog pings to Healthchecks.io.
- **Docs:** ROADMAP "Observability, next layer" and Future scope rewritten; glossary gains Alertmanager, ntfy and SSH tunnel, and the heartbeat and Grafana entries mention the new setup.
- **Open point:** filtered logs have no IPs, so CERT-In's 180 days may still need the full logs before hosting other people's users.

## 17 Dec 2026 · Self-hosted monitoring deployed, alarms proven
**In short:** the monitoring stack now runs on the VPS, and every alarm was tested by breaking something on purpose.

- **Deployed:** six containers in `/opt/monitoring` (from a separate private repo, with its own `deploy.sh`): a read-only Docker API proxy (writes are refused with 403), Alloy, Prometheus, Loki, Alertmanager and Grafana. All run as non-root with a read-only filesystem, `cap_drop: ALL` and memory caps; Grafana listens on `127.0.0.1` only and is reached with `ssh -L 3000:localhost:3000`. API logs reach Loki with no email or IP. The site kept answering 200 with monitoring stopped.
- **Two dead man's switches:** `Watchdog` (a Prometheus rule) and `LokiWatchdog` (a Loki rule, since Loki has its own path to Alertmanager). Alertmanager pings a separate Healthchecks.io check for each every minute (period 1 minute, grace 5 minutes, alerts by email, not ntfy, so an ntfy outage can't silence both). A `LokiAlertsNotDelivered` rule fires when Loki's sends to Alertmanager failed in the last 10 minutes.
- **Alarms proven:** a test alert reached the phone in about 30 seconds and resolved about 10 minutes later. Stopping Alertmanager for 5 minutes 38 seconds made both Healthchecks checks email "down" within about 6 minutes and "back up" after the restart. After the restart a `LokiAlertsNotDelivered` push arrived, correctly (Loki's sends had failed during the outage), and resolved at 7:26 pm IST.
- **Gap found:** an outage of the alert path shorter than about 5 to 6 minutes sends no alarm, and an alert that starts and ends while Alertmanager is down is never delivered (one still firing is sent again when it returns).
- **Earlier the same day:** the API pool-error fix (PR #31), and the Privacy Policy updated before any logs were collected (PR #33).

## 17 Dec 2026 · Post-quantum review of OIDC signing, business glossary
**In short:** checked which parts of CKAuth a quantum computer could break; only the planned ES256 token signing key could. The choice is deferred.

- **Review:** hashes and shared secrets (bcrypt, SHA-256 token hashes, HS256 cookies, PKCE, pairwise `sub`) only lose half their strength, which is safe. Live TLS already negotiates `X25519MLKEM768` (checked with OpenSSL 3.5). `docs/OIDC.md` lists three options for ES256: a per-app algorithm setting, ES256 and ML-DSA-65 side by side, or opaque access tokens. Decide before the Beta reaches production.
- **Roadmap:** "Post-quantum token signing" added to Future scope.
- **Glossary:** ML-DSA, Harvest now decrypt later, Opaque token; Data Fiduciary and Principal, DPA, Consent Manager; DPDP Rules now give the three phases and 13 May 2027; business terms (Payback, Churn, MRR, LTV, CAC, Gross margin, licences, Open core, Modular monolith).

## 20 Dec 2026 · OIDC M4 (part): revoke endpoint, password change cuts off every app
**In short:** `POST /oauth/revoke` exists, and changing or resetting a password now disconnects every app. `/oauth/logout`, the last part of M4, isn't built. `OIDC_ENABLED` is still off in production; no migration, no new env vars.

- **`POST /oauth/revoke` (RFC 7009):** refresh tokens only. It deletes the token's family (that one sign-in), not the consent. An access token or ID token gets `unsupported_token_type`; another app's token counts as theft (`invalid_grant`, `token_reuse_detected`); an unknown token answers `200`. Limits: failures share `/oauth/token`'s per-IP counter, plus 600 per 15 minutes per app and IP (a per-app count alone would let a stranger block a public app's sign-outs).
- **Rule 18:** a password change or reset deletes every consent and refresh token in the same transaction, with one `consent_revoked` event per app. Both responses carry `appsDisconnected`; the password email and the dashboard message mention apps only if there were any.
- **Three races found and fixed**, each reproduced by a forced-timing test first: a refresh in flight could leave a live token after a revocation (it was already there on the theft path); an Allow in flight outlived a password change; two thefts of one family at once deadlocked into a `500`. See `LEARNINGS.md` (Concurrency).
- **Decision (20 Dec):** access tokens stay JWTs for now and developers are told not to read them, so opaque tokens remain possible; look again before the first outside website connects (see the 17 Dec entry and `docs/OIDC.md`).
- **Checks:** 500 tests, OAuth code fully covered, 6 mutations each made a test fail. `check-repo.js` learned the "App and IP" limiter key. The home page's test count is 500, verified 20 Dec (the sign-in timing figure wasn't re-measured). Privacy Policy dated 20 December 2026.

## 20 Dec 2026 · Easier for AI assistants to read, and an open-source license
**In short:** the site now explains itself to AI assistants, welcomes every crawler, and CKAuth is licensed AGPL-3.0.

- **`llms.txt`:** the build (`frontend/scripts/llms-txt.js`, called by `prerender.js`) writes `dist/llms.txt` from `home-copy.ts`, so prices and FAQ answers can't drift. Its "What it doesn't do yet" section is hand-written and must change when no-code connect, Sign in with CKAuth, MFA, passkeys or social login ships. The home page `<head>` and `robots.txt` link to it.
- **Structured data:** the JSON-LD gained `featureList`, a free `Offer`, `sameAs` to the repo and a maker `Person` (Chirag Arora) with `sameAs` to GitHub, LinkedIn and X (SEO-AUDIT O08, M06; they pass once deployed).
- **Crawlers:** `robots.txt` allows every crawler, AI training included (the owner's decision). `check-dist.js` fails on a named crawler group, since a named group replaces the `*` rules, and checks `llms.txt`, the maker and the link.
- **License:** AGPL-3.0-only (`LICENSE`, both `package.json`s, README section). Anyone who lets people use a changed version over a network must share its source. The CKAuth name and crest aren't covered.
- **Seen live the same day:** C07 and B07 pass, and a `google-site-verification` TXT record exists on the domain; whether the Search Console property is verified and the sitemap submitted is not known.

## 27 Dec 2026 · OIDC M4 complete: sign out at CKAuth, and a sign-out that could miss
**In short:** an app that signs someone out can now send them to `/oauth/logout` to sign out of CKAuth too, and signing out no longer fails silently when another tab has just renewed the session. `OIDC_ENABLED` stays off in production; no migration, no new env vars.

- **`GET`/`POST /oauth/logout`** (OpenID Connect RP-Initiated Logout, [spec 01](docs/specs/01-logout.md)) changes nothing by itself: it leads to `/authorize/logout`, which always asks. An `id_token_hint` proves which app is asking (expiry ignored, an access token refused), never who is signed in. The browser returns only to an address the app registered, character for character.
- **Fixed, live since sessions began:** renewing a session replaces the refresh token's hash, so a sign-out sent with the old cookie matched no row, answered "signed out" and left the session alive. Refresh tokens now carry the session ID (`sid`), and signing out matches the hash or that ID. A replaced token can still do only this one thing.
- **Limits:** the page and the front door are counted apart, and the sign-out itself has no limit, so nobody can use up someone else's way out.
- **Faster tests:** `pnpm test`, `test:only`, the coverage run and CI now work on four files at once. Each file claims one of four databases with a Postgres advisory lock, so files can't empty each other's tables, and a second run waits for a free one. Same 524 results.
- **Checks:** 22 new API tests and 11 browser tests in four browser setups; eight deliberate breaks of the code were each caught by a test.

## 27 Dec 2026 · OIDC M5: the signing key can be changed without breaking a sign-in
**In short:** CKAuth can now publish several public keys while signing with one, so the key can be replaced once a year in steps, or at once after a leak ([spec 03](docs/specs/03-signing-keys.md)). `OIDC_ENABLED` stays off in production; no migration. One new optional setting, `OIDC_EXTRA_PUBLIC_KEYS`.

- **Public halves only.** The extra keys are published and accepted but can't sign, so a leaked `api.env` gives away one key. A list with any mistake (a private part, another curve, a wrong ID, a repeat, more than 3) is refused whole.
- **A key mistake turns off Sign in with CKAuth and nothing else.** Keys load at start, one log line says what's wrong, and `/auth/*` carries on. Before, a malformed key was a `500` nobody saw until the first sign-in.
- **No code that can't be redeemed:** `/oauth/authorize` tells the app `temporarily_unavailable` before anyone signs in, and a consent already on screen gets a `503` without being used up.
- **A small command,** `oidc-public-key`, reads a private key on standard input and prints only its public half. The runbook is in [DEPLOYMENT.md](docs/DEPLOYMENT.md#changing-the-oidc-signing-key); its commands were run against real server processes on a laptop, not yet on staging.
- **Checks:** 35 new tests. The planned change and the leak are seen through `openid-client`, a client library that knows nothing about CKAuth (new dev dependency). 31 deliberate breaks of the code were each caught by a test, three of them only after the tests were improved. The home page's test count is 550, from the 27 Dec coverage run.

## 27 Dec 2026 · Sign-out, reviewed again
**In short:** two open tabs could sign each other out without a click. Fixed, with four smaller sign-out problems.

- **Two tabs, one renewal.** Opened together after 15 minutes, both tabs sent the same refresh token. The one that lost called `/auth/logout` to clear its cookie, and ended the session the other had just renewed. `POST /auth/refresh` now answers `SESSION_RENEWED` when the session is alive, and the page waits and asks again. For a session that is over, the API clears the cookies itself, so the page never signs anyone out on its own.
- **A way out when the check fails.** `/authorize/logout` offered only "Try again" when it couldn't ask who was signed in, and another site could cause that by using up the visitor's rate limit. The page now always offers "Sign out", and `GET /oauth/logout/request` refuses other sites before counting.
- **An app the page didn't name** can no longer be where it sends the person: a crafted address with `client_id` twice used to do that.
- **A broken or huge JSON body** at `/oauth/logout`, `/oauth/token` and `/oauth/revoke` gets those endpoints' own refusal instead of a `500`.
- **Tests:** preparing the test databases takes a lock, so two runs started together can't trip over each other.

## 27 Dec 2026 · OIDC M5: public addresses, and apps that run in the browser
**In short:** Sign in with CKAuth now has its real addresses, and an app with no server of its own can use it from the browser ([spec 02](docs/specs/02-public-routes.md)). `OIDC_ENABLED` stays off in production, so all seven addresses answer `404` there. No migration, no new settings.

- **Exactly seven addresses** go to the API without `/api`. A list, not `/oauth/*`, so a new internal route can't become public by accident. Popups keep working: `Cross-Origin-Opener-Policy` stays off `/oauth/authorize` and `/oauth/logout`.
- **CORS per app** on `/oauth/token`, `/oauth/userinfo` and `/oauth/revoke`. Another site's page is refused **before** a code or refresh token is used up: a plain form can be sent without permission, so hiding the answer would have been too late.
- **`POST /oauth/authorize`**, which the standard requires, becomes the `GET`, so there is one set of checks.
- **Two gaps closed.** An app on `127.0.0.1` or a private scheme gets the consent screen every time, because another program on the device could pose as it. And `prompt=none` with an `id_token_hint` never answers for a different person.
- **Found by the review:** browser apps share their visitor's IP address, so any page could have used up the limits on failed `/oauth/token` calls (50 junk forms) or on `/oauth/authorize` (100 hidden images) and locked the visitor out of every app for 15 minutes. Such requests are now counted apart.
- **Checks:** a single-page app built on `openid-client` signs in, reads the profile, refreshes and revokes in four browser setups. The whole browser suite also ran once through the real Caddy files. 41 deliberate breaks of the code were each caught by a test.

## 27 Dec 2026 · One person can't use up an app's limits
**In short:** the limits on `/oauth/token` and `/oauth/userinfo` were per app, so one person's stuck refresh loop could have stopped everyone else's sign-ins to an app that runs in the browser.

- **`/oauth/token`:** a public app (no secret, no server) is counted per app and IP address. An app with a secret is still counted as one, so a stolen secret has one allowance.
- **`/oauth/userinfo`:** every app is counted per app and IP address, because the access token doesn't say which kind of app it is. A server calling from one address sees no change.

## 27 Dec 2026 · Specs that learn from each other
**In short:** what building one spec teaches now reaches the ones after it, and a check makes sure of it.

- **Eleven questions** in the [specs index](docs/specs/README.md#what-building-taught-us), each from a real mistake in specs 01 to 03 or in a deploy. Every spec not built yet answers the ones that touch it, under "Carried forward".
- **Lines that earlier work had made wrong or left out are corrected:** consent after re-enabling a local app (04), a broken encryption key and a double press at admin sign-in (06), one independent review and no skipped tests before launch (07), and a deploy that can't go backwards by accident (08).
- **`check-repo.js`** fails if a built spec doesn't say what it taught, or an unbuilt one has no answers.

## 27 Dec 2026 · OIDC M6 (part): see and disconnect your apps
**In short:** the dashboard lists the apps a person allowed through Sign in with CKAuth, and cuts one off as easily as it was let in ([spec 05](docs/specs/05-connected-apps.md)). `OIDC_ENABLED` stays off in production, so the card is hidden there. No migration, no new settings.

- **`GET /auth/apps` and `DELETE /auth/apps/:clientId`.** Disconnecting deletes the consent, the unused codes and the refresh tokens in one transaction, with one `consent_revoked` event (reason `user`). The app's next refresh or profile read is refused. The `sub` stays, so a site someone comes back to recognises them.
- **Honest words:** the question says that the app keeps what it already received, and may keep the person signed in on its own site. If the list can't load or a disconnect fails, the card says what still works: changing the password disconnects every app.
- **The consent screen** now says how long "Stay connected" lasts: up to 30 days. A test compares the number with the API's.
- **Works while the feature is off,** so a permission given earlier can always be withdrawn.
- **Found while building:** disconnecting at the moment the account is deleted could deadlock; the two now take turns. A new permission was stored with a "last changed" date, because Drizzle's `$onUpdate` also runs on the first save.
- **Checks:** 22 API tests, 6 browser tests in four browser setups, and 47 deliberate breaks of the code, each caught by a test. The home page's test count is 600, from the same day's coverage run (621). The Privacy Policy is dated 27 December 2026.

## 27 Dec 2026 · A second factor for admins
**In short:** admins sign in with a password and a six-digit code from an authenticator app, so a stolen password no longer opens `/admin` ([spec 06](docs/specs/06-admin-mfa.md)). One migration and one new setting, `TOTP_ENCRYPTION_KEY`.

- **Set up only on the server,** with `manage-users mfa <email>`. No page or API can set up, show, replace or remove one, so a thief with the password can't enrol their own phone. Running the command again is also the way back after losing the phone.
- **Codes are counted before they're checked,** in Postgres. Of 200 guesses sent at once, five are compared; then nothing is accepted for 15 minutes and the admin gets one email. It holds with Redis down.
- **Each code works once.** It is used up in the same transaction that starts the session. Pressing "Sign in" twice signs in once and costs no try.
- **`/admin` needs a session that was started with a code,** even to read. Inviting and deleting ask for the password and a new code.
- **The secret is encrypted** with a key only the server's settings hold, and bound to the account. Without the key the API still starts and ordinary people sign in; admins can't.
- **The way in is guarded twice.** `startSession`, which every sign-in goes through, refuses an account with a second factor unless a code was accepted.
- **Found while building:** signing in from a page that needed it could land on the dashboard instead of that page. And "Allow" on the consent screen locked rows in a different order from the new command, which could have blocked both. "Cancel" in the admin's password dialog could be missed, because an error pushed it away during the click.
- **Checks:** 58 new API tests, 2 browser tests in four browser setups (140 of 140 in all), and 54 deliberate breaks of the code, each caught by a test. Five weak tests were found that way and made stronger. The home page's test count is 650, from the same day's coverage run (679).

## 27 Dec 2026 · OIDC M6: registering and changing apps
**In short:** admins register the apps that may use Sign in with CKAuth on a page of their own, `/admin/apps`, and can switch one off in seconds ([spec 04](docs/specs/04-admin-apps.md)). Until now that took SQL. `OIDC_ENABLED` stays off in production. No migration, no new settings.

- **Seven endpoints under `/admin/apps`:** list, show, register, change, renew the secret, switch off, switch on. Every write needs the password and a new code, records an event in the same transaction, and emails every admin when an app gets more.
- **Addresses are stored exactly as typed or refused,** with the form to copy. A site has one host for good, since it decides which ID each person gets. Apps on a computer or phone get a sector of their own, so they can't match their users.
- **A secret is shown once.** The page keeps it in memory, asks before closing or going back, and says what to do if it was never seen. The old one goes on working for 24 hours, 7 days or not at all.
- **A change reaches everything at once.** Every path that makes a code locks the app and checks it again, so a sign-in already on its way can't slip past a switch-off, a removed address or a removed scope.
- **Where an app is, in words people know:** the consent screen, the dashboard and the sign-out page show a site's host, a phone app's scheme, or "an app on this device".
- **Found while building:** redeeming a code or refreshing while the account was being deleted could deadlock, and it could take the off switch down with it. So could deleting the admin who registered the app. That was there before. The random race test passed at first and failed in 3 of 12 later runs; each case now has a forced test, and 20 runs in a row pass.
- **Checks:** 74 new API tests, 8 browser tests in four browser setups, one of them with `openid-client` as the app's server, and more than 120 deliberate breaks of the code. The home page's test count is 720, from the same day's coverage run (753).

## 27 Dec 2026 · OIDC M7: proving it is safe
**In short:** 14 checks with a pass mark set beforehand, run on Sign in with CKAuth before anyone can use it ([spec 07](docs/specs/07-proof.md)). Ten pass, two fail and two need a staging server, so **the launch isn't cleared**. The results are in [docs/OIDC-PROOF.md](docs/OIDC-PROOF.md). No migration, no new settings.

- **Every rule names its test,** and a script takes each rule out of the code and checks that the test notices: 51 breaks, 51 caught.
- **A new workflow, `proof.yml`,** does the slow work on GitHub: 100 rounds of every race, 10,000 generated inputs, thousands of small changes to the code, three scanners, and the OpenID Foundation's conformance suite.
- **Faults found and fixed:** with two tabs open, Allow could share the details of a person the screen wasn't showing. A mistyped `REDIS_URL` would have put a password, if it held one, in the log; the address in `deploy/compose.yml` holds none, so that setup had nothing to leak. Changing a password while the account was being deleted answered `500`. An independent review added more: Allow now ignores the first half second, so a hostile window can't steer a double click onto it, and empty parameters count as left out.
- **What fails:** the conformance suite wants RS256, an older signature that CKAuth doesn't offer (P5). And ordinary sign-in doesn't meet every item of the OWASP list yet (P6), as the README already said.
- **What waits:** the key-change and restore drills (P12) and the load test (P13).

---

## 27 Dec 2026 · OIDC M8, the parts that need no server
**In short:** everything [spec 08](docs/specs/08-launch.md) asks for that can be done without a server: a developer guide, a way to report security problems, and written steps for bad days. **The launch isn't cleared**, and `OIDC_ENABLED` stays off in production. No migration, no new settings.

- **A developer guide,** [docs/OIDC-GUIDE.md](docs/OIDC-GUIDE.md): quickstarts for a server, browser and mobile app, every error and what to do. The server and browser quickstarts and the version 5 setting were run against the real app (the browser one in Node, not in a browser); the mobile one wasn't. An independent review found a request that ended the server example's process, and a sign-out in the browser example that a refresh in another tab could undo; both are fixed.
- **Reporting security problems:** [SECURITY.md](SECURITY.md) and `/.well-known/security.txt`, with a repo check that fails when the file's expiry date is near or too far off.
- **Runbooks** (written steps for a bad moment) in [DEPLOYMENT.md](docs/DEPLOYMENT.md), none practised yet.
- **A restore no longer brings things back:** two SQL files withdraw again the permissions people had withdrawn and switch off apps changed since the backup. They're tested from the files.
- **Fixed after an independent review of the restore steps:** the repair now shows how each app stood in the backup, so one that was already off stays off, and counts the events it worked from. With the events lost, every app's secret is renewed. Backup files are now named by the time in UTC, which is what the restore steps compare.
- **A deploy can't go backwards by accident.** The deploy job now refuses a run or an image older than what's live, before it copies any file, so re-running an old run no longer puts an old version back. Rolling back on purpose works as before: type the tag into a new run. It hasn't run on a real deploy yet.
- **The launch page,** [docs/OIDC-LAUNCH.md](docs/OIDC-LAUNCH.md): the checklist, the wording for the Privacy Policy and Terms (not applied: the pages describe only what's live), the alerts and the five steps.

---

## 29 Dec 2026 · Sign-in, tightened
**In short:** a round of stricter rules for passwords, sessions and the limits on guessing. One migration (one nullable column), no new settings.

- **A reset or a change of password cancels what was waiting:** a change of email, and for a change of password, a reset link too.
- **Everything a password allows checks it's still the password when it writes:** signing in, changing it, changing the email, deleting the account and an admin's confirmation.
- **Refresh token reuse detection:** a replaced token that comes back ends its session, records an event and emails the owner. The one replaced in the last minute is still treated as two tabs racing.
- **Sign-in counts wrong passwords per browser:** a signed cookie marks a browser that has signed in to the account before, and other people's guesses don't use up its tries. A browser counts as known only while the password it signed in with is still the account's.
- **The two routes that send a link** (forgot-password, resend) answer first and work afterwards, and count per address as well as per email.

---

## 29 Dec 2026 · Deploys that can't go back, part two
**In short:** the deploy job no longer accepts an older run after a rollback or a failed deploy, and the repo checks run on every pull request. No migration, no new settings, no server step.

- **The server remembers the last run:** each deploy writes its commit to `/opt/ckauth/.last-run` just before it copies files, and a run that doesn't contain that commit is refused ([how it decides](docs/specs/08-launch.md#the-runs-commit-is-written-down)). Before, only the live versions were compared, and after a rollback or a failed deploy those are older than the files on the server.
- **Only runs on `main` deploy,** and re-running a rollback is always refused.
- **Mutation tests on a pull request** now run only when it touches the OAuth or OIDC code, their tests or the mutation setup. The weekly run is always complete.
- **A new workflow, `repo.yml`,** runs `check-repo.js` and its tests on every pull request and every Monday.

---

## 29 Dec 2026 · RS256 for ID tokens
**In short:** Sign in with CKAuth can now sign ID tokens with RS256, which most libraries expect, as well as ES256. One migration (one column with a default) and one new setting, `OIDC_RSA_SIGNING_KEY`.

- **Why:** many OpenID Connect libraries accept only RS256 unless told otherwise, and the standard asks every provider for it.
- **A setting for each app** ([spec 09](docs/specs/09-rs256.md)): RS256 for a new app, ES256 for those registered before. Access tokens stay ES256.
- **One private key per algorithm,** both needed. Without them Sign in with CKAuth answers `503` and the rest of CKAuth works. It's still off in production.
- **The log names the rate limit that refused a request** (a new `limit` field, as a warning), including where the answer is a redirect and not a `429`.

---

## 30 Dec 2026 · Rate limits that start on their own
**In short:** a rate limit's start no longer depends on the Redis connection, and the limits are now tested with counts in a real Redis. No migration, no new settings, no server step.

- **No script to load:** the limiter counts with a small script that runs inside Redis. It's now sent with every count instead of being loaded once at the start, so Redis can start later than the API, or restart, in any order.
- **Giving a count back never makes a key:** one whose window had just ended could have left a key with no expiry.
- **The library's messages go to our log** as `rate limit not counted`, with the limit's name. It used to print them itself.
- **Tests:** every limit runs twice, counted in memory and in Redis, and a new file starts and stops Redis's connection under a running API (`test/redis-restarts.test.ts`). The suite now needs Redis as well as Postgres; `pnpm db:up` starts both.
- **API deploys check the live limits** with `scripts/check-live-limits.js`: a limited address must say how many requests are left.

---

## 30 Dec 2026 · A code to change an admin's email or password
**In short:** an account with a second factor (today, every admin) confirms a change of its email or password with a code from the authenticator app, as well as the password. Ordinary people see no change. No migration, no new settings, no server step.

- **The same code rules everywhere:** each code works once, and sign-in, sudo mode and these two changes share the five tries, counted in Postgres before a code is looked at.
- **A refused change costs nothing:** the code is used up in the same transaction (a group of writes that succeed or fail together) as the change it allows.
- **The dashboard asks only when the API does.** The code box appears in the form that's already open, keeps what was typed, and takes the focus.
- **Setting up a second factor cancels a change of email that is waiting,** as a new password already did.
- **The email about five wrong codes** speaks of codes, not of signing in.

---

## 30 Dec 2026 · Words that match the code
**In short:** the Privacy Policy, the home page and the docs were read against the code, and corrected where they said something else. Words only: nothing in how CKAuth works changed, and only the web app is deployed.

- **A session lasts 7 days after its last use,** not "about a day". The policy, the sign-in page and the examples now say so, and `check-repo.js` fails when they and `deploy/api.env.sample` differ.
- **Email links:** 15 minutes to confirm an account or reset a password, 1 hour to confirm a change of email, 72 hours for an invitation.
- **The policy also names** Google, since messages to us arrive in a Gmail inbox; the automatic decisions; the welcome and "address already in use" emails; and what the activity log keeps, about admins and after an account is deleted.
- **Requests and complaints** are acknowledged within 24 hours and resolved within 15 days, in the policy as in the Terms.
- **The home page** no longer suggests adding CKAuth to an existing website, which isn't possible yet: a developer runs their own copy. Its claim about tests is about server releases, the ones the test suite guards.

---

## 30 Dec 2026 · A clearer message when a deploy's last database step fails
**In short:** the step that gives the API its database login now has its own error message. No migration, no new settings, no server step.

- **`migrate.ts` names the step and the error's short code** (such as `42501`, Postgres's code for "not allowed") and stops with exit code 1, so the old API keeps serving.
- **The script has its own tests** (`test/migrate.test.ts`), which run it as a deploy does and make each part of that step fail.

---

## 30 Dec 2026 · An age must be 18 or more
**In short:** the Terms ask for 18, and now the API does too. No migration, no new settings, no server step.

- **The API refuses an age under 18** at sign-up and in a profile edit. The age stays optional, and our own form doesn't ask for it.
- **The sign-up page says it in words:** creating an account confirms you're at least 18. The API can't know an age nobody gives.
- **Ages already saved are still read.** The stored user is checked on every request, so the new rule there would have locked an old account out.

## 30 Dec 2026 · Faults that nobody would have heard about
**In short:** expired personal data is now deleted on time, and a fault that used to stay silent writes a log line the alerts can read.

- **Expired sessions and unconfirmed email changes are deleted every hour.** Until now an expired session stayed until its owner signed in again, which the Privacy Policy didn't say. The clean-up skips a row someone is using, so a session renewed at that moment survives.
- **A frozen Redis is noticed.** The API asks Redis for an answer every 30 seconds and logs when none comes. It also logs an error if production starts with no Redis at all.
- **A crash is one JSON line**, with emails and query values cut out, instead of plain text that the log shipper drops.
- **`deploy.sh` checks the proxy's site file before it goes live.** It used to put the file in place first, so a bad one stayed there until the proxy's next restart, which would have stopped every site on the server.
- **Time limits in the database:** 30 seconds for a query of the API, 5 seconds for a migration to get a lock. A migration that fails now says which error code it got.
- **The weekly run checks the site's certificate**, and fails when less than a quarter of its lifetime is left.
- **`check-repo.js` reads every log message in `src/`**: one the alerts couldn't read, or an alerted one that is no longer logged, fails the check.

## 30 Dec 2026 · A photo we said we'd delete is deleted
**In short:** when ImageKit can't delete a photo, the API now keeps trying until it's gone. One new table, no new settings.

- **The file's ID is saved with the change itself.** Replacing or removing a photo, or deleting an account, writes the ID to `pending_photo_deletions` in the same transaction. Until now a failed delete only left a log line, and a crash at that moment left nothing.
- **Tried at once, then every hour for a day, then every day.** It never gives up. After the first day each failure is an error an alert can read.
- **A photo somebody uses is never deleted.** Every try checks first. A save can fail in the API and still be committed in the database, so a failed upload waits for the database to finish before it checks.
- **`check-repo.js` refuses a photo deleted any other way.**
- **The sign-up page says what a second sign-up does.** Within 15 minutes of the first, no new link is sent and the first password stays, which the page didn't mention. It says the same for every address, so it doesn't tell anyone who has an account.

## 30 Dec 2026 · An email that fails is tried again
**In short:** an outage at Resend no longer loses emails. One new table, no new settings.

- **One way to send.** `deliver()` replaces sixteen functions and the `.catch()` after each call. It tries once, and a request never waits for it. `check-repo.js` refuses an email sent any other way.
- **What failed is saved, but never a link.** `failed_emails` holds the address, which email, why, and what the text needs. Links are stored only as hashes, so an email with one is tried again from memory, for about 3 minutes, and only while that link is still the newest.
- **Security notices are tried for 22 hours**, and past midnight UTC if Resend's daily quota ran out. One that is given up is an error of its own, `security notice not delivered`.
- **Never twice.** Every try carries the same idempotency key (a value that makes Resend send one email however often it's asked), and the text is identical each time. Each notice now says when the thing happened, so one that arrives late is still true.
- **A notice goes to the address it was for**, even if the account has moved or been deleted since: someone who takes over an account can't stop its warnings.
- **A time limit.** Resend's client waits for ever; a try now ends after 20 seconds.
- Rows are deleted once sent, and within 8 days otherwise.

## 2 Jan 2027 · Confirming in the admin pages starts a new session
**In short:** confirming in the admin pages now starts a new session on that device, as signing in does. No new table, no new settings.

- **`POST /admin/reauth` starts a new session.** It ends the session the request came with, starts a new one and sets new cookies, all in one transaction (database changes that all happen or none do).
- **Tabs take turns.** The page's requests that change the session's cookies wait for one another between tabs, for at most 5 seconds. This uses Web Locks (a browser feature that lets the tabs of one site queue for a turn); a browser without it sends them as usual.
- **Both admin checks answer `401 Session has ended`** when the session is gone.
- **`check-repo.js` allows one writer** of the time of a confirmation: `sessions.ts`.
- **The home page's JavaScript budget went from 124.65 to 125.05 KiB.** The turns are needed before the first refresh, so they can't load on demand.

## 2 Jan 2027 · Ordinary sign-in read against the ASVS checklist, and what gate P6 stops
**In short:** gate P6 still fails. What it stops is now split in two: our own demo app, and every other app. Docs only, no code changed.

- **Every item has an answer now:** all 53 of ASVS chapters 6 and 7 at levels 1 and 2, read against the live sign-in code: 30 met, 14 not fully met, 9 that don't apply ([the list](docs/OIDC-PROOF.md#asvs-50-chapters-6-and-7-signing-in-and-sessions-level-2)).
- **P6 in two steps:** Sign in with CKAuth may be switched on for our demo app while 17 named items of ASVS and eight of the RFCs are open, each with a written reason. Any other app waits until the password rules are fixed and seen working on the live site ([the words](docs/specs/07-proof.md#p6-in-two-steps)).
- **Written down:** the ways to sign in side by side, and why an unused session ends after 7 days ([API.md](docs/API.md#ways-to-sign-in)).
- **The launch plan, and the steps for rolling back and restoring,** say when an app other than the demo may be on.
- **Corrected:** the old list said length is the only password rule, but the website also asks for a letter and a number. Four rows about Sign in with CKAuth counted as met and are now "partly met", read against the standards' own words: RFC 9700 4.11.2 and 4.13, and ASVS 9.2.1 and 10.4.1. RFC 9700 4.2.4 now also names the person's photo on the consent screen, which comes from ImageKit.

---

## Lessons
Mistakes and the rules learned from them are kept topic by topic in [LEARNINGS.md](LEARNINGS.md).

## What's next
Plans ("Next up" and "Future scope") are in [ROADMAP.md](ROADMAP.md).
