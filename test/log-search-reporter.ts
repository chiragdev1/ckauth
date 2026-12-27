// reads every line the whole test run writes, stdout and stderr, and fails when one has the shape of a secret or an email
// (docs/specs/07-proof.md, P14). used by scripts/proof/log-search.js in place of the quiet reporter. what it finds is named by
// kind, file and message only: this prints in a public log
import type { TestEvent } from 'node:test/reporters'

import { findSecrets } from './secret-shapes.ts'

export default async function * logSearch(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const output = new Map<string, string>()
  let failed = 0
  for await (const event of source) {
    if(event.type === 'test:stdout' || event.type === 'test:stderr') {
      const file = `${event.data.file?.replace(/^.*\/test\//, 'test/')} ${event.type.slice(5)}`
      output.set(file, (output.get(file) ?? '') + event.data.message)
    }
    if(event.type === 'test:fail') {
      failed++
      yield `✖ ${event.data.name}\n`
    }
  }

  let lines = 0
  const found = new Map<string, number>()
  for(const [file, text] of output) {
    for(const line of text.split('\n').filter(Boolean)) {
      lines++
      for(const kind of findSecrets(line)) {
        const message = /"msg":"([a-z ,.]+)"/.exec(line)?.[1] ?? 'not a log line'
        const what = `${kind.replace(/, on line 1$/, '')} in "${message}" (${file})`
        found.set(what, (found.get(what) ?? 0) + 1)
      }
    }
  }
  for(const [what, times] of found) yield `FOUND ${what}, ${times} times\n`
  yield `searched ${lines} lines of ${output.size} outputs: ${found.size} kinds of secret found, ${failed} tests failed\n`
}
