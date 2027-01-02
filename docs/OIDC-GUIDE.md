# Sign in with CKAuth: the developer guide (Beta)

> **Not open to apps yet.** Sign in with CKAuth is switched off on `ckauth.chiragdev.com`: every address in this guide answers `404`. There is no way to register an app yourself, and nobody outside can ask for one yet. This guide is written ahead of the launch, so it can be followed and tested before anyone depends on it. The state of the launch: [OIDC-LAUNCH.md](OIDC-LAUNCH.md).

This guide is for a developer adding a "Sign in with CKAuth" button to their own app. CKAuth does the sign-in, asks the person what they agree to share, and tells your app who they are.

It uses **OpenID Connect** (OIDC), the open standard behind "Sign in with Google". So you don't need a CKAuth library: use an ordinary OIDC library for your language.

**ID token signatures:** each app has one setting at CKAuth, **RS256** (an RSA signature, the default for a new app, and what most libraries expect) or **ES256** (an elliptic-curve signature). Your library and CKAuth must agree. See [the settings every app needs](#the-settings-every-app-needs).

## Contents

- [The words used here](#the-words-used-here)
- [Register your app](#register-your-app)
- [The settings every app needs](#the-settings-every-app-needs)
- [Quickstart: an app with a server](#quickstart-an-app-with-a-server)
- [Quickstart: an app in the browser](#quickstart-an-app-in-the-browser)
- [Quickstart: a mobile app](#quickstart-a-mobile-app)
- [Check the ID token](#check-the-id-token)
- [Know the person by `sub`](#know-the-person-by-sub)
- [Keep someone signed in](#keep-someone-signed-in)
- [Disconnection: a person can leave at any time](#disconnection-a-person-can-leave-at-any-time)
- [Sign out](#sign-out)
- [Other things that behave differently](#other-things-that-behave-differently)
- [Limits](#limits)
- [Errors](#errors)
- [Before you go live](#before-you-go-live)
- [What "Beta" means](#what-beta-means)

## The words used here

| Word | Means |
|---|---|
| **Provider** | CKAuth: the service that signs people in |
| **Client**, or **app** | Your website or app |
| **Issuer** | The provider's address, which names it: `https://ckauth.chiragdev.com` |
| **Redirect URI** | The address in your app that CKAuth sends the person back to |
| **Scope** | A permission your app asks for, such as `email` |
| **Code** | A one-time value your app swaps for tokens |
| **PKCE** | Proof Key for Code Exchange: your app makes a random secret for each sign-in, and shows it when it swaps the code. A stolen code is useless without it |
| **ID token** | A signed note that says who signed in |
| **Access token** | What your app shows to read the person's profile |
| **Refresh token** | What your app swaps for new tokens later, without asking the person again |
| **`sub`** | "Subject": the person's ID, different for each site |

More terms are in the [glossary](GLOSSARY.md#sign-in-with-ckauth-openid-connect).

## Register your app

Only a CKAuth admin can register an app. They need:

| What | Rule |
|---|---|
| **Name** | At most 80 characters. People see it when they're asked to allow your app |
| **Kind** | **Confidential:** your app has a server that can keep a secret. **Public:** it runs in the browser or on the person's device, where anything can be read |
| **Redirect URIs** | 1 to 10, each at most 512 characters. See below |
| **After sign-out addresses** | Optional. Where a person may return after signing out |
| **Scopes** | `openid` (always), and any of `profile` (name), `email` (email address) and `offline_access` (stay signed in) |

Your app is also named in CKAuth's Privacy Policy before anyone signs in to it.

You get a **client ID** (public). A confidential app also gets a **client secret**, which starts with `ckauth_secret_` and is shown once. Keep it on your server only.

### Which redirect URIs are accepted

| Your app | Redirect URI | Notes |
|---|---|---|
| A website, with or without a server | `https://shop.example/callback` | A public host name: no port, no IP address. Every address of one app is on the same host |
| An app on a computer, or development on your machine | `http://127.0.0.1/callback` | CKAuth accepts any port for it. `localhost` is **not** accepted |
| A mobile app | `com.example.app:/callback` | A **private scheme** (your own domain backwards), with one slash. Public apps only |

- CKAuth compares the address character for character. A trailing slash or a different letter case is another address.
- Don't put a query string in it: some libraries drop it when they swap the code.
- An address may not have a `#`, a user name, or a parameter CKAuth adds itself (`code`, `state`, `iss`, `error`, `error_description`, `error_uri`).
- One app can't have both `https` and `127.0.0.1` addresses. Register a second app for development.
- The host of a website can't change later, because it decides every person's `sub`.

## The settings every app needs

| Setting | Value |
|---|---|
| Issuer | `https://ckauth.chiragdev.com` |
| Discovery document (the list of every address and option) | `https://ckauth.chiragdev.com/.well-known/openid-configuration` |
| Flow | Authorization code (`response_type=code`) with PKCE, method `S256`. Required of every app, confidential ones too |
| ID token signature | **`RS256`** by default, or **`ES256`**: whichever your app is set to at CKAuth |
| How a confidential app proves itself | `client_secret_basic`: the secret goes in the `Authorization` header. A secret in the request body is refused |
| How a public app proves itself | `none`: it sends `client_id` only |
| Scopes | `openid profile email offline_access`, or fewer |

### Which algorithm to pick

Keep **RS256** unless you have a reason not to: most libraries then need no setting. Pick **ES256** if your app is already set to accept only ES256, or you want shorter tokens. The admin chooses it when registering your app, and can change it later. A change applies from the next sign-in or refresh, so change your app at the same time.

An app registered before 29 Dec 2026 is on **ES256**, and keeps working with the ES256 setting it already has.

### `openid-client` version 6 (Node.js)

```js
const config = await client.discovery(
  new URL('https://ckauth.chiragdev.com'),
  clientId,
  {id_token_signed_response_alg: 'RS256'},   // accept nothing else: your app's setting at CKAuth
  client.ClientSecretBasic(clientSecret),    // a public app: client.None()
)
```

- **Pass `ClientSecretBasic` yourself.** If you pass the secret alone, version 6 sends it in the body, and CKAuth refuses it with `invalid_request`.
- Without the algorithm setting, version 6 accepts whatever the discovery document lists. Setting it means a changed document can't change what you accept.

### `openid-client` version 5

Its default is `RS256`, so an RS256 app needs no algorithm setting. An ES256 app **must** set it:

```js
const { Issuer } = require('openid-client')

const issuer = await Issuer.discover('https://ckauth.chiragdev.com')
const ckauth = new issuer.Client({
  client_id: clientId,
  client_secret: clientSecret,
  redirect_uris: ['https://shop.example/callback'],
  response_types: ['code'],
  // an ES256 app only: id_token_signed_response_alg: 'ES256',
  // a public app: leave out client_secret, and add token_endpoint_auth_method: 'none'
})
```

Version 5 already uses `client_secret_basic`.

### Any other library

Most need no setting for an RS256 app. For an ES256 app, look for a setting named like "ID token signed response algorithm" and set it to `ES256`.

## Quickstart: an app with a server

This is a whole small app: sign in, show the email, sign out. It uses Node.js 24 and `openid-client` version 6, and follows CKAuth's own browser test (`e2e/oauth-server-app.spec.ts`).

1. Register a **confidential** app with the redirect URI `https://shop.example/callback` and the after sign-out address `https://shop.example/` (with your own host).
2. To try it on your own machine (for now on staging or your own copy of CKAuth), register a second app with `http://127.0.0.1:3000/callback` and `http://127.0.0.1:3000/`, and use `APP_ORIGIN=http://127.0.0.1:3000`. After sign-out addresses have no free port, so give the port.
3. `npm init -y && npm install openid-client@6`
4. Save this as `app.mjs`:

```js
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import * as client from 'openid-client'

const ORIGIN = process.env.APP_ORIGIN // the public address of this app, e.g. https://shop.example
const REDIRECT_URI = `${ORIGIN}/callback`
const SECURE = ORIGIN.startsWith('https://') ? '; Secure' : ''

const config = await client.discovery(
  new URL(process.env.CKAUTH_ISSUER ?? 'https://ckauth.chiragdev.com'),
  process.env.CKAUTH_CLIENT_ID,
  { id_token_signed_response_alg: 'RS256' }, // your app's setting at CKAuth
  client.ClientSecretBasic(process.env.CKAUTH_CLIENT_SECRET),
  // also check the ID token's signature against CKAuth's public keys
  { execute: [client.enableNonRepudiationChecks] },
)

// in memory, to keep the example short: a real app uses its database
const flows = new Map() // flow cookie -> what to compare when the person comes back
const sessions = new Map() // session cookie -> the signed-in person

const cookie = (req, name) => new RegExp(`(?:^|; )${name}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1]
const setCookie = (name, value, seconds) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${SECURE}`
const escape = (text) => String(text).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)

async function signIn(res) {
  const flow = { verifier: client.randomPKCECodeVerifier(), state: client.randomState(), nonce: client.randomNonce() }
  const id = randomUUID()
  flows.set(id, flow)
  setTimeout(() => flows.delete(id), 10 * 60 * 1000).unref()
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: REDIRECT_URI,
    scope: 'openid profile email offline_access',
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: await client.calculatePKCECodeChallenge(flow.verifier),
    code_challenge_method: 'S256',
  })
  res.writeHead(302, { location: url.href, 'set-cookie': setCookie('flow', id, 600) }).end()
}

async function callback(req, res) {
  // the cookie ties the answer to the browser that started this sign-in
  const id = cookie(req, 'flow')
  const flow = flows.get(id)
  flows.delete(id)
  if (!flow) return res.writeHead(400).end('This sign-in has expired. Start again.')

  // checks state and iss, swaps the code once, and checks the ID token
  const tokens = await client.authorizationCodeGrant(config, new URL(req.url, ORIGIN), {
    pkceCodeVerifier: flow.verifier,
    expectedState: flow.state,
    expectedNonce: flow.nonce,
    idTokenExpected: true,
  })
  const { sub } = tokens.claims()
  // the last argument makes the library refuse a profile for anyone else
  const profile = await client.fetchUserInfo(config, tokens.access_token, sub)

  const sid = randomUUID()
  sessions.set(sid, { sub, email: profile.email, idToken: tokens.id_token, refreshToken: tokens.refresh_token })
  res.writeHead(303, {
    location: '/',
    'referrer-policy': 'no-referrer', // the address of this page holds the code
    'set-cookie': [setCookie('sid', sid, 7 * 24 * 3600), setCookie('flow', '', 0)],
  }).end()
}

async function signOut(req, res) {
  const sid = cookie(req, 'sid')
  const session = sessions.get(sid)
  if (!session) return res.writeHead(303, { location: '/' }).end()
  sessions.delete(sid) // your own session ends first
  if (session.refreshToken) await client.tokenRevocation(config, session.refreshToken)
  const url = client.buildEndSessionUrl(config, { id_token_hint: session.idToken, post_logout_redirect_uri: `${ORIGIN}/` })
  res.writeHead(303, { location: url.href, 'set-cookie': setCookie('sid', '', 0) }).end()
}

http.createServer(async (req, res) => {
  try {
    // inside the try: a request for "//" isn't a valid address, and would otherwise end the whole process
    const { pathname } = new URL(req.url, ORIGIN)
    if (pathname === '/sign-in') return await signIn(res)
    if (pathname === '/callback') return await callback(req, res)
    // POST only: another site's form can't send this cookie, so it can't sign your visitor out
    if (pathname === '/sign-out' && req.method === 'POST') return await signOut(req, res)
    const session = sessions.get(cookie(req, 'sid'))
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(session
      ? `<p>Signed in as ${escape(session.email)}</p><form method="post" action="/sign-out"><button>Sign out</button></form>`
      : '<p><a href="/sign-in">Sign in with CKAuth</a> (Beta)</p>')
  } catch (error) {
    console.error(error.name, error.error ?? error.code ?? '')
    res.writeHead(400, { 'content-type': 'text/plain' }).end('Sign-in failed. Go back to the start and try again.')
  }
}).listen(Number(process.env.PORT ?? 3000))
```

5. Run it behind your HTTPS proxy:

```bash
APP_ORIGIN=https://shop.example CKAUTH_CLIENT_ID=… CKAUTH_CLIENT_SECRET=… node app.mjs
```

For a real app, also [keep people signed in](#keep-someone-signed-in) safely and handle [disconnection](#disconnection-a-person-can-leave-at-any-time).

## Quickstart: an app in the browser

For a single-page app with no server of its own. It follows CKAuth's browser test (`e2e/oauth-browser-app.spec.ts`).

**Consider a server first.** In a browser app, any script that runs on your page can read the tokens. If you have a server, let it do the sign-in (the quickstart above) and give the page only a cookie.

1. Register a **public** app with the redirect URI `https://notes.example/callback`. CKAuth lets pages on **the origin of your redirect URIs** (scheme, host and port) call it from the browser. This is called **CORS**.
2. For development (for now on staging or your own copy of CKAuth), register a second public app with `http://127.0.0.1:5173/callback`, and open your app at `http://127.0.0.1:5173`, not `localhost`. The port must be in the registered address for CORS to work.
3. `npm install openid-client@6`, and use it with your bundler:

```js
import * as client from 'openid-client'

const ISSUER = 'https://ckauth.chiragdev.com'
const CLIENT_ID = 'your client ID'
const redirectUri = `${location.origin}/callback`

const config = await client.discovery(
  new URL(ISSUER), CLIENT_ID,
  { id_token_signed_response_alg: 'RS256' }, // your app's setting at CKAuth
  client.None(), // a public app has no secret
  { execute: [client.enableNonRepudiationChecks] },
)

// one place for the tokens, shared by every tab of your app
function save(tokens) {
  const saved = {
    sub: tokens.claims().sub,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    idToken: tokens.id_token,
    expiresAt: Date.now() + tokens.expires_in * 1000,
  }
  localStorage.setItem('ckauth', JSON.stringify(saved))
  return saved
}
const load = () => JSON.parse(localStorage.getItem('ckauth') ?? 'null')

export async function signIn() {
  const flow = { verifier: client.randomPKCECodeVerifier(), state: client.randomState(), nonce: client.randomNonce() }
  sessionStorage.setItem('flow', JSON.stringify(flow))
  location.href = client.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri,
    scope: 'openid profile email offline_access',
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: await client.calculatePKCECodeChallenge(flow.verifier),
    code_challenge_method: 'S256',
  }).href
}

// every change to the stored tokens takes this lock, so only one tab at a time makes one
const inTurn = (work) => navigator.locks.request('ckauth-tokens', work)

// call this when your app loads on /callback
export function finishSignIn() {
  return inTurn(async () => {
    const flow = JSON.parse(sessionStorage.getItem('flow') ?? 'null')
    sessionStorage.removeItem('flow')
    if (!flow) throw new Error('This sign-in has expired. Start again.')
    const address = new URL(location.href)
    history.replaceState(null, '', '/') // take the code out of the address bar
    const tokens = await client.authorizationCodeGrant(config, address, {
      pkceCodeVerifier: flow.verifier, expectedState: flow.state, expectedNonce: flow.nonce, idTokenExpected: true,
    })
    save(tokens)
    return client.fetchUserInfo(config, tokens.access_token, tokens.claims().sub)
  })
}

// an access token that still works, or null when the person has to sign in again.
// one tab refreshes at a time, and the others then read what it saved
export function accessToken() {
  return inTurn(async () => {
    const saved = load()
    if (!saved) return null
    if (Date.now() < saved.expiresAt - 30_000) return saved.accessToken
    try {
      const tokens = await client.refreshTokenGrant(config, saved.refreshToken)
      if (tokens.claims().sub !== saved.sub) throw new Error('A different person')
      return save(tokens).accessToken
    } catch (error) {
      if (error.error !== 'invalid_grant') throw error
      localStorage.removeItem('ckauth')
      return null
    }
  })
}

// waits for a refresh that's under way: otherwise it would save new tokens after you removed the old ones
export function signOut() {
  return inTurn(async () => {
    const saved = load()
    if (!saved) return
    localStorage.removeItem('ckauth')
    try {
      await client.tokenRevocation(config, saved.refreshToken)
    } catch (error) {
      // offline, or CKAuth is down: the person is still signed out here
      console.warn('CKAuth did not revoke the refresh token', error.error ?? error.name)
    }
    location.href = client.buildEndSessionUrl(config, { id_token_hint: saved.idToken, post_logout_redirect_uri: `${location.origin}/` }).href
  })
}
```

For `signOut` to come back to your app, register `https://notes.example/` as an after sign-out address.

Rules for a browser app:

- **Don't send cookies to CKAuth** (`credentials: 'include'`). These addresses read none, and the browser would refuse the answer.
- A **"CORS error"** in the console means the page's origin isn't one your app registered.
- Don't put third-party scripts on your callback page, and send `Referrer-Policy: no-referrer` with it: the code is in its address.

## Quickstart: a mobile app

A mobile app is a **public** app: a secret inside an app can be extracted. Use a library that follows [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252) (the standard for sign-in from native apps), such as AppAuth. It opens the **system browser**, never a web view inside your app. This example uses [`react-native-app-auth`](https://github.com/FormidableLabs/react-native-app-auth), which wraps AppAuth.

> CKAuth has no automated test with a mobile library yet. The settings below come from CKAuth's code and the library's own documentation.

1. Register a **public** app with the redirect URI `com.example.app:/callback` (your own domain backwards).
2. Add the `com.example.app` scheme to your iOS and Android projects, as the library's setup guide says.
3. Sign in, refresh and sign out:

```js
import { authorize, refresh, revoke } from 'react-native-app-auth'

const config = {
  issuer: 'https://ckauth.chiragdev.com',
  clientId: 'your client ID',
  redirectUrl: 'com.example.app:/callback',
  scopes: ['openid', 'profile', 'email', 'offline_access'],
}

// opens the browser, and does PKCE, state and nonce for you
const result = await authorize(config)   // result.idToken, result.accessToken, result.refreshToken

// later: the answer has a NEW refresh token. Save it, and never use the old one again
const renewed = await refresh(config, { refreshToken: result.refreshToken })

// sign out. CKAuth needs client_id in the body from a public app
await revoke(config, { tokenToRevoke: renewed.refreshToken, sendClientId: true })
```

- Keep tokens in the iOS Keychain or the Android Keystore.
- Read the person's profile with `GET https://ckauth.chiragdev.com/oauth/userinfo` and `Authorization: Bearer <access token>`.
- Check that your library verifies the [ID token](#check-the-id-token) and accepts your app's algorithm (`RS256` or `ES256`).
- If your **own server** has to know who signed in, see below.
- People are asked to allow your app **every time they sign in** (see [below](#other-things-that-behave-differently)). Use `offline_access` so they sign in rarely.

### When your own server has to know who signed in

A signature only proves that CKAuth made a token, not that it was made for *this* sign-in. Someone who got hold of an older ID token of yours could send it to your server again. So your server chooses the **nonce** (a value used once), and refuses any token that doesn't carry one it's waiting for.

1. Before signing in, the app asks your server for a nonce. The server makes a long random one and remembers it for a few minutes.
2. The app passes it to the library, which sends it with the request (the library's documentation says to use `additionalParameters.nonce`):

   ```js
   const result = await authorize({ ...config, additionalParameters: { nonce } })
   // send result.idToken to your server
   ```

3. The server does every [check below](#check-the-id-token), the signature included. The token's `nonce` must be one the server made and hasn't used. It **deletes it on first use**, then starts its own session.

## Check the ID token

The ID token is a **JWT** (JSON Web Token): signed JSON. A good library does these checks. If you write them yourself, do all of them, and refuse the sign-in if one fails.

| Check | Rule |
|---|---|
| Signature | Your app's algorithm (`RS256` or `ES256`), with the key from `https://ckauth.chiragdev.com/.well-known/jwks.json` whose `kid` (key ID) matches the token's header. Refuse every other algorithm, `none` included |
| `typ` (header) | `JWT` |
| `iss` | Exactly `https://ckauth.chiragdev.com` |
| `aud` | Your client ID |
| `exp` | Not passed. Allow at most one minute of clock difference. An ID token lasts 5 minutes |
| `nonce` | The value you sent for this sign-in. A token from a refresh has none |
| `auth_time` | When the person last typed their password. Check it if you need a recent one: with `prompt=login`, not before you started this sign-in (allow a minute of clock difference); with `max_age`, no older than that, plus up to 10 minutes for the time they spent on CKAuth's pages |
| `sub` | Present. On a refresh, the same as before |

The token may also hold `name` (with `profile`), and `email` and `email_verified: true` (with `email`). `iat` says when it was made.

**Keys change.** Cache the key list, and fetch it again when you meet a `kid` you don't know. Pick a key by `kid`, never by its place in the list. Libraries do this.

The signature check matters most when a token reaches you in any way other than your own direct call to `/oauth/token`.

## Know the person by `sub`

- Key your user accounts on **`iss` + `sub`**, never on the email address. Emails change; `sub` doesn't.
- `sub` is **pairwise**: each site's host gets a different one, so two sites can't compare their user lists. All apps on one host share it. Each app on `127.0.0.1` or a private scheme has its own.
- **Compare `sub`** every time you're told about a person: `/oauth/userinfo` must give the same `sub` as the ID token, and so must a refreshed ID token.
- A person who deletes their CKAuth account and signs up again gets a new `sub`.
- If your app already has accounts, don't join one to a CKAuth sign-in only because the email matches. Ask the person to prove the old account first.

## Keep someone signed in

Ask for the `offline_access` scope. The person sees "Stay connected" on the consent screen, and you get a **refresh token**.

```
POST /oauth/token
grant_type=refresh_token&refresh_token=…
```

The answer has a new access token, a new ID token and a **new refresh token**.

- **One refresh at a time for each session.** A refresh token works once. If two requests, tabs, processes or servers send the same one, CKAuth takes it as a stolen token and ends the whole sign-in. Use a lock: in memory for one server, in your database or cache for several.
- **Save the new token before you use the answer for anything else.** There is no second chance with the old one.
- **If an answer is lost** (a timeout, a dropped connection) you can't know whether the token was used. Trying again may get `invalid_grant`; then ask the person to sign in again.
- A refresh token stops working after **14 days unused**, and **30 days after the sign-in** at the latest, however often it's used.
- You may ask for fewer scopes with `scope=openid email`. You can't ask for more.

**The access token lasts 10 minutes** (`expires_in: 600`). Treat it as a **meaningless string**: send it to CKAuth, don't read inside it, and don't use it as your own session. Its format may change without notice. Who signed in is in the ID token; the profile comes from `/oauth/userinfo`.

```
GET /oauth/userinfo
Authorization: Bearer <access token>
```

Send the token in that header only, never in the address.

## Disconnection: a person can leave at any time

A person can disconnect your app from their CKAuth dashboard at any moment. The same happens to every app when they change or reset their password, and when they delete their account.

**CKAuth doesn't call you to say so.** You find out on your next call:

| You call | You get |
|---|---|
| `/oauth/token` with the refresh token | `400` `invalid_grant` |
| `/oauth/userinfo` with an access token | `401` `invalid_token` |

A `401` alone doesn't say they've left: the access token may only have run out. **Refresh once.** If that works, carry on. If it answers `invalid_grant`, they have. If it answers `invalid_client`, keep your sessions ([below](#disconnection-a-person-can-leave-at-any-time)): the trouble is with your app, not with this person.

**What to do on `invalid_grant`:**

1. End your own session for that person.
2. Delete the tokens you hold for them.
3. Ask them to sign in again. CKAuth shows the consent screen again.
4. If they ask you to delete their data, delete it. CKAuth can't take back what you already received.

If your app keeps its own long sessions, call `/oauth/userinfo` or refresh from time to time, or you won't notice.

**Not every failure is a disconnection.** Keep your sessions and try again later when:

- CKAuth answers `429`, `500` or `503`, or can't be reached.
- Every address answers `404`: Sign in with CKAuth is switched off. Nothing is deleted, so tokens can work again when it's back.
- `/oauth/token` answers `401` `invalid_client`: your secret is wrong, or an admin switched your app off. Ask the admin. After a switch-off, old tokens stay dead, so people sign in again.

## Sign out

Do these in order:

1. End your own session.
2. Throw the refresh token away: `POST /oauth/revoke` with `token=<refresh token>`, and the same client authentication as at `/oauth/token`. It ends this sign-in only; other devices stay signed in. An access token can't be revoked, so delete your copy.
3. Optionally, offer to sign out of CKAuth too: send the browser to `https://ckauth.chiragdev.com/oauth/logout` with `id_token_hint=<ID token>`, `post_logout_redirect_uri=<a registered after sign-out address>` and `state`.

Step 3 shows a page that asks the person. They may choose to stay signed in to CKAuth, and your address is still called, so **don't tell them they're signed out of CKAuth**.

## Other things that behave differently

- **Apps on `127.0.0.1` or a private scheme are asked for consent every time.** Any program on a device can listen on such an address and pose as your app, so an earlier "Allow" proves nothing. So with `prompt=none` they never get a code: the answer is `consent_required`, or `login_required`.
- **Silent sign-in in a hidden iframe doesn't work.** The browser doesn't send CKAuth's cookie into a frame, so `prompt=none` there always answers `login_required`. Ask for `offline_access` and refresh instead.
- **A popup window works** for sign-in.
- **`prompt`** may be `login` (ask for the password), `consent` (ask again), `select_account` (same as `login`) or `none` (never show a page). **`max_age`** asks for the password if it was typed longer ago than that many seconds.
- **Asking isn't checking.** The request goes through the person's browser, so they can take `prompt=login` or `max_age` out of the address and still get back to your app. If something needs a fresh password, check [`auth_time`](#check-the-id-token) in the ID token.
- **`id_token_hint`** is read only with `prompt=none`. Without it the person may pick another account, so compare `sub` yourself.
- **The signed-in person may not be the one you expect.** Always go by the `sub` in the answer.
- Not supported: the implicit and hybrid flows, `response_mode` other than `query`, request objects (`request`, `request_uri`), self-registration, and the `claims` parameter (ignored).
- CKAuth isn't certified: it requires PKCE of every app and refuses a client secret in the request body ([details](OIDC-PROOF.md#p5-conformance)).

## Limits

Each limit counts over 15 minutes.

| Address | Limit | Counted per |
|---|---|---|
| `/oauth/authorize` | 100 requests | IP address |
| `/oauth/token` and `/oauth/revoke`, **failed** requests | 50, shared by the two | IP address |
| `/oauth/token`, **successful** requests | 600 | Confidential app: the app, across all its servers. Public app: app and IP address |
| `/oauth/revoke` | 600 | App and IP address |
| `/oauth/userinfo` | 1,200 | App and IP address |
| `/oauth/logout` | 100 | IP address |

**What a `429` means:** too many requests from you in the last 15 minutes. The body is `{"error": "temporarily_unavailable"}`, and the `Retry-After` header says how many seconds to wait. Nothing was used up, so the same code or refresh token is still good after the wait (a code lasts only 60 seconds, so start that sign-in again). Don't retry in a loop.

At `/oauth/authorize` and `/oauth/logout`, which are pages in the browser, there is no `429`: the person sees CKAuth's error page with `temporarily_unavailable`.

A confidential app's 600 covers every person's sign-ins and refreshes together. Refresh when you need a token, not on a timer.

## Errors

### On CKAuth's own page

The address is `…/authorize/error?error=<code>`. Your app is never called, because CKAuth has no address it can safely send the person to.

| Code | Cause | What to do |
|---|---|---|
| `invalid_client` | Unknown or switched-off client ID, or the app was changed while the person was signing in | Check the client ID. Ask the admin whether the app is on |
| `invalid_redirect_uri` | `redirect_uri` is missing, repeated, over 2,048 characters, or not exactly a registered one | Compare it character by character |
| `invalid_request` | A form sent to `/oauth/authorize` couldn't be read, or is too large | Send a smaller, well-formed form, or use `GET` |
| `request_expired` | The sign-in waited more than 10 minutes, was finished in another browser, or was already answered | The person starts again from your app |
| `invalid_logout` | A form sent to `/oauth/logout` couldn't be read, or is too large | As above |
| `temporarily_unavailable` | Over a [limit](#limits) | Wait 15 minutes |
| `server_error` | CKAuth failed | Try again later |

### Sent back to your redirect URI

`redirect_uri?error=…&error_description=…&state=…&iss=…`. Check `state` and `iss` first, as for a success.

| Code | Cause | What to do |
|---|---|---|
| `access_denied` | The person pressed Cancel | Show your signed-out page. Don't send them straight back |
| `invalid_request` | A repeated, missing or malformed parameter, a PKCE challenge included | Fix the request |
| `unsupported_response_type` | `response_type` isn't `code` | Use `code` |
| `invalid_scope` | No `openid`, or a scope your app isn't registered for | Ask only for registered scopes |
| `request_not_supported`, `request_uri_not_supported`, `registration_not_supported` | You sent `request`, `request_uri` or `registration` | Send ordinary parameters |
| `login_required` | `prompt=none`, and the person has to sign in (or isn't the one your hint names) | Send them again without `prompt=none` |
| `consent_required` | `prompt=none`, and the person has to allow your app | As above |
| `temporarily_unavailable` | CKAuth can't sign tokens at the moment | Try again later |
| `server_error` | CKAuth failed | Try again |

### From `/oauth/token` and `/oauth/revoke`

JSON: `{"error": "…", "error_description": "…"}`.

| Status | `error` | Cause | What to do |
|---|---|---|---|
| `400` | `invalid_request` | Not a form body, a repeated, missing or malformed parameter, the secret in the body, two different client IDs, a body too large, or a public app's page on an origin it didn't register | The description names the problem |
| `401` | `invalid_client` | Wrong or missing secret, unknown or switched-off app, or a public app sending a secret | Check the client ID and secret. Don't retry in a loop |
| `400` | `invalid_grant` (code) | The code is older than 60 seconds, already used, wrong, for another app, or your `code_verifier` or `redirect_uri` doesn't match | Start the sign-in again. A code gets **one try** |
| `400` | `invalid_grant` (refresh token) | Expired, already used, another app's, or the person's permission is gone | End your session and ask them to sign in again ([above](#disconnection-a-person-can-leave-at-any-time)) |
| `400` | `invalid_grant` (at `/oauth/revoke`) | The token belongs to another app. CKAuth treats it as stolen and ends that sign-in | Check which app's token you're sending |
| `400` | `unsupported_grant_type` | Only `authorization_code` and `refresh_token` work | Fix the request |
| `400` | `invalid_scope` | A refresh asked for more, for an unknown scope, or without `openid`. The token stays usable | Ask for the same or fewer |
| `400` | `unsupported_token_type` | You sent an access or ID token to `/oauth/revoke` | Send the refresh token |
| `429` | `temporarily_unavailable` | A [limit](#limits) | Wait for `Retry-After` |
| `503` | `temporarily_unavailable` | CKAuth can't sign tokens at the moment. Nothing was used up | Try again later |
| `500` | `server_error` | CKAuth failed | Try again later |

**Never send a used code or refresh token twice.** CKAuth takes that as theft and ends every refresh token from that sign-in.

### From `/oauth/userinfo`

The same JSON, plus a `WWW-Authenticate: Bearer …` header.

| Status | `error` | Cause | What to do |
|---|---|---|---|
| `401` | `invalid_token` | No token, expired, not an access token, the permission behind it is gone, or your app is switched off | Refresh once. If that fails with `invalid_grant`, ask them to sign in again |
| `400` | `invalid_request` | Not `Bearer <token>`, or the token was in the address | Use the header |
| `429` | `temporarily_unavailable` | A [limit](#limits) | Wait for `Retry-After` |
| `503` | `temporarily_unavailable` | CKAuth can't check tokens at the moment | Try again later |
| `500` | `server_error` | CKAuth failed | Try again later |

### Others

| You see | Cause |
|---|---|
| `404` on every address | Sign in with CKAuth is switched off. It is off today |
| `503` from `/.well-known/jwks.json` | CKAuth's signing keys are unusable. Try again later |
| "unexpected JWT alg" (or similar) in your library | It expects a different algorithm from your app's setting at CKAuth: [make the two agree](#the-settings-every-app-needs) |
| "issuer mismatch" in your library | The issuer must be exactly `https://ckauth.chiragdev.com`, with no trailing slash |
| A "CORS error" in the browser | The page's origin isn't one your app registered |

## Before you go live

- [ ] ID tokens are accepted with your app's one algorithm (`RS256` or `ES256`) only.
- [ ] `state`, `nonce` and the PKCE verifier are new for each sign-in, and tied to the browser that started it.
- [ ] Accounts are keyed on `iss` + `sub`, and `sub` is compared on every answer.
- [ ] Refreshes run one at a time per session, and the new token is saved at once.
- [ ] `invalid_grant` ends your session and asks the person to sign in again. A `401` from `/oauth/userinfo` means refresh once first. `invalid_client` keeps sessions.
- [ ] You can delete a person's data when they ask.
- [ ] The access token is treated as a meaningless string.
- [ ] Secrets and tokens never reach a log, an address bar or a public repository. A client secret lives only on your server.
- [ ] Your callback page sends `Referrer-Policy: no-referrer`.
- [ ] A leaked secret: tell the CKAuth admin, who can issue a new one.

## What "Beta" means

Sign in with CKAuth is new. Its button and pages say **Beta**.

- It may be switched off while a problem is fixed, and behaviour may still change.
- There is no uptime promise, and no certification.
- It has had no outside security test.
- It runs on one small server.

Report a security problem privately, as [SECURITY.md](../SECURITY.md) says. The full technical contract is in [API.md](API.md#sign-in-with-ckauth-beta), and the design in [OIDC.md](OIDC.md).
