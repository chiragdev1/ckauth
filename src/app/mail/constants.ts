// apart from the code that sends, which needs the mail settings to load: schema.ts reads these, and migrations run without them

// why an email didn't go out, in our own words: the provider's message can quote the address, so it's never stored
export const mailReasons = ['unreachable', 'busy', 'quota', 'settings', 'refused'] as const
export type MailReason = typeof mailReasons[number]

// retrying: another try is planned. failed: given up
export const failedEmailStatuses = ['retrying', 'failed'] as const
