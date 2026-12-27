import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { afterEach, describe, test } from 'node:test'

import { base32, createTotpSecret, matchingStep, otpauthUrl, stepAt, totpCode } from '../src/app/auth/utils/totp.js'
import { loadTotpKey, openTotpSecret, resetTotpKeyForTests, sealTotpSecret } from '../src/app/auth/utils/totp-secret.js'
import { logger } from '../src/utils/logger.js'
import { captureLogs } from './helpers.js'

// the codes and the encryption on their own, with fixed times and keys (docs/specs/06-admin-mfa.md, rows 1, 4, 9 and 14).
// second-factor.test.ts uses them through the api

// rfc 6238's test secret for sha-1, as bytes
const RFC_SECRET = Buffer.from('12345678901234567890')

describe('codes', () => {
  // rfc 6238 appendix b lists 8 digits; an app shows the last 6 of the same number
  test('row 1: the rfc 6238 test values', () => {
    for(const [seconds, code] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']] as const) {
      assert.equal(totpCode(RFC_SECRET, stepAt(seconds * 1000)), code.slice(-6), `at ${seconds} s`)
    }
  })

  test('row 4: one step early or late passes and names its step, two steps don\'t', () => {
    const secret = createTotpSecret()
    // the first and the last millisecond of one step, so an off-by-one in either direction shows
    for(const now of [1_800_000_000_000, 1_800_000_029_999]) {
      const step = stepAt(now)
      assert.equal(step, 60_000_000)
      for(const drift of [-1, 0, 1]) {
        assert.equal(matchingStep(secret, totpCode(secret, step + drift), now), step + drift)
      }
      for(const drift of [-3, -2, 2, 3]) {
        assert.equal(matchingStep(secret, totpCode(secret, step + drift), now), null, `${drift} steps away`)
      }
    }
  })

  test('a code of another length is wrong, not an error', () => {
    for(const code of ['', '1', '1234567', '１２３４５６']) {
      assert.equal(matchingStep(RFC_SECRET, code, 59_000), null)
    }
  })

  test('a new secret is 20 random bytes', () => {
    assert.equal(createTotpSecret().length, 20)
    assert.notDeepEqual(createTotpSecret(), createTotpSecret())
  })

  test('the key and the address an authenticator app reads', () => {
    // rfc 4648 §10
    for(const [text, encoded] of [['', ''], ['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI']] as const) {
      assert.equal(base32(Buffer.from(text)), encoded)
    }
    assert.equal(
      otpauthUrl(RFC_SECRET, 'My App', 'ada+x@ckauth.test'),
      'otpauth://totp/My%20App:ada%2Bx%40ckauth.test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=My%20App&algorithm=SHA1&digits=6&period=30',
    )
  })
})

describe('the secret in the database', () => {
  const realKey = process.env.TOTP_ENCRYPTION_KEY!
  const userId = randomUUID()
  const useKey = (value: string | undefined) => {
    if(value === undefined) {
      delete process.env.TOTP_ENCRYPTION_KEY
    } else {
      process.env.TOTP_ENCRYPTION_KEY = value
    }
    resetTotpKeyForTests()
  }
  const unavailable = {statusCode: 503, code: 'MFA_UNAVAILABLE'}

  afterEach(() => useKey(realKey))

  test('opens for its own user, looks different every time and never holds the secret', () => {
    const secret = createTotpSecret()
    const [first, second] = [sealTotpSecret(loadTotpKey()!, userId, secret), sealTotpSecret(loadTotpKey()!, userId, secret)]
    assert.notEqual(first, second)
    assert.deepEqual(openTotpSecret(userId, first), secret)
    assert.deepEqual(openTotpSecret(userId, second), secret)
    const stored = Buffer.from(first.split('.')[1]!, 'base64url')
    assert.equal(stored.includes(secret), false)
    assert.ok(first.length <= 120, 'fits its column')
  })

  test('row 9: copied to another user\'s row, changed, cut short or of an unknown version, it does not open', () => {
    const sealed = sealTotpSecret(loadTotpKey()!, userId, createTotpSecret())
    const bytes = Buffer.from(sealed.split('.')[1]!, 'base64url')
    const flipped = Buffer.from(bytes)
    flipped.writeUInt8(flipped.readUInt8(flipped.length - 1) ^ 1, flipped.length - 1)

    assert.throws(() => openTotpSecret(randomUUID(), sealed), unavailable)
    for(const bad of [`v1.${flipped.toString('base64url')}`, `v1.${bytes.subarray(0, 20).toString('base64url')}`, sealed.replace('v1.', 'v2.'), 'v1', '']) {
      assert.throws(() => openTotpSecret(userId, bad), unavailable, bad)
    }
  })

  test('row 8: another key does not open it, nor does none', () => {
    const sealed = sealTotpSecret(loadTotpKey()!, userId, createTotpSecret())
    for(const key of [randomBytes(32).toString('hex'), undefined]) {
      useKey(key)
      assert.throws(() => openTotpSecret(userId, sealed), unavailable)
    }
  })

  test('row 14: a missing, short or malformed key is one log line with the setting\'s name and never its value', () => {
    const good = randomBytes(32).toString('hex')
    for(const [value, reason] of [[undefined, 'not set'], ['', 'not set'], [good.slice(2), 'not 64 hexadecimal characters'], [`${good.slice(1)}z`, 'not 64 hexadecimal characters'], [` ${good}`, 'not 64 hexadecimal characters'], ['correct-horse', 'not 64 hexadecimal characters']] as const) {
      useKey(value)
      const log = captureLogs(logger)
      try {
        assert.equal(loadTotpKey(), null)
        assert.equal(loadTotpKey(), null)
      } finally {
        log.restore()
      }
      assert.equal(log.lines.length, 1)
      const [entry] = log.entries()
      assert.equal(entry.level, 'error')
      assert.equal(entry.setting, 'TOTP_ENCRYPTION_KEY')
      assert.equal(entry.reason, reason)
      if(value) {
        assert.equal(log.lines[0]!.includes(value.trim()), false)
      }
    }
  })
})
