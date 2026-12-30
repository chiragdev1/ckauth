// checks a live site's certificate: that it can be verified, and that at least a quarter of its lifetime is left
// (scripts/checks/certificate.js). run weekly (.github/workflows/perf.yml), or by hand:
// node scripts/check-live-certificate.js https://ckauth.chiragdev.com
// no dependencies. exits 1 on any failure
import { connect } from 'node:tls'

import { checkCertificate } from './checks/certificate.js'

const site = URL.parse(process.argv[2] ?? '')
if (site?.protocol !== 'https:') {
  console.error('usage: node scripts/check-live-certificate.js https://<domain>')
  process.exit(2)
}

const TRIES = 3

// the certificate's dates, after a handshake that verified it: node refuses one that is expired, for another name or signed
// by nobody it trusts
const readCertificate = () => new Promise((resolve, reject) => {
  const socket = connect({ host: site.hostname, port: Number(site.port || 443), servername: site.hostname }, () => {
    const { valid_from: validFrom, valid_to: validTo } = socket.getPeerCertificate()
    socket.destroy()
    resolve({ validFrom, validTo })
  })
  socket.setTimeout(10_000, () => socket.destroy(new Error('no answer in 10 s')))
  socket.on('error', reject)
})

let certificate
let problem
for (let attempt = 1; attempt <= TRIES && !certificate; attempt++) {
  try {
    certificate = await readCertificate()
  } catch (error) {
    problem = error.message || error.code
    if (attempt < TRIES) await new Promise(resolve => setTimeout(resolve, 2000))
  }
}

const failures = certificate ? checkCertificate(certificate) : [`no verified certificate after ${TRIES} tries: ${problem}`]
for (const failure of failures) console.log(`  FAIL  ${failure}`)
console.log(`certificate: ${failures.length} failed (${site.host}${certificate ? `, valid to ${certificate.validTo}` : ''})`)
process.exit(failures.length ? 1 : 0)
