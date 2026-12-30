import { emails, type AppChange, type Email } from '../../utils/emails.js'
import { EMAIL_CHANGE_LINK_MS, getFrontendUrl, INVITE_LINK_LIFETIME_MS } from '../auth/utils/constants.js'

// every email the app sends, in one table: what happens when it fails depends on its class.
//   link       holds a single-use link, whose token is stored only as a hash: tried again for minutes, from memory
//   notice     tells the owner of an account about something they may not have done: tried again for a day, and an alert if
//              it never goes out
//   courtesy   nice to have: tried again for 20 minutes
type MailClass = 'link' | 'notice' | 'courtesy'

// what each text needs besides its time, saved with an email that failed. never a link or a token: a link kind's own link is
// passed apart from this (deliver.ts), so there is no field one could be saved in
type Details = {
  'verification': Record<string, never>
  'reset-password': {firstName: string}
  'confirm-email-change': {firstName: string}
  'invite': {firstName: string}
  'new-sign-in': {firstName: string, device: string, ipAddress: string | null}
  'session-reuse': {firstName: string, device: string, ipAddress: string | null}
  'password-changed': {firstName: string, how: 'changed' | 'reset', appsDisconnected: number}
  'mfa-locked': {firstName: string, lockedMinutes: number}
  'mfa-enrolled': {firstName: string, replaced: boolean}
  'app-changed': {firstName: string} & Omit<AppChange, 'appsUrl'>
  'email-change-requested': {firstName: string, newEmail: string}
  'email-changed': {firstName: string, newEmail: string}
  'account-deleted': {firstName: string, deletedBy: 'admin' | 'user'}
  'welcome': {firstName: string}
  'account-exists': {firstName: string}
  'email-taken': Record<string, never>
}

export type MailKind = keyof Details

const linkKinds = ['verification', 'reset-password', 'confirm-email-change', 'invite'] as const
export type LinkKind = typeof linkKinds[number]

// one email, as its text needs it. when is the moment it tells about, not the moment of sending
type Told<K extends MailKind> = {
  // userId is null when the address belongs to someone other than the person who asked
  kind: K, to: string, userId: string | null, details: Details[K]
}

export type LinkMail = {[K in LinkKind]: Told<K>}[LinkKind]
export type LinklessMail = {[K in Exclude<MailKind, LinkKind>]: Told<K>}[Exclude<MailKind, LinkKind>]

type Kind<K extends MailKind> = {
  class: K extends LinkKind ? 'link' : Exclude<MailClass, 'link'>
  // checked again before every later try: the email goes only while the account still has this address (and is an admin's).
  // left out for a notice about something that happened: it's owed to the inbox it concerned, whatever became of the account
  needs?: 'account' | 'admin'
  text: K extends LinkKind ? (details: Details[K], link: string) => Email : (details: Details[K], when: Date) => Email
}

const page = (path: string) => `${getFrontendUrl()}${path}`

const kinds: {[K in MailKind]: Kind<K>} = {
  'verification': {class: 'link', text: (_details, link) => emails.verification(link)},
  'reset-password': {class: 'link', text: ({firstName}, link) => emails.resetPassword(firstName, link)},
  'confirm-email-change': {class: 'link', text: ({firstName}, link) => emails.confirmEmailChange(firstName, link, EMAIL_CHANGE_LINK_MS / 60_000)},
  'invite': {class: 'link', text: ({firstName}, link) => emails.invite(firstName, link, INVITE_LINK_LIFETIME_MS / (60 * 60 * 1000))},

  'new-sign-in': {class: 'notice', text: ({firstName, device, ipAddress}, when) => emails.newSignIn(firstName, device, ipAddress, page('/dashboard#devices'), page('/forgot-password'), when)},
  'session-reuse': {class: 'notice', text: ({firstName, device, ipAddress}, when) => emails.sessionReuse(firstName, device, ipAddress, page('/forgot-password'), when)},
  'password-changed': {class: 'notice', text: ({firstName, how, appsDisconnected}, when) => emails.passwordChanged(firstName, how, page('/forgot-password'), appsDisconnected, when)},
  'mfa-locked': {class: 'notice', text: ({firstName, lockedMinutes}, when) => emails.mfaLocked(firstName, lockedMinutes, page('/forgot-password'), when)},
  'mfa-enrolled': {class: 'notice', text: ({firstName, replaced}, when) => emails.mfaEnrolled(firstName, replaced, page('/privacy'), when)},
  // names an app and another admin, so not for someone who is no longer one
  'app-changed': {class: 'notice', needs: 'admin', text: ({firstName, ...change}, when) => emails.appChanged(firstName, {...change, appsUrl: page('/admin/apps')}, when)},
  'email-change-requested': {class: 'notice', text: ({firstName, newEmail}, when) => emails.emailChangeRequested(firstName, newEmail, page('/forgot-password'), page('/privacy'), when)},
  'email-changed': {class: 'notice', text: ({firstName, newEmail}, when) => emails.emailChanged(firstName, newEmail, page('/privacy'), when)},
  'account-deleted': {class: 'notice', text: ({firstName, deletedBy}, when) => emails.accountDeleted(firstName, page('/privacy'), deletedBy, when)},

  'welcome': {class: 'courtesy', needs: 'account', text: ({firstName}) => emails.welcome(firstName)},
  'account-exists': {class: 'courtesy', needs: 'account', text: ({firstName}, when) => emails.accountExists(firstName, page('/sign-in'), page('/forgot-password'), when)},
  'email-taken': {class: 'courtesy', text: (_details, when) => emails.emailTaken(when)},
}

// undefined for a kind this version doesn't know: a row can come from a newer one that was rolled back
export function kindOf(kind: string): {class: MailClass, needs?: 'account' | 'admin'} | undefined {
  return Object.hasOwn(kinds, kind) ? kinds[kind as MailKind] : undefined
}

// the casts are safe: each email's kind picked the type of its details (LinkMail, LinklessMail), which typescript can't
// follow through a lookup
export function textOf(mail: LinkMail | LinklessMail, when: Date, link?: string): Email {
  const text = kinds[mail.kind].text as (details: unknown, linkOrWhen: string | Date) => Email
  return text(mail.details, link ?? when)
}
