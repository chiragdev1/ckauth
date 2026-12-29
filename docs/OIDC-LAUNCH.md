# Sign in with CKAuth: the launch

The plan for opening [Sign in with CKAuth](OIDC.md) (other sites letting people sign in with their CKAuth account) as a **Beta**: an early release that may still change. It follows [spec 08](specs/08-launch.md).

> **The launch is not cleared, and nothing here is live.** The switch that turns the feature on (`OIDC_ENABLED`) is off in production. Three things [the proof](OIDC-PROOF.md) calls blockers aren't met, and most of the list below is still to do.

Words used here: **staging** is a copy of the live setup, used only for trying things out. It doesn't exist yet. The **demo app** is a small site of our own that signs people in with CKAuth, so the first real use is ours. Both have their own plan, outside this repository. A **gate** is a check with a pass mark, set before the work began.

## The checklist

Nothing is ticked from memory: a row is done only when its proof can be opened. The states are **done**, **owner does it**, **needs staging** and **not built**.

| # | Must be true before the switch | State | What's left, and the proof |
|---|---|---|---|
| B1 | Every blocker gate passes on the exact commit being deployed | **Not built** (P6), **needs a run** (P5), **needs staging** (P12) | P5: RS256 was added on 29 Dec 2026, so "Config OP" is expected to pass. Confirm it in a new conformance run. P6: ordinary sign-in against the ASVS security checklist, chapters 6 and 7. P12: the drills. [The gates](OIDC-PROOF.md#the-gates). A green `proof.yml` run isn't enough |
| B2 | The owner's accounts have a strong second factor: inbox, domain registrar, GitHub, hosting panel, mail, backups. Branch protection is on | **Owner does it** | The owner confirms this privately before the switch |
| B3 | The signing key and the encryption key have an offline copy, and neither matches staging's | **Owner does it**, **needs staging** | The owner confirms this privately before the switch. [Making the keys](DEPLOYMENT.md#step-6-create-the-settings-files-on-the-vps) |
| B4 | The Privacy Policy and Terms say what each scope shares, name every registered app, how to disconnect, that apps keep what they received, and how long things are kept, with a new date | **Owner does it** | [The wording](#privacy-policy-and-terms) is written, not applied: it goes in when an app is about to be registered |
| B5 | Developer docs someone new can integrate from | **Done** (the guide) | [OIDC-GUIDE.md](OIDC-GUIDE.md). Still to try: someone new integrating from it alone in under an hour (**owner does it**) |
| B6 | `SECURITY.md` with private reporting on, and `/.well-known/security.txt` | **Owner does it** | Written: [SECURITY.md](../SECURITY.md), [security.txt](../frontend/public/.well-known/security.txt) and its [check](../scripts/checks/security-txt.test.js). Both point to GitHub's **private vulnerability reporting** (Settings, Code security). The owner confirms this privately before the switch. The file is live after the next web deploy |
| B7 | Alerts, each seen to fire | **Owner does it** | [The conditions](#alerts) are written. They're set up in the separate monitoring repository. The owner confirms this privately before the switch |
| B8 | Runbooks, each practised once | **Needs staging** | Written, none practised: [when something goes wrong](DEPLOYMENT.md#sign-in-with-ckauth-when-something-goes-wrong) |
| B9 | The restore runbook also takes back what a backup brings back | **Needs staging** | [Restoring a backup](DEPLOYMENT.md#restoring-a-backup). Its SQL is tested on a test database ([after-restore.test.ts](../test/after-restore.test.ts)); the drill on a real server isn't done |
| B10 | The four big decisions have been looked at again | **Owner does it** | [The decisions](specs/README.md#the-four-big-decisions) |
| B11 | A deploy can't go backwards by accident | **Owner does it** (built) | Built, with [its tests](../scripts/checks/deploy-direction.test.js) ([how it decides](specs/08-launch.md#b11-a-deploy-cant-go-backwards)). It counts once it's seen working on the first deploy after it merges. Never re-run a run from before it |

## Privacy Policy and Terms

The policy describes only what is live, so `frontend/src/pages/legal.tsx` is **not changed yet**. Make this change when the first app is about to be registered, deploy it, and only then register the app.

**Before you do:** both pages promise notice. The policy says people are emailed before a change that affects how their data is used, and the Terms promise 15 days' notice of significant changes. Decide whether this counts, and if it does, send the email first. The wording hasn't been checked by a lawyer.

### Privacy Policy

In the section **Who we share it with** (`id: 'sharing'`), replace the paragraph that starts "**Sites you allow through Sign in with CKAuth**" with:

> **Sites you allow through Sign in with CKAuth** (in beta). Nothing about who you are is sent before you press Allow. What a site gets depends on what its consent screen listed:
>
> - **Who you are** (always): a random ID we keep for you on that site's web address (for an app installed on your device, an ID for that app alone), and the time you last typed your password.
> - **Your name:** your first name and, if you gave one, your last name.
> - **Your email address:** the address, and that you confirmed it.
> - **Stay connected:** no extra data. The site can keep you signed in, and read the details above again while you're away, for up to 30 days. It stops sooner if the site doesn't use it for 14 days.
>
> You can disconnect a site from your dashboard at any time, and it then gets nothing more from us. It keeps what it already received: to have that deleted, ask the site.
>
> **The sites that use it today:**
>
> - **APP NAME** (`WEB ADDRESS`): may ask for your name and email address, and to stay connected.

One line for each app registered on `/admin/apps`, with only what that app may ask for. The list and the registered apps must match: add a line before registering an app.

How long things are kept is already in **How long we keep it**, and needs no change.

### Terms

Add a section after **Other services** (`id: 'third-parties'`), with `id: 'sign-in-with-ckauth'` and the heading **Sign in with CKAuth (beta)**:

> Some sites let you sign in with your CKAuth account. Nothing about who you are is shared with a site until you press Allow, and you can disconnect it from your dashboard at any time. Those sites aren't ours: their own terms and privacy policy cover what they do with your account and with what they receive. While it's in beta it may change, stop working for a while or be switched off, and we may switch off a site's access to protect people.

### The date

Set `UPDATED` to the day the change goes live. Both pages use it.

## Alerts

An **alert** is a message to the owner's phone when something in the logs or from outside looks wrong. Each must be **seen to fire** once, on staging, before it counts. The owner confirms this privately before the switch.

The API writes one JSON line per event, with a `level`, a fixed message `msg` and fields such as `route` and `status` ([Logs and status](DEPLOYMENT.md#logs-and-status)). The thresholds are a first guess: change them once real traffic shows what's normal. The monitoring copy of the logs is cut down on purpose, so whoever builds these checks first that it keeps the fields they use.

| Alert | Fires when | What it watches | How to make it fire |
|---|---|---|---|
| A token was used twice (it was probably copied) | any 1 line | `msg` is `oauth token reuse detected` ([revoke.ts](../src/app/oauth/revoke.ts)) | redeem the same sign-in code twice |
| An app's secret is wrong, or being guessed (`invalid_client`) | 20 in 5 minutes | `route` is `/oauth/token` or `/oauth/revoke`, `status` 401 | send 20 token requests with a wrong secret |
| Server errors at `/oauth/` | 3 in 5 minutes | `level` is `error` and `route` starts `/oauth/`. Not only status 500: a fault at `/oauth/authorize` answers with a redirect (302) | stop the database for a moment and try to sign in |
| The signing key can't be used | any 1 line | `msg` starts `oidc keys unusable` ([keys.ts](../src/app/oidc/keys.ts)), written once when the API starts | set `OIDC_SIGNING_KEY` or `OIDC_RSA_SIGNING_KEY` to nonsense and restart |
| A limit is being hit (`429`, too many requests) | 5 in 15 minutes | `route` starts `/oauth/`, `status` 429 | send 55 token requests with a wrong secret from one address |
| The key list can't be reached from outside | 2 checks in a row, 5 minutes apart | `https://ckauth.chiragdev.com/.well-known/jwks.json` doesn't answer 200 with a `keys` list. Watch it only while the feature is on | switch the feature off on staging (watching staging's address) |
| An admin's code is locked | any 1 line | `msg` is `mfa locked` ([second-factor.ts](../src/app/auth/utils/second-factor.ts)) | type five wrong codes |

## The five steps

Never on a Friday, or on a day nobody can watch it. 🖥️ means on the server, 💻 on your laptop.

**Going back, at any step** (🖥️, under 2 minutes; [what it stops](DEPLOYMENT.md#switch-sign-in-with-ckauth-off)):

```bash
cd /opt/ckauth
sed -i 's/^OIDC_ENABLED=.*/OIDC_ENABLED=false/' api.env
docker compose up -d api
```

### 1. Deploy with the switch off

Merge the pull request. Deploy the API first, then the web app (if deploys wait for approval, approve in that order). If one of the two didn't deploy because none of its files changed, start it: 💻 `gh workflow run api.yml --ref main` or `gh workflow run web.yml --ref main`.

💻

```bash
git switch main && git pull && git rev-parse HEAD
ssh vps 'grep -E "^(API|WEB)_TAG" /opt/ckauth/.env'        # both are that commit
node scripts/check-live-headers.js https://ckauth.chiragdev.com   # says sign in with ckauth is off
```

**Go on when** both run the merged commit, the check passes and the site is normal. **Go back if** anything changed for users ([Rolling back](DEPLOYMENT.md#rolling-back)).

### 2. Switch on, with the demo app only

First: the policy above is live and names the demo app, and an admin has a second factor ([how](DEPLOYMENT.md#the-second-factor-of-an-admin)).

🖥️

```bash
cd /opt/ckauth
grep -c '^OIDC_SIGNING_KEY=.' api.env        # 1. 0 means there's no ES256 key: make one first (Step 6 of the setup)
grep -c '^OIDC_RSA_SIGNING_KEY=.' api.env    # 1. 0 means there's no RSA key: the same
sed -i 's/^OIDC_ENABLED=.*/OIDC_ENABLED=true/' api.env
grep -c '^OIDC_ENABLED=true$' api.env        # 1. if 0: echo 'OIDC_ENABLED=true' >> api.env
docker compose up -d api
docker compose logs api | grep 'oidc keys unusable'      # prints nothing
docker exec ckauth-api-1 node -e "fetch('http://localhost:8080/.well-known/jwks.json').then(r => r.json()).then(b => console.log(b.keys ? b.keys.map(k => k.alg + ' ' + k.kid) : b))"      # two keys: RS256, then ES256
```

💻 `node scripts/check-live-headers.js https://ckauth.chiragdev.com` now says the feature is on. Then register **only the demo app** on `/admin/apps`, and try sign-in, refresh, disconnect and sign-out from outside. No announcement.

**Practise switching off,** and time it (🖥️). It must take under 2 minutes, and CKAuth's own sign-in must keep working. Then switch on again.

```bash
time ( sed -i 's/^OIDC_ENABLED=.*/OIDC_ENABLED=false/' api.env && docker compose up -d api &&
  until [ "$(curl -s -o /dev/null -w '%{http_code}' https://ckauth.chiragdev.com/.well-known/jwks.json)" = 404 ]; do sleep 2; done )
```

**Go on when** all of it works. **Go back if** any blocker test fails live.

### 3. Leave it for 7 days

🖥️ Each day (the logs rotate, and a new container starts empty, so don't skip days):

```bash
cd /opt/ckauth
docker compose logs --since 24h api | grep '"level":"error"'
docker compose logs --since 24h api | grep -E 'oauth token reuse detected|mfa locked|oidc keys unusable'
```

**Go on when** there's no severe incident, no unexplained server error and no false reuse alarm. **Go back if** there's one data exposure, or sign-in is down for 10 minutes.

### 4. The first outside app

Before it: decision G3 (the format of the access token) has had its second look, the written terms for the app's owner exist (not written yet), the policy names the app, and its owner has integrated from the guide alone. Then 💻 register it at `https://ckauth.chiragdev.com/admin/apps`, and give its owner the client ID, and the secret privately.

**Go on when** a week passes without trouble. **Go back if** the owner needed help the docs didn't give: fix the docs first.

### 5. Announce

The home page, the search text and articles, in one pull request. Say **Beta**. Claim no certification, no conformance with OpenID Connect while gate P5 fails, and nothing that isn't live.

## When the Beta ends

When every condition in decision G4 of [the decisions](specs/README.md#the-four-big-decisions) holds.
