import assert from 'node:assert/strict'
import { test } from 'node:test'

import { checkEmailSending } from './email-sending.js'

const good = {
  'src/app/mail/failed-emails.ts': 'await sendEmail({to}, key)',
  'src/utils/mail.ts': 'import {Resend} from "resend"\nexport async function sendEmail() {}',
  'src/app/auth/controller.ts': "deliver(req.log, {kind: 'welcome'})",
}

test('emails sent through the module pass', () => {
  assert.deepEqual(checkEmailSending(good), [])
})

test('a send anywhere else is named, however it is spelled', () => {
  for (const source of ['sendEmail({to}, key)', 'sendWelcomeMail(to)', "import { Resend } from 'resend'"]) {
    const failures = checkEmailSending({ ...good, 'src/app/admin/controller.ts': source })
    assert.equal(failures.length, 1, source)
    assert.match(failures[0], /^src\/app\/admin\/controller\.ts/)
  }
})

test('finding no send at all fails, so the check cannot pass by looking at nothing', () => {
  assert.match(checkEmailSending({ 'src/app/auth/controller.ts': '' })[0], /no longer works/)
})
