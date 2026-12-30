import { randomUUID } from 'node:crypto'
import type { Logger } from 'pino'
import { and, eq, sql } from 'drizzle-orm'

import { db } from '../../db/index.js'
import { failedEmailsTable, usersTable } from '../../db/schema.js'
import { inBackground } from '../../utils/background.js'
import { attempt, type FailedEmail, forget, nextTry, planNext, reasonOf, sayIfLost, stillHeld, tryAgain } from './failed-emails.js'
import { kindOf, type LinkKind, type LinklessMail, type LinkMail } from './kinds.js'

// the only way an email is sent (check-repo.js refuses another). call it after the commit. it tries once and never throws, and
// what fails is saved and tried again: a notice from the table (retry.ts), a link from this process's memory (below), since a
// raw link is never stored

// tokenHash is what the database holds, to see before a later try whether this is still the newest link
type Link = {url: string, tokenHash: string}

// true once the email is accepted. a request doesn't wait for it: an answer that did would say, by its time, whether there
// was anything to send
export function deliver(log: Logger, mail: LinklessMail | (LinkMail & {link: Link})): Promise<boolean> {
  const sent = firstTry(log, mail, 'link' in mail ? mail.link : undefined)
  inBackground(log, {task: 'deliver-mail'}, () => sent)
  return sent
}

const LINK_TRIES_AFTER_MS = [10_000, 40_000, 160_000]
// past the last of those, a try's 20 seconds and its queries. a link row found due later belonged to a process that died
const LINK_ROW_DUE_MS = 5 * 60 * 1000
const MAX_WAITING_LINKS = 500

// link emails being tried again, by row, with the timer of the next try
const waitingLinks = new Map<string, NodeJS.Timeout | undefined>()

async function firstTry(log: Logger, mail: LinkMail | LinklessMail, link: Link | undefined): Promise<boolean> {
  const firstTryAt = new Date()
  const idempotencyKey = randomUUID()
  // started before anything is awaited, so a test finds the email in the outbox once the request has answered
  const error = await attempt(mail, firstTryAt, idempotencyKey, link?.url)
  if(error === null) {
    return true
  }

  const {kind, to, userId, details} = mail
  const reason = reasonOf(error)
  log.error({err: error, mail: kind, userId, reason}, 'mail failed')

  const id = randomUUID()
  const failedAt = new Date()
  const keepLink = link !== undefined && reason !== 'refused' && waitingLinks.size < MAX_WAITING_LINKS
  if(keepLink) {
    // its place is taken before the query below, so emails failing together can't all find room
    waitingLinks.set(id, undefined)
  }
  try {
    const mailClass = kindOf(kind)!.class
    const nextTryAt = mailClass !== 'link' ? nextTry(mailClass, reason, firstTryAt, failedAt)
      : keepLink ? new Date(failedAt.getTime() + LINK_ROW_DUE_MS) : null
    const [row] = await db.insert(failedEmailsTable).values({
      id, kind, userId, toEmail: to, details, status: nextTryAt ? 'retrying' : 'failed', reason, idempotencyKey, occurredAt: firstTryAt, firstTryAt, nextTryAt,
    }).returning()
    if(!nextTryAt) {
      sayIfLost(log, mail)
    }
    if(keepLink) {
      planLinkTry(log, row!, link, failedAt, 0)
    }
  } catch (saveError) {
    waitingLinks.delete(id)
    log.error({err: saveError, mail: kind, userId}, 'failed email not saved')
  }
  return false
}

// unref: a waiting link never keeps the process alive. if it ends first, retry.ts marks the row failed
function planLinkTry(log: Logger, row: FailedEmail, link: Link, failedAt: Date, nth: number) {
  const timer = setTimeout(() => {
    inBackground(log, {task: 'retry-link-mail'}, async () => {
      const isLast = nth === LINK_TRIES_AFTER_MS.length - 1
      // the row as it was, if a query before the send fails: a database that is away for a moment doesn't cost the later tries
      let held: FailedEmail | null = row
      try {
        held = await tryLink(log, row, link, isLast)
      } finally {
        waitingLinks.delete(row.id)
        if(held && !isLast) {
          planLinkTry(log, held, link, failedAt, nth + 1)
        }
      }
    })
  }, failedAt.getTime() + LINK_TRIES_AFTER_MS[nth]! - Date.now())
  timer.unref()
  waitingLinks.set(row.id, timer)
}

const tokenColumns = {
  'verification': 'emailVerificationToken',
  'reset-password': 'resetPasswordToken',
  'confirm-email-change': 'emailChangeToken',
  'invite': 'resetPasswordToken',
} as const satisfies Record<LinkKind, keyof typeof usersTable.$inferSelect>

// the row as it is after a failed try, or null when no other follows
async function tryLink(log: Logger, row: FailedEmail, link: Link, isLast: boolean): Promise<FailedEmail | null> {
  const [person] = await db.select({
    email: usersTable.email,
    password: usersTable.password,
    emailVerified: usersTable.emailVerified,
    emailVerificationToken: usersTable.emailVerificationToken,
    resetPasswordToken: usersTable.resetPasswordToken,
    emailChangeToken: usersTable.emailChangeToken,
  }).from(usersTable).where(eq(usersTable.id, row.userId!))

  // used, cancelled, or replaced by a newer one: an old link must not arrive after it
  if(person?.[tokenColumns[row.kind as LinkKind]] !== link.tokenHash) {
    // anyone can press "forgot password" for an invited address, which replaces the invite's token. the invite is still owed,
    // so its row stays, as failed, unless the person no longer needs it
    const stillInvited = row.kind === 'invite' && person && person.email === row.toEmail && !person.password && !person.emailVerified
    await (stillInvited ? planNext(log, row, row.reason, null) : forget(row))
    return null
  }

  // counts the try, and finds out whether the row is still ours
  const [claimed] = await db.update(failedEmailsTable).set({attempts: sql`${failedEmailsTable.attempts} + 1`})
    .where(and(stillHeld(row), eq(failedEmailsTable.status, 'retrying'))).returning()
  const failure = claimed && await tryAgain(log, claimed, link.url)
  if(!failure) {
    return null
  }
  const {held, reason} = failure
  const over = isLast || reason === 'refused'
  try {
    await planNext(log, held, reason, over ? null : held.nextTryAt)
  } catch (error) {
    // only the reason is lost, and the next try is planned from memory. after the last one, retry.ts marks the row failed
    log.error({err: error, mail: held.kind, userId: held.userId}, 'failed email not saved')
  }
  return over ? null : held
}

// for the tests: the next one must not find the last one's timers
export function forgetWaitingLinks() {
  for(const timer of waitingLinks.values()) {
    clearTimeout(timer)
  }
  waitingLinks.clear()
}
