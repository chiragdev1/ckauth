import type {Request, Response} from 'express'
// native bcrypt hashes on libuv's thread pool, so password checks don't block other requests
import bcrypt from 'bcrypt'
import crypto from 'crypto'

import { changeEmailPayloadModel, changePasswordPayloadModel, clientIdParamsModel, confirmEmailChangePayloadModel, deleteAccountPayloadModel, forgotPasswordPayloadModel, resendVerificationPayloadModel, resetPasswordPayloadModel, signinPayloadModel, signupPayloadModel, sessionIdParamsModel, updateProfilePayloadModel, verifyEmailPayloadModel } from './models.js';
import { db } from '../../db/index.js';
import { oauthClientsTable, oauthConsentsTable, sessionsTable, usersTable } from '../../db/schema.js';
import { and, asc, desc, eq, gt, isNotNull, isNull, lt, ne, or } from 'drizzle-orm';
import { generateAccessToken, generateRefreshToken, getTokenExpiry, verifyRefreshToken } from './utils/jwt-token.js';
import { clearSessionCookies, describeClient, endBrowserSession, endReusedSession, type Executor, sessionOfCookie, setSessionCookies, startSession } from './utils/sessions.js';
import { createTempToken, hashToken } from './utils/tokens.js';
import { safeUserColumns } from './utils/user-columns.js';
import { ApiError } from '../../utils/api-error.js';
import { ApiResponse } from '../../utils/api-response.js';
import { parseOrThrow } from '../../utils/validate.js';
import { auditActions, getFrontendUrl, PASSWORD_HASH_ROUNDS, userRolesEnum } from './utils/constants.js';
import { recordEvent } from './utils/audit.js';
import { checkCode, PasswordReplaced, withFactor } from './utils/second-factor.js';
import { isMarkOf, readBrowserCookie, rememberBrowser } from './utils/known-browser.js';
import { placeOfApp } from '../oauth/app-addresses.js';
import { disconnectApp, revokeAllApps } from '../oauth/revoke.js';
import { isOidcEnabled } from '../oidc/enabled.js';
import { sendAccountDeletedMail, sendAccountExistsMail, sendConfirmEmailChangeMail, sendEmailChangedMail, sendPasswordChangedMail, sendEmailChangeRequestedMail, sendEmailTakenMail, sendNewSignInMail, sendEmailVerificationMail, sendResetPasswordMail, sendSessionReuseMail, sendWelcomeMail } from '../../utils/mail.js';
import { deleteImage, uploadImage } from '../../utils/imagekit.js';
import { describeDevice } from '../../utils/device.js';
import { inBackground } from '../../utils/background.js';

// hash of a random value nobody knows, made once at startup; compared against when an email has no account
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), PASSWORD_HASH_ROUNDS)

// how long a verification link works; the same for sign-up, sign-in and resend
const VERIFICATION_LINK_MS = 15 * 60 * 1000

const RESET_LINK_MS = 15 * 60 * 1000

// at most one "someone tried to sign up with your email" mail per this long, so the inbox can't be flooded
const ACCOUNT_EXISTS_MAIL_COOLDOWN_MS = 15 * 60 * 1000

// longer than the 15-minute links: the new inbox may be one the person checks less often
const EMAIL_CHANGE_LINK_MS = 60 * 60 * 1000

// how long after a verification mail before resend sends another; the frontend counts down the same 60 seconds
const RESEND_COOLDOWN_MS = 60 * 1000

function verificationUrl(token: string) {
  return `${getFrontendUrl()}/verify-email?token=${token}`
}

// the password was reset or changed, or the account deleted, while the typed one was being checked: each of those has
// already ended this session
function sessionEndedIfReplaced(error: unknown): never {
  if(error instanceof PasswordReplaced) {
    throw ApiError.unauthorized('Session has ended')
  }
  throw error
}

// ends the session a replaced refresh token belongs to, if it is one (sessions.ts), and records it in the same transaction
async function endIfReused(tx: Executor, req: Request, refreshToken: string) {
  const ended = await endReusedSession(tx, refreshToken)
  if(!ended) {
    return null
  }
  // the same browser at the same address is most likely a renewal whose answer never arrived, not someone else
  const client = describeClient(req)
  const sameBrowser = client.userAgent === ended.userAgent && client.ipAddress !== null && client.ipAddress === ended.ipAddress
  await recordEvent(tx, req, {action: auditActions.SESSION_REUSE_DETECTED, actorId: null, targetId: ended.userId, details: {sameBrowser}})
  const [owner] = await tx.select({email: usersTable.email, firstName: usersTable.firstName}).from(usersTable).where(eq(usersTable.id, ended.userId))
  return {...ended, ...owner!, sameBrowser}
}

// after the commit. nothing is sent for the same browser; the session ended and the event is recorded either way
function tellOfReuse(req: Request, reuse: Awaited<ReturnType<typeof endIfReused>>) {
  if(!reuse || reuse.sameBrowser) {
    return
  }
  sendSessionReuseMail(reuse.email, reuse.firstName, describeDevice(reuse.userAgent), reuse.ipAddress, `${getFrontendUrl()}/forgot-password`).catch((error) => {
    req.log.error({err: error, mail: 'session-reuse', userId: reuse.userId}, 'mail failed')
  })
}

// the session this browser already had makes way for the one being started, instead of staying in the device list. its
// cookie may hold a token renewed a moment ago, or one replaced long ago, which counts as reuse like anywhere else
async function replaceBrowserSession(tx: Executor, req: Request) {
  const previous: unknown = req.cookies?.refresh_token
  if(typeof previous !== 'string' || previous === '') {
    return null
  }
  const reuse = await endIfReused(tx, req, previous)
  await tx.delete(sessionsTable).where(sessionOfCookie(previous))
  return reuse
}

type ProfileChanges = {firstName?: string, lastName?: string | null, age?: number | null}

// what a profile_updated event keeps in details: the fields whose stored value really changed, by name, never the value.
// admins read it and it's kept for a year (the privacy policy promises "which fields, not what you typed"); a name change
// is a common sign of a takeover, so which field it was is worth keeping, the age itself isn't.
// undefined when nothing changed (the same name saved again), so a no-op save records nothing
function profileChangeDetails(changes: ProfileChanges, before: Required<ProfileChanges>): Record<string, boolean> | undefined {
  const details: Record<string, boolean> = {}
  for(const field of ['firstName', 'lastName', 'age'] as const) {
    if(changes[field] !== undefined && changes[field] !== before[field]) details[field] = true
  }
  return Object.keys(details).length ? details : undefined
}

export class AuthController {

  public async handleSignup(req: Request, res: Response) {
    const {firstName, lastName, age, email, password, ref} = await parseOrThrow(signupPayloadModel, req.body)

    // same response whether or not the email is already registered, so this endpoint can't be used to check which emails have accounts;
    // the difference is only explained in the mail, which only the owner of the email can read
    const genericMessage = 'Check your email to finish creating your account'

    // hash the password before checking the email, so both cases take about the same time
    const hash = await bcrypt.hash(password, PASSWORD_HASH_ROUNDS)

    const {token: emailVerificationToken, hashedToken: hashedEmailVerificationToken} = createTempToken()
    const emailVerificationTokenExpiry = new Date(Date.now() + VERIFICATION_LINK_MS)
    const link = verificationUrl(emailVerificationToken)

    // save the fields to the user; the unique email constraint decides if the account is new, so two signups at once can't both create it
    const [result] = await db.insert(usersTable).values({
      firstName,
      lastName,
      age,
      email,
      password: hash,
      emailVerificationToken: hashedEmailVerificationToken,
      emailVerificationTokenExpiry,
      // only on the insert: a repeat sign-up keeps the source of the first, which is the visit that won the person over
      signupSource: ref ?? null
    })
    .onConflictDoNothing({ target: usersTable.email })
    .returning({ id: usersTable.id })

    // new account: send the verification mail; the user can get a new one by signing up or signing in again if this fails
    if(result) {
      sendEmailVerificationMail(email, link).catch((error) => {
        req.log.error({err: error, mail: 'verification', userId: result.id}, 'mail failed')
      })
      return ApiResponse.created(res, genericMessage)
    }

    // no row returned means the email is already registered
    const now = new Date()

    // not verified yet: whoever controls the inbox hasn't claimed it, so the latest signup replaces the details and gets a new link.
    // only once the last link has expired, so a signup can't swap the password under a link that is still in the owner's inbox.
    // an unverified account never has a session (sign-in refuses it), so there is nobody to sign out
    const [unverifiedUser] = await db.update(usersTable).set({
      firstName,
      lastName: lastName ?? null,
      age: age ?? null,
      password: hash,
      emailVerificationToken: hashedEmailVerificationToken,
      emailVerificationTokenExpiry,
    })
    .where(and(
      eq(usersTable.email, email),
      eq(usersTable.emailVerified, false),
      or(isNull(usersTable.emailVerificationTokenExpiry), lt(usersTable.emailVerificationTokenExpiry, now))
    ))
    .returning({id: usersTable.id})

    if(unverifiedUser) {
      sendEmailVerificationMail(email, link).catch((error) => {
        req.log.error({err: error, mail: 'verification', userId: unverifiedUser.id}, 'mail failed')
      })
      return ApiResponse.created(res, genericMessage)
    }

    // verified: tell the owner someone tried to sign up with their email, at most once per cooldown.
    // the check and the update are one query, so parallel signups can't both send the mail
    const accountExistsMailCooldown = new Date(now.getTime() - ACCOUNT_EXISTS_MAIL_COOLDOWN_MS)

    const [verifiedUser] = await db.update(usersTable).set({accountExistsMailSentAt: now})
    .where(and(
      eq(usersTable.email, email),
      eq(usersTable.emailVerified, true),
      or(isNull(usersTable.accountExistsMailSentAt), lt(usersTable.accountExistsMailSentAt, accountExistsMailCooldown))
    ))
    .returning({id: usersTable.id, firstName: usersTable.firstName})

    if(verifiedUser) {
      sendAccountExistsMail(email, verifiedUser.firstName, `${getFrontendUrl()}/sign-in`, `${getFrontendUrl()}/forgot-password`).catch((error) => {
        req.log.error({err: error, mail: 'account-exists', userId: verifiedUser.id}, 'mail failed')
      })
    }

    // any other case (unverified with a link still valid, or a mail sent recently) sends nothing, but the response is the same
    return ApiResponse.created(res, genericMessage)
  }

  public async handleSignin(req: Request, res: Response) {
    const {email, password, code} = await parseOrThrow(signinPayloadModel, req.body)

    const [userInDb] = await db.select().from(usersTable).where(eq(usersTable.email, email))

    // still run a bcrypt compare when there is no account, otherwise the faster response would reveal that the email isn't registered
    if(!userInDb || !userInDb.password) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH)
      throw ApiError.unauthorized('Invalid email or password')
    }
    // the hash compared with, which every write below that needs the right password matches on
    const comparedHash = userInDb.password

    const isPasswordValid = await bcrypt.compare(password, comparedHash)

    // only for a real account: an unknown email has nobody to show it to, and storing it would keep a guessed address.
    // not waited for, so a wrong password takes as long for an account as for an address without one
    const refusePassword = () => {
      inBackground(req.log, {task: 'sign_in_failed event', userId: userInDb.id}, () => recordEvent(db, req, {action: auditActions.SIGN_IN_FAILED, targetId: userInDb.id}))
      return ApiError.unauthorized('Invalid email or password')
    }
    if(!isPasswordValid) {
      throw refusePassword()
    }

    // no session until the email is verified, so nobody can get into an account before the inbox owner has claimed it
    if(!userInDb.emailVerified) {
      const {token: emailVerificationToken, hashedToken: hashedEmailVerificationToken} = createTempToken()
      const emailVerificationTokenExpiry = new Date(Date.now() + VERIFICATION_LINK_MS)

      // send a new link only if the last one has expired, so signing in repeatedly doesn't send a new mail every time;
      // the check and the update are one query, so parallel sign ins can't both send it
      const [linkRenewed] = await db.update(usersTable).set({emailVerificationToken: hashedEmailVerificationToken, emailVerificationTokenExpiry})
      .where(and(
        eq(usersTable.id, userInDb.id),
        // a reset in the meantime changed the password and verified the account, which then needs no link
        eq(usersTable.password, comparedHash),
        eq(usersTable.emailVerified, false),
        or(isNull(usersTable.emailVerificationTokenExpiry), lt(usersTable.emailVerificationTokenExpiry, new Date()))
      ))
      .returning({id: usersTable.id})

      // a mail failure shouldn't change the response
      if(linkRenewed) {
        sendEmailVerificationMail(userInDb.email, verificationUrl(emailVerificationToken)).catch((error) => {
          req.log.error({err: error, mail: 'verification', userId: userInDb.id}, 'mail failed')
        })
      }

      throw ApiError.forbidden('Please verify your email before signing in, check your inbox for the verification link')
    }

    // an admin's second factor. only once the password is known to be right, since its answers reveal that there is one
    const checkedCode = await checkCode(req, res, userInDb, code, 'sign_in')

    // a browser with no live session on this account is worth telling the owner about; signing in again on the same laptop isn't
    const client = describeClient(req)
    const [knownBrowser] = await db.select({id: sessionsTable.id}).from(sessionsTable)
      .where(and(
        eq(sessionsTable.userId, userInDb.id),
        client.userAgent ? eq(sessionsTable.userAgent, client.userAgent) : isNull(sessionsTable.userAgent),
        gt(sessionsTable.expiresAt, new Date()),
      ))
      .limit(1)

    // a new session for this device; sessions on other devices carry on. a browser that already holds a session (signing
    // in again for an app's prompt=login, or switching account) has it replaced, not kept beside the new one: only after
    // the password was right, so a wrong one leaves the old session as it was
    let signedIn
    try {
      signedIn = await withFactor(checkedCode, {id: userInDb.id, password: comparedHash}, async (tx, mfaVerifiedAt) => {
        const reuse = await replaceBrowserSession(tx, req)
        const tokens = await startSession(tx, userInDb.id, req, mfaVerifiedAt)
        await recordEvent(tx, req, {action: auditActions.SIGN_IN, actorId: userInDb.id, targetId: userInDb.id, details: {newDevice: !knownBrowser}})
        return {tokens, reuse}
      })
    } catch(error) {
      if(!(error instanceof PasswordReplaced)) {
        throw error
      }
      // the password changed while it was being checked, so the one typed is wrong, and counts towards the limits as one
      res.locals.passwordAccepted = false
      throw refusePassword()
    }
    setSessionCookies(res, signedIn.tokens)
    rememberBrowser(res, userInDb.email, comparedHash)
    tellOfReuse(req, signedIn.reuse)

    if(!knownBrowser) {
      sendNewSignInMail(userInDb.email, userInDb.firstName, describeDevice(client.userAgent), client.ipAddress, `${getFrontendUrl()}/dashboard#devices`, `${getFrontendUrl()}/forgot-password`).catch((error) => {
        req.log.error({err: error, mail: 'new-sign-in', userId: userInDb.id}, 'mail failed')
      })
    }

    return ApiResponse.ok(res, 'User signed in successfully', {id: userInDb.id})
  }

  public async handleVerifyEmail(req: Request, res: Response) {
    // the token from the url, the password from the body

    const {token, password} = await parseOrThrow(verifyEmailPayloadModel, {token: req.params.token, ...req.body})
    const hashedToken = hashToken(token)

    const [userInDb] = await db.select().from(usersTable).where(eq(usersTable.emailVerificationToken, hashedToken))

    const isTokenValid = userInDb && userInDb.emailVerificationTokenExpiry && userInDb.emailVerificationTokenExpiry > new Date()

    if(!userInDb || !isTokenValid) {
      throw ApiError.notFound('Invalid or expired email token')
    }

    // the link only proves the inbox; the password proves this is the same person who signed up,
    // so someone who signed up with another person's email can't get the account verified with their own password
    const isPasswordValid = userInDb.password ? await bcrypt.compare(password, userInDb.password) : false

    if(!isPasswordValid) {
      // cancel the link, so the inbox owner can sign up again straight away and replace the details instead of waiting for it to expire
      await db.update(usersTable).set({emailVerificationToken: null, emailVerificationTokenExpiry: null}).where(and(eq(usersTable.id, userInDb.id), eq(usersTable.emailVerificationToken, hashedToken)))
      throw ApiError.unauthorized('Incorrect password, this verification link has been cancelled. Sign up again or sign in to get a new link')
    }

    // the link and the password together prove both inbox and account, the same proof sign-in asks for, so verifying also starts a session.
    // mark the email verified and remove the token; matching on the token means a signup that replaced the details in the meantime
    // (and so the password just checked) makes this update do nothing. one transaction, so a verified account always has its session
    const verified = await db.transaction(async (tx) => {
      const [updateRes] = await tx
        .update(usersTable)
        .set({emailVerified: true, emailVerificationToken: null, emailVerificationTokenExpiry: null})
        .where(and(eq(usersTable.id, userInDb.id), eq(usersTable.emailVerificationToken, hashedToken)))
        .returning({id: usersTable.id})

      // no row returned means the token was used or replaced since it was read
      if(!updateRes) {
        throw ApiError.notFound('Invalid or expired email token')
      }

      await recordEvent(tx, req, {action: auditActions.EMAIL_VERIFIED, actorId: updateRes.id, targetId: updateRes.id})
      const reuse = await replaceBrowserSession(tx, req)
      // no code was asked for, so no mark. an account can't have a second factor yet: manage-users wants a verified email first
      return {id: updateRes.id, reuse, tokens: await startSession(tx, updateRes.id, req, null)}
    })

    // cookies only once the transaction committed, so a lost race never hands out a session
    setSessionCookies(res, verified.tokens)
    // the hash compared above: a sign-up that replaced it would have replaced the token too
    rememberBrowser(res, userInDb.email, userInDb.password!)
    tellOfReuse(req, verified.reuse)

    // send welcome mail now that signup is complete; a mail failure shouldn't fail verification
    sendWelcomeMail(userInDb.email, userInDb.firstName).catch((error) => {
      req.log.error({err: error, mail: 'welcome', userId: userInDb.id}, 'mail failed')
    })

    return ApiResponse.ok(res, 'Email verified successfully', {id: verified.id})
  }

  public async handleLogout(req: Request, res: Response) {
    // no auth middleware here, so logout still works after the access token has expired
    await endBrowserSession(req, res)

    return ApiResponse.ok(res, 'User logged out successfully')
  }

  public async handleMe(req: Request, res: Response) {
    // authenticateToken already read the safe fields from the database
    return ApiResponse.ok(res, 'User details fetched successfully', req.user)
  }

  public async handleListSessions(req: Request, res: Response) {
    const userId = (req.user as any)?.id

    // the hash and sudo time stay on the server; the rest is what the device list needs
    const sessions = await db.select({
      id: sessionsTable.id,
      userAgent: sessionsTable.userAgent,
      ipAddress: sessionsTable.ipAddress,
      createdAt: sessionsTable.createdAt,
      lastUsedAt: sessionsTable.lastUsedAt,
      expiresAt: sessionsTable.expiresAt,
    }).from(sessionsTable)
      .where(and(eq(sessionsTable.userId, userId), gt(sessionsTable.expiresAt, new Date())))
      .orderBy(desc(sessionsTable.lastUsedAt))

    return ApiResponse.ok(res, 'Sessions fetched successfully', sessions.map(session => ({...session, current: session.id === req.sessionId})))
  }

  public async handleRevokeSession(req: Request, res: Response) {
    const {id} = await parseOrThrow(sessionIdParamsModel, req.params)
    const userId = (req.user as any)?.id

    // matching on the user too means nobody can end someone else's session, and a guessed id answers like a missing one
    const revoked = await db.transaction(async (tx) => {
      const [deleted] = await tx.delete(sessionsTable).where(and(eq(sessionsTable.id, id), eq(sessionsTable.userId, userId))).returning({id: sessionsTable.id})
      // signing devices out is what someone does when they think their account was taken, so it belongs in the log
      if(deleted) {
        await recordEvent(tx, req, {action: auditActions.SESSIONS_REVOKED, actorId: userId, targetId: userId, details: {count: 1, current: deleted.id === req.sessionId}})
      }
      return deleted
    })

    if(!revoked) {
      throw ApiError.notFound('Session not found')
    }

    // ending this device's own session is a sign out, so its cookies go too
    if(revoked.id === req.sessionId) {
      clearSessionCookies(res)
    }

    return ApiResponse.ok(res, 'Session ended successfully', {id: revoked.id})
  }

  public async handleRevokeOtherSessions(req: Request, res: Response) {
    const userId = (req.user as any)?.id

    const revoked = await db.transaction(async (tx) => {
      const deleted = await tx.delete(sessionsTable).where(and(eq(sessionsTable.userId, userId), ne(sessionsTable.id, req.sessionId!))).returning({id: sessionsTable.id})
      // nothing signed out, nothing changed: an empty click doesn't fill the log
      if(deleted.length > 0) {
        await recordEvent(tx, req, {action: auditActions.SESSIONS_REVOKED, actorId: userId, targetId: userId, details: {count: deleted.length, current: false}})
      }
      return deleted
    })

    return ApiResponse.ok(res, 'Other sessions ended successfully', {count: revoked.length})
  }

  // the apps this person allowed through sign in with ckauth (docs/specs/05). theirs alone: admins have no way to see
  // someone else's (docs/OIDC.md, rule 30). always mounted, unlike /oauth/*: if the feature is ever switched off, permissions
  // already given can still be seen and withdrawn. available tells the dashboard whether to show an empty list at all
  public async handleListApps(req: Request, res: Response) {
    const userId = (req.user as any)?.id

    const apps = await db.select({
      clientId: oauthClientsTable.id,
      name: oauthClientsTable.name,
      redirectUris: oauthClientsTable.redirectUris,
      status: oauthClientsTable.status,
      scopes: oauthConsentsTable.scopes,
      allowedAt: oauthConsentsTable.createdAt,
      changedAt: oauthConsentsTable.updatedAt,
    }).from(oauthConsentsTable)
      .innerJoin(oauthClientsTable, eq(oauthClientsTable.id, oauthConsentsTable.clientId))
      .where(eq(oauthConsentsTable.userId, userId))
      .orderBy(desc(oauthConsentsTable.createdAt), asc(oauthClientsTable.id))

    return ApiResponse.ok(res, 'Connected apps fetched successfully', {
      available: isOidcEnabled(),
      // where the app is, not its sector: a local or mobile app's is made up (docs/specs/04, A8, A11)
      apps: apps.map(({redirectUris, ...app}) => ({...app, ...placeOfApp(redirectUris)})),
    })
  }

  public async handleDisconnectApp(req: Request, res: Response) {
    const {clientId} = await parseOrThrow(clientIdParamsModel, req.params)

    await db.transaction((tx) => disconnectApp(tx, req, (req.user as any)?.id, clientId))

    // the same answer when there was nothing to remove: what the person wanted is true, a second click isn't an error, and
    // a guessed id doesn't reveal which apps exist
    return ApiResponse.ok(res, 'App disconnected successfully', {clientId})
  }

  public async handleRefresh(req: Request, res: Response) {
    const refreshToken = req.cookies?.refresh_token

    if(!refreshToken) {
      // the code tells a client "never signed in" apart from "signed in, but the session ended", without parsing the message
      throw new ApiError(401, "Refresh token not provided", 'NO_SESSION')
    }

    const {userId, sid} = this.readRefreshToken(refreshToken, res)

    const hashedRefreshToken = hashToken(refreshToken)

    // the session and its user in one read
    const [found] = await db.select({session: sessionsTable, emailVerified: usersTable.emailVerified, email: usersTable.email, password: usersTable.password})
      .from(sessionsTable)
      .innerJoin(usersTable, eq(usersTable.id, sessionsTable.userId))
      .where(eq(sessionsTable.refreshTokenHash, hashedRefreshToken))

    // the token's user must also be the session's, so a valid token can't be paired with another user's session row
    if(!found || found.session.userId !== userId || found.session.expiresAt < new Date()) {
      throw await this.refreshRefusal(req, res, refreshToken, userId, sid)
    }

    // sessions from before sign in required a verified email can't be renewed
    if(!found.emailVerified) {
      throw ApiError.forbidden("Please verify your email before signing in")
    }

    // rotate: the old refresh token stops working the moment this one is issued
    const newRefreshToken = generateRefreshToken({userId, sid: found.session.id})
    const newAccessToken = generateAccessToken({userId, sid: found.session.id})

    // matching on the old hash means two refreshes racing with the same token can't both win
    const [result] = await db.update(sessionsTable).set({
      refreshTokenHash: hashToken(newRefreshToken),
      previousRefreshTokenHash: hashedRefreshToken,
      expiresAt: getTokenExpiry(newRefreshToken),
      lastUsedAt: new Date(),
      ...describeClient(req),
    })
    .where(and(eq(sessionsTable.id, found.session.id), eq(sessionsTable.refreshTokenHash, hashedRefreshToken)))
    .returning({id: sessionsTable.id})

    if(!result) {
      throw await this.refreshRefusal(req, res, refreshToken, userId, sid)
    }

    setSessionCookies(res, {accessToken: newAccessToken, refreshToken: newRefreshToken})
    // for someone signed in since before this cookie existed, or whose email or password has changed since it was set
    const cookie = readBrowserCookie(req, found.email)
    // a session only ever starts for an account that has a password
    if(!cookie || !isMarkOf(cookie.passwordMark, found.password!)) {
      rememberBrowser(res, found.email, found.password!)
    }

    return ApiResponse.ok(res, 'Refresh token validated successfully', {id: userId})
  }

  // a token that can't be read will never work again, so its cookies go
  private readRefreshToken(refreshToken: string, res: Response) {
    try {
      return verifyRefreshToken(refreshToken)
    } catch (error) {
      if(error instanceof ApiError) {
        clearSessionCookies(res)
      }
      throw error
    }
  }

  // two tabs waking up together send the same token, and only one can win. the other must not be told the session ended:
  // it lives, and the winner's cookies are on their way to this browser. a token replaced longer ago than that is reuse,
  // which ends the session (sessions.ts). a session that is gone takes its dead cookies with it here, so the page never
  // has to call logout, which could end a session another tab just started
  private async refreshRefusal(req: Request, res: Response, refreshToken: string, userId: string, sid: unknown) {
    const reuse = await db.transaction((tx) => endIfReused(tx, req, refreshToken))
    if(reuse) {
      tellOfReuse(req, reuse)
    } else if(typeof sid === 'string') {
      const [live] = await db.select({id: sessionsTable.id}).from(sessionsTable)
        .where(and(eq(sessionsTable.id, sid), eq(sessionsTable.userId, userId), gt(sessionsTable.expiresAt, new Date())))
      if(live) {
        return new ApiError(401, 'This session was just renewed, please try again', 'SESSION_RENEWED')
      }
    }
    clearSessionCookies(res)
    return ApiError.unauthorized('Invalid or expired refresh token')
  }

  public async handleForgotPassword(req: Request, res: Response) {
    const {email} = await parseOrThrow(forgotPasswordPayloadModel, req.body)

    // the same response whether or not the user exists, so this endpoint can't be used to check which emails are
    // registered, and sent before the database is asked, so it takes the same time too
    ApiResponse.ok(res, 'If an account with this email exists, a reset password email has been sent')

    inBackground(req.log, {task: 'forgot-password'}, async () => {
      const {token, hashedToken} = createTempToken()

      // one statement, and the mail goes to the address it returns: the account's address at the moment the link is saved
      const [user] = await db.update(usersTable).set({resetPasswordToken: hashedToken, resetPasswordTokenExpiry: new Date(Date.now() + RESET_LINK_MS)})
        .where(eq(usersTable.email, email))
        .returning({id: usersTable.id, email: usersTable.email, firstName: usersTable.firstName})

      if(user) {
        await sendResetPasswordMail(user.email, user.firstName, `${getFrontendUrl()}/reset-password?token=${token}`).catch((error) => {
          req.log.error({err: error, mail: 'reset-password', userId: user.id}, 'mail failed')
        })
      }
    })
  }

  public async handleResetPassword(req: Request, res: Response) {
    // the token from the url, the new password from the body
    const {token: resetPasswordToken, newPassword} = await parseOrThrow(resetPasswordPayloadModel, {token: req.params.token, ...req.body})

    const hashedToken = hashToken(resetPasswordToken)

    const [userInDb] = await db.select().from(usersTable).where(eq(usersTable.resetPasswordToken, hashedToken))

    const isTokenValid = userInDb && userInDb.resetPasswordTokenExpiry && userInDb.resetPasswordTokenExpiry > new Date()

    if(!userInDb || !isTokenValid) {
      throw ApiError.notFound('Invalid or expired reset password token')
    }

    const hashedNewPassword = await bcrypt.hash(newPassword, PASSWORD_HASH_ROUNDS)

    // if valid, update the password, remove the reset token fields, and end every session, so every device is signed out,
    // and every app's access (docs/OIDC.md, rule 18). a change of email still waiting is cancelled too: after a new
    // password nothing asked for earlier stays pending.
    // the link was opened from the inbox, which proves the email just as verification does, so it also verifies the account:
    // that is how an invited user (no password yet, see admin invites) finishes setting up. any pending verification link is
    // cancelled with it, and admin sudo mode ends with the sessions it was stored on. matching on the token means two uses of
    // the same link can't both succeed
    const result = await db.transaction(async (tx) => {
      const [updated] = await tx.update(usersTable).set({
        password: hashedNewPassword,
        resetPasswordToken: null,
        resetPasswordTokenExpiry: null,
        emailVerified: true,
        emailVerificationToken: null,
        emailVerificationTokenExpiry: null,
        pendingEmail: null,
        emailChangeToken: null,
        emailChangeTokenExpiry: null,
      }).where(and(eq(usersTable.id, userInDb.id), eq(usersTable.resetPasswordToken, hashedToken))).returning({id: usersTable.id, email: usersTable.email})

      if(updated) {
        // sessions before apps: the order matters (see revokeAllApps)
        await tx.delete(sessionsTable).where(eq(sessionsTable.userId, updated.id))
        const appsDisconnected = await revokeAllApps(tx, req, updated.id, 'password_reset')
        // an invited user setting their first password shows up here too, as firstPassword
        await recordEvent(tx, req, {action: auditActions.PASSWORD_RESET, actorId: updated.id, targetId: updated.id, details: {firstPassword: !userInDb.password}})
        return {id: updated.id, email: updated.email, appsDisconnected}
      }
      return undefined
    })

    // no row means the link was used in the meantime
    if(!result) {
      throw ApiError.notFound('Invalid or expired reset password token')
    }

    // an invited user choosing their first password isn't a change to tell them about
    if(userInDb.password) {
      sendPasswordChangedMail(userInDb.email, userInDb.firstName, 'reset', `${getFrontendUrl()}/forgot-password`, result.appsDisconnected).catch((error) => {
        req.log.error({err: error, mail: 'password-changed', userId: userInDb.id}, 'mail failed')
      })
    }

    // the link proved the inbox, so this browser is one the owner's sign-in shouldn't be held back in
    rememberBrowser(res, result.email, hashedNewPassword)

    return ApiResponse.ok(res, 'Password reset successfully', {id: result.id, appsDisconnected: result.appsDisconnected})
  }

  public async handleChangePassword(req: Request, res: Response) {
    const userId = (req.user as any)?.id

    const {currentPassword, newPassword, code} = await parseOrThrow(changePasswordPayloadModel, req.body)

    const [userInDb] = await db.select().from(usersTable).where(eq(usersTable.id, userId))

    if(!userInDb || !userInDb.password) {
      throw ApiError.unauthorized('User not found')
    }

    const comparedHash = userInDb.password
    const isPasswordValid = await bcrypt.compare(currentPassword, comparedHash)

    if(!isPasswordValid) {
      throw ApiError.badRequest('Current password is incorrect')
    }

    // hashed before the code is checked: a failure here, after it, would cost a try
    const hashedNewPassword = await bcrypt.hash(newPassword, PASSWORD_HASH_ROUNDS)

    // an admin's second factor, only once the password is known to be right, as at sign-in
    const checkedCode = await checkCode(req, res, userInDb, code, 'password_change')

    // end every session, then start a fresh one here, so other devices are signed out while this one stays signed in.
    // every app the person allowed is cut off too, and asks again (docs/OIDC.md, rule 18). a change of email or a reset
    // link still waiting is cancelled: after a new password nothing asked for earlier stays pending.
    // a fresh session also ends sudo mode, since the password it confirmed has changed. it is marked with the code just typed,
    // or not at all for an account without a second factor
    const result = await withFactor(checkedCode, {id: userInDb.id, password: comparedHash, lock: 'no key update'}, async (tx, mfaVerifiedAt) => {
      const [updated] = await tx.update(usersTable).set({
        password: hashedNewPassword,
        pendingEmail: null,
        emailChangeToken: null,
        emailChangeTokenExpiry: null,
        resetPasswordToken: null,
        resetPasswordTokenExpiry: null,
      }).where(eq(usersTable.id, userInDb.id)).returning({id: usersTable.id, email: usersTable.email})

      if(!updated) {
        throw ApiError.internal('Could not change password in db')
      }

      // sessions before apps: the order matters (see revokeAllApps)
      await tx.delete(sessionsTable).where(eq(sessionsTable.userId, updated.id))
      const appsDisconnected = await revokeAllApps(tx, req, updated.id, 'password_changed')
      await recordEvent(tx, req, {action: auditActions.PASSWORD_CHANGED, actorId: updated.id, targetId: updated.id})
      return {id: updated.id, email: updated.email, appsDisconnected, tokens: await startSession(tx, updated.id, req, mfaVerifiedAt)}
    }).catch(sessionEndedIfReplaced)

    setSessionCookies(res, result.tokens)
    // its cookie was made with the old password, and this browser has just set the new one
    rememberBrowser(res, result.email, hashedNewPassword)

    // after the commit, never inside it: a mail is a network call, and a failed one must not undo the change
    // to the address the account has now: a change of email may have been confirmed since it was read
    sendPasswordChangedMail(result.email, userInDb.firstName, 'changed', `${getFrontendUrl()}/forgot-password`, result.appsDisconnected).catch((error) => {
      req.log.error({err: error, mail: 'password-changed', userId: userInDb.id}, 'mail failed')
    })

    return ApiResponse.ok(res, 'Password changed successfully', {id: result.id, appsDisconnected: result.appsDisconnected})
  }

  public async handleUploadAvatar(req: Request, res: Response) {
    const userId = (req.user as any)?.id

    // the file is already parsed and its type checked by the uploadAvatar middleware
    const file = req.file
    const extension: string | undefined = res.locals.imageExtension

    if(!file || !extension) {
      throw ApiError.badRequest('Avatar file is required')
    }

    // upload to ImageKit first; the old avatar stays in place until the db points at the new one
    // the file name is random so the public url doesn't expose the user's id; the tag still links the file to its user in the ImageKit dashboard
    const uploadedAvatar = await uploadImage(file.buffer, `${crypto.randomUUID()}.${extension}`, file.mimetype, '/avatars', [`user:${userId}`])

    // lock the row so two uploads at the same time can't both read the same old avatar and leave one file orphaned
    let previousAvatarFileId: string | null
    try {
      previousAvatarFileId = await db.transaction(async (tx) => {
        const [userInDb] = await tx.select({avatarFileId: usersTable.avatarFileId}).from(usersTable).where(eq(usersTable.id, userId)).for('update')

        if(!userInDb) {
          throw ApiError.unauthorized('User not found')
        }

        await tx.update(usersTable).set({avatarUrl: uploadedAvatar.url, avatarFileId: uploadedAvatar.fileId}).where(eq(usersTable.id, userId))
        // if this insert fails, the catch below removes the uploaded file like any other failed save
        await recordEvent(tx, req, {action: auditActions.AVATAR_CHANGED, actorId: userId, targetId: userId, details: {removed: false}})

        return userInDb.avatarFileId
      })
    } catch (error) {
      // the db was not updated, so remove the file we just uploaded instead of leaving it unused in ImageKit
      deleteImage(uploadedAvatar.fileId).catch((deleteError) => {
        req.log.error({err: deleteError, fileId: uploadedAvatar.fileId}, 'unused avatar delete failed')
      })
      throw error
    }

    // the new avatar is saved, so a failure to delete the old one shouldn't fail the upload
    if(previousAvatarFileId) {
      deleteImage(previousAvatarFileId).catch((error) => {
        req.log.error({err: error, fileId: previousAvatarFileId}, 'old avatar delete failed')
      })
    }

    return ApiResponse.ok(res, 'Avatar uploaded successfully', {avatarUrl: uploadedAvatar.url})
  }

  public async handleDeleteAvatar(req: Request, res: Response) {
    const userId = (req.user as any)?.id

    // lock the row, like upload does, so a removal racing an upload can't leave a file nobody points at
    const previousAvatarFileId = await db.transaction(async (tx) => {
      const [userInDb] = await tx.select({avatarFileId: usersTable.avatarFileId, avatarUrl: usersTable.avatarUrl}).from(usersTable).where(eq(usersTable.id, userId)).for('update')

      if(!userInDb) {
        throw ApiError.unauthorized('User not found')
      }

      await tx.update(usersTable).set({avatarUrl: null, avatarFileId: null}).where(eq(usersTable.id, userId))
      // only when there was a photo to remove: a retry or a double click changes nothing, so it records nothing
      if(userInDb.avatarUrl) {
        await recordEvent(tx, req, {action: auditActions.AVATAR_CHANGED, actorId: userId, targetId: userId, details: {removed: true}})
      }

      return userInDb.avatarFileId
    })

    // the db no longer points at the file, so a failed delete leaves only an unused file, never a broken avatar
    if(previousAvatarFileId) {
      deleteImage(previousAvatarFileId).catch((error) => {
        req.log.error({err: error, fileId: previousAvatarFileId}, 'removed avatar delete failed')
      })
    }

    // removing an avatar that's already gone is still a success, so a double click or a retry isn't an error
    return ApiResponse.ok(res, 'Avatar removed successfully', {avatarUrl: null})
  }

  public async handleUpdateProfile(req: Request, res: Response) {
    const userId = (req.user as any)?.id

    // only the fields that were sent change; an empty last name means "remove it", like null
    const {firstName, lastName, age} = await parseOrThrow(updateProfilePayloadModel, req.body)
    const changes = {
      ...(firstName !== undefined && {firstName}),
      ...(lastName !== undefined && {lastName: lastName || null}),
      ...(age !== undefined && {age}),
    }

    const updatedUser = await db.transaction(async (tx) => {
      // locked, so two edits at once each compare against what the other saved
      const [before] = await tx.select({firstName: usersTable.firstName, lastName: usersTable.lastName, age: usersTable.age}).from(usersTable).where(eq(usersTable.id, userId)).for('update')
      if(!before) {
        return undefined
      }
      const [updated] = await tx.update(usersTable).set(changes).where(eq(usersTable.id, userId)).returning(safeUserColumns)
      const changed = profileChangeDetails(changes, before)
      if(updated && changed) {
        await recordEvent(tx, req, {action: auditActions.PROFILE_UPDATED, actorId: userId, targetId: userId, details: changed})
      }
      return updated
    })

    if(!updatedUser) {
      throw ApiError.internal('Could not update profile in db')
    }

    return ApiResponse.ok(res, 'Profile updated successfully', updatedUser)
  }

  public async handleDeleteAccount(req: Request, res: Response) {
    const userId = (req.user as any)?.id

    const {password} = await parseOrThrow(deleteAccountPayloadModel, req.body)

    const [userInDb] = await db.select().from(usersTable).where(eq(usersTable.id, userId))

    if(!userInDb || !userInDb.password) {
      throw ApiError.unauthorized('User not found')
    }

    // admins are only removed on the server (src/scripts/manage-users.ts), so a stolen admin session can't take the admin away
    if(userInDb.role === userRolesEnum.ADMIN) {
      throw ApiError.forbidden('Admin accounts can only be deleted on the server')
    }

    // 400, not 401: the session is fine, and a 401 would make the frontend try a refresh
    const comparedHash = userInDb.password
    const isPasswordValid = await bcrypt.compare(password, comparedHash)

    if(!isPasswordValid) {
      throw ApiError.badRequest('Password is incorrect')
    }

    // the role check is part of the delete, so a promotion between the read above and this write can't slip through.
    // deleting the row deletes every session with it, so every device is signed out at once
    // the email is kept on the event, since the account it belonged to is gone (see the privacy policy's retention)
    const deletedUser = await db.transaction(async (tx) => {
      const [deleted] = await tx.delete(usersTable)
        .where(and(eq(usersTable.id, userId), ne(usersTable.role, userRolesEnum.ADMIN), eq(usersTable.password, comparedHash)))
        .returning({id: usersTable.id, email: usersTable.email, firstName: usersTable.firstName, avatarFileId: usersTable.avatarFileId})
      if(deleted) {
        await recordEvent(tx, req, {action: auditActions.ACCOUNT_DELETED, actorId: deleted.id, targetId: deleted.id, details: {email: deleted.email}})
      }
      return deleted
    })

    if(!deletedUser) {
      // promoted, or the password changed (or the account deleted), since it was read: only the first is a matter of role
      const [current] = await db.select({role: usersTable.role}).from(usersTable).where(eq(usersTable.id, userId))
      if(current?.role === userRolesEnum.ADMIN) {
        throw ApiError.forbidden('Admin accounts can only be deleted on the server')
      }
      throw ApiError.unauthorized('Session has ended')
    }

    // the sessions went with the row (on delete cascade); the cookies go too
    clearSessionCookies(res)

    // the account is already gone, so a failure to remove the photo or send the mail shouldn't fail the request
    if(deletedUser.avatarFileId) {
      deleteImage(deletedUser.avatarFileId).catch((error) => {
        req.log.error({err: error, fileId: deletedUser.avatarFileId}, 'deleted account avatar delete failed')
      })
    }

    // authenticateToken only lets verified users through, so this address is known to be theirs
    sendAccountDeletedMail(deletedUser.email, deletedUser.firstName, `${getFrontendUrl()}/privacy`, 'user').catch((error) => {
      req.log.error({err: error, mail: 'account-deleted', userId: deletedUser.id}, 'mail failed')
    })

    return ApiResponse.ok(res, 'Account deleted successfully', {id: deletedUser.id})
  }

  public async handleChangeEmail(req: Request, res: Response) {
    const userId = (req.user as any)?.id

    const {newEmail, password, code} = await parseOrThrow(changeEmailPayloadModel, req.body)

    const [userInDb] = await db.select().from(usersTable).where(eq(usersTable.id, userId))

    if(!userInDb || !userInDb.password) {
      throw ApiError.unauthorized('User not found')
    }

    // 400, not 401: the session is fine, and a 401 would make the frontend try a refresh
    const comparedHash = userInDb.password
    const isPasswordValid = await bcrypt.compare(password, comparedHash)

    if(!isPasswordValid) {
      throw ApiError.badRequest('Password is incorrect')
    }

    // an admin's second factor, only once the password is known to be right, as at sign-in
    const checkedCode = await checkCode(req, res, userInDb, code, 'email_change')

    // the same answer whether or not the new address has an account, so this can't be used to check who's registered;
    // an address that's taken gets a notice instead of a link, and the unique constraint is checked again on confirm
    const genericMessage = `Check ${newEmail} for a link to confirm it`

    const {token, hashedToken} = createTempToken()
    // withFactor locks the row, matching the compared hash, before the address is looked up, so a refusal reads the same for a
    // taken address and a free one
    const change = await withFactor(checkedCode, {id: userId, password: comparedHash, lock: 'no key update'}, async (tx) => {
      // read again under the lock: a change confirmed while the password was being compared has moved the account
      const [current] = await tx.select({email: usersTable.email, firstName: usersTable.firstName}).from(usersTable).where(eq(usersTable.id, userId))
      if(!current) {
        throw ApiError.internal('Could not read user in db')
      }

      if(newEmail === current.email) {
        throw ApiError.badRequest('That is already your email')
      }

      const [taken] = await tx.select({id: usersTable.id}).from(usersTable).where(eq(usersTable.email, newEmail))

      // a new request replaces any earlier one, so only the latest link works
      if(!taken) {
        await tx.update(usersTable).set({
          pendingEmail: newEmail,
          emailChangeToken: hashedToken,
          emailChangeTokenExpiry: new Date(Date.now() + EMAIL_CHANGE_LINK_MS),
        }).where(eq(usersTable.id, userId))
      }
      // recorded the same for a taken address, so the log can't be read as a list of who has an account.
      // no address in details: a taken one belongs to someone else, and email_changed records the move once it's confirmed
      await recordEvent(tx, req, {action: auditActions.EMAIL_CHANGE_REQUESTED, actorId: userId, targetId: userId})

      return {...current, taken: Boolean(taken)}
    }).catch(sessionEndedIfReplaced)

    if(change.taken) {
      sendEmailTakenMail(newEmail).catch((error) => {
        req.log.error({err: error, mail: 'email-taken', userId}, 'mail failed')
      })
      return ApiResponse.ok(res, genericMessage)
    }

    sendConfirmEmailChangeMail(newEmail, change.firstName, `${getFrontendUrl()}/confirm-email?token=${token}`, EMAIL_CHANGE_LINK_MS / 60_000).catch((error) => {
      req.log.error({err: error, mail: 'confirm-email-change', userId}, 'mail failed')
    })
    // the current address hears about it at once, before anything can change
    sendEmailChangeRequestedMail(change.email, change.firstName, newEmail, `${getFrontendUrl()}/forgot-password`).catch((error) => {
      req.log.error({err: error, mail: 'email-change-requested', userId}, 'mail failed')
    })

    return ApiResponse.ok(res, genericMessage)
  }

  public async handleConfirmEmailChange(req: Request, res: Response) {
    // no auth: the link may be opened on another device, and the token itself identifies the user
    const {token} = await parseOrThrow(confirmEmailChangePayloadModel, {token: req.params.token})
    const hashedToken = hashToken(token)

    const [userInDb] = await db.select({id: usersTable.id, email: usersTable.email, firstName: usersTable.firstName, pendingEmail: usersTable.pendingEmail})
      .from(usersTable)
      .where(and(eq(usersTable.emailChangeToken, hashedToken), gt(usersTable.emailChangeTokenExpiry, new Date())))

    if(!userInDb || !userInDb.pendingEmail) {
      throw ApiError.notFound('Invalid or expired email change link')
    }
    // a const keeps the null check above inside the transaction's callback
    const newEmail = userInDb.pendingEmail

    // matching on the token makes the link single-use even when opened twice at once. the unique constraint on email
    // decides the race with someone signing up with the same address in the meantime. a reset link still in the old
    // inbox is cancelled: people often move because they lost that inbox, and its link would hand the account back
    let updated: {id: string} | undefined
    try {
      updated = await db.transaction(async (tx) => {
        const [changed] = await tx.update(usersTable).set({
          email: newEmail,
          pendingEmail: null,
          emailChangeToken: null,
          emailChangeTokenExpiry: null,
          resetPasswordToken: null,
          resetPasswordTokenExpiry: null,
        })
        .where(and(eq(usersTable.id, userInDb.id), eq(usersTable.emailChangeToken, hashedToken)))
        .returning({id: usersTable.id})

        // the old address, so a takeover that moved the account to the attacker's inbox can be traced back
        if(changed) {
          await recordEvent(tx, req, {action: auditActions.EMAIL_CHANGED, actorId: changed.id, targetId: changed.id, details: {previousEmail: userInDb.email}})
        }
        return changed
      })
    } catch (error) {
      if((error as {cause?: {code?: string}})?.cause?.code === '23505') {
        await db.update(usersTable).set({pendingEmail: null, emailChangeToken: null, emailChangeTokenExpiry: null})
          // only the change this link was for: a newer one asked for in the meantime stays
          .where(and(eq(usersTable.id, userInDb.id), eq(usersTable.emailChangeToken, hashedToken)))
        throw ApiError.conflict('That email now belongs to another account, so it could not be used')
      }
      throw error
    }

    if(!updated) {
      throw ApiError.notFound('Invalid or expired email change link')
    }

    sendEmailChangedMail(userInDb.email, userInDb.firstName, userInDb.pendingEmail, `${getFrontendUrl()}/privacy`).catch((error) => {
      req.log.error({err: error, mail: 'email-changed', userId: userInDb.id}, 'mail failed')
    })

    return ApiResponse.ok(res, 'Email changed successfully', {email: userInDb.pendingEmail})
  }

  public async handleResendVerification(req: Request, res: Response) {
    const {email} = await parseOrThrow(resendVerificationPayloadModel, req.body)

    // the same response for no account, a verified one and an unverified one, so this can't be used to check who signed
    // up, and sent before the database is asked, so it takes the same time too
    ApiResponse.ok(res, 'If this email is waiting to be confirmed, a new link has been sent')

    inBackground(req.log, {task: 'resend-verification'}, () => this.renewVerificationLink(req, email))
  }

  private async renewVerificationLink(req: Request, email: string) {
    const {token: emailVerificationToken, hashedToken: hashedEmailVerificationToken} = createTempToken()
    const emailVerificationTokenExpiry = new Date(Date.now() + VERIFICATION_LINK_MS)

    // a cooldown with no new column: every link lives VERIFICATION_LINK_MS, so its expiry says when it was sent. a link sent
    // under RESEND_COOLDOWN_MS ago is left alone (and no mail goes out), which stops the button from flooding the inbox
    // while it still works within a minute, when people actually press it. a null expiry is a link cancelled by a wrong password
    const sentBefore = new Date(Date.now() + VERIFICATION_LINK_MS - RESEND_COOLDOWN_MS)
    const canReplaceLink = or(isNull(usersTable.emailVerificationTokenExpiry), lt(usersTable.emailVerificationTokenExpiry, sentBefore))

    // one conditional update decides everything, so two resends at once can't both send a mail.
    // invited users have no password yet and finish through their reset link, so a verification link (which asks for
    // the password) would be no use to them
    const [linkRenewed] = await db.update(usersTable).set({emailVerificationToken: hashedEmailVerificationToken, emailVerificationTokenExpiry})
    .where(and(
      eq(usersTable.email, email),
      eq(usersTable.emailVerified, false),
      isNotNull(usersTable.password),
      canReplaceLink,
    ))
    .returning({id: usersTable.id, email: usersTable.email})

    if(linkRenewed) {
      await sendEmailVerificationMail(linkRenewed.email, verificationUrl(emailVerificationToken)).catch((error) => {
        req.log.error({err: error, mail: 'verification', userId: linkRenewed.id}, 'mail failed')
      })
    }
  }

}
