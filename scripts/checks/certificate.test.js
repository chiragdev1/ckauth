import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'

import { checkCertificate } from './certificate.js'

const DAY = 86_400_000
const from = Date.parse('2027-03-01T00:00:00Z')
// the check of a certificate that lives this long, this many days after it was made
const at = (lifetime, age) => checkCertificate({
  validFrom: new Date(from).toUTCString(),
  validTo: new Date(from + lifetime * DAY).toUTCString(),
  now: from + age * DAY,
})

for (const lifetime of [90, 64, 45]) {
  test(`a ${lifetime} day certificate: fine when new and when caddy renews it, failing under a quarter and expired`, () => {
    assert.deepEqual(at(lifetime, 0), [])
    // caddy renews with a third of the lifetime left, so a healthy site is never older than that for long
    assert.deepEqual(at(lifetime, lifetime * 2 / 3), [])
    assert.deepEqual(at(lifetime, lifetime * 3 / 4), [])
    assert.match(at(lifetime, lifetime * 3 / 4 + 1).join(), /under a quarter.*caddy is not renewing it/)
    assert.match(at(lifetime, lifetime + 1).join(), /has expired/)
  })
}

test('dates that cannot be read fail', () => {
  assert.match(checkCertificate({ validFrom: undefined, validTo: undefined }).join(), /can't be read/)
})

// the script itself, against stand-ins on this machine. the real site is checked weekly by perf.yml
const script = fileURLToPath(new URL('../check-live-certificate.js', import.meta.url))
const run = (url, env = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [script, url], { env: { ...process.env, ...env } })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  child.on('close', (status) => resolve({ status, output }))
})

test('no answer fails after 3 tries', async () => {
  let tries = 0
  const server = net.createServer((socket) => { tries++; socket.destroy() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { status, output } = await run(`https://localhost:${server.address().port}`)
  server.close()
  assert.equal(status, 1, output)
  assert.match(output, /no verified certificate after 3 tries/)
  assert.equal(tries, 3)
})

test('a certificate nobody signed fails, and the same one passes once it is trusted', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'ckauth-certificate-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const key = join(folder, 'key.pem')
  const cert = join(folder, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '30', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' })
  const server = tls.createServer({ key: readFileSync(key), cert: readFileSync(cert) })
  server.on('tlsClientError', () => {})
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `https://localhost:${server.address().port}`

  const unknown = await run(url)
  assert.equal(unknown.status, 1, unknown.output)
  assert.match(unknown.output, /no verified certificate after 3 tries: self.signed certificate/i)

  const trusted = await run(url, { NODE_EXTRA_CA_CERTS: cert })
  assert.equal(trusted.status, 0, trusted.output)
  assert.match(trusted.output, /certificate: 0 failed/)
})
