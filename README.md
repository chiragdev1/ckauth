# CKAuth real-world performance

Measured every week from **GitHub Actions runner (US)** against https://ckauth.chiragdev.com, by `scripts/perf/measure.js` on `main`.
Each number is the median of 7 cold page loads in Chromium (no cache, new connections). Lower is better.

**Latest run:** 14 Dec 2026 · compared with 7 Dec 2026

## Latest run against the previous one

| Where | Metric | Previous run | Latest run | Change |
|---|---|--:|--:|---|
| Desktop · home page | Time to first byte | 708 ms | 746 ms | ⚪ +5% |
| Desktop · home page | Largest contentful paint | 1,108 ms | 1,144 ms | ⚪ +3% |
| Desktop · home page | Page fully loaded | 1,887 ms | 2,023 ms | ⚪ +7% |
| Desktop · home page | Layout shift | 0.069 | 0.090 | 🔴 **+30%** jumpier |
| Desktop · home page | Downloaded | 296 KB | 296 KB | ⚪ −0% |
| Desktop · sign-in page | Time to first byte | 695 ms | 734 ms | ⚪ +6% |
| Desktop · sign-in page | Largest contentful paint | 2,004 ms | 2,132 ms | ⚪ +6% |
| Desktop · sign-in page | Page fully loaded | 1,657 ms | 1,961 ms | ⚪ +18% |
| Desktop · sign-in page | Layout shift | 0.000 | 0.001 | ⚪ +100% |
| Desktop · sign-in page | Downloaded | 206 KB | 206 KB | ⚪ −0% |
| Phone on slow 4G · home page | Time to first byte | 698 ms | 733 ms | ⚪ +5% |
| Phone on slow 4G · home page | Largest contentful paint | 1,240 ms | 1,252 ms | ⚪ +1% |
| Phone on slow 4G · home page | Page fully loaded | 2,651 ms | 2,726 ms | ⚪ +3% |
| Phone on slow 4G · home page | Layout shift | 0.001 | 0.001 | ⚪ ±0% |
| Phone on slow 4G · home page | Downloaded | 296 KB | 296 KB | ⚪ −0% |
| Phone on slow 4G · sign-in page | Time to first byte | 693 ms | 740 ms | ⚪ +7% |
| Phone on slow 4G · sign-in page | Largest contentful paint | 3,204 ms | 3,224 ms | ⚪ +1% |
| Phone on slow 4G · sign-in page | Page fully loaded | 2,237 ms | 2,285 ms | ⚪ +2% |
| Phone on slow 4G · sign-in page | Layout shift | 0.000 | 0.000 | ⚪ ±0% |
| Phone on slow 4G · sign-in page | Downloaded | 206 KB | 206 KB | ⚪ −0% |
| API (`GET /api/`) | Round trip, typical | 232 ms | 244 ms | ⚪ +5% |
| API (`GET /api/`) | Round trip, slowest 5% | 234 ms | 245 ms | ⚪ +5% |

🟢 faster · 🔴 slower · ⚪ within normal noise (under 25%, or only a few ms)

## Trend

```mermaid
xychart-beta
  title "Home page, desktop: time to first byte (ms)"
  x-axis ["9 Nov", "16 Nov", "23 Nov", "30 Nov", "7 Dec", "14 Dec"]
  y-axis "ms" 0 --> 896
  line [730, 629, 594, 675, 708, 746]
```

```mermaid
xychart-beta
  title "Home page, desktop: largest contentful paint (ms)"
  x-axis ["9 Nov", "16 Nov", "23 Nov", "30 Nov", "7 Dec", "14 Dec"]
  y-axis "ms" 0 --> 1383
  line [1152, 992, 956, 1052, 1108, 1144]
```

```mermaid
xychart-beta
  title "Home page, phone on slow 4G: largest contentful paint (ms)"
  x-axis ["9 Nov", "16 Nov", "23 Nov", "30 Nov", "7 Dec", "14 Dec"]
  y-axis "ms" 0 --> 1570
  line [1308, 1132, 1104, 1168, 1240, 1252]
```

```mermaid
xychart-beta
  title "Sign-in page, phone on slow 4G: largest contentful paint (ms)"
  x-axis ["9 Nov", "16 Nov", "23 Nov", "30 Nov", "7 Dec", "14 Dec"]
  y-axis "ms" 0 --> 3917
  line [3264, 3088, 2968, 3024, 3204, 3224]
```

```mermaid
xychart-beta
  title "API round trip, typical (ms)"
  x-axis ["9 Nov", "16 Nov", "23 Nov", "30 Nov", "7 Dec", "14 Dec"]
  y-axis "ms" 0 --> 293
  line [242, 210, 236, 212, 232, 244]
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
| 14 Dec 2026 | 746 ms | 1,144 ms | 1,252 ms | 3,224 ms | 296 KB | 244 ms |
| 7 Dec 2026 | 708 ms | 1,108 ms | 1,240 ms | 3,204 ms | 296 KB | 232 ms |
| 30 Nov 2026 | 675 ms | 1,052 ms | 1,168 ms | 3,024 ms | 296 KB | 212 ms |
| 23 Nov 2026 | 594 ms | 956 ms | 1,104 ms | 2,968 ms | 294 KB | 236 ms |
| 16 Nov 2026 | 629 ms | 992 ms | 1,132 ms | 3,088 ms | 294 KB | 210 ms |
| 9 Nov 2026 | 730 ms | 1,152 ms | 1,308 ms | 3,264 ms | 408 KB | 242 ms |

</details>
