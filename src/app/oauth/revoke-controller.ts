import type { Request, Response } from 'express'
import { eq } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthRefreshTokensTable } from '../../db/schema.js'
import { hashToken } from '../auth/utils/tokens.js'
import { clientOf } from './client-auth.js'
import { deleteFamily, reportReuse, revokeStolenFamily } from './revoke.js'
import { formParam, TokenError } from './token-errors.js'

export class OauthRevokeController {

  // rfc 7009, behind tokenBody → oauthTokenPerIp → authenticateClient → oauthRevokePerClientIp (routes.ts): an app throws
  // its refresh token away, usually because the person signed out of it. the whole family goes, so a used token of the
  // family works here too: an app that lost a refresh answer can still sign the person out. the consent stays, since
  // signing out of one device isn't withdrawing permission from the app.
  // token_type_hint is ignored, as §2.1 allows: the token's own shape says which kind it is
  public async handleRevoke(req: Request, res: Response) {
    const client = clientOf(res)
    const token = formParam(req, 'token')
    if(token === undefined) {
      throw new TokenError('invalid_request', 'The token parameter is missing')
    }
    // a jwt has dots and a refresh token (hex) never does. an access token is checked by its signature and its consent, so
    // there's no row to delete for one token alone: say so (§2.2.1) rather than answer 200 for a token that still works
    if(token.includes('.')) {
      throw new TokenError('unsupported_token_type', 'Only refresh tokens can be revoked, access tokens expire within 10 minutes')
    }

    const outcome = await db.transaction(async (tx) => {
      const [found] = await tx.select({familyId: oauthRefreshTokensTable.familyId, userId: oauthRefreshTokensTable.userId, clientId: oauthRefreshTokensTable.clientId})
        .from(oauthRefreshTokensTable)
        .where(eq(oauthRefreshTokensTable.tokenHash, hashToken(token)))
        .limit(1)
      if(!found) {
        return null
      }
      // another app's token: only someone who copied it could hold it, the same as at /token
      if(found.clientId !== client.id) {
        return revokeStolenFamily(tx, req, found, 'refresh_token')
      }
      await deleteFamily(tx, found.familyId)
      return null
    })

    if(outcome !== null) {
      reportReuse(req, outcome, 'refresh_token')
      // §2.1: a token issued to another app is refused, and the app is told
      throw new TokenError('invalid_grant', 'The token was not issued to this app')
    }
    // §2.2: 200 with nothing in it, for an unknown or already revoked token too. what the app wanted is true either way
    return res.status(200).end()
  }
}
