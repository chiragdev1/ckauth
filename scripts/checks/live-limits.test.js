// scripts/check-live-limits.js runs after a deploy, when a check that can't fail is worse than none: here it meets a
// stand-in api that counts, one that doesn't, and one that is broken
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import http from 'node:http'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../check-live-limits.js', import.meta.url))
const counted = { ratelimit: '"60-in-1min"; r=59; t=60' }

// answers each request with the next of `answers`, and the last one from then on
async function run(...answers) {
  const seen = []
  const server = http.createServer((req, res) => {
    const [status, headers] = answers[Math.min(seen.length, answers.length - 1)]
    seen.push(`${req.method} ${req.url}`)
    res.writeHead(status, headers).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const result = await new Promise(resolve => execFile(process.execPath, [script, `http://127.0.0.1:${server.address().port}`], (error, stdout) => resolve({ code: error?.code ?? 0, stdout })))
    return { ...result, seen }
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

test('an api that counts passes at the first request, and one already at its limit passes too', async () => {
  const healthy = await run([401, counted])
  assert.equal(healthy.code, 0, healthy.stdout)
  assert.deepEqual(healthy.seen, ['POST /api/auth/refresh'])
  assert.equal((await run([429, { ratelimit: '"60-in-1min"; r=0; t=9' }])).code, 0)
})

test('an api that starts counting a moment after it starts passes', async () => {
  assert.equal((await run([401, {}], [401, counted])).code, 0)
})

test('an api that never counts fails, and so does the policy header alone', async () => {
  for(const headers of [{}, { 'ratelimit-policy': '"60-in-1min"; q=60; w=60' }]) {
    const { code, stdout } = await run([401, headers])
    assert.equal(code, 1)
    assert.match(stdout, /without a RateLimit header/)
  }
})

test('any other answer fails, even one with the header', async () => {
  const { code, stdout } = await run([502, counted])
  assert.equal(code, 1)
  assert.match(stdout, /answered 502/)
})
