import assert from 'node:assert/strict'
import { test } from 'node:test'

import { explainsSurvivor, isKnownFailure, unansweredFindings } from './proof-answers.js'

const explained = [{rule: 'js/missing-rate-limiting', file: 'src/routes.ts', count: 2, why: 'x'}]
const finding = ['high', 'js/missing-rate-limiting', 'src/routes.ts']

test('the explained findings, exactly as many as expected, need no answer', () => {
  assert.deepEqual(unansweredFindings([finding, finding, ['medium', 'js/other', 'src/routes.ts']], explained), {serious: 2, left: 0, wrongCount: []})
})

test('one more of the same kind in the same file does, and so does one fewer', () => {
  assert.equal(unansweredFindings([finding, finding, finding], explained).wrongCount.length, 1)
  assert.equal(unansweredFindings([finding], explained).wrongCount.length, 1)
})

test('another rule or another file is not explained', () => {
  for(const other of [['critical', 'js/sql-injection', 'src/routes.ts'], ['high', 'js/missing-rate-limiting', 'src/other.ts']]) {
    assert.equal(unansweredFindings([finding, finding, other], explained).left, 1)
  }
})

const known = {conditions: ['ChecksRs256'], why: 'es256 only'}
const run = {result: 'FAILED', status: 'FINISHED', trouble: null, failed: [{condition: 'ChecksRs256', message: 'x'}]}

test('a known failure is known only for the condition it names', () => {
  assert.equal(isKnownFailure(run, known), true)
  assert.equal(isKnownFailure({...run, failed: [...run.failed, {condition: 'ChecksIssuer', message: 'x'}]}, known), false)
  assert.equal(isKnownFailure({...run, failed: []}, known), false)
  assert.equal(isKnownFailure(run, undefined), false)
})

test('nor is one that stopped early or lost its browser', () => {
  assert.equal(isKnownFailure({...run, status: 'WAITING'}, known), false)
  assert.equal(isKnownFailure({...run, trouble: 'the browser stopped'}, known), false)
})

test('an explained survivor excuses that change and no wider one on the same line', () => {
  const entry = {file: 'a.ts', line: 'if(a !== b || c)', from: 'a !== b', to: 'false', why: 'x'}
  const mutant = {file: 'a.ts', line: 'if(a !== b || c) {', from: 'a !== b', replacement: 'false'}
  assert.equal(explainsSurvivor(entry, mutant), true)
  for(const other of [{from: 'a !== b || c'}, {from: 'c'}, {replacement: 'true'}, {file: 'b.ts'}]) assert.equal(explainsSurvivor(entry, {...mutant, ...other}), false)
})
