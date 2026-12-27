// the whole site as production serves it, on this machine only: the built api and web app behind the two real caddy files
// (docs/specs/07-proof.md, P5 and P10), with one app registered. for the scanners in .github/workflows/proof.yml:
//   pnpm build && pnpm --dir frontend build && CADDY_BIN=… node scripts/proof/site.js
// prints "ready" once it answers, and runs until it's stopped
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

import { e2eDatabaseUrl } from '../../e2e/database-url.ts'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { CADDY_BIN: caddy, SITE_DIR: dir, SITE_URL: site = 'http://localhost:4180' } = process.env
if(!caddy || !dir) throw new Error('set CADDY_BIN and SITE_DIR (an empty folder)')
const API_PORT = '8090'

// exactly one place each: a change in the caddy files that this no longer fits must stop it, not go unnoticed
const swap = (text, from, to) => {
  if(!text.includes(from)) throw new Error(`"${from}" is no longer in the caddy file`)
  return text.replaceAll(from, to)
}
const read = file => readFileSync(path.join(root, file), 'utf8')
let edge = swap(read('deploy/ckauth.caddy'), 'ckauth.chiragdev.com {', `${site} {${site.startsWith('https:') ? '\n\ttls internal' : ''}`)
edge = swap(edge, 'ckauth-api:8080 {', `127.0.0.1:${API_PORT} {`)
edge = swap(edge, 'ckauth-web:8080 {', '127.0.0.1:8091 {')
const web = swap(swap(read('frontend/Caddyfile'), ':8080 {', 'http://:8091 {'), '/srv', path.join(root, 'frontend', 'dist'))
mkdirSync(dir, { recursive: true })
writeFileSync(path.join(dir, 'Caddyfile'), `${web}\n${edge}`)

const env = { ...process.env, PORT: API_PORT, FRONTEND_URL: site, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir }
const children = [
  spawn(process.execPath, ['e2e/start-api.ts'], { cwd: root, env, stdio: ['ignore', 'ignore', 'inherit'] }),
  spawn(caddy, ['run', '--adapter', 'caddyfile', '--config', path.join(dir, 'Caddyfile')], { env, stdio: 'ignore' }),
]
const stop = code => {
  for(const child of children) child.kill()
  process.exit(code)
}
for(const child of children) child.on('exit', () => stop(1))
process.on('SIGTERM', () => stop(0))
process.on('SIGINT', () => stop(0))

const answers = address => fetch(address).then(({ ok }) => ok, () => false)
const until = Date.now() + 60_000
// caddy's own certificate is unknown to node, so over https only the api is asked
while(!(await answers(`http://127.0.0.1:${API_PORT}/`)) || !(await answers(site.startsWith('https:') ? 'http://127.0.0.1:8091/' : site))) {
  if(Date.now() > until) stop(1)
  await new Promise(resolve => setTimeout(resolve, 200))
}

const client = new pg.Client({ connectionString: e2eDatabaseUrl() })
await client.connect()
await client.query(
  `insert into oauth_clients (id, name, type, redirect_uris, allowed_scopes, sector)
   values ('00000000-0000-4000-8000-00000000000a', 'Scanned', 'public', '{https://app.example/callback}', '{openid,email}', 'app.example') on conflict do nothing`,
)
await client.end()
console.log('ready')
