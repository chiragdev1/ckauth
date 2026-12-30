import "dotenv/config"
import {Resend} from "resend"

import type {MailReason} from "../app/mail/constants.js"

const resendClient = new Resend(process.env.RESEND_API_KEY)
// no fallback address: the sender domain is configuration (it must be verified in resend), never baked into the code
if(!process.env.EMAIL_FROM) {
  throw new Error("EMAIL_FROM is not set, e.g. CKAuth <no-reply@yourdomain.com>")
}
const from = process.env.EMAIL_FROM

type Message = {to: string, subject: string, html: string, text: string}

// the test suite sets MAIL_TRANSPORT=memory, so no mail ever leaves the machine and a test can read the link a user would click.
// the push happens before the first await, so the mail is in the outbox by the time the request that sent it has answered
export const outbox: Message[] = []

export class MailError extends Error {
  // bodyChanged: this key was used before with another body, for instance because a deploy changed a text in between
  constructor(message: string, readonly reason: MailReason, readonly bodyChanged = false) {
    super(message)
  }
}

// resend's client has no time limit of its own. the request goes on when we stop waiting and may still succeed: the next
// try's idempotency key is the same, so resend doesn't send it twice
const ANSWER_LIMIT_MS = 20 * 1000

const SETTINGS_ERRORS = ['invalid_from_address', 'missing_api_key', 'invalid_api_key', 'restricted_api_key', 'suspended_api_key']
// the rest of resend's own names for "this request is wrong": sending the same one again changes nothing. a name that isn't
// here is tried again instead, since a proxy's error page or a new name says nothing about our request
const REFUSALS = ['validation_error', 'missing_required_field', 'invalid_parameter', 'invalid_attachment', 'invalid_idempotency_key', 'invalid_access', 'invalid_region', 'not_found', 'method_not_allowed', 'security_error']

// the name first, then the status: the client passes resend's json on as it came, so either can be missing
function reasonOf(name: unknown, status: unknown): MailReason {
  if(typeof name === 'string' && name.includes('quota')) {
    return 'quota'
  }
  if(SETTINGS_ERRORS.includes(name as string)) {
    return 'settings'
  }
  if(status === 429) {
    return 'busy'
  }
  if(status === 401 || status === 403) {
    return 'settings'
  }
  const passes = status === 408 || status === 409
  if(typeof status === 'number' && status >= 400 && status < 500 && !passes && REFUSALS.includes(name as string)) {
    return 'refused'
  }
  return 'unreachable'
}

// one try. resolves only once resend has accepted the mail, and otherwise rejects with a MailError. called only by
// src/app/mail/deliver.ts (check-repo.js refuses it anywhere else), which saves what failed and tries again
export async function sendEmail(message: Message, idempotencyKey: string) {
  if(process.env.MAIL_TRANSPORT === 'memory') {
    // a reserved test domain that always fails, so the tests can prove a failed mail never fails the request
    if(message.to.endsWith('@mail-fails.test')) {
      throw new MailError('Simulated mail failure', 'unreachable')
    }
    outbox.push(message)
    return
  }

  let timer: NodeJS.Timeout | undefined
  const noAnswer = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new MailError('Resend did not answer in time', 'unreachable')), ANSWER_LIMIT_MS)
  })
  try {
    const {data, error} = await Promise.race([resendClient.emails.send({from, ...message}, {idempotencyKey}), noAnswer])
    if(error) {
      const {name, statusCode, message: why} = error
      throw new MailError(`Resend rejected the mail: ${why}`, reasonOf(name, statusCode), name === 'invalid_idempotent_request')
    }
    // an answer that names no mail didn't come from resend's own api
    if(!data?.id) {
      throw new MailError('Resend\'s answer names no mail', 'unreachable')
    }
  } finally {
    clearTimeout(timer)
  }
}
