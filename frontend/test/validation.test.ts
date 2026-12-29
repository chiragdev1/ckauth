import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { ApiRequestError } from '../src/lib/api.ts'
import { describeError, passwordRequirements, validateCode, validateConfirmation, validateEmail, validateFirstName, validateNewPassword } from '../src/lib/validation.ts'

// the inline errors every form shows; they mirror the api's rules (src/app/auth/models.ts) so mistakes show before a request
describe('field rules', () => {
  test('names: 2 to 45 characters after trimming', () => {
    assert.ok(validateFirstName(''))
    assert.ok(validateFirstName(' A '))
    assert.equal(validateFirstName('Ada'), undefined)
    assert.ok(validateFirstName('a'.repeat(46)))
  })

  test('emails: trimmed, one @, a dot in the domain, at most 254 characters', () => {
    assert.equal(validateEmail('  ada@example.com '), undefined)
    for(const bad of ['', 'ada', 'ada@example', 'a b@example.com', `${'a'.repeat(250)}@x.io`]) {
      assert.ok(validateEmail(bad), bad)
    }
  })

  test('new passwords: 8 to 72 characters, with a letter and a number', () => {
    assert.equal(validateNewPassword('secret12'), undefined)
    for(const bad of ['', 'short1', 'onlyletters', '12345678', `a1${'x'.repeat(71)}`]) {
      assert.ok(validateNewPassword(bad), bad)
    }
    assert.deepEqual(passwordRequirements('abc').map(rule => rule.met), [false, true, false])
  })

  test('the confirmation must match', () => {
    assert.ok(validateConfirmation('', 'secret12'))
    assert.ok(validateConfirmation('secret13', 'secret12'))
    assert.equal(validateConfirmation('secret12', 'secret12'), undefined)
  })
})

describe('sign-in codes', () => {
  test('six digits, with or without the space apps show', () => {
    for(const good of ['123456', '123 456', ' 000000 ']) assert.equal(validateCode(good), undefined, good)
    for(const bad of ['', '   ', '12345', '1234567', '12345a']) assert.ok(validateCode(bad), bad)
  })

  test('the api\'s own words are kept: they say how long to wait, or that codes can\'t be checked', () => {
    for(const [status, code] of [[403, 'MFA_INVALID'], [429, 'MFA_LOCKED'], [503, 'MFA_UNAVAILABLE']] as const) {
      assert.equal(describeError(new ApiRequestError(status, 'the api says so', code)).formError, 'the api says so')
    }
  })
})

describe('describeError', () => {
  test('a 400 lands on the fields it names, in words for people rather than zod\'s text', () => {
    const error = new ApiRequestError(400, 'Invalid input fields: email: Invalid email address, password: Too small: expected string to have >=6 characters')
    assert.deepEqual(describeError(error), { formError: null, fieldErrors: { email: 'Enter a valid email address', password: 'Check your password' } })
  })

  test('keeps the change-password message, which is written for people', () => {
    const error = new ApiRequestError(400, 'Invalid input fields: newPassword: New password must be different from the current password')
    assert.equal(describeError(error).fieldErrors.newPassword, 'New password must be different from the current password')
  })

  test('429, 5xx and a network failure each get their own plain message', () => {
    assert.match(describeError(new ApiRequestError(429, 'Too many requests')).formError ?? '', /Too many attempts/)
    const useNewest = 'Too many requests. Use the newest email we sent, or try again later'
    assert.equal(describeError(new ApiRequestError(429, useNewest)).formError, useNewest)
    assert.match(describeError(new ApiRequestError(502, 'Bad gateway')).formError ?? '', /on our side/)
    assert.match(describeError(new TypeError('fetch failed')).formError ?? '', /Can't reach CKAuth/)
  })

  test('any other api error shows the api\'s own message', () => {
    assert.deepEqual(describeError(new ApiRequestError(409, 'A user with this email already exists')), { formError: 'A user with this email already exists', fieldErrors: {} })
  })
})

test('an app\'s addresses: every wrong one by its place in the list, in the api\'s own words', () => {
  const error = new ApiRequestError(400, 'Invalid input fields: name: Enter the app\'s name, redirectUris.0: Write it exactly like this: https://shop.example/, redirectUris.2: Use https. Only http://127.0.0.1, for apps on this device, may use http, redirectUris: Enter at least one address')
  assert.deepEqual(describeError(error), {formError: null, fieldErrors: {
    name: 'Enter the app\'s name',
    redirectUris: 'Address 1: Write it exactly like this: https://shop.example/\nAddress 3: Use https. Only http://127.0.0.1, for apps on this device, may use http\nEnter at least one address',
  }})
})
