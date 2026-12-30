import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { checkSessionLength } from './session-length.js'

const files = {
  env: 'ACCESS_TOKEN_EXPIRY=15m\nREFRESH_TOKEN_EXPIRY=7d\n',
  policy: 'renews it, and lasts 7 days from the last time it did … its session expires (7 days after it was last used)',
  signIn: "or haven't used it for 7 days.",
}
const check = changed => checkSessionLength({...files, ...changed})

test('passes when every place says what production is set to', () => {
  assert.deepEqual(check({}), [])
})

test('another setting fails all three places', () => {
  assert.equal(check({env: 'REFRESH_TOKEN_EXPIRY=14d'}).length, 3)
})

test('one place that differs fails, and is named', () => {
  assert.match(check({policy: files.policy.replace('7 days after', '1 days after')}).join(), /signed-in devices are kept: says 1 days/)
  assert.match(check({signIn: "haven't used it for 30 days"}).join(), /sign-in\.tsx.*says 30 days/)
})

test('a reworded or repeated sentence fails instead of being skipped', () => {
  assert.match(check({signIn: "haven't used it for a day"}).join(), /found it 0 times/)
  assert.match(check({policy: files.policy.replace('lasts 7 days', 'lasts a week')}).join(), /refresh_token cookie: .*found it 0 times/)
  assert.match(check({signIn: files.signIn + files.signIn}).join(), /found it 2 times/)
})

test('a setting that is missing, commented out, set twice or not in days fails', () => {
  for(const env of ['', '# REFRESH_TOKEN_EXPIRY=7d', 'REFRESH_TOKEN_EXPIRY=168h', 'REFRESH_TOKEN_EXPIRY=604800', 'REFRESH_TOKEN_EXPIRY=7d\nREFRESH_TOKEN_EXPIRY=1d']) {
    assert.match(check({env}).join(), /must be set once, in whole days/)
  }
})

test('the real files agree', () => {
  assert.deepEqual(checkSessionLength({
    env: readFileSync('deploy/api.env.sample', 'utf8'),
    policy: readFileSync('frontend/src/pages/legal.tsx', 'utf8'),
    signIn: readFileSync('frontend/src/pages/sign-in.tsx', 'utf8'),
  }), [])
})
