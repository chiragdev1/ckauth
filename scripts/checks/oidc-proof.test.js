import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { checkOidcProof, testsIn } from './oidc-proof.js'

const rules = Array.from({ length: 33 }, (_, index) => index + 1)
const cellOf = rule => [26, 33].includes(rule) ? 'Not a test: why' : '`shop: refuses a stranger`'
const oidcWith = (cells = {}) => `
## Security requirements

${rules.map(rule => `${rule}. **Rule.** Text.`).join('\n')}

## How this changes the existing code

## Proof of the rules

| Rule | Code | Test | Result |
|---|---|---|---|
${rules.filter(rule => cells[rule] !== null).map(rule => `| ${rule} | \`src/a.ts\` | ${cells[rule] ?? cellOf(rule)} | Passes |`).join('\n')}

## Next
`
const spec = '# Spec 03\n\n## Pass or fail\n\n| # | Passes when | Fails if |\n|---|---|---|\n| 1 | a | b |\n| 6 | a | b |\n\n## Next\n'
const proofWith = (rows = ['| 03-1 | `e2e/shop: buys` |', '| 03-6 | Not done: needs staging |']) => `# Proof\n\n## Every row of the specs\n\n| Row | Test |\n|---|---|\n${rows.join('\n')}\n\n## Threats\n`
const files = {
  'src/a.ts': '',
  'test/shop.test.ts': 'describe(\'shop\', () => {\n  test(\'refuses a stranger, isn\\\'t fooled\', async () => {\n  })\n})\n',
  'e2e/shop.spec.ts': 'test(\'buys a book\', async ({page}) => {\n})\n',
}
const check = (changes = {}) => checkOidcProof({
  oidc: oidcWith(), proof: proofWith(), specs: new Map([['docs/specs/03-x.md', spec]]), read: file => ({ ...files, ...changes.files })[file] ?? null,
  workflow: '', breaks: rules.map(rule => ({ rule })), ...changes,
})

test('every rule and row with a test that runs: nothing to report', () => {
  assert.deepEqual(check(), [])
})

describe('caught', () => {
  test('a result or a page still waiting for its text', () => {
    assert.equal(check({ oidc: oidcWith().replace('| Passes |', '| {P5} |') }).length, 1)
    assert.equal(check({ proof: `${proofWith()}\n{{GATES}}\n` }).length, 1)
  })

  const rewrite = source => ({ files: { 'test/shop.test.ts': source } })
  const cases = [
    ['a rule missing from the table', { oidc: oidcWith({ 7: null }) }, /^rule 7 is missing from/],
    ['a rule without a test', { oidc: oidcWith({ 7: 'Reviewed by hand' }) }, /^rule 7 names no test$/],
    ['a test that was renamed or deleted', { oidc: oidcWith({ 7: '`shop: refuses a thief`' }) }, /^rule 7: test\/shop\.test\.ts has no test called "refuses a thief"$/],
    ['a file that is gone', { oidc: oidcWith({ 7: '`shops: x`' }) }, /^rule 7: test\/shops\.test\.ts doesn't exist$/],
    ['a rule that quietly says "not a test"', { oidc: oidcWith({ 7: 'Not a test: too hard' }) }, /^rule 7 names no test$/],
    ['an exception that doesn\'t say so', { oidc: oidcWith({ 26: '`shop: refuses a stranger`' }) }, /^rule 26: say "Not a test/],
    ['a rule nobody broke', { breaks: rules.filter(rule => rule !== 7).map(rule => ({ rule })) }, /^rule 7 has no deliberate break/],
    ['a spec row missing from the table', { proof: proofWith(['| 03-6 | Not done: needs staging |']) }, /^03-1 is missing from/],
    ['a row no spec has', { proof: proofWith(['| 03-1 | `e2e/shop: buys` |', '| 03-2 | `e2e/shop: buys` |', '| 03-6 | Not done: x |']) }, /^docs\/OIDC-PROOF\.md has 03-2/],
    ['a threat that names a test that doesn\'t exist', { proof: `${proofWith()}\n| T1 | \`shop: refuses a thief\` |\n` }, /has no test called "refuses a thief"/],
    ['test.skip', rewrite('test.skip(\'refuses a stranger\', () => {\n})\n'), /is skipped, which is not a pass: test\.skip$/],
    ['test.todo', rewrite('test.todo(\'refuses a stranger\')\n'), /is skipped/],
    ['a skip option', rewrite('test(\'refuses a stranger\', {skip: true}, () => {\n})\n'), /is skipped/],
    ['a skipped group', rewrite('describe.skip(\'x\', () => {\n  test(\'refuses a stranger\', () => {\n  })\n})\n'), /is skipped/],
    ['a test that skips itself', rewrite('test(\'refuses a stranger\', (t) => {\n  t.skip()\n})\n'), /is skipped/],
    ['a tool that is missing, and no workflow brings', rewrite('describe(\'x\', { skip: missing && \'no caddy (set CADDY_BIN)\' }, () => {\n  test(\'refuses a stranger\', () => {\n  })\n})\n'), /is skipped/],
    ['rules that can no longer be read', { oidc: oidcWith().replace('## Security requirements', '## Rules') }, /^read only 0 rules/],
    ['a spec whose rows can no longer be read', { specs: new Map([['docs/specs/03-x.md', '# Spec']]) }, /no numbered "Pass or fail" row/],
  ]
  for(const [name, changes, expected] of cases) {
    test(name, () => {
      const failures = check(changes)
      assert.ok(failures.some(failure => expected.test(failure)), JSON.stringify(failures))
    })
  }
})

test('a test skipped only where a tool is missing counts when the workflow brings the tool', () => {
  const source = 'describe(\'x\', { skip: missing && \'no caddy (set CADDY_BIN)\' }, () => {\n  test(\'refuses a stranger\', () => {\n  })\n})\ntest(\'after the group\', () => {\n})\n'
  assert.deepEqual(check({ files: { 'test/shop.test.ts': source }, workflow: 'env:\n  CADDY_BIN: /usr/bin/caddy\n' }), [])
  assert.deepEqual(testsIn(source).map(({ skip }) => skip !== null), [true, false])
})

test('titles from a table of cases, and with a value in them', () => {
  const source = 'const cases = [\n  [\'plain pkce\', 1],\n]\nfor(const [name] of cases) {\n  test(name, () => {\n  })\n}\ntest(`${uri}: asks again`, () => {\n})\n'
  assert.deepEqual(testsIn(source).map(({ title }) => title), ['${uri}: asks again', 'plain pkce'])
})
