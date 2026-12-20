# SEO and traffic audit

Strict audit of `ckauth.chiragdev.com`: 64 pass/fail tests across seven weighted categories. First run on **21 Oct 2026**, against the live site and the build that added prerendering (see DEVLOG, "SEO"). Re-run against the live site on **4 Dec 2026**, after that build and the general landing page shipped. Interactive version (21 Oct results): https://claude.ai/artifact/MQQ63c5zJywVQqwcsCznbF (private until shared).

A test passes only if it meets its threshold outright; there is no partial credit. Thresholds are stricter than Google's on purpose: LCP 1.8 s rather than 2.5 s, FCP 1.5 s rather than 1.8 s, CLS 0.02 rather than 0.1, and 100 rather than "good" where Lighthouse scores a category.

## How to read this audit

- **What it measures.** How easily people can find the site through search and shared links, and whether it's fast, accessible and trustworthy once they arrive. *SEO* (search engine optimisation) is the part about search.
- **Two runs.** *21 Oct* is the live site before any SEO work. *4 Dec* is the live site today, with prerendering, the search copy, the icon set and the accessibility fixes deployed. Both columns are the live site, so they compare like with like.
- **Test IDs.** Each test has an ID such as `C05`. The letter is the category (C crawlability, O on-page, P performance, A accessibility, B best practice and security, D domain trust, M measurement). [ROADMAP.md](../ROADMAP.md)'s "Next up" uses the same IDs.
- **"Quick".** A fix small enough for phase 1 of the plan, roughly two weeks.
- **Scores.** Each category's score is the share of its tests that pass. The overall score combines the categories by weight, so crawlability counts twice as much as accessibility.
- **Terms.** Unfamiliar words (LCP, canonical, DMARC…) are defined in the [glossary](GLOSSARY.md).

## Scores

| | Score | Grade |
|---|---|---|
| Live site, 21 Oct (before any SEO work) | 14 / 100 | F |
| Live site, 4 Dec | 49 / 100 | D |
| After phase 1 (the remaining quick fixes, about two weeks) | 81 / 100 | B |

Grades: A 90+, B 75+, C 60+, D 45+, otherwise F. The overall score is each category's share of tests passed, times its weight. The 21 Oct audit also scored the then-undeployed build at 33; everything in that build is now live and counted in the 4 Dec column.

| Category | Weight | Tests | 21 Oct | 4 Dec | After phase 1 |
|---|---|---|---|---|---|
| Crawlability | 20 | 12 | 8% | 67% | 100% |
| On-page | 20 | 11 | 0% | 64% | 91% |
| Performance | 15 | 12 | 33% | 50% | 58% |
| Accessibility | 10 | 6 | 33% | 100% | 100% |
| Security & practice | 10 | 8 | 25% | 25% | 75% |
| Domain trust | 15 | 9 | 11% | 22% | 44% |
| Measurement & reach | 10 | 6 | 0% | 0% | 100% |

**Verdict.** Most of what the page itself controls now passes: accessibility is 100%, Lighthouse SEO is 100, the landing page has 1,062 words of prerendered copy, and the mobile lab LCP fell from 2.2 s to 1.3 s. A few code fixes remain (the h1's topic, structured data, the API docs link, the `/index.html` redirect, two headers), but most of what holds the score down is *around* the page: no Search Console or Bing verification, so nothing is known about indexing; no measurement at all (analytics, uptime, funnel); a 44-day-old domain with no links; DNS records that are each one line (CAA, AAAA, DMARC reports); and the two 401s every signed-out visit still logs (a code fix too). One test regressed: TBT (P04) is 56 ms against a 50 ms limit, though the JavaScript hasn't grown, so the cause isn't known yet. Phase 1 is now mostly DNS, dashboards and accounts rather than code.

## Lighthouse runs

21 Oct: Lighthouse 12, headless Chrome 156, one run each. 4 Dec: Lighthouse 12.8.2, headless Chrome 158, the median of three runs each. Mobile uses simulated slow 4G in both.

| Run | Perf | A11y | Best practices | SEO | FCP | LCP | TBT | CLS |
|---|---|---|---|---|---|---|---|---|
| 21 Oct Mobile | 96 | 96 | 96 | 91 | 2.2 s | 2.2 s | 0 ms | 0 |
| 21 Oct Desktop | 100 | 96 | 96 | 91 | 0.5 s | 0.5 s | 0 ms | 0.001 |
| 4 Dec Mobile | 100 | 100 | 96 | 100 | 1.3 s | 1.3 s | 56 ms | 0 |
| 4 Dec Desktop | 100 | 100 | 96 | 100 | 0.4 s | 0.5 s | 0 ms | 0.002 |

The three 4 Dec mobile runs ranged from 96 to 100 for performance, 1.2–1.9 s for LCP and 38–190 ms for TBT; the first run was the slowest on all three. The LCP element is now the hero's body text, not a heading that fades in.

## Tests

"Quick" means the fix fits in phase 1.

### Crawlability

Can search engines fetch the pages, understand which ones matter, and add them to their index?

| ID | Test | Must reach | 21 Oct | 4 Dec | Measured (4 Dec) | Fix | Quick |
|---|---|---|---|---|---|---|---|
| C01 | robots.txt is a real text file | 200, text/plain, valid rules | ❌ | ✅ | 200, text/plain, points at the sitemap | None needed | no |
| C02 | XML sitemap of indexable pages | Valid XML, only 200 + indexable URLs | ❌ | ✅ | Home only, 200, text/xml | None needed | no |
| C03 | Unknown URLs return 404 | A made-up path answers 404 | ❌ | ✅ | /this-does-not-exist → 404 | None needed | no |
| C04 | App screens kept out of search | noindex on sign-in, reset, dashboard… | ❌ | ✅ | X-Robots-Tag: noindex on /sign-in, /dashboard, /privacy and the OIDC /authorize/consent screen | None needed | no |
| C05 | Content is in the HTML without JavaScript | 300+ words in the raw HTML | ❌ | ✅ | 1,062 words prerendered | None needed | no |
| C06 | Self-referencing canonical URL | Absolute https canonical on / | ❌ | ✅ | https://ckauth.chiragdev.com/ | None needed | no |
| C07 | One URL per page | /index.html redirects to / | ❌ | ❌ | /index.html still answers 200 (canonical softens it) | Done in deploy/ckauth.caddy (Dec 2026); passes once deployed | yes |
| C08 | HTTP to HTTPS in one permanent hop | One 301/308 | ✅ | ✅ | 308 to https://ckauth.chiragdev.com/ | None needed | no |
| C09 | Lighthouse SEO score is 100 | 100 on mobile | ❌ | ✅ | 100 on mobile and desktop | None needed | no |
| C10 | Home page indexed by Google | Shows for a site: search | ❌ | ❌ | Not found in a web search; can't be confirmed without Search Console (C11) | Request indexing in Search Console | yes |
| C11 | Search Console and Bing verified | Both verified, sitemap submitted | ❌ | ❌ | No verification TXT record on chiragdev.com | DNS TXT records on chiragdev.com; submit sitemap | yes |
| C12 | IndexNow ping on deploy | Bing/Yandex told on every web deploy | ❌ | ❌ | Not set up | Key file in public/, one curl in deploy.sh | yes |

### On-page

Once a page is fetched, does it clearly say what it's about, in the title, headings, text and preview tags?

| ID | Test | Must reach | 21 Oct | 4 Dec | Measured (4 Dec) | Fix | Quick |
|---|---|---|---|---|---|---|---|
| O01 | Search title | 50–60 characters, topic words first | ❌ | ✅ | "Secure Sign-In and User Accounts for Your Website · CKAuth" (58) | None needed | no |
| O02 | Meta description | 140–160 characters, topic word and a call to action | ❌ | ✅ | 152 characters, opens "Protect every account on your website", ends "Start now." | None needed | no |
| O03 | One h1 that names the topic | Exactly one h1 that says what the page is | ❌ | ❌ | One h1, "Meet CKAuth, your website's security guard."; neither it nor the line under it says sign-in or accounts | Name the topic in the h1 or the line under it, e.g. "…guard for every sign-in" | yes |
| O04 | Heading levels never skip | h1 → h2 → h3 in order | ❌ | ✅ | 1, 2, 3 … 2, 3 … in order | None needed | no |
| O05 | Enough copy on the landing page | 600+ unique words in the HTML | ❌ | ✅ | 1,062 words | None needed | no |
| O06 | Pages for distinct search intents | 5+ indexable pages | ❌ | ❌ | 1 indexable page | Docs and articles (plan, phase 2) | no |
| O07 | Open Graph and Twitter card | All tags plus a 1200×630 image | ❌ | ✅ | Complete, og.png 1200×630 with alt text | None needed | no |
| O08 | Structured data names the owner | WebSite + Person/Organization with logo and sameAs | ❌ | ❌ | WebSite + WebApplication only | Done in the prerender (Dec 2026): a Person (Chirag Arora) with sameAs to GitHub, LinkedIn and X, plus featureList and a free Offer; passes once deployed | yes |
| O09 | Complete icon set | SVG, 48px-multiple PNG, 180px apple-touch-icon, manifest | ❌ | ✅ | favicon.svg, icon-192/512.png, 180×180 apple-touch-icon, manifest.json | None needed | no |
| O10 | Crawlable internal links | <a href> links in the HTML | ❌ | ✅ | /sign-up, /sign-in, /forgot-password, /privacy, /terms | None needed | no |
| O11 | Links out to source and docs | Links to GitHub and the API reference | ❌ | ❌ | GitHub repo linked twice; no link to the API reference | Link docs/API.md (on GitHub) from the developers section or footer | yes |

### Performance

How quickly the page appears and becomes usable, especially on a phone over a slow connection. Google uses speed as a ranking signal, and slow pages lose visitors.

| ID | Test | Must reach | 21 Oct | 4 Dec | Measured (4 Dec) | Fix | Quick |
|---|---|---|---|---|---|---|---|
| P01 | Lighthouse performance, mobile | 95 or more | ✅ | ✅ | Median 100 (96–100) | None needed | no |
| P02 | Largest Contentful Paint, mobile lab | 1.8 s or less | ❌ | ✅ | Median 1.3 s (1.2–1.9 s), was 2.2 s | None needed; CDN (P09) for margin | no |
| P03 | First Contentful Paint, mobile lab | 1.5 s or less | ❌ | ✅ | Median 1.3 s (1.2–1.7 s), was 2.2 s | None needed | no |
| P04 | Total Blocking Time | 50 ms or less | ✅ | ❌ | Median 56 ms (38–190 ms), was 0 ms in one run. The JavaScript hasn't grown since 7 Nov (P06), so the cause is unproven; lab TBT also varies with the test machine's CPU | Re-measure on the same machine; then P06 | no |
| P05 | Cumulative Layout Shift | 0.02 or less | ✅ | ✅ | 0 mobile, 0.002 desktop | None needed | no |
| P06 | Initial JavaScript | 100 kB gzip or less | ❌ | ❌ | 123.8 KiB gzipped as `check-dist.js` does; 129 KiB as the server sends it, since Caddy compresses less tightly. Flat since 7 Nov (127 → 123 KiB when Hindi was removed); the 4 Dec react-router security update adds 0.6 KiB (124.4) | Keep Radix and signed-in UI out of the landing bundle | no |
| P07 | Unused JavaScript on the landing page | 20 KiB or less | ❌ | ❌ | 58 KiB | Same as P06 | no |
| P08 | No render-blocking resources | Nothing blocks first paint | ❌ | ✅ | Theme script and home CSS inlined; Lighthouse finds nothing blocking | None needed | no |
| P09 | Server response time from a distance | TTFB 200 ms or less including TLS | ❌ | ❌ | 190–297 ms from a developer machine in India (5 runs); one VPS, no CDN | Cloudflare in front (ROADMAP's Next up) | no |
| P10 | Real-user Core Web Vitals | Field data exists and passes | ❌ | ❌ | No field data expected at this traffic | Comes with traffic; track in Search Console | no |
| P11 | Modern transport and caching | HTTP/2 + HTTP/3, compression, immutable assets | ✅ | ✅ | h2 + h3 (alt-svc), zstd, 1-year immutable /assets | None needed | no |
| P12 | Reachable over IPv6 | AAAA record | ❌ | ❌ | No AAAA for ckauth or chiragdev.com | Add the VPS IPv6 address in DNS | yes |

### Accessibility

Can everyone use the page, including people using screen readers, keyboards only, or low-contrast screens?

| ID | Test | Must reach | 21 Oct | 4 Dec | Measured (4 Dec) | Fix | Quick |
|---|---|---|---|---|---|---|---|
| A01 | Lighthouse accessibility score | 100 | ❌ | ✅ | 100 on mobile and desktop | None needed | no |
| A02 | All text meets WCAG AA contrast | 4.5:1 for normal text | ❌ | ✅ | Lighthouse's contrast audit passes | None needed | no |
| A03 | Skip-to-content link | First focusable element skips to main | ❌ | ✅ | "Skip to content" → #main is the first link | None needed | no |
| A04 | Honours reduced motion | Animations off under prefers-reduced-motion | ✅ | ✅ | Global rule, also stops infinite animations; the ticker has a pause button (WCAG 2.2.2) | None needed | no |
| A05 | Language and landmarks | lang, header, nav, main, footer | ✅ | ✅ | lang="en" and one of each landmark | None needed | no |
| A06 | Hero readable without waiting | No opacity-0 entrance on the main text | ❌ | ✅ | No opacity-0 on the page; the hero text is the LCP element at 1.3 s | None needed | no |

### Security & practice

Does the site follow current security and quality standards? Browsers and search engines trust sites that do.

| ID | Test | Must reach | 21 Oct | 4 Dec | Measured (4 Dec) | Fix | Quick |
|---|---|---|---|---|---|---|---|
| B01 | No console errors on an anonymous visit | 0 errors | ❌ | ❌ | Still 401 on /auth/me, then 401 on /auth/refresh | Skip the call without a session hint cookie, or answer 200 with no user | yes |
| B02 | Modern TLS | TLS 1.3, trusted cert, auto-renewal | ✅ | ✅ | TLS 1.3 with the post-quantum X25519MLKEM768 key exchange, Let's Encrypt, renews automatically | None needed | no |
| B03 | Full HSTS | includeSubDomains + preload listed | ❌ | ❌ | max-age only | After every chiragdev.com subdomain is HTTPS-only | no |
| B04 | CSP without unsafe-inline | No unsafe-inline anywhere | ❌ | ❌ | style-src has unsafe-inline (the inlined home CSS now relies on it too) | Hash the inlined CSS; audit Radix/Tailwind inline styles | no |
| B05 | Standard protective headers | nosniff, frame, referrer, permissions | ✅ | ✅ | All four set at the edge | None needed | no |
| B06 | CAA record | Only Let's Encrypt may issue | ❌ | ❌ | No CAA record on chiragdev.com or ckauth | One DNS record: 0 issue "letsencrypt.org" | yes |
| B07 | Cross-origin isolation headers | COOP and CORP set | ❌ | ❌ | Not set | Done in deploy/ckauth.caddy (Dec 2026): COOP everywhere except the sign-in chain, which popup sign-in needs; CORP same-origin except email icons and og.png; passes once deployed | yes |
| B08 | Lighthouse best practices score | 100 | ❌ | ❌ | 96 on both (the B01 console errors) | Fix B01 | yes |

### Domain trust

How much search engines and email providers trust the domain: its age, the links pointing to it, and how its email is authenticated. This is the slowest category to improve.

| ID | Test | Must reach | 21 Oct | 4 Dec | Measured (4 Dec) | Fix | Quick |
|---|---|---|---|---|---|---|---|
| D01 | Domain age | Older than 6 months | ❌ | ❌ | chiragdev.com registered 2026-10-21 (44 days); passes from 21 Apr 2027 | Only time fixes this | no |
| D02 | Root domain has real content | chiragdev.com is not parked | ❌ | ✅ | A portfolio that links to ckauth.chiragdev.com; www redirects to it | None needed | no |
| D03 | Referring domains | 10 or more | ❌ | ❌ | None found besides the portfolio and GitHub | Plan, phase 2 | no |
| D04 | Brand search finds the site | "CKAuth" shows it on page 1 | ❌ | ❌ | CrossKnowledge's CKAuth API, ContentKeeper's CK-Auth app and the CK.DB.Auth and npm ckauth packages rank instead | Use "CKAuth authentication" together; time and links | no |
| D05 | GitHub repo points at the site | Homepage URL, description and topics set | ❌ | ❌ | Homepage and description set; no topics, and the description still says "email and password authentication" rather than the site's new wording | Add topics; align the description with the site's | yes |
| D06 | Sending domain authenticates | SPF and DKIM pass | ✅ | ✅ | DKIM at resend._domainkey.mail; SPF on send.mail | None needed | no |
| D07 | DMARC enforced with reports | p=quarantine or reject, with rua | ❌ | ❌ | p=none, no reports | Add rua now; enforce after 2–4 clean weeks | no |
| D08 | Registration secured ahead | 2+ years, auto-renew on | ❌ | ❌ | Expires 2027-10-21 | Extend registration, turn on auto-renew | yes |
| D09 | Brand name owns its results | No strong namesakes | ❌ | ❌ | Shares the name with CrossKnowledge's CKAuth, ContentKeeper's CK-Auth and IBM AIX's ckauth command | Keep the name; always pair it with "authentication" | no |

### Measurement & reach

Can we see who visits and where they come from, and are we actively telling people the site exists?

| ID | Test | Must reach | 21 Oct | 4 Dec | Measured (4 Dec) | Fix | Quick |
|---|---|---|---|---|---|---|---|
| M01 | Analytics on the site | Privacy-friendly, cookieless | ❌ | ❌ | None | Self-host Umami or Plausible on the VPS (CSP-friendly) | yes |
| M02 | Sign-up funnel measured | Visit → sign-up → verified | ❌ | ❌ | Tagged links only (`?ref=x`), from 6 Nov: visits, sign-ups and verified per tag in `GET /admin/stats`. Untagged visits still uncounted | Count from the users table + analytics events (M01) | yes |
| M03 | Uptime monitoring with alerts | External check, alerts you | ❌ | ❌ | Deploy smoke test, and a weekly speed measurement (`perf.yml`) that doesn't alert | Free external monitor on / and /api/health | yes |
| M04 | Search performance reviewed | Monthly Search Console review | ❌ | ❌ | Not possible until C11 | Monthly: queries, pages, index coverage | yes |
| M05 | Launch posts and listings | Show HN, Reddit, dev.to, Product Hunt | ❌ | ❌ | One post on X (6 Nov); no launch posts or listings | Plan, phase 1 | yes |
| M06 | Social profiles linked | sameAs to GitHub, LinkedIn, X | ❌ | ❌ | None | Done with O08 (Dec 2026): sameAs to GitHub, LinkedIn and X; passes once deployed | yes |

## Plan

Organic search will be slow whatever is done: the domain was registered on 21 Oct 2026, and Google is cautious with new domains for the first few months. So there are two tracks: fix everything in our control now, and start the clock on authority (content and links) at the same time.

### Phase 1: this fortnight, ship and get counted

Done since 21 Oct: the search title and description (O01, O02), the portfolio on `chiragdev.com` (D02), the hero without the fade, the contrast fixes and the skip link (A02, A03, A06), the PNG icon set and web manifest (O09), and the repo's homepage and description (part of D05). What's left:

1. Verify `chiragdev.com` in Google Search Console and Bing Webmaster Tools with DNS TXT records, submit the sitemap and request indexing (C10, C11). Add an IndexNow ping to `deploy/deploy.sh` (C12).
2. Name the topic in the h1 or the line under it (O03). The title already targets "secure sign-in and user accounts for your website".
3. Stop the two 401s on every anonymous visit (B01, B08). Add a CAA record, an AAAA record, COOP/CORP headers and a `/index.html` → `/` redirect (B06, P12, B07, C07).
4. Add topics to the GitHub repo and align its description with the site (D05). Link the API docs from the page, and add Person JSON-LD with `sameAs` (O11; O08 and M06 are done in code, Dec 2026).
5. Self-host Umami (cookieless, CSP-friendly) for analytics, add an external uptime check on `/` and `/api/health`, count the sign-up funnel (M01–M03). Extend the domain registration to 2+ years with auto-renew (D08).
6. Launch once, with substance: Show HN ("I load-tested my auth API on a 2-core VPS"), r/node, r/webdev, dev.to, LinkedIn (M05).

### Phase 2: months 1–3, content from what we already learned

Head terms like "authentication" belong to Auth0, Clerk and Okta. The opening is the long tail developers search when stuck, and `DEVLOG.md` and `LEARNINGS.md` already hold the material. Publish on `chiragdev.com/blog`, so authority builds on our own root domain, and cross-post to dev.to and Hashnode with a canonical link back. Two a month, each linking to the live demo and the repo (D03).

- bcryptjs capped my Express API at 17 sign-ins a second
- A 44 ms timing gap told attackers who had an account
- Pre-account takeover, and why verifying asks for the password
- Refresh-token rotation in httpOnly cookies with Express 5
- The random 502: keep-alive timeouts behind Caddy
- sshd keeps the first value: hardening that didn't apply
- Soft 404s in single-page apps, fixed in Caddy

### Phase 3: months 3–12, authority and speed

- Turn `docs/API.md` into indexable docs pages on the site (O06).
- Put Cloudflare in front, for TTFB and the WAF already in ROADMAP's Next up (P09).
- Get the landing bundle under 100 kB gzip by keeping Radix out of the signed-out header (P06, P07); that should also help TBT (P04). Critical CSS is done (7 Nov 2026: the home page inlines only the CSS it uses, 22.5 → 19.0 KiB gzip).
- Get listed in awesome-express, awesome-nodejs and auth example lists; answer Stack Overflow questions where an article fits.
- Review Search Console monthly: which queries show us, which pages get impressions without clicks (M04).
- Once every `chiragdev.com` subdomain is HTTPS-only, add `includeSubDomains` and submit to the HSTS preload list (B03).

## Warming the domain

### For search

Search engines trust a domain for its history: how long it has existed, who links to it, and whether it shows real content consistently. Age can't be shortcut, but the time can be made to count.

- The root domain is real now (D02); keep its link to CKAuth.
- Get the first links from places we control: GitHub repo and profile, LinkedIn, dev.to and Hashnode profiles, CV. Weak alone, but they get the site discovered and crawled.
- Publish on a steady cadence; regularly updated sites get crawled, and indexed, sooner.
- Earn the strong links with the articles: an HN or Reddit post that lands, or a mention in a newsletter such as Node Weekly.
- Keep one name, and always write "CKAuth authentication" together, so the brand stops colliding with CrossKnowledge's CKAuth and IBM's `ckauth` (D04, D09).

### For email

CKAuth sends verification and reset emails from `mail.chiragdev.com`. Gmail and Outlook distrust new sending domains, and if those emails land in spam, sign-ups never finish.

- SPF and DKIM already pass (D06). Add a DMARC report address (`rua`) now, keep `p=none` for two to four weeks, then move to `quarantine` once the reports are clean (D07).
- Register `mail.chiragdev.com` in Google Postmaster Tools to watch reputation and spam rate.
- Ramp up slowly: send to our own inboxes first (Gmail, Outlook, Yahoo), open them, and mark them "not spam" if needed.
- Keep complaints under 0.1% and bounces under 2%; the sign-up rate limits already stop most abuse.
- One consistent From name and address, plain links to `ckauth.chiragdev.com` (no shorteners), and a text part in every email.

## How this was measured

- **Headers, status codes, timings:** curl from a developer machine in India (`curl -sI` per test, 5 runs for TTFB).
- **JavaScript size (P06):** the scripts the home page loads, gzipped at Node's default level (6), as `frontend/scripts/check-dist.js` does, so the audit and the build budget give the same number. What the server actually sends is a few KiB more, because Caddy's gzip and zstd use faster, lighter settings. The 21 Oct figures (150 and 121 KiB) were transfer sizes, so they aren't directly comparable.
- **DNS and domain age:** `dig` (with 1.1.1.1 where the local resolver timed out) and Verisign's RDAP service.
- **Lighthouse:** 21 Oct, Lighthouse 12 in headless Chrome 156, one run each. 4 Dec, Lighthouse 12.8.2 in headless Chrome 158, three runs each, medians reported. Google's PageSpeed API was out of quota on 21 Oct and wasn't used on 4 Dec, and there's no real-user (CrUX) data for the site yet.
- **Search presence (C10, D03, D04, D09):** web searches for "CKAuth", `site:ckauth.chiragdev.com` and the quoted domain. The 4 Dec searches didn't use Google, so C10 stays ❌ until Search Console confirms it either way.
- **Content checks (O01–O05, O10, A03, A05, A06):** read from the live home page's raw HTML, without JavaScript.
- **"After phase 1"** assumes every remaining quick fix lands. Indexing (C10) depends on Google and can take a few weeks.

To re-run: repeat the Lighthouse runs (three each, take the median) and the `curl -sI` and `dig` checks per test, update the ✅/❌ marks in a new date column, and recompute the category shares. `pnpm perf` measures load times weekly but isn't the same as Lighthouse's lab numbers, so don't mix the two.
