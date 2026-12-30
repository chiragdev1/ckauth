import crypto from 'crypto'

import { ApiError } from '../../../utils/api-error.js'
import { logger } from '../../../utils/logger.js'

// an authenticator secret as the database holds it: encrypted with a key that only the environment has, so a copy of the
// database (a backup, a leak) can't make codes. aes-256-gcm also notices any change to the stored value

const VERSION = 'v1'
const NONCE_BYTES = 12
const TAG_BYTES = 16

let loaded: {key: Buffer | null} | null = null

// called when the app is created, so a bad key is reported at start and not at an admin's next sign-in. it never throws, and
// says which setting and what's wrong with it, never the value: without the key, admins with a second factor can't sign in, and
// everyone else can. read once, like the oidc keys: a new value means a new process (`docker compose up -d api`)
export function loadTotpKey(): Buffer | null {
  loaded ??= {key: readKey(process.env.TOTP_ENCRYPTION_KEY)}
  return loaded.key
}

function readKey(value: string | undefined): Buffer | null {
  // 32 bytes as hex, what `openssl rand -hex 32` prints. strict: Buffer.from would quietly stop at the first wrong character
  if(value && /^[0-9a-f]{64}$/i.test(value)) {
    return Buffer.from(value, 'hex')
  }
  // the alerts keep a message of letters and spaces only (scripts/checks/log-messages.js), so the rest is a field
  logger.error({setting: 'TOTP_ENCRYPTION_KEY', reason: value ? 'not 64 hexadecimal characters' : 'not set', hint: 'admins with a second factor cannot sign in'}, 'totp key unusable')
  return null
}

// the user's id is bound in: a secret copied onto another account's row doesn't open there
const boundTo = (userId: string) => Buffer.from(`ckauth-totp:${VERSION}:${userId}`)

export function sealTotpSecret(key: Buffer, userId: string, secret: Buffer): string {
  const nonce = crypto.randomBytes(NONCE_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, {authTagLength: TAG_BYTES}).setAAD(boundTo(userId))
  const encrypted = Buffer.concat([cipher.update(secret), cipher.final()])
  return `${VERSION}.${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url')}`
}

// 503 and never a way in: with the wrong key, or none, nobody can be asked for a code, so nobody who needs one gets past
export function openTotpSecret(userId: string, sealed: string): Buffer {
  const key = loadTotpKey()
  if(!key) {
    throw unavailable()
  }
  try {
    const [version, encoded = ''] = sealed.split('.')
    if(version !== VERSION) {
      throw new Error('unknown version')
    }
    const bytes = Buffer.from(encoded, 'base64url')
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, NONCE_BYTES), {authTagLength: TAG_BYTES})
      .setAAD(boundTo(userId))
      .setAuthTag(bytes.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES))
    return Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()])
  } catch {
    logger.error({userId, hint: 'was TOTP_ENCRYPTION_KEY changed?'}, 'totp secret does not open')
    throw unavailable()
  }
}

function unavailable() {
  return new ApiError(503, 'Codes can\'t be checked right now. Whoever runs this server can see why in its log', 'MFA_UNAVAILABLE')
}

// tests only: forget the key, as a restart would, so a test can change the setting
export function resetTotpKeyForTests() {
  loaded = null
}
