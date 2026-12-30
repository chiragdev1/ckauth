import type { Request, Response } from 'express'
import { and, eq, isNull, lt, lte, or, sql } from 'drizzle-orm'

import { db } from '../../../db/index.js'
import { MAX_TOTP_ATTEMPTS, userTotpTable, usersTable } from '../../../db/schema.js'
import { ApiError } from '../../../utils/api-error.js'
import { logger } from '../../../utils/logger.js'
import { sendMfaLockedMail } from '../../../utils/mail.js'
import { recordEvent } from './audit.js'
import { auditActions, getFrontendUrl, MFA_LOCK_MS } from './constants.js'
import { hasSecondFactor, type Executor } from './sessions.js'
import { matchingStep } from './totp.js'
import { openTotpSecret } from './totp-secret.js'

// the second factor of an admin (docs/specs/06-admin-mfa.md). asked for at sign-in, in sudo mode and to change the email or
// password, in two halves:
//   checkCode      is this code right? every try is counted first, on its own, so guesses sent together can't share one
//   withFactor     uses the code up in the same transaction as whatever it allows, so a code works once
// locks are always taken in the same order, the person's row, then user_totp, then sessions, as enrolling and deleting the
// account do, so none of them can block another for good

type User = {id: string, email: string, firstName: string}

// proof that checkCode passed. sealed names the exact secret it was checked against: a replaced one can't be used after it
type CheckedCode = {userId: string, sealed: string, step: number}

const thisSecret = ({userId, sealed}: Pick<CheckedCode, 'userId' | 'sealed'>) => and(eq(userTotpTable.userId, userId), eq(userTotpTable.secret, sealed))

const codeRequired = () => new ApiError(403, 'Enter the six-digit code from your authenticator app', 'MFA_REQUIRED')
// wrong and already used are one answer: right after signing in, the code on the phone is the used one
const codeRefused = () => new ApiError(403, 'That code is wrong or was already used. Wait for your app to show the next one, then try again', 'MFA_INVALID')

// call it only once the password is known to be right: its answers reveal that the account has a second factor.
// null when it has none, so ordinary people pass straight through
export async function checkCode(req: Request, res: Response, user: User, code: string | undefined, where: 'sign_in' | 'sudo' | 'email_change' | 'password_change'): Promise<CheckedCode | null> {
  const [factor] = await db.select({sealed: userTotpTable.secret}).from(userTotpTable).where(eq(userTotpTable.userId, user.id))
  if(!factor) {
    return null
  }
  // from here on it isn't a failed password: the tries below are counted per account in the database, not by the rate limiter
  res.locals.passwordAccepted = true
  if(code === undefined) {
    // the only trace of a right password that goes no further. a log line and not an event: every honest sign-in passes here too
    req.log.info({userId: user.id, where}, 'mfa code asked')
    throw codeRequired()
  }

  // opened before a try is taken, so a missing key uses nothing up
  const secret = openTotpSecret(user.id, factor.sealed)
  const attempt = {userId: user.id, sealed: factor.sealed}
  const triesTaken = await takeTry(res, attempt)

  const step = matchingStep(secret, code)
  if(step === null) {
    const locked = triesTaken === MAX_TOTP_ATTEMPTS
    // everywhere but sign-in the request came from the account's own session
    const actorId = where === 'sign_in' ? null : user.id
    await recordEvent(db, req, {action: auditActions.MFA_FAILED, actorId, targetId: user.id, details: {where}})
    if(!locked) {
      throw codeRefused()
    }
    // only the try that took the last place gets here, so there is one event and one mail however many came at once
    await recordEvent(db, req, {action: auditActions.MFA_LOCKED, actorId, targetId: user.id, details: {where}})
    // the line an alert watches for: whoever did this knows an admin's password
    req.log.warn({userId: user.id, where}, 'mfa locked')
    sendMfaLockedMail(user.email, user.firstName, MFA_LOCK_MS / 60_000, `${getFrontendUrl()}/forgot-password`).catch((error) => {
      req.log.error({err: error, mail: 'mfa-locked', userId: user.id}, 'mail failed')
    })
    throw codesLocked(res, MFA_LOCK_MS)
  }
  return {...attempt, step}
}

// one statement, committed before the code is looked at: it takes a try, or finds none left. the fifth sets the lock as it's
// taken, so the sixth is refused even while the fifth is still being checked. once a lock has run out, counting starts again
async function takeTry(res: Response, attempt: Pick<CheckedCode, 'userId' | 'sealed'>): Promise<number> {
  const now = new Date()
  const {failedAttempts, lockedUntil} = userTotpTable
  const [taken] = await db.update(userTotpTable).set({
    failedAttempts: sql`case when ${lockedUntil} is null then ${failedAttempts} + 1 else 1 end`,
    lockedUntil: sql`case when ${lockedUntil} is null and ${failedAttempts} + 1 = ${sql.raw(String(MAX_TOTP_ATTEMPTS))} then ${new Date(now.getTime() + MFA_LOCK_MS).toISOString()}::timestamptz end`,
  })
    .where(and(thisSecret(attempt), or(isNull(lockedUntil), lte(lockedUntil, now))))
    .returning({failedAttempts})
  if(taken) {
    return taken.failedAttempts
  }

  const [current] = await db.select({lockedUntil}).from(userTotpTable).where(thisSecret(attempt))
  // replaced or removed since it was read, or unlocked this instant: starting again is right in each case
  if(!current?.lockedUntil) {
    throw codeRequired()
  }
  throw codesLocked(res, current.lockedUntil.getTime() - now.getTime())
}

function codesLocked(res: Response, waitMs: number) {
  const seconds = Math.max(1, Math.ceil(waitMs / 1000))
  const minutes = Math.ceil(seconds / 60)
  res.set('Retry-After', String(seconds))
  return new ApiError(429, `Too many wrong codes. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}. If you've lost your phone, set the code up again on the server`, 'MFA_LOCKED')
}

// the password this request was checked against is no longer the account's: a reset or a change got in first
export class PasswordReplaced extends Error {}

// runs work in a transaction that also uses the code up, so both happen or neither does. mfaVerifiedAt is what the session
// it starts or changes must carry; null for an account without a second factor.
// password is the hash the typed one was just compared with: work happens only while it is still the account's password.
// lock is how strongly the person's row is held: 'no key update' for work that changes that row itself
export async function withFactor<T>(checked: CheckedCode | null, {id: userId, password, lock = 'share'}: {id: string, password: string, lock?: 'share' | 'no key update'}, work: (tx: Executor, mfaVerifiedAt: Date | null) => Promise<T>): Promise<T> {
  try {
    return await db.transaction(async (tx) => {
      // at least share, not key share: a change of password must wait for this transaction, so it ends the session started
      // here, or this one must wait for it, and find another hash. taken at the strength the work needs at once and never
      // raised later, which two requests doing it together would deadlock on. before anything is used up or written
      const [unchanged] = await tx.select({id: usersTable.id}).from(usersTable)
        .where(and(eq(usersTable.id, userId), eq(usersTable.password, password))).for(lock)
      if(!unchanged) {
        throw new PasswordReplaced()
      }
      if(!checked) {
        // set up since checkCode looked: nothing goes ahead without the code. after the lock, which waits for enrolling
        if(await hasSecondFactor(tx, userId)) {
          throw codeRequired()
        }
        return await work(tx, null)
      }
      // forward only: of two requests with one code, the second finds its step already used
      const [accepted] = await tx.update(userTotpTable).set({lastUsedStep: checked.step, failedAttempts: 0, lockedUntil: null})
        .where(and(thisSecret(checked), lt(userTotpTable.lastUsedStep, checked.step)))
        .returning({userId: userTotpTable.userId})
      if(!accepted) {
        throw codeRefused()
      }
      return await work(tx, new Date())
    })
  } catch (error) {
    // the code was right, so the try it took wasn't a wrong one: a second press of the button mustn't cost anything
    if(checked) {
      // if this fails too, the database is in trouble and the first error says so; a try stays used, which is the safe side
      await giveTryBack(checked).catch((giveBackError) => logger.error({err: giveBackError, userId}, 'mfa try not given back'))
    }
    throw error
  }
}

async function giveTryBack(checked: CheckedCode) {
  await db.update(userTotpTable).set({failedAttempts: sql`greatest(${userTotpTable.failedAttempts} - 1, 0)`, lockedUntil: null}).where(thisSecret(checked))
}
