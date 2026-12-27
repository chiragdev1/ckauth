import * as jose from 'jose'
import { ApiError } from '../../utils/api-error.js'

// es256 only (docs/OIDC.md, rule 14). one algorithm per key, and every verifier names it, so a token can't pick its own
export const OIDC_SIGNING_ALG = 'ES256'

export type SigningKey = {kid: string, privateKey: CryptoKey, publicJwk: jose.JWK}

let signingKey: Promise<SigningKey> | null = null

// read on first use, like imagekit.ts, so the rest of the api still starts without a key configured.
// the private key lives only in the environment (a pkcs8 pem), never in the database or the logs.
// a failure is cached too: the environment can't change while the process runs (a new key means
// `docker compose up -d api`, a new process), and retrying would re-import a bad key on every hit to the public,
// unlimited jwks endpoint
export function getSigningKey(): Promise<SigningKey> {
  if(!signingKey) {
    signingKey = loadSigningKey(process.env.OIDC_SIGNING_KEY)
  }
  return signingKey
}

async function loadSigningKey(pem: string | undefined): Promise<SigningKey> {
  if(!pem) {
    throw new ApiError(503, 'Sign in with CKAuth is not configured')
  }
  // extractable so the public half can be exported; the private half itself is never exported or sent anywhere
  const privateKey = await jose.importPKCS8(pem.replace(/\\n/g, '\n'), OIDC_SIGNING_ALG, {extractable: true})
  const {d: _private, ...publicJwk} = await jose.exportJWK(privateKey)
  // the kid is the key's rfc 7638 thumbprint: the same key always gets the same id, and a new key a new one,
  // so rotating (publish the new key, then sign with it) needs no id kept anywhere
  const kid = await jose.calculateJwkThumbprint(publicJwk, 'sha256')
  return {kid, privateKey, publicJwk: {...publicJwk, kid, alg: OIDC_SIGNING_ALG, use: 'sig'}}
}

// the public half of the signing key as a key object, imported once per loaded key
let verifyKey: {for: SigningKey, key: Promise<CryptoKey | Uint8Array>} | null = null

// how ckauth checks a token it signed itself (an access token, an id_token_hint): the key for our kid, and no other. no
// kid, or another one, is refused before any signature is checked, and a key the token brings along is never used (rule 14)
export async function ownKeyForKid(signing: SigningKey): Promise<jose.JWTVerifyGetKey> {
  if(verifyKey?.for !== signing) {
    verifyKey = {for: signing, key: jose.importJWK(signing.publicJwk, OIDC_SIGNING_ALG)}
  }
  const publicKey = await verifyKey.key
  return (header) => {
    if(header.kid !== signing.kid) {
      throw new jose.errors.JWKSNoMatchingKey()
    }
    return publicKey
  }
}

// tests only: forget the loaded key (or the failure), as a restart would, so a test can change OIDC_SIGNING_KEY
export function resetSigningKeyForTests() {
  signingKey = null
}
