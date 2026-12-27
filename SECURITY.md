# Security policy

Thank you for looking. CKAuth is an authentication service, so a security problem here matters.

## How to report a problem

Report it privately, through GitHub: **[open a private report](https://github.com/chiragdev1/ckauth/security/advisories/new)** (GitHub calls this *private vulnerability reporting*). Only the maintainer sees it. You need a GitHub account.

**Don't open a public issue or pull request** for a security problem, and don't describe it anywhere public until it's fixed.

Please include:

- what you found, and why it's a problem,
- the steps to make it happen, or a small proof,
- the address or file it's in.

Never send other people's data, passwords or working tokens. Say that you saw them, and no more.

## What's in scope

- The code in this repository.
- The live site, `https://ckauth.chiragdev.com`, and its API.
- Sign in with CKAuth (our OpenID Connect provider). It is switched off on the live site, so test it on your own machine.

## What's out of scope

- Flooding, load testing or anything else that makes the service slow or unavailable.
- Tricking people: phishing or social engineering of the maintainer or users.
- The companies CKAuth relies on (GitHub, Hostinger, Resend, ImageKit, Cloudflare). Report problems in their services to them.
- A scanner's output with no sign that anything can be done with it.
- What's already listed under [Known limitations](README.md#known-limitations).

## Testing rules

- Use only accounts you made yourself.
- Don't read, change or delete anyone else's data. If you reach some by accident, stop and report it.
- Don't get round rate limits by spreading requests over many addresses.
- Running CKAuth on your own machine ([README](README.md#getting-started)) is the best place to test.

## What to expect

One person maintains CKAuth, in his spare time.

- I'll reply within **7 days**. If you hear nothing by then, add a comment to your report.
- I'll say whether I can reproduce it and what I plan to do.
- Fixing takes as long as the problem needs. Serious ones come before everything else.
- When it's fixed, I'm glad to name you in the advisory, if you want.

**There is no bug bounty:** CKAuth can't pay for reports.

Only the code on `main`, which is what runs on the live site, gets fixes.
