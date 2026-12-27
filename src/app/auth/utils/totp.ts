import crypto from 'crypto'

// time-based one-time passwords (rfc 6238), exactly as every authenticator app makes them: hmac-sha-1, 6 digits, a new code
// every 30 seconds. sha-1 is what the apps support; its known weakness (collisions) doesn't matter inside an hmac.
// nothing here touches the database or the environment

const STEP_SECONDS = 30
const DIGITS = 6
// rfc 4226 §4 asks for at least 16 bytes and recommends 20
const SECRET_BYTES = 20
// codes one step early or late are accepted, since a phone's clock is rarely exact (rfc 6238 §5.2 allows at most one)
const STEPS_OF_DRIFT = 1

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function createTotpSecret(): Buffer {
  return crypto.randomBytes(SECRET_BYTES)
}

// rfc 4648 without padding, the form an authenticator app takes when a secret is typed in by hand
export function base32(bytes: Buffer): string {
  const bits = [...bytes].map((byte) => byte.toString(2).padStart(8, '0')).join('')
  return (bits.match(/.{1,5}/g) ?? []).map((group) => BASE32[parseInt(group.padEnd(5, '0'), 2)]).join('')
}

export function stepAt(time: number): number {
  return Math.floor(time / 1000 / STEP_SECONDS)
}

// rfc 4226 §5.3: the last digits of 31 bits, taken from a place in the hmac that its own last four bits name
export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const hmac = crypto.createHmac('sha1', secret).update(counter).digest()
  const offset = hmac.readUInt8(hmac.length - 1) & 0x0f
  const number = hmac.readUInt32BE(offset) & 0x7fffffff
  return String(number % 10 ** DIGITS).padStart(DIGITS, '0')
}

// which step this code belongs to, or null when it's wrong. every step is always compared, in constant time, so how long it
// takes says nothing about the code
export function matchingStep(secret: Buffer, code: string, time = Date.now()): number | null {
  const typed = Buffer.from(code)
  let match: number | null = null
  for(let drift = -STEPS_OF_DRIFT; drift <= STEPS_OF_DRIFT; drift++) {
    const step = stepAt(time) + drift
    const expected = Buffer.from(totpCode(secret, step))
    if(typed.length === expected.length && crypto.timingSafeEqual(typed, expected)) {
      match = step
    }
  }
  return match
}

// what an authenticator app reads from a qr code or a link. the issuer is there twice, as the format asks: old apps read the
// label, new ones the parameter
export function otpauthUrl(secret: Buffer, issuer: string, account: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`
  // not URLSearchParams: it writes a space as +, which some apps show as it is
  return `otpauth://totp/${label}?secret=${base32(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`
}
