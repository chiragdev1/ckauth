import type { webcrypto } from 'node:crypto'
import * as jose from 'jose'
import { ApiError } from '../../utils/api-error.js'
import { logger } from '../../utils/logger.js'
import type { IdTokenAlg } from './constants.js'

// one private key per algorithm, one algorithm per key, and every verifier names what it takes, so a token can't pick its
// own (docs/OIDC.md, rule 14; docs/specs/09-rs256.md). access tokens are es256 only: ckauth alone reads them. an app's id
// tokens are signed with whichever of idTokenAlgs it is set to
export const ACCESS_TOKEN_ALG = 'ES256'

// what an rsa key may be. jose imports a smaller one and only refuses it when it first signs, after a code is spent, and
// never looks at the maximum or the exponent, so both are checked as the keys load
const RSA_MIN_BITS = 2048
const RSA_MAX_BITS = 4096
// 65537, as a jwk writes it
const RSA_EXPONENT = 'AQAB'

// a rotation needs one. room for a hurried second, without letting a pile of forgotten keys stay accepted
const MAX_EXTRA_PUBLIC_KEYS = 3

export type SigningKey = {kid: string, privateKey: CryptoKey}

export type SigningKeys = Record<IdTokenAlg, SigningKey>

// a key in jwks.json: jwk is what's published, verifyKey the same key ready to check a signature of its one algorithm with
type PublishedKey = {kid: string, alg: IdTokenAlg, jwk: jose.JWK, verifyKey: CryptoKey}

// signing: the keys that sign, one for each algorithm. published: every key a valid token can be signed with, the two
// signing keys first
type OidcKeys = {signing: SigningKeys, published: PublishedKey[]}

let loaded: Promise<OidcKeys | null> | null = null

// called when the app is created, so a bad key is reported at start and not at someone's first sign-in. it never throws:
// a mistake here turns off sign in with ckauth alone, and the rest of the api carries on. the result is kept, a failure
// included: the environment can't change while the process runs (a new key means `docker compose up -d api`, a new
// process), and retrying would log and re-import a bad key on every hit to the public, unlimited jwks endpoint
export function loadOidcKeys(): Promise<OidcKeys | null> {
  loaded ??= readKeys(process.env.OIDC_SIGNING_KEY, process.env.OIDC_RSA_SIGNING_KEY, process.env.OIDC_EXTRA_PUBLIC_KEYS).catch((error) => {
    logger.error({err: error, hint: 'sign in with ckauth is unavailable'}, 'oidc keys unusable')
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

// both, everywhere, even for an app that needs one: with a key missing, sign in with ckauth is off for every app
export async function getSigningKeys(): Promise<SigningKeys> {
  return (await getOidcKeys()).signing
}

export async function getPublishedJwks(): Promise<jose.JWK[]> {
  return (await getOidcKeys()).published.map((key) => key.jwk)
}

// how ckauth checks a token it signed itself (an access token, an id_token_hint): the published key the token's kid
// names, for the algorithm that key is for, and no other. no kid, an unknown one, or another kind of key's algorithm is
// refused before any signature is checked, and a key the token brings along is never used (rule 14). which algorithms a
// token may name at all is the caller's `algorithms` list
export async function ownKeyForKid(): Promise<jose.JWTVerifyGetKey> {
  const {published} = await getOidcKeys()
  return (header) => {
    const key = published.find(({kid, alg}) => kid === header.kid && alg === header.alg)
    if(!key) {
      throw new jose.errors.JWKSNoMatchingKey()
    }
    return key.verifyKey
  }
}

// every error below is fixed text, without the original error as its cause: it ends up in the log, and JSON.parse quotes
// its input, which is a private key if one was pasted into the wrong setting

// what each algorithm's private key must be, in the words of the error that refuses it
const privateKeyKinds: Record<IdTokenAlg, string> = {
  ES256: 'one ES256 (P-256) private key in PKCS #8 PEM format',
  RS256: `one RSA private key of ${RSA_MIN_BITS} to ${RSA_MAX_BITS} bits with exponent 65537 in PKCS #8 PEM format`,
}

// the format of both key settings: a pkcs8 pem, on one line with \n escapes or as the file itself
async function readPrivateKey(pem: string, alg: IdTokenAlg): Promise<{privateKey: CryptoKey, published: PublishedKey}> {
  try {
    // jose would read the first of two keys and ignore the second, so the old and new one pasted together would look fine
    if(pem.split('-----BEGIN ').length !== 2) {
      throw new Error('one key exactly')
    }
    // extractable so the public half can be worked out from it; the private half is never exported or sent anywhere
    const privateKey = await jose.importPKCS8(pem.replace(/\\n/g, '\n').trim(), alg, {extractable: true})
    const published = await publishedKey(privateKey, alg)
    // a mistyped rsa key can still import, then sign what its own public half refuses, so each key has to sign once here
    // rather than fail in every app after a code is spent
    const signature = await new jose.CompactSign(new TextEncoder().encode('ckauth')).setProtectedHeader({alg}).sign(privateKey)
    await jose.compactVerify(signature, published.verifyKey, {algorithms: [alg]})
    return {privateKey, published}
  } catch {
    throw new Error(`not ${privateKeyKinds[alg]}`)
  }
}

// built from the named public fields, never by leaving the private ones out, so nothing private can follow along. the kid
// is the key's rfc 7638 thumbprint: the same key always gets the same id, and a new key a new one, so no id is kept anywhere
async function publishedKey(key: CryptoKey, alg: IdTokenAlg): Promise<PublishedKey> {
  const {kty, crv, x, y, n, e} = await jose.exportJWK(key)
  if(alg === 'RS256') {
    const {modulusLength} = key.algorithm as webcrypto.RsaHashedKeyAlgorithm
    if(modulusLength < RSA_MIN_BITS || modulusLength > RSA_MAX_BITS || e !== RSA_EXPONENT) {
      throw new Error('an rsa key of another size or exponent')
    }
  }
  const bare = (alg === 'RS256' ? {kty, n, e} : {kty, crv, x, y}) as jose.JWK
  const kid = await jose.calculateJwkThumbprint(bare, 'sha256')
  return {kid, alg, jwk: {...bare, kid, alg, use: 'sig'}, verifyKey: await jose.importJWK(bare, alg) as CryptoKey}
}

// the public half of a private key, as OIDC_EXTRA_PUBLIC_KEYS lists it (src/scripts/oidc-public-key.ts)
export async function publicJwkOf(pem: string): Promise<jose.JWK> {
  // which kind it is, is found by reading it: an rsa key can't be read as an es256 one, nor the other way round
  const read = await readPrivateKey(pem, 'ES256').catch(() => readPrivateKey(pem, 'RS256'))
  return read.published.jwk
}

// a signing key from its setting. the private key lives only in the environment, never in the database or the logs
async function readSigningKey(setting: string, pem: string | undefined, alg: IdTokenAlg) {
  if(!pem) {
    throw new Error(`${setting} is not set`)
  }
  return readPrivateKey(pem, alg).catch((error: Error) => {
    throw new Error(`${setting} is ${error.message}`)
  })
}

async function readKeys(pem: string | undefined, rsaPem: string | undefined, extras: string | undefined): Promise<OidcKeys> {
  // es256 first: when both settings are wrong, the log names this one
  const es256 = await readSigningKey('OIDC_SIGNING_KEY', pem, 'ES256')
  const rs256 = await readSigningKey('OIDC_RSA_SIGNING_KEY', rsaPem, 'RS256')
  const published = [rs256.published, es256.published]
  for(const [index, entry] of parseExtras(extras).entries()) {
    const key = await importExtra(entry, `entry ${index + 1} of OIDC_EXTRA_PUBLIC_KEYS`)
    if(published.some(({kid}) => kid === key.kid)) {
      throw new Error(`entry ${index + 1} of OIDC_EXTRA_PUBLIC_KEYS is a signing key or an earlier entry again`)
    }
    published.push(key)
  }
  const signing = {
    ES256: {kid: es256.published.kid, privateKey: es256.privateKey},
    RS256: {kid: rs256.published.kid, privateKey: rs256.privateKey},
  }
  return {signing, published}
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

// every field that holds a private or secret part, of any kind of key (rfc 7518 §6)
const privateFields = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']

// the two kinds of public key an entry may be: exactly these fields, and nothing else
const extraKeyKinds = {
  ES256: {kty: 'EC', fields: ['kty', 'crv', 'x', 'y', 'kid', 'alg', 'use'], invalid: 'is not a valid P-256 public key'},
  RS256: {kty: 'RSA', fields: ['kty', 'n', 'e', 'kid', 'alg', 'use'], invalid: `is not an RSA public key of ${RSA_MIN_BITS} to ${RSA_MAX_BITS} bits with exponent 65537`},
}

// one bad entry refuses the whole list: a rotation that half worked would look finished
async function importExtra(entry: unknown, name: string): Promise<PublishedKey> {
  // null and other non-objects have no fields, so they fail the check after this one
  const fields = Object(entry) as Record<string, unknown>
  if(privateFields.some((field) => field in fields)) {
    throw new Error(`${name} holds a private key: list public keys only, and treat that private key as leaked`)
  }
  // the kty only picks which shape to hold the entry to; the entry must then fit that shape in every way
  const alg: IdTokenAlg = fields.kty === 'RSA' ? 'RS256' : 'ES256'
  const kind = extraKeyKinds[alg]
  if(fields.kty !== kind.kty || (alg === 'ES256' && fields.crv !== 'P-256') || fields.alg !== alg || fields.use !== 'sig' || Object.keys(fields).some((field) => !kind.fields.includes(field))) {
    throw new Error(`${name} is not an ES256 (P-256) or RS256 (RSA) public key as oidc-public-key prints it`)
  }
  let key: PublishedKey
  try {
    // refuses a point that isn't on the curve, or an rsa key of the wrong size. what's published is exported from the
    // imported key, not copied
    const {crv, x, y, n, e} = fields
    const bare = (alg === 'RS256' ? {kty: kind.kty, n, e} : {kty: kind.kty, crv, x, y}) as jose.JWK
    key = await publishedKey(await jose.importJWK(bare, alg) as CryptoKey, alg)
  } catch {
    throw new Error(`${name} ${kind.invalid}`)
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
