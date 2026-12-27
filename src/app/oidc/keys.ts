import * as jose from 'jose'
import { ApiError } from '../../utils/api-error.js'
import { logger } from '../../utils/logger.js'

// es256 only (docs/OIDC.md, rule 14). one algorithm per key, and every verifier names it, so a token can't pick its own
export const OIDC_SIGNING_ALG = 'ES256'

// a rotation needs one. room for a hurried second, without letting a pile of forgotten keys stay accepted
const MAX_EXTRA_PUBLIC_KEYS = 3

export type SigningKey = {kid: string, privateKey: CryptoKey}

// a key in jwks.json: jwk is what's published, verifyKey the same key ready to check a signature with
type PublishedKey = {kid: string, jwk: jose.JWK, verifyKey: CryptoKey}

// signing: the one key that signs. published: every key a valid token can be signed with, the signing key first
type OidcKeys = {signing: SigningKey, published: PublishedKey[]}

let loaded: Promise<OidcKeys | null> | null = null

// called when the app is created, so a bad key is reported at start and not at someone's first sign-in. it never throws:
// a mistake here turns off sign in with ckauth alone, and the rest of the api carries on. the result is kept, a failure
// included: the environment can't change while the process runs (a new key means `docker compose up -d api`, a new
// process), and retrying would log and re-import a bad key on every hit to the public, unlimited jwks endpoint
export function loadOidcKeys(): Promise<OidcKeys | null> {
  loaded ??= readKeys(process.env.OIDC_SIGNING_KEY, process.env.OIDC_EXTRA_PUBLIC_KEYS).catch((error) => {
    logger.error({err: error}, 'oidc keys unusable, sign in with ckauth is unavailable')
    return null
  })
  return loaded
}

// what's wrong is only in the log line above: the callers of these are strangers
async function getOidcKeys(): Promise<OidcKeys> {
  const keys = await loadOidcKeys()
  if(!keys) {
    throw new ApiError(503, 'Sign in with CKAuth is not available right now')
  }
  return keys
}

export async function getSigningKey(): Promise<SigningKey> {
  return (await getOidcKeys()).signing
}

export async function getPublishedJwks(): Promise<jose.JWK[]> {
  return (await getOidcKeys()).published.map((key) => key.jwk)
}

// how ckauth checks a token it signed itself (an access token, an id_token_hint): the published key the token's kid
// names, and no other. no kid, or an unknown one, is refused before any signature is checked, and a key the token brings
// along is never used (rule 14)
export async function ownKeyForKid(): Promise<jose.JWTVerifyGetKey> {
  const {published} = await getOidcKeys()
  return (header) => {
    const key = published.find(({kid}) => kid === header.kid)
    if(!key) {
      throw new jose.errors.JWKSNoMatchingKey()
    }
    return key.verifyKey
  }
}

// every error below is fixed text, without the original error as its cause: it ends up in the log, and JSON.parse quotes
// its input, which is a private key if one was pasted into the wrong setting

// OIDC_SIGNING_KEY's format: a pkcs8 pem, on one line with \n escapes or as the file itself
async function importSigningKey(pem: string): Promise<CryptoKey> {
  try {
    // jose would read the first of two keys and ignore the second, so the old and new one pasted together would look fine
    if(pem.split('-----BEGIN ').length !== 2) {
      throw new Error('one key exactly')
    }
    // extractable so the public half can be worked out from it; the private half is never exported or sent anywhere
    return await jose.importPKCS8(pem.replace(/\\n/g, '\n').trim(), OIDC_SIGNING_ALG, {extractable: true})
  } catch {
    throw new Error('not one ES256 (P-256) private key in PKCS #8 PEM format')
  }
}

// built from the four named fields, never by leaving `d` out, so nothing private can follow along. the kid is the key's
// rfc 7638 thumbprint: the same key always gets the same id, and a new key a new one, so no id is kept anywhere
async function publishedKey(key: CryptoKey): Promise<PublishedKey> {
  const {kty, crv, x, y} = await jose.exportJWK(key)
  const bare = {kty, crv, x, y} as jose.JWK
  const kid = await jose.calculateJwkThumbprint(bare, 'sha256')
  return {kid, jwk: {...bare, kid, alg: OIDC_SIGNING_ALG, use: 'sig'}, verifyKey: await jose.importJWK(bare, OIDC_SIGNING_ALG) as CryptoKey}
}

// the public half of a private key, as OIDC_EXTRA_PUBLIC_KEYS lists it (src/scripts/oidc-public-key.ts)
export async function publicJwkOf(pem: string): Promise<jose.JWK> {
  return (await publishedKey(await importSigningKey(pem))).jwk
}

async function readKeys(pem: string | undefined, extras: string | undefined): Promise<OidcKeys> {
  if(!pem) {
    throw new Error('OIDC_SIGNING_KEY is not set')
  }
  // the private key lives only in the environment, never in the database or the logs
  const privateKey = await importSigningKey(pem).catch((error: Error) => {
    throw new Error(`OIDC_SIGNING_KEY is ${error.message}`)
  })
  const signing = await publishedKey(privateKey)
  const published = [signing]
  for(const [index, entry] of parseExtras(extras).entries()) {
    const key = await importExtra(entry, `entry ${index + 1} of OIDC_EXTRA_PUBLIC_KEYS`)
    if(published.some(({kid}) => kid === key.kid)) {
      throw new Error(`entry ${index + 1} of OIDC_EXTRA_PUBLIC_KEYS is the signing key or an earlier entry again`)
    }
    published.push(key)
  }
  return {signing: {kid: signing.kid, privateKey}, published}
}

// the other keys to publish and accept during a rotation (docs/DEPLOYMENT.md, "Changing the OIDC signing key"): public
// halves only, so a leaked environment gives away one key, and the old private key can be destroyed
function parseExtras(value: string | undefined): unknown[] {
  if(!value?.trim()) {
    return []
  }
  let list: unknown
  try {
    list = JSON.parse(value)
  } catch {
    throw new Error('OIDC_EXTRA_PUBLIC_KEYS is not valid JSON')
  }
  if(!Array.isArray(list)) {
    throw new Error('OIDC_EXTRA_PUBLIC_KEYS is not a JSON list')
  }
  if(list.length > MAX_EXTRA_PUBLIC_KEYS) {
    throw new Error(`OIDC_EXTRA_PUBLIC_KEYS has more than ${MAX_EXTRA_PUBLIC_KEYS} keys`)
  }
  return list
}

const extraKeyFields = ['kty', 'crv', 'x', 'y', 'kid', 'alg', 'use']

// one bad entry refuses the whole list: a rotation that half worked would look finished
async function importExtra(entry: unknown, name: string): Promise<PublishedKey> {
  // null and other non-objects have no fields, so they fail the check after this one
  const fields = Object(entry) as Record<string, unknown>
  if('d' in fields) {
    throw new Error(`${name} holds a private key: list public keys only, and treat that private key as leaked`)
  }
  if(fields.kty !== 'EC' || fields.crv !== 'P-256' || fields.alg !== OIDC_SIGNING_ALG || fields.use !== 'sig' || Object.keys(fields).some((field) => !extraKeyFields.includes(field))) {
    throw new Error(`${name} is not an ES256 (P-256) public key as oidc-public-key prints it`)
  }
  let key: PublishedKey
  try {
    // refuses a point that isn't on the curve. what's published is exported from the imported key, not copied
    key = await publishedKey(await jose.importJWK({kty: 'EC', crv: 'P-256', x: fields.x, y: fields.y} as jose.JWK, OIDC_SIGNING_ALG) as CryptoKey)
  } catch {
    throw new Error(`${name} is not a valid P-256 public key`)
  }
  if(fields.kid !== key.kid) {
    throw new Error(`${name} has a kid that isn't its own thumbprint`)
  }
  return key
}

// tests only: forget the loaded keys (or the failure), as a restart would, so a test can change the two settings
export function resetSigningKeyForTests() {
  loaded = null
}
