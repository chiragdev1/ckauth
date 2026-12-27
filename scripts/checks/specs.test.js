import assert from 'node:assert/strict'
import { test } from 'node:test'

import { checkSpecs } from './specs.js'

const check = text => checkSpecs(new Map([['docs/specs/09-x.md', text]]))
const built = '# Spec 09\n\n**Built:** 1 Jan 2027\n\n'

test('a built spec with its lessons and an unbuilt one with its answers pass', () => {
  assert.deepEqual(check(`${built}## What building it taught\n\n- One thing.\n`), [])
  assert.deepEqual(check('# Spec 09\n\n## Carried forward\n\n| From | So here |\n'), [])
})

test('a missing or empty section fails, and the other kind doesn\'t count', () => {
  for(const text of [built, `${built}## Carried forward\n\n- x\n`, `${built}## What building it taught\n`, `${built}## What building it taught\n\n## Next\n`]) {
    assert.match(check(text).join(), /is built, so it needs a "## What building it taught"/)
  }
  for(const text of ['# Spec 09\n', '# Spec 09\n\n## What building it taught\n\n- x\n', '# Spec 09\n\n## Carried forward\n\n']) {
    assert.match(check(text).join(), /isn't built yet, so it needs a "## Carried forward"/)
  }
})

test('no specs at all is a failure, not a pass', () => {
  assert.equal(checkSpecs(new Map()).length, 1)
})
