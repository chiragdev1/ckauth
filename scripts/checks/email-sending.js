// an email is sent only through deliver() (src/app/mail/deliver.ts), which saves one that fails and tries it again. a call to
// the mail client anywhere else would lose the email at the first failure.
// called by check-repo.js

const MODULE = 'src/app/mail/'
const DEFINED_IN = 'src/utils/mail.ts'

// files: path to source, for everything in src/
export function checkEmailSending(files) {
  const failures = Object.entries(files)
    .filter(([file, source]) => !file.startsWith(MODULE) && file !== DEFINED_IN && (/\bsendEmail\b|\bsend\w*Mail\b/.test(source) || /from ['"]resend['"]/.test(source)))
    .map(([file]) => `${file}: sends an email directly. use deliver() (${MODULE}deliver.ts), which tries again when it fails`)
  // renamed or moved: the check would pass without looking at anything
  if (!Object.entries(files).some(([file, source]) => file.startsWith(MODULE) && /\bsendEmail\(/.test(source))) {
    failures.push(`no sendEmail call found in ${MODULE}: the check that emails are sent only there no longer works (scripts/checks/email-sending.js)`)
  }
  return failures
}
