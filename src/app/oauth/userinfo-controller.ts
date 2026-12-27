import type { Request, Response } from 'express'
import { and, arrayContains, eq } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { oauthClientsTable, oauthConsentsTable, oauthSubjectsTable, usersTable } from '../../db/schema.js'
import { accessTokenOf, tokenRefused } from './bearer.js'
import { scopeClaims } from './issue-tokens.js'

export class OauthUserinfoController {

  // oidc core 5.3, behind authenticateAccessToken → oauthUserinfoPerClientIp (routes.ts), so the token is one ckauth signed
  // for this api and still in date. what's left is rule 19: does the grant behind it still stand? one query, so every
  // condition is checked against the same moment:
  // - the app is still active (disabling an app stops its tokens at once)
  // - the sub is this app's sector's id for a person, and that person is still verified (rule 21)
  // - the person's consent to this app is the one the token came from (its grant id) and still covers its scopes: one
  //   withdrawn and given again is a new grant, so a token from before the withdrawal stays dead. compared by identity,
  //   not by time, so it doesn't depend on the api's and the database's clocks agreeing
  // - the app is still allowed those scopes (an admin narrowing an app takes effect at once)
  // any miss is the same invalid_token as a bad signature: the app learns only that it must sign the person in again
  public async handleUserinfo(req: Request, res: Response) {
    const token = accessTokenOf(res)
    const [person] = await db.select({firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email})
      .from(oauthClientsTable)
      .innerJoin(oauthSubjectsTable, and(eq(oauthSubjectsTable.sector, oauthClientsTable.sector), eq(oauthSubjectsTable.subject, token.subject)))
      .innerJoin(usersTable, and(eq(usersTable.id, oauthSubjectsTable.userId), eq(usersTable.emailVerified, true)))
      .innerJoin(oauthConsentsTable, and(
        eq(oauthConsentsTable.userId, usersTable.id),
        eq(oauthConsentsTable.clientId, oauthClientsTable.id),
        eq(oauthConsentsTable.grantId, token.grantId),
        arrayContains(oauthConsentsTable.scopes, token.scopes),
      ))
      .where(and(eq(oauthClientsTable.id, token.clientId), eq(oauthClientsTable.status, 'active'), arrayContains(oauthClientsTable.allowedScopes, token.scopes)))
      .limit(1)
    if(!person) {
      throw tokenRefused()
    }

    // oidc core 5.3.2: sub always, the same pairwise id the id token carried, then only what the scopes cover (rule 20).
    // the profile is read now, not copied into the token, so a changed name or email shows at once
    res.set('Cache-Control', 'no-store')
    res.set('Pragma', 'no-cache')
    return res.status(200).json({sub: token.subject, ...scopeClaims(token.scopes, person)})
  }
}
