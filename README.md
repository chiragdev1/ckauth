# CKAuth real-world performance

Measured every week from **GitHub Actions runner (US)** against https://ckauth.chiragdev.com, by `scripts/perf/measure.js` on `main`.
Each number is the median of 7 cold page loads in Chromium (no cache, new connections). Lower is better.

**Latest run:** 29 Dec 2026 · compared with 21 Dec 2026

## Latest run against the previous one

| Where | Metric | Previous run | Latest run | Change |
|---|---|--:|--:|---|
| Desktop · home page | Time to first byte | 589 ms | 717 ms | ⚪ +22% |
| Desktop · home page | Largest contentful paint | 952 ms | 1,124 ms | ⚪ +18% |
| Desktop · home page | Page fully loaded | 1,572 ms | 1,914 ms | ⚪ +22% |
| Desktop · home page | Layout shift | 0.069 | 0.090 | 🔴 **+30%** jumpier |
| Desktop · home page | Downloaded | 297 KB | 297 KB | ⚪ +0% |
| Desktop · sign-in page | Time to first byte | 586 ms | 711 ms | ⚪ +21% |
| Desktop · sign-in page | Largest contentful paint | 1,752 ms | 2,064 ms | ⚪ +18% |
| Desktop · sign-in page | Page fully loaded | 1,400 ms | 1,710 ms | ⚪ +22% |
| Desktop · sign-in page | Layout shift | 0.000 | 0.000 | ⚪ ±0% |
| Desktop · sign-in page | Downloaded | 207 KB | 208 KB | ⚪ +1% |
| Phone on slow 4G · home page | Time to first byte | 587 ms | 716 ms | ⚪ +22% |
| Phone on slow 4G · home page | Largest contentful paint | 1,104 ms | 1,296 ms | ⚪ +17% |
| Phone on slow 4G · home page | Page fully loaded | 2,506 ms | 2,716 ms | ⚪ +8% |
| Phone on slow 4G · home page | Layout shift | 0.001 | 0.001 | ⚪ ±0% |
| Phone on slow 4G · home page | Downloaded | 297 KB | 297 KB | ⚪ +0% |
| Phone on slow 4G · sign-in page | Time to first byte | 591 ms | 723 ms | ⚪ +22% |
| Phone on slow 4G · sign-in page | Largest contentful paint | 3,032 ms | 3,312 ms | ⚪ +9% |
| Phone on slow 4G · sign-in page | Page fully loaded | 2,093 ms | 2,312 ms | ⚪ +10% |
| Phone on slow 4G · sign-in page | Layout shift | 0.000 | 0.000 | ⚪ ±0% |
| Phone on slow 4G · sign-in page | Downloaded | 207 KB | 208 KB | ⚪ +1% |
| API (`GET /api/`) | Round trip, typical | 233 ms | 240 ms | ⚪ +3% |
| API (`GET /api/`) | Round trip, slowest 5% | 234 ms | 241 ms | ⚪ +3% |

🟢 faster · 🔴 slower · ⚪ within normal noise (under 25%, or only a few ms)

## Trend

```mermaid
xychart-beta
  title "Home page, desktop: time to first byte (ms)"
  x-axis ["9 Nov", "16 Nov", "23 Nov", "30 Nov", "7 Dec", "14 Dec", "21 Dec", "29 Dec"]
  y-axis "ms" 0 --> 896
  line [730, 629, 594, 675, 708, 746, 589, 717]
```

```mermaid
xychart-beta
  title "Home page, desktop: largest contentful paint (ms)"
  x-axis ["9 Nov", "16 Nov", "23 Nov", "30 Nov", "7 Dec", "14 Dec", "21 Dec", "29 Dec"]
  y-axis "ms" 0 --> 1383
  line [1152, 992, 956, 1052, 1108, 1144, 952, 1124]
```

```mermaid
xychart-beta
  title "Home page, phone on slow 4G: largest contentful paint (ms)"
  x-axis ["9 Nov", "16 Nov", "23 Nov", "30 Nov", "7 Dec", "14 Dec", "21 Dec", "29 Dec"]
  y-axis "ms" 0 --> 1570
  line [1308, 1132, 1104, 1168, 1240, 1252, 1104, 1296]
```

```mermaid
xychart-beta
  title "Sign-in page, phone on slow 4G: largest contentful paint (ms)"
  x-axis ["9 Nov", "16 Nov", "23 Nov", "30 Nov", "7 Dec", "14 Dec", "21 Dec", "29 Dec"]
  y-axis "ms" 0 --> 3975
  line [3264, 3088, 2968, 3024, 3204, 3224, 3032, 3312]
```

```mermaid
xychart-beta
  title "API round trip, typical (ms)"
  x-axis ["9 Nov", "16 Nov", "23 Nov", "30 Nov", "7 Dec", "14 Dec", "21 Dec", "29 Dec"]
  y-axis "ms" 0 --> 293
  line [242, 210, 236, 212, 232, 244, 233, 240]
```

## What the metrics mean

- **Time to first byte (TTFB):** from clicking to the first byte of the page arriving: DNS lookup, connection and TLS handshake, the edge proxy and the server. Mostly distance; a jump here is the server or the network.
- **Largest contentful paint (LCP):** when the biggest thing on screen (usually the headline) appears. Google counts under 2,500 ms as good.
- **Page fully loaded:** when the browser's load event finishes (every script, style and font).
- **Layout shift (CLS):** how much the page jumps while loading. Under 0.1 is good; 0 means nothing moves.
- **Downloaded:** everything the page fetched, compressed. A jump here is usually a bigger JavaScript bundle.
- **API round trip:** `GET /api/` from inside a loaded page on a warm connection: network there and back, plus the edge proxy and Express.
- **Phone on slow 4G:** a 1.6 Mbit/s connection and a CPU 4× slower than the runner's (Lighthouse's mobile preset). Chrome adds latency once per request, so it is gentler on TTFB than a real slow network.

<details><summary>Every run</summary>

| Date | Desktop TTFB | Desktop LCP | Phone LCP | Phone sign-in LCP | Home KB | API typical |
|---|--:|--:|--:|--:|--:|--:|
| 29 Dec 2026 | 717 ms | 1,124 ms | 1,296 ms | 3,312 ms | 297 KB | 240 ms |
| 21 Dec 2026 | 589 ms | 952 ms | 1,104 ms | 3,032 ms | 297 KB | 233 ms |
| 14 Dec 2026 | 746 ms | 1,144 ms | 1,252 ms | 3,224 ms | 296 KB | 244 ms |
| 7 Dec 2026 | 708 ms | 1,108 ms | 1,240 ms | 3,204 ms | 296 KB | 232 ms |
| 30 Nov 2026 | 675 ms | 1,052 ms | 1,168 ms | 3,024 ms | 296 KB | 212 ms |
| 23 Nov 2026 | 594 ms | 956 ms | 1,104 ms | 2,968 ms | 294 KB | 236 ms |
| 16 Nov 2026 | 629 ms | 992 ms | 1,132 ms | 3,088 ms | 294 KB | 210 ms |
| 9 Nov 2026 | 730 ms | 1,152 ms | 1,308 ms | 3,264 ms | 408 KB | 242 ms |

</details>
