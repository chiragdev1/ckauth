import { randomUUID } from 'node:crypto'
import type { Logger } from 'pino'
import { and, eq, lt, or } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { failedEmailsTable } from '../../db/schema.js'
import { renderEmailHtml, renderEmailText } from '../../utils/email-layout.js'
import { MailError, sendEmail } from '../../utils/mail.js'
import type { MailReason } from './constants.js'
import { kindOf, textOf, type LinklessMail, type LinkMail } from './kinds.js'

// the emails that didn't go out: one try at sending, and what is written about it. deliver.ts makes the first try and those
// of the link emails, retry.ts the others.
// every time a later write depends on is a js date: postgres's now() has microseconds, which a date drops

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export type FailedEmail = typeof failedEmailsTable.$inferSelect

// one try. the error, or null once the email is accepted. a text that can't be written counts as a failed try too, so a bug
// in one never reaches the request
export async function attempt(mail: LinkMail | LinklessMail, when: Date, idempotencyKey: string, link?: string): Promise<unknown> {
  try {
    const {subject, content} = textOf(mail, when, link)
    await sendEmail({to: mail.to, subject, html: renderEmailHtml(content, when), text: renderEmailText(content, when)}, idempotencyKey)
    return null
  } catch (error) {
    return error ?? new Error('Unknown mail failure')
  }
}

export const reasonOf = (error: unknown): MailReason => error instanceof MailError ? error.reason : 'unreachable'

// the row as this try knew it. claimed by a later run meanwhile: it isn't this try's to change
export const stillHeld = ({id, attempts, idempotencyKey}: FailedEmail) => and(
  eq(failedEmailsTable.id, id), eq(failedEmailsTable.attempts, attempts), eq(failedEmailsTable.idempotencyKey, idempotencyKey))

// sent, or no longer true
export async function forget(row: FailedEmail) {
  await db.delete(failedEmailsTable).where(stillHeld(row))
}

// saved before it's used: if resend accepts the mail but the answer is lost, the next try must come with the same key
export async function withNewKey(row: FailedEmail): Promise<FailedEmail | undefined> {
  const [updated] = await db.update(failedEmailsTable).set({idempotencyKey: randomUUID()}).where(stillHeld(row)).returning()
  return updated
}

export function sayIfLost(log: Logger, {kind, userId}: Pick<FailedEmail, 'kind' | 'userId'>) {
  if(kindOf(kind)?.class === 'notice') {
    log.error({mail: kind, userId}, 'security notice not delivered')
  }
}

// after a failed try: when the next one is, or null to give up
export async function planNext(log: Logger, row: FailedEmail, reason: MailReason, nextTryAt: Date | null) {
  const [updated] = await db.update(failedEmailsTable).set({status: nextTryAt ? 'retrying' : 'failed', reason, nextTryAt})
    .where(stillHeld(row)).returning({id: failedEmailsTable.id})
  if(updated && !nextTryAt) {
    sayIfLost(log, row)
  }
}

// a later try of a saved email. null when there is nothing left to plan: it's sent, or someone else holds the row now
export async function tryAgain(log: Logger, row: FailedEmail, link?: string): Promise<{held: FailedEmail, reason: MailReason} | null> {
  // the kind and the details were saved together, from an email typescript had checked
  const mail = {kind: row.kind, to: row.toEmail, userId: row.userId, details: row.details} as unknown as LinkMail | LinklessMail
  let held = row
  let error = await attempt(mail, held.occurredAt, held.idempotencyKey, link)

  // our text changed since the last try, so resend refuses the old key. once more at once, since this may be the last try
  if(error instanceof MailError && error.bodyChanged) {
    const rekeyed = await withNewKey(held)
    if(!rekeyed) {
      return null
    }
    held = rekeyed
    error = await attempt(mail, held.occurredAt, held.idempotencyKey, link)
  }

  if(error === null) {
    await forget(held)
    return null
  }
  const reason = reasonOf(error)
  // a warning: "mail failed" was logged once, at the first try, and an alert counts those
  log.warn({err: error, mail: held.kind, userId: held.userId, reason}, 'mail retry failed')
  return {held, reason}
}

// after the first try. a security notice is worth a day: resend being down for an evening shouldn't lose it
const TRIES_AFTER_MS = {
  notice: [MINUTE, 6 * MINUTE, 20 * MINUTE, 80 * MINUTE, 4 * HOUR, 10 * HOUR, 22 * HOUR],
  courtesy: [MINUTE, 6 * MINUTE, 20 * MINUTE],
}
// nothing is sent later than this after the first try: the api was down, or a backup was restored
export const TOO_LATE_MS = 25 * HOUR
const LATEST_MS = {notice: TOO_LATE_MS, courtesy: 20 * MINUTE}

// the first time in the schedule that is still ahead, or null after the last. resend's daily quota starts again at midnight
// utc, so after a quota the next midnight is tried too, even past the schedule's end. without that, a quota used up just after
// midnight would outlast every try
export function nextTry(mailClass: 'notice' | 'courtesy', reason: MailReason, firstTryAt: Date, now: Date): Date | null {
  if(reason === 'refused') {
    return null
  }
  const first = firstTryAt.getTime()
  const ahead = TRIES_AFTER_MS[mailClass].map((after) => first + after).filter((time) => time > now.getTime())
  if(reason === 'quota') {
    const quotaIsBack = (Math.floor(now.getTime() / DAY) + 1) * DAY + 5 * MINUTE
    if(quotaIsBack <= first + LATEST_MS[mailClass]) {
      ahead.push(quotaIsBack)
    }
  }
  return ahead.length > 0 ? new Date(Math.min(...ahead)) : null
}

// hourly (src/index.ts). a given-up email is kept 7 days. half a day later any row goes, whatever its state: that only
// matters if the retries themselves are broken, and keeps the privacy policy's 8 days true
export async function pruneFailedEmails(): Promise<number> {
  const now = Date.now()
  const result = await db.delete(failedEmailsTable).where(or(
    and(eq(failedEmailsTable.status, 'failed'), lt(failedEmailsTable.createdAt, new Date(now - 7 * DAY))),
    lt(failedEmailsTable.createdAt, new Date(now - 7.5 * DAY)),
  ))
  return Number(result.rowCount)
}
