import * as jose from 'jose'

import { idTokenAlgs } from '../oidc/constants.js'
import { oidcIssuer } from '../oidc/controller.js'
import { ownKeyForKid } from '../oidc/keys.js'
import { uuidFormat } from './grant.js'

// the longest id token ckauth can make (the longest name, email and nonce, and a 4096-bit rsa signature) is under this
const MAX_HINT_LENGTH = 4096

// what an id_token_hint says: which app it was issued to, and which person that app knew (its pairwise sub). null when it
// isn't an id token ckauth signed. it never proves who is signed in: only the session cookie says that. its expiry is
// ignored (an id token lasts 5 minutes, a session days), as rp-initiated logout 1.0 §4 recommends. every
// failure is the same null, a server without a key included: no proof, no more
export async function readIdTokenHint(hint: string): Promise<{clientId: string, subject: string} | null> {
  if(hint.length > MAX_HINT_LENGTH) {
    return null
  }
  try {
    const {payload} = await jose.jwtVerify(hint, await ownKeyForKid(), {
      // either, whatever the app is set to now: a hint may be older than the last change
      algorithms: [...idTokenAlgs],
      // an access token (at+jwt) can't stand in for it (rule 14)
      typ: 'JWT',
      issuer: oidcIssuer(),
      requiredClaims: ['sub', 'aud'],
      // jose always checks exp. judged at the epoch, nothing has expired yet
      currentDate: new Date(0),
    })
    // jose has already refused a sub that is missing or isn't a string
    return typeof payload.aud === 'string' && uuidFormat.test(payload.aud) ? {clientId: payload.aud, subject: payload.sub as string} : null
  } catch {
    return null
  }
}
