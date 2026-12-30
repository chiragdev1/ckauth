// checks that a live api counts requests against its rate limits: a limited endpoint says how many are left.
// run after every api deploy (.github/workflows/deploy.yml), or by hand: node scripts/check-live-limits.js https://ckauth.chiragdev.com
// no dependencies, so the deploy job can run it without installing anything. exits 1 on any failure
import { setTimeout as sleep } from 'node:timers/promises'

const site = process.argv[2]?.replace(/\/$/, '')
if(!site) {
  console.error('usage: node scripts/check-live-limits.js https://<domain>')
  process.exit(2)
}

// without a cookie it only answers 401, so asking changes nothing. the api has just started, so it gets a few tries
const PATH = '/api/auth/refresh'
const TRIES = 3

let problem = ''
for(let attempt = 1; attempt <= TRIES; attempt++) {
  if(attempt > 1) await sleep(1000)
  try {
    const response = await fetch(`${site}${PATH}`, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000) })
    if(response.status !== 401 && response.status !== 429) problem = `answered ${response.status}, want 401`
    else if(!/\br=\d+/.test(response.headers.get('ratelimit') ?? '')) problem = 'answered without a RateLimit header'
    else {
      console.log(`rate limits: counted (${site}${PATH})`)
      process.exit(0)
    }
  } catch(error) {
    problem = `could not fetch (${error.message})`
  }
}
console.log(`  FAIL  ${PATH}: ${problem}. look for "rate limit not counted" in the api's log (docs/DEPLOYMENT.md, "Rate limits")`)
process.exit(1)
