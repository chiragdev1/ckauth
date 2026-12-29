# Spec 03: Changing the signing key safely

**Milestone:** M5 · **Needs first:** nothing · **Migration:** none · **Rules:** 14, 15

**Built:** 27 Dec 2026, except row 6, which needs staging

## Goal

Replace the key that signs tokens without breaking a sign-in, and replace it fast if it leaks. Today CKAuth can hold only one key, so a change makes every token in use invalid at once and apps reject new ones until they refetch the key list.

## Behaviour

| # | CKAuth must |
|---|---|
| K1 | Keep signing with one private key, `OIDC_SIGNING_KEY`. Two pasted together are refused (K6), not half-used |
| K2 | Read an optional `OIDC_EXTRA_PUBLIC_KEYS`: a one-line JSON list of **public** keys (JWKs). They are published and accepted, but never sign |
| K3 | Publish the signing key first, then the extras, in `jwks.json` |
| K4 | Check our own tokens (`/userinfo`, `id_token_hint`) against every published key, chosen by `kid`, ES256 only |
| K5 | Refuse the whole list if any entry holds a private part (`d`), isn't an ES256 (P-256) key, has a `kid` that isn't its own thumbprint, repeats a key, or if there are more than 3 |
| K6 | Load keys at start. If they're bad, log one clear error and answer `503` on the key list, `/oauth/token` and `/oauth/userinfo`. `/oauth/authorize` sends the app `temporarily_unavailable` ("not available right now") once the app and its address are checked, and a sign-in already waiting on CKAuth's pages gets `503` instead of a code, so nobody gets a code that can't be redeemed. **The rest of CKAuth keeps working** |
| K7 | Ship a small command that reads a private key on standard input and prints only its public JWK |

> **Replaced by [spec 09](09-rs256.md)** (29 Dec 2026): there is one private key per algorithm (ES256 and RS256), and both are accepted where K4 and K5, "It must not" and the last decision say ES256 only. The steps apply to one key at a time.

### The runbook (goes in DEPLOYMENT.md)

| Step | Planned change, once a year | Leaked key |
|---|---|---|
| 1. Make the new key, store an offline copy | yes | yes |
| 2. Publish its public half as an extra | yes, then wait 24 hours | skip |
| 3. New key signs, old public half becomes an extra | yes, then wait 24 hours | new key signs, old one is **removed at once** |
| 4. Remove the old public half, destroy the old private key | yes | done in step 3 |
| 5. Tell app owners | no need | yes: refetch the key list, and distrust sign-ins since the leak |

The waits are generous: the key list is cached for 5 minutes and tokens live 10, but client libraries keep their own copies. Once a key is retired, old ID tokens signed with it stop working as hints at sign-out; the app's `client_id` still works there (spec 01).

## It must not

- Keep two private keys on the server, or ever print, log or store a private key.
- Let a token choose its algorithm or bring its own key.
- Stop ordinary sign-in because of an OIDC key mistake.

## Pass or fail

| # | Passes when | Fails if |
|---|---|---|
| 1 | Through all four planned steps, tokens issued before each step still work until they expire, and an independent client library signs people in throughout | one failed sign-in |
| 2 | After the leaked-key steps, a token signed with the old key is refused by `/userinfo` at once | it is accepted |
| 3 | Each bad list in K5 gives `503` on OIDC and a working `/auth/sign-in` | a crash, or a partly loaded list |
| 4 | The command's output and every log contain no private part | `d` appears anywhere |
| 5 | A token with an unknown `kid`, or an extra key's `kid` but another key's signature, is refused | accepted |
| 6 | (needs staging) The planned change has been done for real on staging, following only the runbook | a step was missing |

## Decisions

| Choice | Why | Instead of |
|---|---|---|
| **Extras are public keys only** | A stolen environment file gives away one key, not two, and the old private key can be destroyed at step 3 | Two private keys |
| **A key fault goes back to the app** (added while building) | The standard has an error for it (RFC 6749 §4.1.2.1), and an app asking silently (`prompt=none`) would otherwise never hear back | CKAuth's own error page, whose text for that code is about too many attempts |
| **Settings, not a database table** | Same as today's key; a leaked database backup reveals nothing | Encrypted keys in a table, needed only for automatic rotation |
| **ES256 stays the only algorithm** | Every client library supports it. This spec already lets several keys live side by side, which is the hard half of adding another algorithm later | See decision G2 in the [index](README.md#the-four-big-decisions) |

**Undo:** put the previous two settings back.

## What building it taught

- **A key can break while people are half-way through.** The check also had to sit where codes are made, not only at the front door (Q8).
- **Errors about secrets are fixed text** (Q7). Two private keys pasted together looked fine, because the first one was used silently.
- **Three of 31 deliberate breaks survived at first**, because the tests were wrong in more than one way (Q9).
