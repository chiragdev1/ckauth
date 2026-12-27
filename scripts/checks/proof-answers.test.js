import assert from 'node:assert/strict'
import { test } from 'node:test'

import { explainsSurvivor, findingsIn, isKnownFailure, unansweredFindings } from './proof-answers.js'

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

// the shape codeql writes: the queries' rules sit in an extension, the results name them by id
const sarif = (results, rules) => ({runs: [{tool: {driver: {name: 'CodeQL'}, extensions: [{rules: []}, {rules}]}, results}]})
const rule = (id, score) => ({id, properties: score === undefined ? {} : {'security-severity': score}})
const result = (ruleId, uri) => ({ruleId, locations: [{physicalLocation: {artifactLocation: {uri}}}]})

test('a sarif file gives each result its severity, rule and file', () => {
  const rules = [rule('js/top', '9.0'), rule('js/high', '7.0'), rule('js/under', '6.9'), rule('js/style')]
  const found = findingsIn(sarif(rules.map(each => result(each.id, 'src/a.ts')), rules))
  assert.deepEqual(found, [['critical', 'js/top', 'src/a.ts'], ['high', 'js/high', 'src/a.ts'], ['other', 'js/under', 'src/a.ts'], ['other', 'js/style', 'src/a.ts']])
  assert.deepEqual(unansweredFindings(found, [{rule: 'js/high', file: 'src/a.ts', count: 1, why: 'x'}]).left, 1)
})

test('counts are by rule and file, over a sarif file\'s results', () => {
  const rules = [rule('js/missing-rate-limiting', '7.5')]
  const found = findingsIn(sarif([result(rules[0].id, 'src/routes.ts'), result(rules[0].id, 'src/routes.ts')], rules))
  assert.deepEqual(unansweredFindings(found, explained), {serious: 2, left: 0, wrongCount: []})
})

test('a sarif file that can\'t be judged fails, without naming anything', () => {
  for(const [file, message] of [
    [{runs: []}, /no analysis/],
    [sarif([], []), /no analysis/],
    [{runs: [{tool: {driver: {rules: [rule('js/a', '8')]}}}]}, /no analysis/],
    [sarif([result('js/secret-rule', 'src/secret.ts')], [rule('js/a', '8')]), /^[^:]*does not describe$/],
  ]) {
    assert.throws(() => findingsIn(file), error => message.test(error.message) && !error.message.includes('secret'))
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
