import * as jose from 'jose'

import { oidcIssuer } from '../oidc/controller.js'
import { getSigningKey, OIDC_SIGNING_ALG, ownKeyForKid } from '../oidc/keys.js'
import { uuidFormat } from './grant.js'

// the longest name and email still make an id token well under this
const MAX_HINT_LENGTH = 4096

// which app an id_token_hint was issued to, or null when it isn't an id token ckauth signed. it proves the app, never who
// is signed in: only the session cookie says that. its expiry is ignored (an id token lasts 5 minutes, a session days), as
// rp-initiated logout 1.0 §4 recommends. every failure is the same null, a server without a key included: no proof, no more
export async function appOfIdTokenHint(hint: string): Promise<string | null> {
  if(hint.length > MAX_HINT_LENGTH) {
    return null
  }
  try {
    const {payload} = await jose.jwtVerify(hint, await ownKeyForKid(await getSigningKey()), {
      algorithms: [OIDC_SIGNING_ALG],
      // an access token (at+jwt) can't stand in for it (rule 14)
      typ: 'JWT',
      issuer: oidcIssuer(),
      requiredClaims: ['sub', 'aud'],
      // jose always checks exp. judged at the epoch, nothing has expired yet
      currentDate: new Date(0),
    })
    return typeof payload.aud === 'string' && uuidFormat.test(payload.aud) ? payload.aud : null
  } catch {
    return null
  }
}
