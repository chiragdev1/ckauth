# Deploying CKAuth

This guide takes you from an empty Hostinger VPS to CKAuth running at **`https://ckauth.chiragdev.com`**, with every push to `main` deploying itself. It's written for someone doing this for the first time. Follow the steps in order, and don't skip the **✅ Check** at the end of each one. Each check catches its step's mistakes while they're still easy to fix. Terms such as VPS, container, reverse proxy and DNS record are defined in the [glossary](GLOSSARY.md).

**Time:** about 1–2 hours the first time, most of it waiting for DNS.

---

## Contents

- [How to read this guide](#how-to-read-this-guide)
- [Part A: How it works](#part-a-how-it-works)
- **[Part B: First-time setup](#part-b-first-time-setup)**
  1. [Collect what you need](#step-1-collect-what-you-need)
  2. [Point the domain at the VPS](#step-2-point-the-domain-at-the-vps)
  3. [Prepare the VPS and SSH access](#step-3-prepare-the-vps-and-ssh-access)
  4. [Start the shared web proxy](#step-4-start-the-shared-web-proxy)
  5. [Set up email sending](#step-5-set-up-email-sending)
  6. [Create the settings files on the VPS](#step-6-create-the-settings-files-on-the-vps)
  7. [Connect GitHub to the VPS](#step-7-connect-github-to-the-vps)
  8. [First deploy](#step-8-first-deploy)
  9. [Check everything works](#step-9-check-everything-works)
  10. [Turn on backups](#step-10-turn-on-backups)
  11. [Turn on uptime checks](#step-11-turn-on-uptime-checks)
- **[Part C: Everyday operations](#part-c-everyday-operations)**: deploying, rolling back, settings, **changing the email domain**, secrets, **Sign in with CKAuth's runbooks**, migrations, **admins**, logs, restoring, other sites, **resource budget and capacity**, server updates
- [Part D: Troubleshooting](#part-d-troubleshooting)
- [Part E: Reference](#part-e-reference)

---

## How to read this guide

**Where each command runs:**

| Label | Means |
|---|---|
| 💻 **laptop** | A terminal on your own computer, in the repo folder unless it says otherwise |
| 🖥️ **VPS** | A terminal logged in to the server (`ssh vps`) |
| 🌐 **browser** | A website: hPanel, GitHub, Resend, your DNS provider |

**Placeholders.** Replace these with your own values everywhere they appear:

| Placeholder | Means | Where to find yours |
|---|---|---|
| `203.0.113.10` | The VPS's IP address. This is a documentation-only address and never a real server. | hPanel → VPS → Overview |
| `ckauth.chiragdev.com` | The address of the app | Your choice (already set in the repo) |
| `yourdomain.com` in email addresses | The domain emails are sent from | Whatever you verify in Resend ([step 5](#step-5-set-up-email-sending)) |

**Commands** in code blocks are meant to be copied whole. Lines starting with `#` are explanations; the shell ignores them.

---

## Part A: How it works

You'll understand the steps better if you know what you're building.

### The big picture

```
  Visitor's browser
        │  https://ckauth.chiragdev.com/...
        ▼
┌─────────────────────────── VPS (Hostinger KVM 2, Ubuntu 24.04) ───────────────────────────┐
│                                                                                           │
│   ┌────────────────────────────────────────────┐                                          │
│   │  edge  (Caddy)               /opt/edge     │  The only thing the internet can reach   │
│   │  ports 80 + 443, HTTPS certificates        │  (ports 80/443). Serves EVERY site on    │
│   │  sites/ckauth.caddy, sites/…other sites    │  this VPS, one file per site.            │
│   └───────────┬───────────────────────┬────────┘                                          │
│     /api/*    │ (prefix stripped)     │  everything else        "edge" network            │
│   ┌───────────▼──────────┐  ┌─────────▼──────────┐                                        │
│   │ ckauth-api (Express) │  │ ckauth-web (Caddy) │                    /opt/ckauth         │
│   │ :8080                │  │ :8080, the React   │                                        │
│   └───────────┬──────────┘  │ app's files        │                                        │
│               │             └────────────────────┘                                        │
│               │ "internal" network (CKAuth only)                                          │
│   ┌───────────▼──────────┐  ┌──────────────────────┐                                      │
│   │ db (Postgres 17)     │  │ redis (rate limits)  │  Not reachable from the internet       │
│   └──────────────────────┘  └──────────────────────┘  or from other sites.                  │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

### What happens on a request

1. The browser asks for `https://ckauth.chiragdev.com/sign-in`. The **edge** proxy handles HTTPS and passes the request to **ckauth-web**, which returns the React app.
2. The app calls `https://ckauth.chiragdev.com/api/auth/sign-in`. The edge strips `/api` and passes `/auth/sign-in` to **ckauth-api**.
3. The API checks the sign-in hasn't hit a rate limit (counts kept in **redis**), checks the password in **db**, and sets the session cookies.

Because the app and the API share **one address**, the session cookies just work: no CORS, no cross-site cookie problems.

Seven more addresses go to the API without `/api`: `/.well-known/openid-configuration`, `/.well-known/jwks.json` and `/oauth/authorize`, `/token`, `/userinfo`, `/revoke` and `/logout`. Their standards fix them. While `OIDC_ENABLED` is off, all seven answer `404`; the check after each deploy says whether Sign in with CKAuth is on or off, and fails if only some of them answer.

### What happens on a deploy

```
 git push to main ─▶ GitHub Actions ─▶ build & check ─▶ Docker image ─▶ GHCR (image storage)
                                                                             │
                     VPS ◀── SSH: "pull image <sha>, migrate, restart" ◀─────┘
```

- **Two independent pipelines.** Changing `frontend/` deploys only the web app; changing the backend deploys only the API. One never restarts the other.
- **Every build is tagged with its git commit SHA** (a 40-character id like `8122a86…`). Rolling back means "run the image with the old SHA".
- **The VPS never builds code.** It only downloads ready images, and it holds no source code.

### Who logs in to the VPS

| User | Used by | Can |
|---|---|---|
| `chirag` | You | `sudo` (asks for your password), Docker |
| `deploy` | GitHub Actions only | Docker, `/opt/ckauth`, `/opt/edge`. **No `sudo`.** |
| `root` | Nobody | SSH login is turned off |

`/opt/ckauth` and `/opt/edge` belong to the **`deploy` group**, and `chirag` is a member. Both of you can edit the files there, and nobody else can read them.

---

## Part B: First-time setup

### Step 1: Collect what you need

**Accounts:**

- [ ] **Hostinger** VPS (KVM 2), with access to hPanel
- [ ] Access to the **DNS settings** for `chiragdev.com` (Hostinger, Cloudflare, or wherever you bought it)
- [ ] **GitHub**, with admin rights on `chiragdev1/ckauth`
- [ ] **Resend** (<https://resend.com>), for email
- [ ] **ImageKit** (<https://imagekit.io>), for profile pictures (optional; the app works without it)

**On your laptop:** `ssh` and `git`. On Linux and macOS they're already installed. Check with `ssh -V` and `git --version`.

**The code must be on GitHub.** The workflows only run from `main`, so first merge the branch that added deployment (`feat/deploy-and-frontend`). Don't merge until you reach [step 8](#step-8-first-deploy). Merging triggers a deploy, and the deploy needs steps 2–7 in place.

> 💡 **Keep notes as you go.** Open a password manager or a private note and record: the VPS IP, the `chirag` sudo password, and each secret you generate. You'll need them again.

---

### Step 2: Point the domain at the VPS

**What:** tell the internet that `ckauth.chiragdev.com` lives at your VPS's IP.
**Why:** browsers find your server through DNS, and the proxy can only get an HTTPS certificate once DNS points at it.

🌐 **browser**, in the DNS settings for `chiragdev.com` (on Hostinger: hPanel → Domains → `chiragdev.com` → DNS / Nameservers), **add a record**:

| Field | Value |
|---|---|
| Type | `A` |
| Name / Host | `ckauth` (just the part before `.chiragdev.com`) |
| Points to / Value | `203.0.113.10` (your VPS IP) |
| TTL | Leave the default (or 300 / 5 minutes) |

If your VPS also has an IPv6 address (hPanel → VPS → Overview), add a second record with **Type `AAAA`** and the IPv6 address.

> **On Cloudflare?** Set the record's proxy status to **DNS only** (grey cloud). The orange cloud stops Caddy from getting its certificate. You can turn it on later.

**✅ Check** 💻 laptop. DNS can take from a few minutes up to a couple of hours to spread. Repeat until you see your IP:

```bash
dig +short ckauth.chiragdev.com
# 203.0.113.10       ← must be your VPS IP
```

No `dig`? Use `nslookup ckauth.chiragdev.com`, or <https://dnschecker.org>. You can carry on with steps 3–7 while you wait.

---

### Step 3: Prepare the VPS and SSH access

**What:** secure the fresh server, install Docker, create your users, and set up passwordless SSH from your laptop.
**Why:** a new VPS lets root log in with a password, which is the first thing attackers try. After this step, only your key works.

Follow **[VPS-ACCESS.md, Part 1](VPS-ACCESS.md#part-1-ssh-from-your-laptop-to-the-vps)** (10–15 minutes). In short:

1. 💻 Create an SSH key on your laptop and 🌐 add it in hPanel.
2. 💻 Copy `deploy/setup-vps.sh` to the server and run it as root. It asks you to choose a password for `chirag`.
3. 💻 Test `ssh chirag@203.0.113.10` in a **new** terminal **before** closing the root one.
4. 💻 Add the `Host vps` shortcut, so from then on it's just `ssh vps`.

What the script does: installs Docker and git; creates `chirag` and `deploy`; creates `/opt/edge` and `/opt/ckauth`; opens only ports 22 (SSH), 80 and 443 in the firewall; enables automatic security updates and `fail2ban` (which blocks IPs that keep failing to log in); and turns off root and password logins.

> ⚠️ **Already running a website on this VPS** (nginx, Apache, another Caddy)? It holds ports 80/443, and the next step will fail. Stop it first (`sudo systemctl disable --now nginx`), and later move its sites into `/opt/edge/sites/` ([see Part C](#adding-another-site-to-the-vps)).

**✅ Check** 💻 laptop:

```bash
ssh -t vps 'id && docker --version && sudo ufw status | head -8'
# uid=…(chirag) … groups=…(sudo),…(docker),…(deploy)
# Docker version 2x.x.x …
# Status: active … 22/tcp (OpenSSH), 80/tcp, 443/tcp ALLOW
```

---

### Step 4: Start the shared web proxy

**What:** start **edge**, the Caddy container that owns ports 80/443 and gets HTTPS certificates for every site on this VPS.
**Why:** CKAuth's containers have no public ports. Everything reaches them through the edge proxy.

💻 laptop, from the repo folder. This copies the proxy's files and CKAuth's site file to the server:

```bash
scp deploy/edge/compose.yml deploy/edge/Caddyfile vps:/opt/edge/
scp deploy/ckauth.caddy vps:/opt/edge/sites/
```

🖥️ VPS (`ssh vps`):

```bash
cd /opt/edge
# optional: the address Let's Encrypt emails if a certificate is about to expire
# (default admin@chiragdev.com; use a real inbox, Let's Encrypt rejects example.com)
echo "ACME_EMAIL=<your real email>" > .env
docker compose up -d
docker compose logs -f caddy
```

Watch the logs for a line containing `certificate obtained successfully` for `ckauth.chiragdev.com`, then press **Ctrl+C** to stop watching. The container keeps running.

> If the logs show `NXDOMAIN`, `timeout during connect` or `no valid A records`, DNS isn't ready yet (step 2). Caddy keeps retrying on its own, so wait and check the logs again.

**✅ Check** 💻 laptop:

```bash
curl -sI https://ckauth.chiragdev.com | head -1
# HTTP/2 502        ← correct for now: HTTPS works, the app just isn't deployed yet
```

A **502** is a success here. A certificate error means DNS or ports 80/443 aren't right yet.

---

### Step 5: Set up email sending

**What:** let Resend send emails (verification, password reset, welcome) from an address on a domain you own.
**Why:** email providers reject mail from domains that haven't proven the sender is allowed. Resend proves it with DNS records.

> **The email domain is just a setting.** It lives in one line of `api.env` (`EMAIL_FROM`), and no domain is written into the code. You can start with a domain you've already verified (e.g. `dsaden.com`) and move to another later ([Part C: Changing the email domain](#changing-the-email-domain)).

**If your domain is already verified in Resend** (🌐 <https://resend.com/domains> shows it as **Verified**), skip to *API key* below.

**Verify a domain:**

1. 🌐 Resend → **Domains → Add domain**. Enter the domain, e.g. `chiragdev.com`. A subdomain such as `mail.chiragdev.com` keeps email reputation separate from your website, but either works.
2. Resend shows 3–4 DNS records (**MX**, **TXT** for SPF, **TXT** for DKIM, and often **TXT** for DMARC). 🌐 Add each one in your DNS settings, exactly as shown, the same way as in step 2.
3. 🌐 Back in Resend, click **Verify**. It can take a few minutes, up to a few hours.

**API key:** 🌐 Resend → **API Keys → Create API key**. Name it `ckauth-production` and give it **Sending access** only, restricted to your domain if offered. Copy the key (it starts with `re_`); Resend shows it only once.

**✅ Check:** the domain shows **Verified** in Resend, and you've saved the API key in your notes.

---

### Step 6: Create the settings files on the VPS

**What:** create the two files that hold CKAuth's settings and secrets on the server.
**Why:** secrets never go in git. They live only on the server, readable only by their owner.

| File | Read by | Holds |
|---|---|---|
| `/opt/ckauth/.env` | Docker Compose | The domain, database password, and which version is running |
| `/opt/ckauth/api.env` | The API | Session secrets, email and ImageKit keys |

**6a. Generate the secrets.** 🖥️ VPS. Run this four times, and save each output in your notes with its label:

```bash
openssl rand -hex 32      # → POSTGRES_PASSWORD
openssl rand -hex 32      # → API_DB_PASSWORD            (must differ from the one above)
openssl rand -hex 64      # → ACCESS_TOKEN_SECRET_KEY
openssl rand -hex 64      # → REFRESH_TOKEN_SECRET_KEY   (must differ from the one above)
```

Use **new** values. Never reuse the ones from your laptop's `.env`.

**6b. Create `.env`.** 🖥️ VPS:

```bash
cd /opt/ckauth
nano .env
```

Paste this, and put your two database passwords after `POSTGRES_PASSWORD=` and `API_DB_PASSWORD=`:

```bash
DOMAIN=ckauth.chiragdev.com
POSTGRES_PASSWORD=<paste the 64-character value from 6a>
API_DB_PASSWORD=<paste the other 64-character value from 6a>
API_TAG=latest
WEB_TAG=latest
```

Save with **Ctrl+O, Enter**, and exit with **Ctrl+X**. Leave `API_TAG` and `WEB_TAG` as they are; deploys update them.

> **Two database passwords, two roles.** `POSTGRES_PASSWORD` belongs to `ckauth`, the database's owner, used only by migrations, backups and you. `API_DB_PASSWORD` belongs to `ckauth_api`, the [role](GLOSSARY.md#database) the API connects as: it can read and write the tables, but can only add to the activity log, never edit or delete it. So a leaked API password, or an attacker running code in the API container, can't erase the record of what they did. Every deploy's migrate step creates `ckauth_api` if it's missing and sets its password from `.env`.

> ⚠️ **`POSTGRES_PASSWORD` is fixed after the first deploy.** Postgres stores it when the database is first created. Changing it later in `.env` alone breaks the connection ([how to change it](#rotating-secrets)).

**6c. Create `api.env`.** 💻 laptop: open `deploy/api.env.sample` in the repo. It explains every line. Then 🖥️ VPS:

```bash
nano api.env
```

Paste the sample's contents and fill in each empty value:

| Setting | Value |
|---|---|
| `ACCESS_TOKEN_SECRET_KEY` / `REFRESH_TOKEN_SECRET_KEY` | From 6a |
| `TOTP_ENCRYPTION_KEY` | From `openssl rand -hex 32`; save it in your password manager too. It encrypts the admins' authenticator secrets in the database, so a copy of the database alone doesn't reveal them (the off-site backup holds this file too, and is itself encrypted). Without it nobody can open `/admin` ([The second factor of an admin](#the-second-factor-of-an-admin)) |
| `RESEND_API_KEY` | From step 5 |
| `EMAIL_FROM` | `CKAuth <no-reply@yourdomain.com>`, using your **Resend-verified** domain |
| `IMAGEKIT_PRIVATE_KEY` | From ImageKit → Developer → API keys, or leave empty to run without avatars |
| `OIDC_ENABLED` | Leave `false`. This **kill switch** (a setting that turns a feature off without a code change) keeps Sign in with CKAuth unmounted while it's built; only the exact value `true` turns it on. It changes at the Beta launch ([docs/OIDC.md](OIDC.md)) |
| `OIDC_SIGNING_KEY` | Sign in with CKAuth's **ES256** private key (ES256 is a signature made with elliptic curves). It signs every access token, and the **id tokens** (the signed note that tells another site who signed in) of apps set to ES256. Make it on the VPS with `openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 \| awk 'NF {printf "%s\\n", $0}'` and paste the single line it prints (the `\n`s are the PEM file's line breaks, which the API restores). ES256 (P-256) only; another curve is refused. Can stay empty while `OIDC_ENABLED` is off |
| `OIDC_RSA_SIGNING_KEY` | The second private key, **RS256** (a signature made with RSA), for the id tokens of apps set to RS256, the default for a new app. Make it on the VPS with `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 \| awk 'NF {printf "%s\\n", $0}'` and paste the single line. RSA of 2048 to 4096 bits with exponent 65537 (a fixed number inside the key, which this command sets). Sign in with CKAuth needs **both** keys: with either missing or wrong it answers `503`, and the rest of CKAuth works. Can stay empty while `OIDC_ENABLED` is off |
| `OIDC_EXTRA_PUBLIC_KEYS` | Leave empty. Used only while [changing a signing key](#changing-the-oidc-signing-key) |

**6d. Lock both files** so only the `deploy` group (you and GitHub Actions) can read them. 🖥️ VPS:

```bash
chmod 660 .env api.env
```

**✅ Check** 🖥️ VPS. Each command should print nothing:

```bash
cd /opt/ckauth
grep -E '^[A-Z_]+=$' .env api.env | grep -vE 'IMAGEKIT|OIDC_'     # lists any setting you left empty
ls -l .env api.env | grep -v -- '-rw-rw---- .* deploy'   # lists any file that isn't locked to the deploy group
```

---

### Step 7: Connect GitHub to the VPS

**What:** give GitHub Actions its own SSH key to the `deploy` user, and store everything it needs as encrypted GitHub secrets.
**Why:** this is how pushes to `main` become deploys, without your personal key or password ever leaving your laptop.

**7a. Create the deploy key.** Follow **[VPS-ACCESS.md, Part 3](VPS-ACCESS.md#part-3-github-actions--vps)**. You'll end up with a private key and a `known_hosts` line.

**7b. Create the `production` environment.** 🌐 GitHub → `chiragdev1/ckauth` → **Settings → Environments → New environment** → name it exactly `production` → **Configure environment**.

**7c. Add the secrets.** On that page, under **Environment secrets**, choose **Add secret** for each of these:

| Name | Value |
|---|---|
| `VPS_HOST` | `203.0.113.10` (your VPS IP) |
| `VPS_USER` | `deploy` |
| `VPS_SSH_KEY` | Output of `cat ~/.ssh/ckauth_deploy`, **all** of it, including the `-----BEGIN…` and `-----END…` lines |
| `VPS_KNOWN_HOSTS` | The line from `ssh-keyscan -t ed25519 203.0.113.10` |

**7d. Add the variable.** Under **Environment variables**, choose **Add variable**:

| Name | Value |
|---|---|
| `DOMAIN` | `ckauth.chiragdev.com` |

**7e. Optional, recommended: approve each deploy.** Tick **Required reviewers** and add yourself. Every deploy then waits for you to click **Approve** in the Actions tab. Also set **Deployment branches and tags** to **Selected branches and tags** with `main` only: the deploy job refuses other branches itself, but a branch can change its own copy of the workflow, and can't change this setting.

**✅ Check:** the `production` environment shows 4 secrets and 1 variable. 💻 laptop:

```bash
ssh -i ~/.ssh/ckauth_deploy deploy@203.0.113.10 'ls /opt/ckauth'
# api.env          ← the deploy user can log in and see the app folder
```

---

### Step 8: First deploy

**What:** merge the code to `main`, which triggers both pipelines for the first time.

1. 💻 laptop: push your branch, if you haven't already (`git push -u origin feat/deploy-and-frontend`).
2. 🌐 GitHub: open a **pull request** from `feat/deploy-and-frontend` to `main`. The **API** and **Web** checks run on it. Wait for both to go green, then click **Merge**.
3. 🌐 GitHub → **Actions**: two runs start, **API** and **Web**. Each goes through `check → image → deploy`. They deploy one at a time, in either order.
4. If you turned on required reviewers, click each run → **Review deployments** → **Approve**.

Each **deploy** job:

1. Copies `compose.yml`, `ckauth.caddy`, `deploy.sh` and `backup.sh` to `/opt/ckauth`.
2. Downloads the new image.
3. API only: starts Postgres and applies database migrations. On the first deploy this creates all the tables.
4. Starts the new container and waits until its health check passes.
5. Records the version in `.env`.
6. Checks the new site file inside the running edge proxy (`caddy validate`, which reads a configuration without using it), publishes it only if it passes, and reloads the proxy. A file that fails never replaces the live one; if the reload fails, the old file is put back.
7. Requests the site from outside, as a final check.

**✅ Check:** both runs are green. 🖥️ VPS:

```bash
cd /opt/ckauth && docker compose ps
# NAME           STATUS
# ckauth-api-1   Up … (healthy)
# ckauth-db-1    Up … (healthy)
# ckauth-web-1   Up … (healthy)
```

If a run fails, click the red step to read its log, then look up the message in [Part D](#part-d-troubleshooting).

---

### Step 9: Check everything works

🌐 **browser**: open `https://ckauth.chiragdev.com` and go through each flow with **your own email address**:

- [ ] The home page loads, and the padlock shows a valid certificate.
- [ ] **Sign up.** You see "Check your inbox", and an email arrives (check spam on the first run).
- [ ] **Verify.** The email link opens `/verify-email`, asks for your password, then sends you to sign in. The `?token=` disappears from the address bar.
- [ ] **Sign in.** You land on the dashboard with your name.
- [ ] **Upload a profile picture** (if ImageKit is configured).
- [ ] **Change password.** You stay signed in.
- [ ] **Sign out, then Forgot password.** The email arrives, the reset works, and you can sign in with the new password.
- [ ] **Reload the dashboard after 15+ minutes.** You're still signed in (the silent refresh works).

💻 laptop: check the security headers.

```bash
node scripts/check-live-headers.js https://ckauth.chiragdev.com
# "0 failed": the headers every deploy checks, including COOP/CORP per path and the /index.html redirect
```

💻 laptop: check that rate limits are counted. Every API deploy runs this too.

```bash
node scripts/check-live-limits.js https://ckauth.chiragdev.com
# "rate limits: counted": a limited address says how many requests are left (the RateLimit header)
```

That header is the same whether counts are kept in Redis or, without `REDIS_URL`, in the API's memory. To see that they're in Redis, within a minute of the check above:

🖥️ VPS, in `/opt/ckauth`:

```bash
docker compose exec redis redis-cli DBSIZE
# 1 or more: the number of counts Redis holds now
```

For an outside opinion, run <https://securityheaders.com> and <https://www.ssllabs.com/ssltest/> on the address. Expect an **A** on both.

---

### Step 10: Turn on backups

**What:** dump the database every night, and keep copies somewhere other than the VPS.
**Why:** a backup that lives only on the server it protects is lost along with that server.

🖥️ VPS. First take one backup by hand, to make sure it works:

```bash
bash /opt/ckauth/backup.sh
# 2026-…  backup ok: /opt/ckauth/backups/ckauth-2026-10-21-0230.sql.gz (12K)
```

Schedule it for 02:30 every night. Run `crontab -e` (choose `nano` if asked), add this line at the bottom, then save and exit:

```
30 2 * * * bash /opt/ckauth/backup.sh >> /opt/ckauth/backups/backup.log 2>&1
```

It keeps 13 days of backups and deletes older ones, so a missed night still keeps the Privacy Policy's 14 days. The newest dump always stays, however old.

**Copy every backup off the server.** The same script then sends an encrypted copy of the dump, `.env` and `api.env` to Cloudflare R2 ([object storage](GLOSSARY.md#hosting-and-deployment)) with [restic](GLOSSARY.md#hosting-and-deployment). Until you set this up, every run fails with `off-site backup NOT made`.

1. 🌐 Cloudflare dashboard → **R2**: create a **private** bucket, for example `ckauth-backups`. Then create an **R2 API token** with **Object Read & Write**, limited to that bucket. Keep the page open: the secret is shown once.
2. 🖥️ VPS. Install restic and create the settings file, readable only by you:

   ```bash
   sudo apt-get update && sudo apt-get install -y restic
   install -m 600 /dev/null /opt/ckauth/backup.env
   openssl rand -hex 32                  # the restic password: save it in your password manager FIRST
   nano /opt/ckauth/backup.env           # fill in the lines from deploy/backup.env.sample
   ```

   > ⚠️ **Without the restic password, the copies can't be read by anyone, you included.** If the VPS is lost, `backup.env` is lost with it, so your password manager must have the password, the bucket address and a way to sign in to Cloudflare. Save a copy of `.env` and `api.env` there too. The password opens everything in the store, those settings included, so treat it like the server itself.

3. 🖥️ VPS. Create the encrypted store in the bucket (once), then run a backup:

   ```bash
   (set -a; . /opt/ckauth/backup.env; restic init)
   bash /opt/ckauth/backup.sh            # ends with "off-site backup ok"
   ```

4. 🌐 **Get told when it stops.** Create a check at a *heartbeat* service such as [Healthchecks.io](https://healthchecks.io) (period 1 day, grace 2 hours, alerts to your email or phone) and put its address in `backup.env` as `BACKUP_PING_URL`. The script calls it after every fully successful run, and the service alerts you when the calls stop, even if the whole server is down.

Copies are deleted there after 13 days too.

🌐 Also consider **hPanel → VPS → Backups / Snapshots** as an extra layer.

**✅ Check** 🖥️ VPS:

```bash
crontab -l | grep backup.sh      # the schedule is saved
```

The next morning, `tail /opt/ckauth/backups/backup.log` shows a new `backup ok` line and an `off-site backup ok` line.

### Step 11: Turn on uptime checks

Everything so far runs *on* the VPS, so none of it can tell you the VPS is down. An outside **[uptime monitor](GLOSSARY.md#logs-and-monitoring)** can: it requests the site every few minutes from somewhere else and alerts you when it stops answering.

🌐 At any uptime service that requests a URL itself (UptimeRobot, Better Stack), create **two** checks. A heartbeat service like the backup's Healthchecks.io can't do this: it only waits to be called.

| URL | Proves | Healthy answer |
|---|---|---|
| `https://ckauth.chiragdev.com/` | the proxy and the web container answer | `200` |
| `https://ckauth.chiragdev.com/api/health` | the API is running **and** can reach its database | `200`; `503` means it can't |

Both need a check every 5 minutes (or less), a 10-second timeout, an alert only after 2 failures in a row (one slow answer isn't an outage), and alerts sent to your **phone** as well as your email. `GET /` alone isn't enough: it answers while every sign-in fails. `/api/health` asks the database and keeps its answer for 5 seconds, so a monitor can call it as often as it likes ([API.md](API.md#get-health)).

**✅ Check:** use the service's "send test alert" and make sure it reaches your phone. With checks every 5 minutes and 2 failures needed, an outage takes about 10 minutes to reach you.

🎉 **Setup is complete.** From now on, Part C covers everything you'll need.

---

## Part C: Everyday operations

All 🖥️ VPS commands assume you're logged in (`ssh vps`). Unless a command says otherwise, it runs in `cd /opt/ckauth`.

### Deploying a change

Push or merge to `main`. GitHub picks the pipeline from the files you changed:

| You changed | Runs | Restarts |
|---|---|---|
| `src/`, `drizzle/`, `Dockerfile`, root `package.json` or lockfile, `tsconfig.json` | **API** (with migrations) | `api` only |
| Anything in `frontend/` | **Web** | `web` only |
| `deploy/compose.yml`, `ckauth.caddy`, `deploy.sh` | **Both**, one after the other | Each its own |
| Docs only (`*.md`) | Nothing | Nothing |

Pull requests run the same build checks without deploying, and every pull request also gets the **Repo checks** (`repo.yml`): the rules that compare code, docs and server files with each other. Merge only when they're green.

**Watching a deploy:** 🌐 GitHub → **Actions**, then click the run. **Redeploying without a code change** (e.g. after a failed run): open the workflow (**API** or **Web**) → **Run workflow** → leave *tag* empty → **Run**.

### Rolling back

Use this when a deploy is live but broken.

1. 🌐 GitHub → **Actions** → the **API** or **Web** workflow → find the last good run → copy its full commit SHA (click the commit to see all 40 characters).
2. **Run workflow** (leave the branch on `main`) → paste the SHA into **tag** → **Run**.

This skips the build and deploys the existing image for that SHA. Only that one service changes.

**A deploy can't go backwards by accident.** Before it copies anything, the deploy job compares what's on the server with what it's about to send, using the history of the code. It reads the live versions (the `API_TAG` and `WEB_TAG` lines) and the commit of the last run that changed the server (`/opt/ckauth/.last-run`, which every deploy writes just before it copies its files). It stops if the run is older than any of them, isn't on `main`, or carries another image than its own without being a deliberate rollback. Typing a tag, as above, is how you go back on purpose. That works on the run's **first attempt** only.

**After a rollback or a failed deploy, don't re-run an earlier run: start a new one** (**Run workflow** on `main`). Two cases the job can't stop:
- **Re-running the run you rolled back from** puts the bad version back. So does any newer run with an empty tag, or a push that deploys this service, until the bad commit is fixed or reverted on `main`: later commits still contain it. Do that first.
- **Re-running a run from before these checks were added** (the first on 27 Dec 2026, `.last-run` after 29 Dec 2026), because a re-run uses that run's own old workflow file.

**After cancelling a deploy halfway**, look at the server before starting the next one (🖥️ it's over once `pgrep -af deploy.sh` prints nothing and `docker ps` shows no `migrate` container): the script or a migration may still be running there, and would finish over the newer deploy.

> ⚠️ **Rollbacks don't undo database migrations.** An older API has to work with the newer database. That's why migrations must stay backwards-compatible ([see below](#database-changes-migrations)).

> **While an app other than our demo is on, don't go back to an API from before the new password rules** (stricter rules for new passwords, not built yet): switch those apps off on `/admin/apps` first. Before one goes on again, do the checks in [step 4 of the launch](OIDC-LAUNCH.md#4-the-first-outside-app-and-every-one-after).

> **RS256 (29 Dec 2026):** this release adds `OIDC_RSA_SIGNING_KEY` and a per-app signing setting. Deploy the API before the web app, whose new form sends a field the old API refuses. To roll back past it: first take any RSA entry out of `OIDC_EXTRA_PUBLIC_KEYS` (the old API refuses the whole list for it) and run `docker compose up -d api`, then roll back the web app, then the API. The old API signs everything with ES256, so an app that accepts only RS256 stops working until this release is back. The new database column and `OIDC_RSA_SIGNING_KEY` can stay.

> **Sessions (2 Nov 2026):** the API before the `sessions` table kept the session in `users.refresh_token`. Deploying the sessions release signs everyone out once, because the old tokens carry no session ID. Rolling back past it signs everyone out once more; nothing else breaks.

Then fix forward: revert or fix the bad commit on `main`, and the next push deploys it normally.

### Changing a setting

For example, a token expiry or the ImageKit key. 🖥️ VPS:

```bash
cd /opt/ckauth
nano api.env                   # make the change, save
docker compose up -d api       # recreates the api with the new settings
docker compose ps api          # wait for "(healthy)"
```

> ⚠️ **Use `up -d`, not `restart`.** `docker compose restart` reuses the old container with its **old** settings. `up -d` notices the change and recreates the container.

**Adding a brand-new setting** that new code needs: add it to `api.env` on the VPS **before** merging the code that uses it, and add it to `deploy/api.env.sample` in the same pull request.

### Changing the email domain

Use this when you move the sender from, say, `dsaden.com` to `chiragdev.com`. There are no code changes: the domain exists only in `EMAIL_FROM`.

1. 🌐 **Verify the new domain in Resend** first (see [step 5](#step-5-set-up-email-sending)). Wait until it shows **Verified**. If you switch before then, every email fails.
2. 🌐 **Check that the API key may use it.** If the key is restricted to one domain (Resend → API Keys → the key's *Domain*), create a new key for the new domain, or one for all domains.
3. 🖥️ **Change one line** in `/opt/ckauth/api.env`:
   ```bash
   EMAIL_FROM=CKAuth <no-reply@chiragdev.com>
   ```
   If you made a new key, update `RESEND_API_KEY` too.
4. 🖥️ **Apply it:** `docker compose up -d api`
5. ✅ **Test it:** use **Forgot password** with your own email on the live site. Then 🖥️ `docker compose logs --since 5m api | grep -i resend` should print nothing. A `not authorized to send emails from …` error means steps 1–2 aren't done.
6. Keep the old domain verified in Resend for a few days. Emails that are already in someone's inbox keep working either way.

**Locally:** do the same in your laptop's `.env`, then restart `pnpm dev`.

### Rotating secrets

Change a secret if it may have leaked, or as routine hygiene.

| Secret | How | Side effect |
|---|---|---|
| `ACCESS_TOKEN_SECRET_KEY` / `REFRESH_TOKEN_SECRET_KEY` | New value (`openssl rand -hex 64`) in `api.env` → `docker compose up -d api` | **Everyone is signed out** |
| `TOTP_ENCRYPTION_KEY` | New value (`openssl rand -hex 32`) in `api.env` → `up -d api` → at once, `manage-users mfa` for every admin ([The second factor of an admin](#the-second-factor-of-an-admin)) | Admins can't sign in until theirs is set up again. Everyone else is unaffected |
| `RESEND_API_KEY` | Create a new key in Resend → update `api.env` → `up -d api` → delete the old key in Resend | None |
| `IMAGEKIT_PRIVATE_KEY` | Same pattern | None |
| `OIDC_SIGNING_KEY`, `OIDC_RSA_SIGNING_KEY` | While `OIDC_ENABLED` is off: a new key (that setting's command from step 6c) in `api.env` → `up -d api`. After launch: [Changing the OIDC signing key](#changing-the-oidc-signing-key) | None when done in steps; swapping it in one go breaks every other site's sign-in until it fetches the key list again |
| `POSTGRES_PASSWORD` | See below (two places must change together) | A few seconds of downtime |
| `API_DB_PASSWORD` | New value (`openssl rand -hex 32`) in `.env` → `docker compose run --rm migrate` (sets it in the database) → `docker compose up -d api` | A few seconds of API errors between the two commands |
| The GitHub deploy key | [VPS-ACCESS.md, Part 3](VPS-ACCESS.md#part-3-github-actions--vps) with a new key, update `VPS_SSH_KEY`, remove the old line from `/home/deploy/.ssh/authorized_keys` | None |

Changing `POSTGRES_PASSWORD` (🖥️ VPS):

```bash
NEW=$(openssl rand -hex 32)
docker compose exec db psql -U ckauth -c "ALTER USER ckauth PASSWORD '$NEW'"
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$NEW/" .env
docker compose up -d api
```

### Changing the OIDC signing key

Two private keys sign the tokens that other sites read, one for each **algorithm** (signing method):

| Setting | Algorithm | Signs |
|---|---|---|
| `OIDC_RSA_SIGNING_KEY` | RS256 (RSA) | ID tokens of apps set to RS256, the default for a new app |
| `OIDC_SIGNING_KEY` | ES256 (elliptic curves) | Every access token, and ID tokens of apps set to ES256 |

Sites check them with the matching **public** key, from the list at `/.well-known/jwks.json`, and keep a copy of that list for a while. So a planned change publishes the new public key **before** using it, and keeps the old one published **after**. Change each key once a year, or at once if it leaks.

Only one private key per algorithm is ever on the server. Other public keys, of either kind, go in `OIDC_EXTRA_PUBLIC_KEYS`, a one-line list of at most 3. The steps below change **one key at a time**: do them all for one key before starting on the other.

Every step runs on the 🖥️ VPS, in `/opt/ckauth`. Each `up -d api` interrupts the API for a few seconds.

**The check** (after every restart). It prints each published key's algorithm and ID (`kid`): the RS256 signing key, then the ES256 signing key, then any extras. It prints public information only:

```bash
docker exec ckauth-api-1 node -e "fetch('http://localhost:8080/.well-known/jwks.json').then(r => r.json()).then(b => console.log(b.keys ? b.keys.map(k => k.alg + ' ' + k.kid) : b))"
docker compose logs --since 5m api | grep 'oidc keys unusable'   # should print nothing
```

If it prints `Sign in with CKAuth is not available right now`, the log line says what's wrong with which setting. The rest of CKAuth keeps working; put the previous two values back (never a leaked key: [see below](#if-the-key-has-leaked)), run `up -d api`, and start the step again.

#### The planned change

**1. Make the new key,** of the same kind as the one you're replacing. This keeps it out of files and out of the shell's history. Run **one** of these two commands.

For `OIDC_RSA_SIGNING_KEY` (RS256):

```bash
NEW_KEY=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 | awk 'NF {printf "%s\\n", $0}')
```

For `OIDC_SIGNING_KEY` (ES256):

```bash
NEW_KEY=$(openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 | awk 'NF {printf "%s\\n", $0}')
```

Then:

```bash
printf '%s\n' "$NEW_KEY"                                                                    # the private key
printf '%s' "$NEW_KEY" | docker exec -i ckauth-api-1 node dist/scripts/oidc-public-key.js   # its public half
unset NEW_KEY
```

Save the first line (the long one with `\n` in it) in your password manager: that's the offline copy, and the only one until step 3. Copy the second line (`{"kty":"RSA",…}` or `{"kty":"EC",…}`), which isn't secret. Then `clear` the terminal.

**2. Publish the new public key.** In `api.env`, put the second line between square brackets, with no quotes around it:

```
OIDC_EXTRA_PUBLIC_KEYS=[{"kty":"RSA",…}]
```

`docker compose up -d api`, then the check: **three** keys, the two signing keys as before and the new one last, with the algorithm you're changing. **Wait 24 hours**, so every site has fetched the list again.

**3. Sign with the new key.** First print the old key's public half. Name the setting you're changing (`OIDC_RSA_SIGNING_KEY` or `OIDC_SIGNING_KEY`):

```bash
SETTING=   # the setting you're changing
grep "^$SETTING=" api.env | cut -d= -f2- | docker exec -i ckauth-api-1 node dist/scripts/oidc-public-key.js
```

Then change **both** settings in `api.env` before restarting:

- that setting (`OIDC_RSA_SIGNING_KEY=` or `OIDC_SIGNING_KEY=`): the new private key, from your password manager
- `OIDC_EXTRA_PUBLIC_KEYS=[…]` the line just printed, **replacing** the new key's, which would now be listed twice and refused

`docker compose up -d api`, then the check: the same three keys, with the **new** one now in the signing place for its algorithm and the old one last. **Wait 24 hours.**

**4. Retire the old key.** Set `OIDC_EXTRA_PUBLIC_KEYS=` (empty), `docker compose up -d api`, then the check: **two** keys, the signing keys, one of them the new one. Delete the old private key from your password manager.

#### If the key has leaked

Don't wait and don't keep the old key. What its thief can do depends on which key it is:

- **A leaked RSA key** (`OIDC_RSA_SIGNING_KEY`): they can sign in to every app that accepts RS256 as anyone. They can't read `/oauth/userinfo`, which takes ES256 access tokens only.
- **A leaked ES256 key** (`OIDC_SIGNING_KEY`): both. They can sign in to apps as anyone, and sign access tokens, which `/oauth/userinfo` reads.

1. **Make a new key** of the same kind, as in step 1 above. The public half isn't needed.
2. In `api.env`, set the leaked key's setting to it and `OIDC_EXTRA_PUBLIC_KEYS=` to nothing, so the old public half isn't listed. Then `docker compose up -d api`. The check shows **two** keys, one for each algorithm, with a new ID for the one you replaced. **If it says not available instead, don't put the leaked key back:** Sign in with CKAuth stays off until the new key is right, and nothing the old key signed is accepted here. Don't wait for that to do step 3: other sites still trust the old key. CKAuth refuses every token the old key signed from this moment.
3. **Tell every app's owner, whichever key leaked:** fetch the key list again now (usually by restarting the app), since their copy still trusts the old key, and distrust sign-ins since the leak. Owners of apps on the other algorithm too, because a library on its default settings may accept any algorithm CKAuth lists.
4. **If the whole `api.env` leaked,** or someone got into the server, replace **both** keys, and every secret in the table above too.
5. Delete the old private key from your password manager.

Sign-ins at apps fail until each app fetches the new list. That's the price of stopping the thief at once.

### Sign in with CKAuth: when something goes wrong

A **runbook** is a written list of steps for a bad moment, so nobody has to think them up then. These are for [Sign in with CKAuth](OIDC.md), where other sites let people sign in with their CKAuth account.

> ⚠️ **None of these has been practised yet.** Each one must be run once on **staging** (a copy of the live setup, used only for trying things out) before Sign in with CKAuth is opened.

**First, every time: save the logs.** A settings change replaces the API's container, and its logs go with it. In `/opt/ckauth`, on the 🖥️ VPS:

```bash
cd /opt/ckauth
(umask 077; docker compose logs --no-color api > ~/api-logs-$(date +%F-%H%M).txt)    # only you can read it
```

The file holds IP addresses and user IDs, so keep it private and delete it when the matter is closed. Write down the time you noticed the problem: the [legal deadlines](#a-personal-data-breach-the-legal-deadlines) count from it.

| What happened | Go to |
|---|---|
| Something is wrong and you don't know what yet | [Switch it all off](#switch-sign-in-with-ckauth-off) |
| One app misbehaves, was broken into, or its owner asks | [Switch one app off](#switch-one-app-off) |
| An app's client secret was seen by someone else | [A leaked client secret](#a-leaked-client-secret) |
| CKAuth's signing key was seen by someone else | [A leaked signing key](#a-leaked-signing-key) |
| Someone's personal data was seen, taken or lost | [The legal deadlines](#a-personal-data-breach-the-legal-deadlines), after containing it |

#### Switch Sign in with CKAuth off

🖥️ VPS, in `/opt/ckauth`, after saving the logs:

```bash
sed -i 's/^OIDC_ENABLED=.*/OIDC_ENABLED=false/' api.env
grep -c '^OIDC_ENABLED=false$' api.env       # prints 1. 0 means the line was never there, so it was already off
docker compose up -d api
```

**What stops:** no app can sign anyone in, renew its tokens, read a profile or revoke a token. The public addresses under `/oauth/` and `/.well-known/openid-configuration` and `jwks.json` answer `404` (not found).

**What still works:** signing up and in to CKAuth itself, the dashboard with **Connected apps**, and `/admin/apps`. People already signed in to an app stay signed in there until that app ends its own session: CKAuth can't reach into another site.

> **Off isn't cancelled.** Nothing is deleted. When you switch it on again, tokens that haven't expired work again. So before switching on, switch off any app you don't trust (next runbook), which does cancel its tokens.

**Check it worked:**

```bash
for path in /.well-known/openid-configuration /.well-known/jwks.json /oauth/authorize /oauth/userinfo; do
  curl -s -o /dev/null -w "%{http_code} $path\n" "https://ckauth.chiragdev.com$path"
done                                                                            # every line starts with 404
curl -s -o /dev/null -w '%{http_code}\n' https://ckauth.chiragdev.com/api/health   # 200: the rest still works
```

To switch it on again: first look at `/admin/apps`, since every app that is on there starts working. Then set the line back to `OIDC_ENABLED=true` and run `docker compose up -d api`.

#### Switch one app off

1. Save the logs.
2. Sign in as an admin, open `/admin/apps`, and on the app choose **Switch off**, then **Yes, switch off**. It may ask for your password and a new code.

At once, the app can sign nobody in, and every code, access token and refresh token it holds stops working. People's permissions are kept, so switching it on again doesn't ask them again. Other apps aren't touched.

**What it can't do:** end the app's own sessions, or take back data the app already received. Tell the app's owner. If people's data is at risk, follow [the legal deadlines](#a-personal-data-breach-the-legal-deadlines).

**If you can't sign in as an admin,** [switch it all off](#switch-sign-in-with-ckauth-off).

**Check it worked** (the client ID is on the app's row in `/admin/apps`):

```bash
curl -s -o /dev/null -w '%{redirect_url}\n' 'https://ckauth.chiragdev.com/oauth/authorize?client_id=CLIENT_ID'
```

The link it prints ends with `error=invalid_client`. For an app that's still on, it ends with `error=invalid_redirect_uri`, because no address was given. The activity log also gets an `app_disabled` entry.

#### A leaked client secret

A **client secret** is the password an app's server uses with CKAuth. On its own it signs nobody in: a thief also needs a sign-in code or a refresh token belonging to the app. Replace it anyway, at once. Browser and mobile apps have no secret.

1. Save the logs.
2. **If the app's server itself was broken into,** [switch the app off](#switch-one-app-off) first. That cancels every token it holds.
3. On `/admin/apps`, choose **New secret**, then **Not at all** (the old secret stops immediately), then **Renew the secret**. Give the new one to the app's owner privately, not in a ticket or a chat others can read. It's shown once.
4. If you switched the app off, switch it on once its owner has fixed the server, after the checks in [step 4 of the launch](OIDC-LAUNCH.md#4-the-first-outside-app-and-every-one-after).

**What still works:** CKAuth and every other app. This app can't sign anyone in or renew tokens until it has the new secret.

**Check it worked,** with the app switched on:

```bash
read -rs SECRET      # paste the OLD secret and press Enter: it isn't shown, or kept in the shell's history
curl -s -u "CLIENT_ID:$SECRET" -d grant_type=refresh_token -d refresh_token=check https://ckauth.chiragdev.com/oauth/token; echo
unset SECRET
```

The old secret answers `invalid_client`. The new one answers `invalid_grant`: the secret was accepted and the made-up token refused.

Also look for stolen refresh tokens being replayed: `docker compose logs api | grep 'oauth token reuse detected'`.

#### A leaked signing key

Follow [If the key has leaked](#if-the-key-has-leaked), under "Changing the OIDC signing key". It has the steps and the check.

- **What still works:** signing in to CKAuth itself, which uses different secrets. Sign-ins at apps fail until each app fetches the new key list.
- **Switching Sign in with CKAuth off isn't enough.** An app keeps its copy of the old public key until it fetches the list again, so every app's owner has to be told. If you can't make a new key at once, switch off first, then change the key.

#### A personal data breach: the legal deadlines

A **personal data breach** is personal data being seen, changed, taken or lost by someone who shouldn't have, or by accident. This is a summary to act on, **not legal advice**: get advice from a lawyer for a real one.

**Order:** contain it (the runbooks above), keep the evidence, then report. Keep the saved logs, and copy the activity log:

```bash
(umask 077; docker compose exec -T db psql -U ckauth -c "copy (select * from audit_events order by id) to stdout with csv header" > ~/activity-log-$(date +%F).csv)
```

| Tell | By when | What they need |
|---|---|---|
| **CERT-In** (India's national team for computer emergencies): `incident@cert-in.org.in`, phone 1800-11-4949, fax 1800-11-6969 | Within **6 hours** of noticing | What happened and when you noticed, the system affected, and what you've done. Its directions list the incidents that must be reported (data breach, data leak and unauthorised access among them); the form is at [cert-in.org.in](https://www.cert-in.org.in). Send what you know by then |
| **Each person affected** | Without delay | What happened, what it may mean for them, what you're doing, what they can do, and who to contact |
| **Data Protection Board of India** | At once, then in full within **72 hours** | At once: what it is, how big, when and where, and the likely effect. Within 72 hours: the updated facts, why it happened, what reduces the harm, what you found about who did it, what stops it happening again, and a report of what you told people. The Board can allow longer if you ask in writing. Check its website for how to send it |

The Board's deadlines come from the [DPDP Rules](GLOSSARY.md#growth-and-legal), and that part starts on **13 May 2027**. CKAuth's Privacy Policy already promises to tell affected people without undue delay, so do that now.

**Check it's done:** each report has a sent copy, an acknowledgement or reference number if one comes, and its time written down next to the time you noticed.

### Database changes (migrations)

Locally: edit `src/db/schema.ts` → `pnpm db:generate` → review the SQL in `drizzle/` → `pnpm db:migrate` → commit the migration folder along with the code. The API deploy applies it automatically, **before** the new API starts. If it fails, the old API keeps running.

A migration that changes a table needs a **lock** (a claim on it that others must wait for). `migrate` waits at most 5 seconds for one (the **lock timeout**), then stops with `55P03`, Postgres's error code for it: nothing was changed, and it is safe to run again. Its statements have no time limit of their own; the API's are stopped after 30 seconds (the **statement timeout**). The log shows the failed SQL and the code, not Postgres's own message, which can quote a row's value, and the Actions log is public.

Rules that keep rollbacks safe:

- **Add before you use.** Ship a new column (nullable or with a default) in one release, and start relying on it in the next.
- **Stop using before you remove.** Remove a column only after a release that no longer reads it.
- **Renames are an add plus a remove,** spread over two releases.

### Admins

Every account has a **role**: `user` (the default) or `admin`. Admins can open `/admin` on the site to search, invite and delete users (after confirming their password and a code), and to read the **activity log** (sign-ins, wrong passwords, account changes and admin actions; see [`GET /admin/activity`](API.md#get-adminactivity)). On purpose, the website **can't** make anyone an admin, demote an admin or delete one. Those changes happen here, on the server, with the `manage-users` script that ships in the API image. Someone who steals an admin's session cookie still can't lock the real admins out, because that would take SSH access to the VPS.

**Become the first admin.** Sign up on the site and verify your email first. An unverified account can't sign in at all. Then, on the VPS, from any folder:

```bash
docker exec ckauth-api-1 node dist/scripts/manage-users.js role you@example.com admin
```

`docker exec` runs a command inside a container that is already running. The script runs inside the live API container, so it uses the production database and settings. `compose.yml` sets the project name to `ckauth`, so the API container is always called `ckauth-api-1` (check with `docker ps --filter name=ckauth-api`).

> **Which folder is which.** The running stack lives in `/opt/ckauth`, where each deploy copies `compose.yml`. `~/Authentication` is only a git clone of the code ([VPS-ACCESS.md](VPS-ACCESS.md#25-clone)). Don't run `docker compose …` for production inside `~/Authentication`: there it reads the repo's development `docker-compose.yml` instead. `docker exec ckauth-api-1 …` works from anywhere, and so does `cd /opt/ckauth && docker compose exec api …`.

The role is read from the database on every request, so the change takes effect at once, and an **Admin** link appears in the account menu. The page itself stays closed until you set up the second factor.

#### The second factor of an admin

Admins sign in with their password **and** a six-digit code from an authenticator app (Google Authenticator, Aegis, 1Password and others), so a stolen password isn't enough. It is set up only here, on the server: no page or API can do it, so someone with a stolen password can't enrol their own phone.

**Before the first time,** the server needs a key that encrypts the secrets. 🖥️ VPS:

```bash
cd /opt/ckauth
grep -q '^TOTP_ENCRYPTION_KEY=.' api.env || printf '\nTOTP_ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)" >> api.env   # adds it only if there is none
grep -cE '^TOTP_ENCRYPTION_KEY=[0-9a-f]{64}$' api.env                                                       # ✅ must print 1
grep '^TOTP_ENCRYPTION_KEY=' api.env                      # copy this line into your password manager
docker compose up -d api
```

**Set it up.** `-it` lets you type into the command; without it, it stops and saves nothing:

```bash
docker exec -it ckauth-api-1 node dist/scripts/manage-users.js mfa you@example.com
```

1. Type the key it prints into the app (choose "time-based"), or open the `otpauth://` address on the phone.
2. Type the code the app shows. Nothing is saved until one is right.
3. You are signed out everywhere, a change of email still waiting is cancelled, and you get an email about it. Run `clear`, so the key doesn't stay on the screen.
4. Sign in on the site with your password and the **next** code: the one you typed is used up.

| If | Then |
|---|---|
| The phone is lost, or was changed | Run the same command again. The old codes stop working and every device is signed out |
| "Too many wrong codes" | Wait 15 minutes, or run the command again. **If it wasn't you, someone knows your password:** reset it with "Forgot password" |
| Every code is refused | Let the phone set its time automatically: codes are made from the clock |
| Admins get "can't be checked" (`503`), and ordinary people sign in | `TOTP_ENCRYPTION_KEY` is missing, malformed or a different one. `docker compose logs api \| grep TOTP_ENCRYPTION_KEY` says which of the first two. Put the right value back and run `docker compose up -d api`. If it is lost, make a new one, then run the command for every admin |
| The database was restored from a backup | The backup's second factor is back, which may be an older one, or none. Run the command for every admin whose phone has changed since |
| You went back to an image from before this feature | It doesn't ask for codes. After going forward again, sign in again |

A password change or reset doesn't touch the second factor. Changing your own email or password on the dashboard asks for a code; if you can't give one, "Forgot password" still works. Making an admin an ordinary user removes it.

**Other commands:**

```bash
docker exec ckauth-api-1 node dist/scripts/manage-users.js admins                       # list every admin, and who has a second factor
docker exec -it ckauth-api-1 node dist/scripts/manage-users.js mfa someone@example.com   # set up or replace a second factor
docker exec ckauth-api-1 node dist/scripts/manage-users.js role someone@example.com user  # demote an admin
docker exec ckauth-api-1 node dist/scripts/manage-users.js delete someone@example.com     # delete any account, admins included
```

Locally it's the same script: `pnpm build`, then `pnpm admin role you@example.com admin` and `pnpm admin mfa you@example.com` (with `TOTP_ENCRYPTION_KEY` in `.env`).

`role`, `delete` and `mfa` are recorded in the activity log like any other change, as done "by the server", since the script has no signed-in admin.

**The activity log is append-only, twice over.** The API connects as `ckauth_api`, which has no `UPDATE`, `DELETE` or `TRUNCATE` right on `audit_events` and, not being the owner, can't remove the table's triggers (migration `20261107081824_api_database_role`). The triggers (migration `20261107063859_audit_events_append_only`) also refuse every `UPDATE` from anyone, and refuse `DELETE`/`TRUNCATE` unless the transaction first runs `set local ckauth.audit_maintenance = 'on'`. Daily pruning goes through `prune_audit_events()`, a database function with the retention periods written into it, so the API can delete only events that were due anyway. If you ever have to remove events by hand (a court order, a data-erasure request), connect as the owner (`docker compose exec db psql -U ckauth`), run `begin; set local ckauth.audit_maintenance = 'on';`, delete, `commit;`, and write down why. Only someone with the `ckauth` password can do that, so keep it in `/opt/ckauth/.env` and nowhere else.

### Performance measurements

A weekly GitHub workflow (`.github/workflows/perf.yml`, Mondays 03:30 UTC, or run it by hand from the Actions tab) loads the live home page and `/sign-in` in Chromium on a desktop profile and a phone on slow 4G, and times 20 `GET /api/` calls. It only reads: no sign-ins, no email. Nothing needs setting up on the VPS or in secrets.

Its last step checks the live **certificate** (what proves the site is `ckauth.chiragdev.com`, for HTTPS): `scripts/check-live-certificate.js` fails when it can't be verified, when the site doesn't answer after 3 tries, or when less than a quarter of its lifetime is left. Caddy renews with a third left, so that means renewal has stopped working. A failed run reaches you as GitHub's email. It runs even if the measurement failed, and the measurements are saved even if it fails. When certificates last only 45 days (2028), run the check daily: a weekly one would leave little time.

Results go to an **orphan branch** (one with no shared history) called `perf-data`, created by the first run: `results.jsonl` holds one line per run, and `README.md` is the report with trend charts, which GitHub shows when you open the branch. Keeping them off `main` means the weekly commits never trigger a deploy. The same report appears in the run's summary.

GitHub **pauses scheduled workflows after 60 days with no commit to the repository** and emails you; re-enable it in the Actions tab. To measure from your own machine, run `pnpm perf` and `pnpm perf:report`.

### Logs and status

```bash
docker compose ps                                  # running? healthy? which version?
docker compose logs -f api                         # live API logs (Ctrl+C to stop)
docker compose logs --since 1h api                 # the last hour
docker compose logs -f web                         # web container
docker compose -f /opt/edge/compose.yml logs -f    # every request, every site, certificates
docker stats --no-stream                           # CPU and memory per container
df -h /                                            # disk space
grep -E '^(API|WEB)_TAG' .env                      # which commit each service is running
```

**Reading the API logs.** The API writes **[structured logs](GLOSSARY.md#logs-and-monitoring)**: one JSON object per line, with a `level` (`info`, `warn`, `error`), a fixed message (`msg`) and the details as fields. Every request gets one `request completed` line with its `route` (the route's template, e.g. `/auth/verify-email/:token`, never the real URL, which can hold one-time tokens), `status`, `ms`, `ip` and `userId`. Useful searches:

```bash
docker compose logs --since 1h api | grep '"level":"error"'          # failures, with their stack traces
docker compose logs --since 1h api | grep '"level":"warn"'           # rate limits hit, refused /admin requests
docker compose logs --since 1d api | grep '"msg":"mail failed"'      # every email whose first try failed ("mail" says which, "reason" why)
docker compose logs --since 1d api | grep f9de846b-2052-4ccb         # one request, by the X-Request-Id a user quoted

# the emails that failed: waiting for another try, or given up (kept 8 days at most)
docker compose exec db psql -U ckauth -c 'select kind, to_email, status, reason, attempts, created_at from failed_emails order by created_at desc'
```

**What an error line keeps.** An error is logged from an allow-list: its `type`, `message`, `stack`, `cause`, Postgres's `code` and the names of what failed (`table`, `column`, `constraint`), and a failed query's text with `$1` placeholders. The values a query was sent, and Postgres's `detail` (which quotes the row, e.g. the clashing email), are never logged, and any email inside a message is written as `[email]`. To find the user behind an error, search the request's `reqId` for its `userId`.

**How much is logged** is set by `LOG_LEVEL` in `api.env`: `info` when it's not set (the default and the right choice for production), `debug` to also see routine lines such as the two `401`s every signed-out visit makes, or `warn` for less. Change it like any other setting (`docker compose up -d api`). Docker rotates each container's log at 3 × 10 MB (`daemon.json`, written by `setup-vps.sh`), so the oldest lines disappear on their own.

**Monitoring.** Dashboards, log search and alerts run in their own stack in `/opt/monitoring`, deployed from a separate private repository, not from this one. Open Grafana through an **[SSH tunnel](GLOSSARY.md#logs-and-monitoring)**: `ssh -L 3000:localhost:3000 vps`, then `http://localhost:3000` (it listens on the server's own address only). Alarms go to your phone through ntfy, and two **[dead man's switches](GLOSSARY.md#hosting-and-deployment)** at Healthchecks.io email you if the monitoring itself stops. The site keeps working if monitoring is stopped.

**Database shell:** `docker compose exec db psql -U ckauth`. Try `\dt` to list tables, `select email, email_verified from users;`, and `\q` to quit.

### Restoring a backup

> ⚠️ This **replaces** the current database with the backup's contents. It also undoes everything since that backup: deleted accounts come back, changed passwords go back to the old ones, and so do withdrawn permissions, switched-off apps and old app secrets. Steps 3, 6 and 6b repair that.

🖥️ VPS, in `/opt/ckauth`:

```bash
cd /opt/ckauth
bash backup.sh --local-only                           # 1. back up the current state first, just in case
ls -lh backups/                                       # 2. choose the file to restore
docker compose stop api                               #    nobody writes from here on
```

`--local-only` matters: without it, a damaged or empty database would become the newest off-site copy.

**3. Save what happened since that backup,** from the activity log. Use the date and time in the file's name, which `backup.sh` writes in UTC (the time zone the database keeps):

```bash
docker compose exec -T db psql -U ckauth -c "copy (select * from audit_events where created_at >= '2026-12-14 02:30') to stdout" > ~/events-since.tsv
```

> **Older files.** A backup made before `backup.sh` began naming files in UTC (the change of 27 Dec 2026) is named in the server's own time zone. `date -u -r backups/<file> '+%F %H:%M'` prints when the file was written, in UTC: use a time one minute earlier.

If the database is already lost, skip steps 3 and 6, but after step 5 still sign everyone out: `docker compose exec -T db psql -U ckauth -c 'truncate sessions, oauth_refresh_tokens, failed_emails'` (the last one so that old emails aren't sent again). Deletions since the last backup are then unknown, so check your inbox for people who asked.

**4–5. Restore, then put the API's database role back:**

```bash
gunzip -c backups/ckauth-2026-12-14-0230.sql.gz | docker compose exec -T db psql -q -U ckauth -d ckauth
docker compose run --rm migrate
```

Migrate matters on a new server: database roles belong to the Postgres server, not to the backup, so a fresh server has no `ckauth_api` until migrate makes it (expect a few `role "ckauth_api" does not exist` errors from the restore there; they're harmless).

**6. Repair.** This puts the saved events back, deletes the accounts that had been deleted, clears the passwords that had been changed (those people use "Forgot password"), and signs everyone out. It's all or nothing:

```bash
{ echo 'begin; create temp table later (like audit_events); copy later from stdin;'
  cat ~/events-since.tsv
  printf '%s\n' '\.'
  cat <<'SQL'
insert into audit_events select * from later on conflict (id) do nothing;
insert into pending_photo_deletions (file_id, next_try_at) select avatar_file_id, now() from users
  where avatar_file_id is not null and id in (select target_id from later where action in ('account_deleted', 'user_deleted')) on conflict do nothing;
delete from users where id in (select target_id from later where action in ('account_deleted', 'user_deleted'));
delete from failed_emails;
update users set password = null where id in (select target_id from later where action in ('password_changed', 'password_reset'));
delete from sessions;
delete from oauth_refresh_tokens;
commit;
select action, target_id, details, created_at from later where action in ('email_changed', 'role_changed', 'mfa_enrolled') order by created_at;
SQL
} | docker compose exec -T db psql -v ON_ERROR_STOP=1 -U ckauth
```

Photos still waiting to be deleted (`pending_photo_deletions`) can stay as they are, those of the accounts deleted again here included: the API never deletes a photo somebody uses. Emails waiting to be sent again (`failed_emails`) are deleted here: most were sent after the backup was made, and each old security notice would raise an alert. If this is forgotten, the API still sends nothing whose first try is over 25 hours old.

The last query lists changes to redo by hand: roles and second factors with `manage-users` ([Admins](#admins)), and people whose email address went back to the old one. Accounts created since the backup are gone; those people sign up again.

**6b. Repair Sign in with CKAuth.** Do this every time, even while it's switched off: a backup also brings back permissions people withdrew, apps you switched off, addresses you removed and old client secrets. With no apps registered, every count but the first is 0.

The file does this in one transaction:

- deletes half-finished sign-ins, unused codes and refresh tokens, so no old one can be used
- withdraws again the permissions withdrawn since the backup, and gives the rest a new ID, so no earlier access token works. Nobody who stayed allowed is asked again
- switches off every app an admin registered or changed since the backup, and lists them

A deploy doesn't copy the file, so fetch it from the server's clone of the code ([VPS-ACCESS.md](VPS-ACCESS.md#25-clone); on a new server, clone first):

```bash
git -C ~/Authentication pull --ff-only
docker compose cp ~/Authentication/deploy/after-restore-oidc.sql db:/tmp/
docker compose exec db psql -U ckauth -v ON_ERROR_STOP=1
```

Then, inside `psql`, give it the backup's date and time (the ones in step 3) and run it:

```
set ckauth.restored_to = '2026-12-14 02:30';
\i /tmp/after-restore-oidc.sql
```

It prints how many rows each part changed, and the list of apps to check, and then **waits**: nothing is saved yet.

The first count, **events found since the backup**, is how much of the activity log it had to work from. **0 isn't a normal result:** type `rollback;`, then check that step 3's file isn't empty (`wc -l ~/events-since.tsv`), that step 6 ran without an error, and that the date is right.

Otherwise read the counts, copy the list somewhere, and type `commit;` to keep the changes, or `rollback;` to undo them. Then `\q`. Once committed, don't run the file again: the list's `was` column would show the file's own switch-off instead of how each app stood.

**If the events are lost** (you skipped step 3), nobody can tell which permissions were withdrawn. Copy and run `after-restore-oidc-no-events.sql` instead, without the `set` line. It withdraws **every** permission and switches **every** app off: people are asked once more, which is better than sharing against their wishes. A secret replaced after the backup is back too, so **every app that has a secret needs a new one** before it's switched on (step 8).

> **Is the restored API from before the new password rules** (stricter rules for new passwords, not built yet)? Then set `OIDC_ENABLED=false` in `api.env` before step 7, and leave it off until every app but our demo is switched off on `/admin/apps`. Whatever the version, before an app other than the demo goes on in step 8, do the checks in [step 4 of the launch](OIDC-LAUNCH.md#4-the-first-outside-app-and-every-one-after).

**7. Back online:**

```bash
docker compose up -d api
rm ~/events-since.tsv                                 # it holds personal data
```

**8. Switch the apps back on, one at a time,** on `/admin/apps`. For each app step 6b listed:

1. Compare the app with the changes in the list, and make them again: a removed address, a removed permission type (a **scope**), an old name. Removing a scope also takes it out of what everyone allowed. If a scope was removed and later added back, remove it, save, then add it again.
2. **Give it a new secret** with **Not at all** if the app has one and the list shows `app_secret_rotated`: the restored secret is the old one, and the one its owner holds no longer works.
3. Decide whether it goes on. The list's `was` column is how the app stood in the backup:

   | The latest `app_disabled` or `app_enabled` listed | `was` | Then |
   |---|---|---|
   | `app_disabled` | either | Leave it off |
   | `app_enabled` | either | Switch it on |
   | neither | `active` | Switch it on |
   | neither | `disabled` | **Leave it off:** it was switched off before the backup |

An app marked **NOT in the backup** has to be registered again. It gets a new client ID, so its owner changes their settings. People keep the same ID (`sub`) at a website on the same host, if they had signed in to it before the backup. Anyone who first signed in after the backup, and everyone using an app installed on a device, gets a new `sub`: to the app they look like new users.

**After the lost-events file** there's no list of changes, so for every app:

1. **Renew its secret with Not at all before switching it on,** if it has one, whether or not anyone remembers renewing it: a secret replaced after the backup works again, a leaked one included.
2. Check its addresses and scopes against its owner's own record.
3. Leave it off if `was` is `disabled`, or if you remember switching it off since the backup.

**To restore from the off-site copy** (the server was lost, or its dumps are damaged), fetch a copy first, then follow the steps above. On a new server, first do step 10's item 2 with the **saved** password, and never run `restic init` again:

```bash
install -d -m 700 ~/ckauth-restore
(set -a; . /opt/ckauth/backup.env; restic snapshots)                                        # choose one by its date
(set -a; . /opt/ckauth/backup.env; restic restore <snapshot id> --target ~/ckauth-restore)
mv ~/ckauth-restore/opt/ckauth/backups/*.sql.gz /opt/ckauth/backups/
```

Choose by date, from **before** the problem: `latest` may be a copy of the damage. The copy also holds that night's `.env` and `api.env`, in `~/ckauth-restore/opt/ckauth/`; on a new server, move them to `/opt/ckauth/`. Then delete `~/ckauth-restore`: it holds secrets.

**Before starting the API with those files, check what an old copy brings back.** Anything changed since that night, above all because it leaked, must be today's value again:

| Setting | What an old value does |
|---|---|
| `OIDC_SIGNING_KEY`, `OIDC_RSA_SIGNING_KEY` | Signs with a key you've replaced, perhaps the leaked one. Put today's keys from your password manager. A copy from before 29 Dec 2026 has no RSA key, and Sign in with CKAuth answers `503` until you add it |
| `OIDC_EXTRA_PUBLIC_KEYS` | Publishes and accepts a retired or leaked key again. Set what belongs there today, usually nothing |
| `ACCESS_TOKEN_SECRET_KEY`, `REFRESH_TOKEN_SECRET_KEY`, `TOTP_ENCRYPTION_KEY`, `RESEND_API_KEY`, `IMAGEKIT_PRIVATE_KEY` (in `api.env`), `POSTGRES_PASSWORD`, `API_DB_PASSWORD` (in `.env`) | Brings a replaced secret back. If it was replaced because it leaked, replace it again ([Rotating secrets](#rotating-secrets)) |
| `OIDC_ENABLED` | Sign in with CKAuth may come back on, or off |
| `API_TAG`, `WEB_TAG` (in `.env`) | The API and web app of that night, not today's |

**Every quarter, prove a restore works.** Fetch an off-site copy as above, load it into a throwaway database, and count the users. Production isn't touched:

```bash
cd /opt/ckauth
docker compose exec -T db createdb -U ckauth restore_test
gunzip -c backups/<file> | docker compose exec -T db psql -q -v ON_ERROR_STOP=1 -U ckauth -d restore_test
docker compose exec -T db psql -U ckauth -d restore_test -c 'select count(*) from users'
docker compose exec -T db dropdb -U ckauth restore_test      # run this even if a line above failed: it's real user data
rm -r ~/ckauth-restore
```

### Adding another site to the VPS

For example, a portfolio at `chiragdev.com`:

1. 🌐 **DNS:** an `A` record for that name pointing at `203.0.113.10`.
2. **Run the site as its own Compose project** (its own folder, e.g. `/opt/portfolio`). Put the public container on the shared network with a **unique** name, and publish **no** ports:
   ```yaml
   services:
     web:
       image: …
       networks:
         edge:
           aliases: [portfolio-web]
   networks:
     edge:
       external: true
   ```
3. 🖥️ **Add its site file** `/opt/edge/sites/portfolio.caddy`:
   ```
   chiragdev.com, www.chiragdev.com {
       reverse_proxy portfolio-web:80
   }
   ```
4. 🖥️ **Validate, then reload.** Always validate first: a broken file must never reach the proxy that serves every site.
   ```bash
   cd /opt/edge
   docker compose exec caddy caddy validate --config /etc/caddy/Caddyfile
   docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
   ```

### Resource budget: what's left for other sites

A Hostinger KVM 2 has **2 vCPUs, 8 GB RAM and 100 GB of NVMe disk**. Every CKAuth container has a hard memory cap and a CPU cap (`deploy.resources.limits` in `deploy/compose.yml`), so these numbers are ceilings, not hopes.

**Memory**

| Container | Cap | Typical use | Notes |
|---|---:|---:|---|
| `api` | 512 MB | 270–310 MB | Measured, idle to full load. Most of it is `drizzle-orm`'s import cost, not live data |
| `db` (Postgres) | 768 MB | ~100–200 MB | Grows with its cache as the user table grows |
| `redis` | 64 MB | < 10 MB | Rate-limit counters only; `maxmemory 48mb` inside |
| `web` | 64 MB | ~20 MB | Static files |
| **CKAuth total** | **~1.4 GB** | **~0.4–0.55 GB** | |
| `edge` (shared by every site) | 256 MB | ~30 MB | Counted once, not per site |
| Ubuntu + Docker | n/a | ~0.5 GB | |
| **Left for other sites** | **≥ 5.8 GB guaranteed** | **~7 GB in practice** | |

**CPU**

| Situation | CKAuth uses | Left for other sites |
|---|---|---|
| Idle | ~0% | ~2 vCPUs |
| 500 people online | ~0.4–0.5 vCPU | ~1.5 vCPUs |
| 2,000 people online | ~1.3 vCPU | ~0.7 vCPU |
| Password-guessing flood from many IPs | Up to the 1.5 vCPU API cap | ≥ 0.5 vCPU |

CPU caps are ceilings, not reservations: when CKAuth is quiet, other sites can use both vCPUs.

**Disk:** about 1–2 GB in total. That's the images (~0.8 GB), the database (a few MB per thousand users), 13 days of backups, and logs (capped at 30 MB per container). That leaves **~95 GB**.

**Swap:** a 2 GB file, `/swapfile`, with `vm.swappiness=10`, made by `setup-vps.sh`. It's a safety margin for a memory spike, not extra memory: `free -h` should show it almost unused ([glossary](GLOSSARY.md#server-and-performance)).

**In short:** CKAuth needs about **¼ of the machine** in normal use, and at most **¾ of the CPU and under 1.5 GB of RAM** even when it's being hammered. A couple more small to medium sites (a portfolio, a static site, another small API with its own database) fit comfortably.

### Capacity: what CKAuth can handle

Measured on 2 dedicated cores, with the API capped like production. **Expect about 20–30% less on the real VPS**, because there Postgres shares the same cores, every connection goes through HTTPS, and vCPUs are shared with other customers.

| Load | Result |
|---|---|
| People online at once (each doing something every 2–6 s) | **2,000: p95 ~100 ms**. 1,000: p95 5 ms |
| Sign-ins per second (bcrypt bound) | ~40 (~30 with the 1.5 vCPU cap) |
| Profile loads (`/me`) per second | ~2,100 |
| One attacker guessing passwords | Blocked after 100 attempts in 15 min; real users unaffected (p95 46 ms) |
| A botnet using real account emails (rate limits can't stop it) | Real users slow to ~0.8 s until every targeted email has failed 5 times |

**These figures are older than today's code.** The load test ran on 21 Oct 2026. Sessions and the activity log came on 2 Nov: since then every signed-in request joins `users` with `sessions` to check that the session still exists, and every sign-in writes a session row and an audit event in one transaction. Until the test is re-run, plan with these estimates for the real VPS (11 Nov 2026):

| Load | Realistic | Pessimistic |
|---|---|---|
| Sign-ins per second | ~18–22 | ~12–15 |
| Profile loads (`/me`) per second | ~1,000–1,500 | ~600–900 |
| People online with p95 under ~200 ms | ~1,000–1,500 | ~700–1,000 |
| A botnet using real account emails | Real users at ~1–2 s | Several seconds, if Redis is also down |

Why the estimates are lower:

- **Sign-in is bound by bcrypt.** At cost 10 one hash takes about 55–60 ms of CPU, so the 1.5 vCPU cap allows at most ~25 a second before any database work. The VPS's vCPUs are shared with other customers, and their load shows up as *steal time* (see the [glossary](GLOSSARY.md)), which can take 20–40% away at busy times.
- **Postgres has 1 vCPU and the API has 10 connections** (the `pg` driver's default *connection pool*). The extra session check and the audit writes all wait for one of those 10.
- **Overload is a cliff, not a slope.** In the lab, 1,000 people online had a p95 of 5 ms and 2,000 had 100 ms; before the October fixes 2,000 meant 12 s. Once requests arrive faster than they finish, the queue only grows, so the pessimistic column is where the cliff may start.
- **Rate limits fail open.** If Redis is down during a password-guessing flood, nothing slows the flood, and bcrypt fills all 4 thread-pool threads, which database reconnects also need for their DNS lookups.

**Is that enough?** People online at once are roughly 1–5% of daily users (a rule of thumb), so even the pessimistic column serves somewhere between 15,000 and 100,000 people a day. Most people sign in once and stay signed in through `/refresh`, which skips bcrypt, so even 100,000 monthly users need only a few sign-ins a second at peak. The server is far bigger than CKAuth needs today. What visitors notice first is distance (the weekly `pnpm perf` figures below), not capacity.

**What visitors feel**, from the first weekly `perf.yml` run (9 Nov 2026, a GitHub runner in the US):

| Measure | Desktop | Phone (slow 4G) | Google's "good" limit |
|---|---|---|---|
| Connection set-up (TCP + TLS) | 485 ms | 483 ms | n/a |
| TTFB | 730 ms | 728 ms | ≤ 800 ms: passes, barely |
| Home page LCP | 1.15 s | 1.31 s | ≤ 2.5 s: passes |
| Sign-in page LCP | 2.09 s | **3.26 s** | ≤ 2.5 s: **fails on a phone** |
| Home page CLS | 0.09 | 0.001 | ≤ 0.1: passes, barely, on desktop |
| API round trip | 242 ms median, 243 ms p95 | | |

Each trip between the US and the server takes about a quarter of a second, and a first page load needs several, so a visitor far away waits 3–4 s on a phone before they can sign in; visitors near the server wait much less. A CDN for the static files, such as Cloudflare in front, would leave only the `/api` calls making the long trip. This is one run from one place, so treat it as a first reading until a few weeks of runs show a trend.

**If you outgrow this:** a botnet is the one case the app can't absorb on its own. Put Cloudflare in front, either as a proxy with a WAF or with Turnstile on the sign-in form. Beyond ~2,000 people online at once, move to a KVM 4 (4 vCPUs) and raise the API's CPU cap.

### The shared proxy's own config

Deploys copy CKAuth's site file, but **not** `deploy/edge/Caddyfile`, because every site on the server shares it. After changing it, install it by hand. `cat … >` writes into the existing file, so the running container, which has that file mounted, sees the change.

```bash
# 💻 your computer, in the repo
scp deploy/edge/Caddyfile vps:/tmp/edge-Caddyfile

# 🖥️ the server
cd /opt/edge
cp Caddyfile Caddyfile.old                      # to go back: cat Caddyfile.old > Caddyfile, then reload
cat /tmp/edge-Caddyfile > Caddyfile
docker compose exec -T caddy caddy validate --config /etc/caddy/Caddyfile
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile
```

> **Link tokens stay out of the logs.** Email links carry one-time tokens in their addresses, so both log settings (`log` in `ckauth.caddy`, `log default` in the `Caddyfile`) mask the query string and any long part of the path. A new site file with its own `log` block needs the same filter if its addresses carry secrets.

**Erasing old proxy logs**, once, after both files with that filter are live: Docker deletes a container's logs with the container, so replace it. Every site is unreachable for a few seconds; certificates are in a volume and survive.

```bash
cd /opt/edge && docker compose up -d --force-recreate caddy
```

### Keeping the server up to date

- **Security updates** install automatically every day (`unattended-upgrades`).
- **Reboots:** some kernel updates need one. `cat /var/run/reboot-required` prints a message when that's the case. Reboot with `sudo reboot`; every container starts again by itself.
- **Postgres and Caddy images:** update them now and then.
  ```bash
  cd /opt/edge && docker compose pull && docker compose up -d
  cd /opt/ckauth && bash backup.sh && docker compose pull db && docker compose up -d db
  ```
  `postgres:17` only moves within version 17, which is safe. Moving to Postgres 18 is a separate, planned job: take a backup, then restore it into the new version.

---

## Part D: Troubleshooting

**Start here:** `docker compose ps` (is everything **healthy**?), then the logs of whatever isn't.

### In the browser

| Symptom | Cause | Fix |
|---|---|---|
| "Your connection is not private" | No certificate yet: DNS doesn't point here, or ports 80/443 are blocked | Step 2's check; `sudo ufw status`; the edge logs |
| `502 Bad Gateway` | The edge can't reach `ckauth-api`/`ckauth-web` | `docker compose ps` in `/opt/ckauth`; start or redeploy what's down |
| Blank page, errors in the browser console about "Content Security Policy" | The app is loading something from a domain the CSP doesn't allow | Add that domain to the `Content-Security-Policy` line in `deploy/ckauth.caddy` |
| Signed in, but bounced back to sign-in | The cookies were dropped: the site was opened over `http://` or at another hostname | Always use `https://ckauth.chiragdev.com` |
| An old version keeps showing after a deploy | The browser cached it | Hard refresh (Ctrl+Shift+R). `index.html` is never cached, so this clears itself |

### Email

| Symptom | Cause | Fix |
|---|---|---|
| No email; API logs show `not authorized to send emails from …` | `EMAIL_FROM`'s domain isn't verified, or the key can't use it | [Changing the email domain](#changing-the-email-domain), steps 1–2 |
| No email; logs show `API key is invalid` | Wrong or deleted `RESEND_API_KEY` | New key → `api.env` → `up -d api` |
| Email lands in spam | The domain is new, or DMARC is missing | Add Resend's DMARC record; the reputation improves over days |
| Email links open the wrong site | `DOMAIN` in `/opt/ckauth/.env` is wrong | Fix it → `docker compose up -d api` |

### Rate limits

| Symptom | Cause | Fix |
|---|---|---|
| A real user gets "Too many requests" | They (or someone guessing their password) hit a limit; see the table in [API.md](API.md#rate-limits) | Wait out the window (15 min for sign-in), or clear it now: `docker compose exec redis redis-cli --scan --pattern 'rl:signin-email*'` lists the keys of the three sign-in counts, then `redis-cli del <key>` |
| Everyone at one office/school gets 429 on sign-in | They share one public IP, and 100 sign-ins per 15 min is the per-IP limit | Raise `signinPerIp` in `src/app/middlewares/rate-limit.ts` |
| Limits seem to do nothing; API logs show `redis error` or `rate limit not counted` | Redis is down, and limits fail open on purpose so sign-in keeps working | `docker compose ps redis`; `docker compose up -d redis` |
| Every request appears to come from one IP | The API isn't seeing the real client address | It must be reached only through the edge proxy (it trusts exactly one proxy hop) |

### Deploys (GitHub Actions)

| Failing step / message | Cause | Fix |
|---|---|---|
| `Configure SSH` / `Upload` → `Permission denied (publickey)` | `VPS_SSH_KEY` is wrong or incomplete, or the public key isn't in `/home/deploy/.ssh/authorized_keys` | Redo [VPS-ACCESS Part 3](VPS-ACCESS.md#part-3-github-actions--vps); paste the **whole** private key |
| `Host key verification failed` | `VPS_KNOWN_HOSTS` is wrong, or the VPS was reinstalled | Run `ssh-keyscan` again and update the secret |
| `docker login` → `denied` | The images belong to another account, or the job lacks `packages: read` | Image names must be `ghcr.io/chiragdev1/…` |
| `migrate` fails with `55P03` | A lock it needed wasn't free within 5 seconds; nothing was changed, and the old API is still serving | Run the workflow again. If it keeps happening, something is holding the table: look for a long-running query or an open `psql` transaction |
| `migrate` fails otherwise | A migration's SQL failed; the old API is still serving | The log has the failed SQL and Postgres's error code (**SQLSTATE**). For the reason in words, run that SQL against a copy of the data. Fix the migration, push again |
| `--wait` → `container … is unhealthy` | The new version doesn't start | 🖥️ `docker compose logs api`; usually a missing setting in `api.env`. Roll back if needed |
| `network edge … could not be found` | The edge proxy isn't running | 🖥️ `cd /opt/edge && docker compose up -d` |
| `caddy validate` fails | A mistake in `deploy/ckauth.caddy` (or in another project's file in `/opt/edge/sites`, which is checked along with it) | Fix it and push; the live site file was never replaced |
| `the site file was not published: the one before is back` | The proxy's reload failed, or the deploy was cut off while publishing | Nothing to undo. Read the error above the line, then run the workflow again |
| `COULD NOT PUT THE OLD SITE FILE BACK` or `COULD NOT REMOVE THE NEW SITE FILE` | The deploy failed and so did its own undo (a full disk, or folder rights) | 🖥️ VPS: do what the line says (it names the files), then `cd /opt/edge && docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile` |
| The `Rate limits` step fails | The new API is live but isn't counting requests | Look for `rate limit not counted` or `redis error` in `docker compose logs api`; `docker compose ps redis` |
| Smoke test fails, everything else passed | The `DOMAIN` variable is missing or wrong in the `production` environment; or, for the API, `/api/health` answers `503` because the new API can't reach its database (check `DATABASE_URL` in `api.env` and `docker compose logs api`) | Step 7d |
| The deploy job never starts | Required reviewers are on | Approve it in the run |
| `Refusing to deploy: … would go back` | The run or its image is older than what's live: a re-run, or an older merge approved after a newer one | Start a new run of the workflow on `main` (**Run workflow**, tag empty). If you rolled back and the bad commit isn't fixed or reverted on `main` yet, do that first: any newer run of this service brings it back. If the older merge was the only one to change this service, that run is what deploys it. To go back on purpose, [type the tag](#rolling-back) |
| `Refusing to deploy: …_TAG on the server is missing, or isn't the full sha…` | A tag line in `/opt/ckauth/.env` was edited by hand, or names a commit that's no longer in the history | 🖥️ `docker ps` shows the commit each image runs: put the full SHA on its line in `.env`. If that commit was removed from the history, put `latest` there and start a run on `main` at once |
| `Refusing to deploy: … .last-run …` isn't one commit | `/opt/ckauth/.last-run` is empty, was edited, or names a commit that's no longer in the history. Rollbacks are refused too until it's right | 🖥️ In `/opt/ckauth`: put in it the commit of the last run that reached the server (GitHub → **Actions**, the newest **API** or **Web** run whose *Write down this run's commit* step ran; the run's own commit, not a tag typed for a rollback): `rm -f .last-run && echo <full sha> > .last-run`. If that commit is no longer in the history, or you can't tell, only `rm -f .last-run`: the next deploy goes on by the tags alone and writes a new one, so make it a new run on `main` |
| `Refuse to go backwards` fails without a `Refusing` line | The server couldn't be reached, `.env` has neither tag line, or `.last-run` can't be read | Check the SSH secrets, `.env`, and that `deploy` can read `.last-run` |

### On the server

| Symptom | Fix |
|---|---|
| `api` keeps restarting | `docker compose logs api`. Usually a missing `EMAIL_FROM`/`RESEND_API_KEY` or a wrong `POSTGRES_PASSWORD` |
| `api crashed` in the logs | An error nothing caught. The line holds the error; the API exits and Docker starts it again. Fix the cause the line names |
| `redis not answering` | Redis is down or frozen (checked every 30 seconds). `docker compose ps redis`, then `docker compose restart redis` |
| `security notice not delivered` in the logs | An email such as "Your password was changed" was given up: Resend refused it, or was out of reach at every try for 22 hours. `mail` and `userId` say which and whose. Look at the `reason` of the `mail failed` and `mail retry failed` lines before it: `settings` means the API key or the sender's domain, `quota` the plan's limit, `refused` a bad address. Tell the person another way if it matters |
| `failed email not saved` in the logs | An email failed, and the database couldn't save it for another try, so it may be lost (one with a link can still be tried again for about 3 minutes). Look for the database's error beside it |
| The API was rolled back to a version without `failed_emails`, for more than 7 days | Nothing deletes the rows there, and the privacy policy promises 8 days. `docker compose exec db psql -U ckauth -c 'delete from failed_emails'` |
| `photo deletion failed` in the logs | ImageKit has refused or not answered for a day or more, so a photo we said we'd delete is still there. The API keeps trying, once a day. If every photo fails, check `IMAGEKIT_PRIVATE_KEY` and ImageKit's status page. If it's one file, delete it yourself in ImageKit's **Media library**: the line's `fileId` names it, and the next try finds it gone and stops. `docker compose exec db psql -U ckauth -c 'select * from pending_photo_deletions'` lists what is waiting. A line that comes once and has no row there is a photo nobody could write down, because the database was failing: delete that one by hand |
| `rate limits counted in memory` at start | `REDIS_URL` isn't set, so the limits are forgotten at every restart. `deploy/compose.yml` sets it: check the copy in `/opt/ckauth` |
| The **Performance** workflow's certificate step fails | Caddy isn't renewing the certificate, or the site is down. 🖥️ `cd /opt/edge && docker compose logs caddy`, and check that the DNS record and ports 80 and 443 still reach the server |
| Disk full | `docker system df`, then `docker image prune -a` (removes images no container uses). Check `du -sh /opt/ckauth/backups` |
| Locked out of SSH | 🌐 hPanel → VPS → **Browser terminal**, which always works. See [VPS-ACCESS troubleshooting](VPS-ACCESS.md#troubleshooting) |

---

## Part E: Reference

### Files in the repo

| Path | What it is |
|---|---|
| `Dockerfile` | Builds the API image (non-root, production dependencies only) |
| `frontend/Dockerfile`, `frontend/Caddyfile` | Builds the web image: the React build served by Caddy on :8080. `/` is the prerendered home page; the app routes get the `app.html` shell with `X-Robots-Tag: noindex`; anything else is a real 404 |
| `deploy/compose.yml` | The CKAuth stack: `db`, `redis`, `migrate`, `api`, `web`, each with CPU/memory caps |
| `deploy/ckauth.caddy` | Public routing and security headers for `ckauth.chiragdev.com` |
| `deploy/deploy.sh` | Runs on the VPS during a deploy: `deploy.sh <api\|web> <sha>` |
| `deploy/backup.sh` | Nightly database dump and its encrypted off-site copy, both kept 13 days |
| `deploy/after-restore-oidc.sql`, `deploy/after-restore-oidc-no-events.sql` | Run by hand after restoring a backup: take back what Sign in with CKAuth must not bring back ([Restoring a backup](#restoring-a-backup)) |
| `deploy/edge/` | The shared proxy (`compose.yml`, `Caddyfile`) |
| `deploy/env.sample`, `deploy/api.env.sample`, `deploy/backup.env.sample` | Templates for `/opt/ckauth/.env`, `api.env` and `backup.env` |
| `deploy/setup-vps.sh` | One-time server preparation |
| `.github/workflows/api.yml`, `web.yml` | Build and deploy pipelines (by changed path) |
| `.github/workflows/deploy.yml` | The deploy job both pipelines share |
| `scripts/deploy-direction.js` | Run by that job before it copies anything: [a deploy can't go backwards](#rolling-back) |
| `.github/workflows/repo.yml` | The repo checks (`scripts/check-repo.js`) and their own tests, on every pull request and on Mondays |
| `.github/workflows/perf.yml` | Weekly speed measurement of the live site, and its certificate check (see "Performance measurements") |

### Files on the VPS

| Path | Created by | Notes |
|---|---|---|
| `/opt/edge/compose.yml`, `Caddyfile` | You (step 4) | Changes rarely; see [The shared proxy's own config](#the-shared-proxys-own-config) |
| `/opt/edge/sites/ckauth.caddy` | Every CKAuth deploy | Don't edit it on the server; edit it in the repo |
| `/opt/ckauth/compose.yml`, `deploy.sh`, `backup.sh` | Every deploy | Don't edit them on the server; they're overwritten |
| `/opt/ckauth/.last-run` | Every deploy | The commit of the last run that changed the server, so an older one is refused ([rolling back](#rolling-back)) |
| `/opt/ckauth/.env`, `api.env` | You (step 6) | Secrets. `chmod 660`, `deploy` group only. Not in git |
| `/opt/ckauth/backup.env` | You (step 10) | Secrets for the off-site backup. `chmod 600`, your user only. Not in git |
| `/opt/ckauth/backups/` | `backup.sh` | 13 days of dumps, and `backup.log` |

### Ports

| Port | Open to | Used by |
|---|---|---|
| 22 | Internet | SSH (key only) |
| 80, 443 (TCP), 443 (UDP) | Internet | The edge proxy (HTTP → HTTPS redirect, HTTPS, HTTP/3) |
| 8080 | The `edge` Docker network only | `ckauth-api`, `ckauth-web` |
| 5432 | The `internal` Docker network only | Postgres |
| 6379 | The `internal` Docker network only | Redis (rate-limit counts; nothing stored on disk) |

### GitHub `production` environment

| Kind | Name | Value |
|---|---|---|
| Secret | `VPS_HOST` | VPS IP |
| Secret | `VPS_USER` | `deploy` |
| Secret | `VPS_SSH_KEY` | Private deploy key |
| Secret | `VPS_KNOWN_HOSTS` | `ssh-keyscan` line |
| Variable | `DOMAIN` | `ckauth.chiragdev.com` |
