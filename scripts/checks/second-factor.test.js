import assert from 'node:assert/strict'
import { test } from 'node:test'

import { checkSecondFactorEnrolment } from './second-factor.js'

const fine = [
  ['src/app/auth/utils/enrol-second-factor.ts', 'await tx.insert(userTotpTable).values({secret: sealTotpSecret(key, userId, secret)})'],
  ['src/app/auth/utils/totp-secret.ts', 'export function sealTotpSecret(key: Buffer) {}'],
  ['src/scripts/manage-users.ts', "import { enrolSecondFactor } from '../app/auth/utils/enrol-second-factor.js'"],
  ['src/app/auth/utils/second-factor.ts', 'await db.update(userTotpTable).set({failedAttempts: 0})'],
]
const withFile = (file, text) => checkSecondFactorEnrolment(new Map([...fine, [file, text]]))

test('the server command alone may enrol', () => {
  assert.deepEqual(checkSecondFactorEnrolment(new Map(fine)), [])
})

test('an api file that imports it, statically or not, fails', () => {
  for(const text of ["import { enrolSecondFactor } from './utils/enrol-second-factor.js'", "await import('../auth/utils/enrol-second-factor.js')"]) {
    assert.equal(withFile('src/app/admin/controller.ts', text).length, 1, text)
  }
})

test('so does one that writes the row itself', () => {
  for(const text of ['await db.insert(userTotpTable).values(row)', 'sql`insert into user_totp values (1)`', 'const sealed = sealTotpSecret(key, id, secret)', "import { sealTotpSecret as seal } from './totp-secret.js'",
    'await db.update(userTotpTable).set({failedAttempts: 0, secret: copied})', 'await db.delete(userTotpTable).where(mine)', 'sql`delete from user_totp`', 'sql`update user_totp set secret = 1`']) {
    assert.equal(withFile('src/app/auth/controller.ts', text).length, 1, text)
  }
})

test('making an admin an ordinary user removes theirs, on the server', () => {
  const script = fine[2][1]
  assert.deepEqual(withFile('src/scripts/manage-users.ts', `${script}\nawait tx.delete(userTotpTable)`), [])
})

test('a moved file is reported, not passed', () => {
  assert.equal(checkSecondFactorEnrolment(new Map(fine.slice(1))).length, 1)
  assert.equal(checkSecondFactorEnrolment(new Map(fine.slice(0, 2))).length, 1)
})
