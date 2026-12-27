// owasp zap's baseline scan (docs/specs/07-proof.md, P10) of the site scripts/proof/site.js runs: it opens the pages and reads
// every answer, and attacks nothing. fails on a finding of high risk, or of medium risk that isn't explained here. prints
// each finding's name and how often, never where: the log is public. for the details, run it on your own machine
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const SITE = 'http://localhost:4180'
const pages = [
  '/',
  '/sign-in',
  '/.well-known/openid-configuration',
  '/.well-known/jwks.json',
  // the whole front door: to sign-in, with a real registered app
  `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: '00000000-0000-4000-8000-00000000000a', redirect_uri: 'https://app.example/callback', scope: 'openid email', state: 'scan', nonce: 'scan', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' })}`,
  // and its error page
  '/oauth/authorize?client_id=nobody',
]

// by zap's rule number: the only pages it may be on, and why it's not a problem there
const explained = new Map([
  ['10055', { on: /./, why: 'inline styles are allowed, for the home page\'s own css and the avatar cropper (docs/SEO-AUDIT.md, B04). scripts are not, and a style runs no code' }],
  ['10098', { on: /^\/\.well-known\//, why: 'both documents are public and the same for everyone, so any site may read them (docs/specs/02-public-routes.md)' }],
])

const found = new Map()
for(const page of pages) {
  const dir = mkdtempSync(path.join(tmpdir(), 'zap-'))
  chmodSync(dir, 0o777)
  spawnSync('docker', ['run', '--rm', '--network', 'host', '-v', `${dir}:/zap/wrk:rw`, 'ghcr.io/zaproxy/zaproxy:2.17.1', 'zap-baseline.py', '-t', `${SITE}${page}`, '-J', 'report.json', '-m', '2', '-I'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  let report
  try {
    report = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8'))
  } catch {
    throw new Error(`zap wrote no report for ${page.split('?')[0]}`)
  }
  // a site that didn't answer has no findings either
  const visited = (report.site ?? []).filter(site => site['@name'] === SITE)
  if(!visited.length) throw new Error(`zap never reached ${page.split('?')[0]}`)
  const alerts = visited.flatMap(site => site.alerts)
  console.log(`scanned ${page.split('?')[0]}: ${alerts.length} kinds of finding`)
  for(const { pluginid, alert, riskcode } of alerts) {
    const known = found.get(pluginid) ?? { alert, risk: Number(riskcode), pages: new Set() }
    known.pages.add(page)
    found.set(pluginid, known)
  }
}

const RISK = ['info', 'low', 'medium', 'high']
let failed = 0
for(const [id, { alert, risk, pages: on }] of [...found].sort(([, a], [, b]) => b.risk - a.risk)) {
  const known = explained.get(id)
  const reason = known && [...on].every(page => known.on.test(page)) ? known.why : undefined
  const bad = risk === 3 || risk === 2 && !reason
  if(bad) failed++
  console.log(`${bad ? 'FAIL' : 'ok  '}  ${RISK[risk]}: ${alert} (${id}), on ${on.size} of ${pages.length} pages${reason ? `: ${reason}` : ''}`)
}
console.log(`${failed} findings to fix`)
process.exitCode = failed ? 1 : 0
