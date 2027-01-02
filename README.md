<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/ckauth-dark.png">
  <img alt="CKAuth: every sign-in, guarded. Email-confirmed sign-ups, password guessing blocked, new-device alerts." src="docs/brand/ckauth-light.png">
</picture>

# CKAuth

A production-minded authentication API built with **Express 5**, **TypeScript** and **PostgreSQL**.
It handles the full account lifecycle: sign-up with email verification, cookie-based sessions with refresh tokens, password reset and change, and profile avatars stored on ImageKit.

> **Building a frontend against this API?** Go straight to the **[API reference](docs/API.md)**.
> **Deploying?** See **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** (Hostinger VPS, Docker Compose, GitHub Actions).
> **New to auth or web hosting?** The **[glossary](docs/GLOSSARY.md)** explains every term the docs use, and **[DEVLOG](DEVLOG.md)** / **[LEARNINGS](LEARNINGS.md)** tell the story of how this was built and what went wrong.

**Live demo:** [ckauth.chiragdev.com](https://ckauth.chiragdev.com)

### Start here, by what you want to do

| I want to… | Go to |
|---|---|
| Run it on my machine | [Getting started](#getting-started), then [Scripts](#scripts) |
| Call the API from a frontend or app | [docs/API.md](docs/API.md): response format, every endpoint, [rate limits](docs/API.md#rate-limits) |
| Add "Sign in with CKAuth" to another app (not open yet) | [docs/OIDC-GUIDE.md](docs/OIDC-GUIDE.md): quickstarts, every error and limit. [docs/OIDC-LAUNCH.md](docs/OIDC-LAUNCH.md) says what's left before it opens |
| Report a security problem | [SECURITY.md](SECURITY.md): privately, never in a public issue |
| Understand how sign-in works | [How authentication works](#how-authentication-works), then the [glossary](docs/GLOSSARY.md) for any term |
| Change or add code | [CLAUDE.md](CLAUDE.md): where things live, conventions and the security rules every change keeps |
| Deploy, or fix production | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): everyday operations, rollbacks and troubleshooting |
| See what's done and what's next | [DEVLOG.md](DEVLOG.md) (history), [ROADMAP.md](ROADMAP.md) (plans), [known limitations](#known-limitations) |
| Learn from the mistakes | [LEARNINGS.md](LEARNINGS.md): each one as what went wrong → fix → rule |

The repo also contains the **CKAuth web app** in [`frontend/`](frontend/) (React + Vite + Tailwind), which implements every flow in the API.

---

## Features

- **Sign-up and sign-in** with Zod validation and bcrypt password hashing.
- **Email verification** with single-use links that expire after 15 minutes, sent through [Resend](https://resend.com).
- **Session handling** with short-lived access tokens and refresh tokens that are replaced on every use, both stored in `httpOnly` cookies.
- **Password management:** forgot password, reset password and change password.
- **Roles and an admin panel:** every account is a `user` or an `admin`. Admins can search, invite and delete users at `/admin`, after signing in with a password **and a six-digit code from an authenticator app** ([MFA](docs/GLOSSARY.md#sign-in-and-security)); inviting and deleting ask for both again, and so does changing their own email or password. Invited people choose their own password from an emailed link. Admins themselves are made and removed only from the server (`pnpm admin`), never through the website.
- **Activity log:** sign-ins, wrong passwords, password and email changes, deletions and every admin action are recorded in an [audit log](docs/GLOSSARY.md#logs-and-monitoring), each in the same database transaction as the action, and shown to admins at `/admin`. Old events are deleted automatically (90 days for sign-ins, a year for the rest).
- **Structured logs:** the API writes one JSON line per request with a request ID (also returned as `X-Request-Id`), names requests by their route template so one-time tokens never reach the logs, and never logs headers, cookies, bodies or email addresses.
- **Avatar uploads** to [ImageKit](https://imagekit.io). The real file type is checked from the file's contents, and old images are cleaned up automatically, and tried again until they're gone if ImageKit can't be reached.
- **Built with security in mind:**
  - Every token is stored hashed.
  - Responses never reveal whether an email is registered.
  - Sign-in requires a verified email.
  - Database updates are safe when requests arrive at the same time.
  - Rate limits per IP, per email and per user on every endpoint that checks a password, sends an email or uses a single-use token. They're shared through Redis.
  - Password hashing runs off the main thread, so a burst of sign-ins can't stall everyone else.

## Tech stack

| Area | Tools |
|---|---|
| Runtime | Node.js, TypeScript, Express 5 |
| Database | PostgreSQL 17 (Docker), Drizzle ORM |
| Validation | Zod |
| Auth | JSON Web Tokens (`jsonwebtoken`), native `bcrypt` (hashes off the main thread) |
| Rate limiting | `express-rate-limit` with a Redis store (`rate-limit-redis`) |
| Email | Resend |
| File uploads | Multer (in-memory), ImageKit |
| Frontend | React 19, Vite, Tailwind CSS 4, React Router |
| Hosting | Docker Compose on a Hostinger VPS behind a shared Caddy edge proxy (HTTPS), GitHub Actions → GHCR |

---

## Getting started

### Prerequisites

- **Node.js 24**, the version the checks and production run on
- **pnpm**: run `corepack enable` to use the version pinned in `package.json`
- **Docker**, for the local PostgreSQL and Redis
- A **Resend** API key (for emails) and an **ImageKit** private key (for avatars)

### 1. Install dependencies

```bash
pnpm install
```

### 2. Configure environment variables

```bash
cp .env.sample .env
```

Then open `.env` and fill in the values:

| Variable | Required | Description |
|---|---|---|
| `PORT` | No | Port the API listens on. Default: `8080`. |
| `NODE_ENV` | No | `development` or `production`. In production, cookies are sent over HTTPS only. |
| `DATABASE_URL` | Yes | PostgreSQL connection string. The sample value matches `docker-compose.yml`. |
| `ACCESS_TOKEN_SECRET_KEY` | Yes | Secret used to sign access tokens. |
| `REFRESH_TOKEN_SECRET_KEY` | Yes | Secret used to sign refresh tokens. **Must be different** from the access token secret. |
| `ACCESS_TOKEN_EXPIRY` | Yes | Access token lifetime, e.g. `15m`. Always with a unit: a bare number counts as milliseconds. |
| `REFRESH_TOKEN_EXPIRY` | Yes | Refresh token lifetime, e.g. `7d` (what production uses). Always with a unit. |
| `APP_NAME` | No | Product name shown in emails. Default: `CKAuth`. |
| `RESEND_API_KEY` | Yes | Resend API key (starts with `re_`). **The server won't start without it.** |
| `EMAIL_FROM` | Yes | Sender address on a domain verified in Resend, e.g. `"CKAuth <no-reply@yourdomain.com>"`. **The server won't start without it.** No domain is hard-coded, so changing mail domains is a config change. |
| `FRONTEND_URL` | Yes | Base URL of your frontend. Links in emails point here. Default: `http://localhost:3000`. |
| `IMAGEKIT_PRIVATE_KEY` | For avatars | ImageKit private API key. The server starts without it; only avatar uploads fail. |
| `REDIS_URL` | No | Redis for rate-limit counts, e.g. `redis://localhost:6379`. Without it, limits are counted in the process's memory (fine for one local process). |
| `OIDC_ENABLED` | No | Kill switch for Sign in with CKAuth (in progress): only the exact value `true` mounts `/.well-known/*` and `/oauth/*`; unset or anything else leaves them off (a `404`). The test suite sets it to `true`. |
| `OIDC_SIGNING_KEY` | No | Sign in with CKAuth (in progress): the PEM contents of an ES256 (P-256) private key. It signs access tokens, and the ID tokens of apps set to ES256. Missing or wrong, Sign in with CKAuth answers `503`, the log says why, and the rest of the API works. See [docs/OIDC.md](docs/OIDC.md). |
| `OIDC_RSA_SIGNING_KEY` | No | Sign in with CKAuth (in progress): the PEM contents of an RSA private key (2048 to 4096 bits) that signs the ID tokens of apps set to RS256, the default. Needed together with `OIDC_SIGNING_KEY`: missing or wrong, Sign in with CKAuth answers `503` and the rest of the API works. |
| `OIDC_EXTRA_PUBLIC_KEYS` | No | Used only while a signing key is being changed: a one-line JSON list of up to 3 other **public** keys to publish and accept. See [Changing the OIDC signing key](docs/DEPLOYMENT.md#changing-the-oidc-signing-key). |
| `TOTP_ENCRYPTION_KEY` | For admins | Encrypts the admins' authenticator secrets: 64 hexadecimal characters, `openssl rand -hex 32`. Missing or wrong, the API still starts and ordinary people sign in, but admins with a second factor can't, and `/admin` can't be opened. See [The second factor of an admin](docs/DEPLOYMENT.md#the-second-factor-of-an-admin). |
| `API_DB_PASSWORD` | Production | Password for the limited `ckauth_api` database role, set by the migrator (at least 32 hex characters, `openssl rand -hex 32`). Not needed locally, where the API uses `DATABASE_URL`'s owner. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). |
| `MAIL_TRANSPORT` | Tests | Set to `memory` by the test suite, so no email leaves the machine and a test reads the link from the outbox. Leave it unset otherwise. |
| `LOG_LEVEL` | No | How much the API logs: `debug`, `info`, `warn` or `error`. Default: `info`. The API always writes JSON lines; `pnpm dev` pipes them through pino-pretty so they're readable in a terminal. |

Generate strong JWT secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

### 3. Start the database and run migrations

```bash
pnpm db:up        # starts PostgreSQL and Redis in Docker
pnpm db:migrate   # creates the tables
```

### 4. Run the server

```bash
pnpm dev
```

The API is now running at `http://localhost:8080`. A quick check:

```bash
curl http://localhost:8080/
# {"message":"Express Application is running"}
```

### 5. Run the frontend

```bash
cd frontend
pnpm install
pnpm dev
```

Open `http://localhost:3000`. The Vite dev server proxies `/api/*` to the API on port 8080 (stripping `/api`), exactly like Caddy does in production. Keep `FRONTEND_URL=http://localhost:3000` in `.env` so email links open this app.

---

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Compiles in watch mode and restarts the server on every change. |
| `pnpm build` | Compiles TypeScript to `dist/`. Also the project's type check. |
| `pnpm start` | Runs the compiled server from `dist/`. |
| `pnpm db:up` / `pnpm db:down` | Starts / stops the PostgreSQL and Redis containers. |
| `pnpm db:generate` | Creates a new migration after you change `src/db/schema.ts`. |
| `pnpm db:migrate` | Applies pending migrations to the database. |
| `pnpm db:migrate:prod` | Applies migrations with Drizzle's runtime migrator (`dist/db/migrate.js`); used by deploys. |
| `pnpm admin <command>` | Manages roles from the command line, after `pnpm build`: `role <email> <user\|admin>`, `delete <email>`, `admins`, `mfa <email>`. To open `/admin` locally: set `TOTP_ENCRYPTION_KEY`, run `pnpm admin role you@example.com admin`, then `pnpm admin mfa you@example.com`, and sign in again with the code. |
| `pnpm seed:activity` | Development only, after `pnpm build`: adds six fake users (`@seed.example.com`) and a month of activity-log events, so `/admin` has something to show. `--clear` removes them. Refuses to run when `NODE_ENV=production`. |
| `pnpm drizzle:studio` | Opens Drizzle Studio to browse the database. |
| `pnpm test:coverage` | Runs the tests and fails if coverage drops below 95% of lines, 83% of branches or 85% of functions. CI runs this before every API deploy. |
| `pnpm test` | Runs the test suite (its last line gives the count, plus a to-do for each known gap a test can describe; under a minute, 27 Dec 2026). Needs Postgres running (`pnpm db:up`); it runs four files at a time, each on its own database, created for you (`ckauth_test_1` to `_4`), so your development data is never touched. |
| `pnpm test:only <names>` | Runs only some test files with the same setup as `pnpm test`, e.g. `pnpm test:only admin session`. |
| `pnpm test:types` | Type checks the tests (the runner itself skips type checking). |
| `cd frontend && pnpm test` | The frontend's unit tests (form rules, error messages, the API client's refresh). |
| `pnpm e2e` | Browser end-to-end tests (Playwright): builds the API and the frontend, then drives a real browser through sign-up and sign-in on Chromium, Firefox and a phone-sized Chromium (WebKit too, once its system libraries are installed with `sudo pnpm exec playwright install-deps webkit`). Needs Postgres running; uses its own `ckauth_e2e` database, port 8090 for the API and 4180 for the site. First time: `pnpm exec playwright install`. |
| `pnpm perf` | Measures the live site (page-load times on desktop and a phone on slow 4G, plus API round trips) and appends one line to `perf-data/results.jsonl`. Read-only against production; the weekly GitHub workflow runs it. |
| `pnpm perf:report` | Prints the latest measurement against the previous one, with trend charts, as Markdown. |
| `pnpm check:pr` | Every check a branch must pass before a pull request: both builds, unused code (knip), known vulnerabilities (`pnpm audit`), the tests, SEO, speed and security of the built site, repo rules (secrets, security rules, files that change together) and links between docs. |
| `pnpm brand:images` | Renders the brand SVGs to PNG: the link-preview image, the app icons, this README's banner and the social profile kit. The [brand guide](docs/BRAND.md) lists every file and where it's used. |
| `pnpm docs:artifact` | Bundles every doc into one searchable page (`.docs-artifact/ckauth-docs.html`), warns about broken links between docs, and compares the docs with the last published copy: it says whether to republish now (README or API.md changed, or something changed 3+ days ago), later, or not at all. `--published` records a publish. |

**Tests:** integration tests send real HTTP requests to the app and check the database afterwards; unit tests check single functions. Emails aren't sent during tests: they're kept in memory, and a test reads the verification or reset link from there, just as a user would click it. To run only some files: `pnpm test:only admin session` (runs `test/admin.test.ts` and `test/session.test.ts` with the same setup as `pnpm test`). Don't run a test file with `tsx --test` directly: it skips that setup and would wipe the development database.

**Changing the database schema:** edit `src/db/schema.ts` → `pnpm db:generate` → review the SQL in `drizzle/` → `pnpm db:migrate` → commit the schema and the migration together.

---

## Project structure

```
src/
├── index.ts                    # Entry point: starts the HTTP server
├── app/
│   ├── index.ts                # Express app: middleware, routes, error handler
│   ├── auth/
│   │   ├── routes.ts           # Endpoint → middleware → controller wiring
│   │   ├── controller.ts       # Request handlers (AuthController)
│   │   ├── models.ts           # Zod schemas for request bodies
│   │   ├── middleware.ts       # authenticateToken (reads the access token cookie), authorizeRoles
│   │   └── utils/              # JWT helpers, cookie options, frontend URL, user roles
│   ├── mail/                   # Sends every email, saves the ones that fail and tries again
│   ├── photos/                 # Deletes photos nobody uses any more, and tries again when ImageKit fails
│   ├── admin/                  # /admin endpoints: stats, list, add and delete users, activity log (admins only)
│   └── middlewares/
│       ├── error-handler.ts    # Turns errors into JSON responses
│       ├── rate-limit.ts       # Rate limiters, shared through Redis
│       ├── request-logger.ts   # One structured log line per request, plus the X-Request-Id header
│       └── upload-multer.ts    # Avatar upload parsing and validation
├── scripts/
│   ├── manage-users.ts         # `pnpm admin`: make, demote or delete admins and set up their second factor, from the server
│   ├── oidc-public-key.ts      # Prints the public half of an OIDC signing key, to change keys safely
│   └── seed-activity.ts        # `pnpm seed:activity`: fake activity for local development
├── db/
│   ├── index.ts                # Drizzle database client
│   ├── migrate.ts              # Runtime migrator used in production
│   └── schema.ts               # Table definitions
└── utils/
    ├── api-error.ts            # ApiError: errors with an HTTP status
    ├── api-response.ts         # ApiResponse: consistent success responses
    ├── logger.ts               # The pino logger: JSON lines, LOG_LEVEL, redaction
    ├── mail.ts                 # Email sending and templates
    └── imagekit.ts             # ImageKit upload and delete
test/                           # Test suite: one file per area, helpers, test database setup
scripts/check-pr.js             # `pnpm check:pr`: runs every pre-PR check (rules in scripts/check-repo.js, frontend/scripts/check-dist.js)
drizzle/                        # Generated SQL migrations
docs/API.md                     # API reference
docs/OIDC-GUIDE.md              # For developers adding Sign in with CKAuth to their app
docs/DEPLOYMENT.md              # Production setup, deploys, rollbacks, backups
Dockerfile                      # API image
frontend/                       # React app; frontend/Dockerfile + Caddyfile build the web image (internal static server)
deploy/                         # CKAuth compose stack, deploy script, site config, env templates, VPS setup, repair SQL for after a restore
deploy/edge/                    # Shared Caddy proxy for every site on the VPS (owns 80/443)
.github/workflows/              # api.yml and web.yml build and deploy independently via deploy.yml
```

---

## How authentication works

1. **Sign up.** The user is created as *unverified* and receives a verification email.
2. **Verify.** The email link opens your frontend's `/verify-email?token=…` page. The user enters their password, and the frontend sends it to the API with the token. Asking for the password proves that the person who owns the inbox is the same person who signed up, so a successful verification also signs the user in.
3. **Sign in.** Only verified users can sign in. Signing in (or verifying) sets two `httpOnly` cookies:
   - `access_token`: short-lived, sent with every request.
   - `refresh_token`: longer-lived, used only to get a new access token.

   A third cookie, `known_browser`, remembers that this browser has signed in to this account before. It isn't a session: it only gives that browser its own count of wrong passwords, so other people's guesses don't use it up.
4. **Refresh.** When the access token expires, call `/auth/refresh`. Both tokens are replaced, and the old refresh token stops working. If an old one comes back later, someone else may be holding a copy, so its session ends (**reuse detection**). The owner is emailed too, unless it came from the same browser and address.
5. **Log out**, or reset or change the password, to end sessions:
   - Logging out ends the current session.
   - A password reset signs out every device.
   - A password change signs out every device except the current one.

Cookies are `httpOnly` and `SameSite=Lax`, and `Secure` in production. Frontend code never reads or stores tokens itself.

Two consequences:
- **Deploy the frontend and API on the same site.** Browsers don't send `Lax` cookies across different sites. Production uses one origin: `ckauth.chiragdev.com` serves the app and `ckauth.chiragdev.com/api/*` is proxied to the API.
- **Ending a session takes effect at once.** Each access token names its session, and every protected request checks that the session still exists, so both tokens stop working on the next request.

## Security notes

- Passwords are hashed with bcrypt. Refresh, verification and reset tokens are stored as SHA-256 hashes, so a database leak does not expose working tokens.
- Sign-up, sign-in and forgot-password give the same response whether or not an account exists, so the API can't be used to find out which emails are registered.
- Uploaded avatars are checked by their file contents, not the type the client claims. Files are stored under random names, so URLs don't expose user IDs.

### Known limitations

The one list of known gaps; other docs link here. These are planned but not done yet. The ones a test can describe (the JSON errors) are also a `test.todo` in `test/known-gaps.test.ts`, so every test run names them.

- **CORS only for Sign in with CKAuth.** CORS (cross-origin resource sharing) is what lets a page on another site call an API. `/oauth/token`, `/oauth/userinfo` and `/oauth/revoke` allow the origins an app registered ([API.md](docs/API.md#calling-from-a-browser-cors)); the account API (`/auth`, `/admin`) has none, so a frontend for it must be served from the same origin, as the bundled one is.
- **Malformed or oversized (over 50 KB) JSON bodies return `500`** instead of `400`/`413`, because the error handler only recognises `ApiError` (the JSON parser's own errors carry `status` 400/413).
- **Rate limits fail open.** If Redis is unreachable, requests pass (`passOnStoreError`) and the error is logged; `disableOfflineQueue` makes that immediate (without it, every limited request waited about 5 s). A Redis that is connected but frozen isn't covered: a limited request waits for its answer. The API does notice it: every 30 seconds it sends Redis a `PING` ("are you there?"), and logs `redis not answering` if no answer comes within 5. See `test/redis-down.test.ts` and `test/redis-watch.test.ts`.
- **A new browser can be mistaken for a known one.** The "New sign-in" email is skipped when the account already has a live session with the same user agent, and two people's browsers can send identical ones. So a sign-in from someone else's matching Chrome may send no email. It still appears in the device list and the activity log.
- **A bounced email isn't noticed.** An email Resend can't take is tried again (a link for about 3 minutes, a security notice for 22 hours), and a lost security notice is an error in the logs. But an email that Resend accepted and the inbox then refused looks like a sent one. A restart between an action and the first try at its email also loses that email.
- **Only admins have MFA** (multi-factor authentication: a six-digit code as well as the password). Ordinary users can't turn it on yet. A code can still be passed on by a fake sign-in page while it's still accepted (30 seconds, plus one step early or late for clocks that are off); passkeys would stop that, and aren't built. Someone who knows an admin's password can keep the code entry locked, 15 minutes at a time, until the password is changed.
- **Password rules are older than today's advice.** The API accepts six characters (OWASP ASVS asks for eight). The website asks for eight, but also for a letter and a number, a kind of rule ASVS advises against. A new password isn't checked against lists of leaked ones, or for easy guesses such as the product's name.
- **Only the first 72 bytes of a password count.** That is bcrypt's limit. The check allows 72 *characters*, and a Hindi letter or an emoji takes 3 or 4 bytes, so the end of a long password in those scripts is ignored.
- **A session in regular use never has to end.** Each renewal extends it, with no longest lifetime after which the password is asked again. The device list and "sign out other devices" are the way to end one.
- **The API starts with a weak or missing cookie secret.** `ACCESS_TOKEN_SECRET_KEY` and `REFRESH_TOKEN_SECRET_KEY` aren't checked at start, for length or for being different from each other.
- **The session cookies have no `__Host-` prefix**, which would stop other sites on the same parent domain from setting them. The Sign in with CKAuth cookie already has it.
- **The limits on guessing still leave room for nuisance.** Counted from many network addresses, one account takes 20 wrong passwords in 15 minutes from browsers it doesn't know; after that, a browser that isn't known waits, and so it does behind an address someone else has used up. A browser that has signed in with the current password is counted apart: it has 5 wrong tries of its own, and all such browsers share 20, so someone who has that password, or a copied session, can still hold them up until it's changed. One inbox can get up to 12 password-reset emails an hour if they're asked for from several addresses ([the limits](docs/API.md#rate-limits)).
- **Admins can't sign someone out.** They can delete an ordinary account, but not end its sessions and keep it. The owner can, from the device list or by resetting the password. Signing out other devices doesn't ask for the password.
- **An email change has no undo link.** The old address is told about it, but can't cancel it from that email.
- **A copied session isn't always noticed.** It's found when a replaced refresh token comes back. If the owner stays away longer than a refresh token lives, nothing comes back. And no email is sent when the copy is used from the same network address with the same browser name; the activity log still records it.
- **Forgot-password and resend-verification answer before they do anything,** so they say `200` even if the database then fails. The log line is what shows it. A restart at that moment can lose the email too.
- **Browser end-to-end tests cover only sign-up, sign-in (with an admin's code), changing the email or password, and Sign in with CKAuth (its dashboard card and the admin's Apps page included) so far**, and aren't in CI yet. The rest of the app (the rest of the dashboard, password reset, inviting and deleting as an admin) is covered by the API tests and by hand.
- **Sign in with CKAuth isn't fully conformant with OpenID Connect.** It requires PKCE of every app and refuses a client secret in the request body, so it can't be certified. For its launch, one gate fails and two wait for a staging server: [docs/OIDC-PROOF.md](docs/OIDC-PROOF.md#the-gates).
- **SEO and traffic:** the full list, with test IDs and the score, is in [docs/SEO-AUDIT.md](docs/SEO-AUDIT.md). The prerendered footer year is the build year until the browser re-renders it.

---

## Further reading

- **[docs/API.md](docs/API.md):** every endpoint, with requests, responses and errors.
- **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md):** production setup, deploying, rolling back and backups.
- **[docs/OIDC-GUIDE.md](docs/OIDC-GUIDE.md)** and **[docs/OIDC-LAUNCH.md](docs/OIDC-LAUNCH.md):** Sign in with CKAuth, for an app's developer and for its launch.
- **[SECURITY.md](SECURITY.md):** how to report a security problem.
- **[docs/VPS-ACCESS.md](docs/VPS-ACCESS.md):** first-time SSH and GitHub setup for the VPS.
- **[DEVLOG.md](DEVLOG.md):** how the project was built, step by step.
- **[ROADMAP.md](ROADMAP.md):** what's planned next.
- **[LEARNINGS.md](LEARNINGS.md):** mistakes made along the way, and the rules learned from them.

## License

CKAuth is open source under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0). In short:

- You may use, study, change and self-host it, including commercially.
- If you distribute it, or let people use a changed version over a network, you must offer them that version's source code under the same license.

The [LICENSE](LICENSE) file is what applies; this summary isn't legal advice. The license covers the code, not the CKAuth name or crest: please give a changed version its own name and logo. Copyright © 2026 Chirag Arora.
