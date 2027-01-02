import assert from 'node:assert/strict'
import { test } from 'node:test'

import { checkConfirmedSession } from './confirmed-session.js'

const good = {
  'src/app/auth/utils/sessions.ts': 'await tx.update(sessionsTable).set({reauthenticatedAt: confirmedAt}).where(x)',
  'src/app/admin/middleware.ts': 'db.select({reauthenticatedAt: sessionsTable.reauthenticatedAt}).from(sessionsTable)',
  'src/app/oauth/browser.ts': "res.set('Cache-Control', 'no-store')\nconst {reauthenticatedAt} = session",
}

test('one write in its place, and reads elsewhere, pass', () => {
  assert.deepEqual(checkConfirmedSession(good), [])
})

test('a write anywhere else is named, also behind another field or a call', () => {
  for (const write of ['.set({reauthenticatedAt: now})', '.values({id, reauthenticatedAt: now})', '.set({lastUsedAt: new Date(), ...{a: f({})}, reauthenticatedAt: now})']) {
    const failures = checkConfirmedSession({ ...good, 'src/app/admin/controller.ts': `tx.update(sessionsTable)${write}` })
    assert.equal(failures.length, 1, write)
    assert.match(failures[0], /^src\/app\/admin\/controller\.ts/)
  }
})

test('finding no write at all fails, so the check cannot pass by looking at nothing', () => {
  assert.match(checkConfirmedSession({ ...good, 'src/app/auth/utils/sessions.ts': '' })[0], /no longer works/)
})
