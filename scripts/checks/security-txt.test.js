import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { checkSecurityTxt } from './security-txt.js'

const now = new Date('2027-01-01T00:00:00Z')
const fields = {
  Contact: 'https://example.com/report',
  Expires: '2027-06-01T00:00:00Z',
  'Preferred-Languages': 'en',
  Canonical: 'https://ckauth.chiragdev.com/.well-known/security.txt',
  Policy: 'https://example.com/SECURITY.md',
}
const file = changed => Object.entries({...fields, ...changed}).filter(([, value]) => value !== null).map(([name, value]) => `${name}: ${value}`).join('\n')
const check = changed => checkSecurityTxt(file(changed), now).join('\n')

test('a complete file that expires within the year passes, comments and any case of name included', () => {
  assert.equal(check({}), '')
  assert.deepEqual(checkSecurityTxt(`# a comment\r\n${file({}).replace('Contact', 'contact').replace('Expires', 'EXPIRES')}\r\n`, now), [])
})

test('no file fails', () => {
  assert.match(checkSecurityTxt(undefined, now).join(), /is missing/)
})

test('each required field left out, empty or only in a comment fails', () => {
  for(const name of Object.keys(fields)) {
    assert.match(check({[name]: null}), new RegExp(`the ${name} field is missing`))
    assert.match(check({[name]: ''}), new RegExp(`the ${name} field is missing`))
    assert.match(checkSecurityTxt(file({}).replace(`${name}:`, `# ${name}:`), now).join(), new RegExp(`the ${name} field is missing`))
  }
})

test('an expiry 30 days away or more passes; sooner, or past, fails', () => {
  assert.equal(check({Expires: '2027-01-31T00:00:00Z'}), '')
  assert.match(check({Expires: '2027-01-30T23:59:59Z'}), /less than 30 days away/)
  assert.match(check({Expires: '2026-12-01T00:00:00Z'}), /less than 30 days away or past/)
})

test('an expiry a year away passes; further fails', () => {
  assert.equal(check({Expires: '2028-01-01T00:00:00Z'}), '')
  assert.match(check({Expires: '2028-01-01T00:00:01Z'}), /more than a year away/)
})

test('an expiry that isn\'t a date and time, or comes twice, fails', () => {
  for(const value of ['1 June 2027', '2027-06-01', '2027-13-01T00:00:00Z', 'soon']) {
    assert.match(check({Expires: value}), /isn't a date and time/, value)
  }
  assert.match(checkSecurityTxt(`${file({})}\nExpires: 2027-07-01T00:00:00Z`, now).join(), /more than once/)
})

test('the published file names the report page and the policy, with no email address', () => {
  const published = readFileSync(new URL('../../frontend/public/.well-known/security.txt', import.meta.url), 'utf8')
  assert.match(published, /^Contact: https:\/\/github\.com\/chiragdev1\/ckauth\/security\/advisories\/new$/m)
  assert.match(published, /^Policy: https:\/\/github\.com\/chiragdev1\/ckauth\/blob\/main\/SECURITY\.md$/m)
  assert.doesNotMatch(published, /@|mailto:/)
})
