// adds up the parts of the mutation run (scripts/proof/stryker.config.js) and decides (docs/specs/07-proof.md, P9): at least
// 90% of the changes caught, and in the files that check an app's login, pkce, addresses, signatures and grants every one
// that wasn't is explained in scripts/proof/survivors.js.
//   node scripts/proof/mutation-score.js <folder with the parts' mutation.json files>
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { explainsSurvivor } from '../checks/proof-answers.js'
import { STRICT, survivors as explained } from './survivors.js'

const folder = process.argv[2]
const reports = readdirSync(folder, { recursive: true }).filter(file => file.endsWith('.json')).map(file => JSON.parse(readFileSync(path.join(folder, file), 'utf8')))
const counts = { caught: 0, survived: 0, timeouts: 0 }
const unexplained = []
const used = new Set()
const seen = new Set()
for(const { files } of reports) {
  for(const [file, { source, mutants }] of Object.entries(files)) {
    seen.add(file)
    const lines = source.split('\n')
    for(const { status, location: { start, end }, replacement, mutatorName } of mutants) {
      if(['CompileError', 'Ignored'].includes(status)) continue
      if(['Killed', 'Timeout', 'RuntimeError'].includes(status)) {
        counts.caught++
        if(status === 'Timeout') {
          counts.timeouts++
          // for a person to read: a handler that never answers belongs here, a slow machine doesn't
          if(STRICT.includes(file)) console.log(`time  ${file}:${start.line}:${start.column} ${mutatorName}  →  ${String(replacement).replace(/\s+/g, ' ').slice(0, 110)}`)
        }
        continue
      }
      counts.survived++
      const line = lines[start.line - 1].trim()
      // the same change again, by the text it changed: line numbers move
      const from = start.line === end.line ? lines[start.line - 1].slice(start.column - 1, end.column - 1) : `${lines[start.line - 1].slice(start.column - 1)}…`
      const known = explained.findIndex(entry => explainsSurvivor(entry, { file, line, from, replacement }))
      if(known !== -1) used.add(known)
      else unexplained.push({ file, start, from, replacement, mutatorName, strict: STRICT.includes(file) })
    }
  }
}

const total = counts.caught + counts.survived
const score = total ? counts.caught / total * 100 : 0
for(const { file, start, from, replacement, mutatorName, strict } of unexplained) {
  console.log(`${strict ? 'FAIL' : 'note'}  ${file}:${start.line}:${start.column} ${mutatorName}: ${from.slice(0, 110)}  →  ${String(replacement).replace(/\s+/g, ' ').slice(0, 110)}`)
}
const stale = explained.filter((_, index) => !used.has(index))
for(const { file, line } of stale) console.log(`FAIL  survivors.js explains one that no longer survives: ${file}: ${line}`)
// every file must have been changed somewhere: a part that crashed leaves none of its own
const all = ['src/app/oauth', 'src/app/oidc'].flatMap(dir => readdirSync(dir).filter(name => name.endsWith('.ts')).map(name => `${dir}/${name}`))
  // a list in "as const", which stryker leaves alone
  .filter(file => file !== 'src/app/oidc/constants.ts')
const absent = [...all, ...STRICT.filter(file => !all.includes(file))].filter(file => !seen.has(file))
for(const file of absent) console.log(`FAIL  ${file} was not mutated`)
const failed = unexplained.filter(({ strict }) => strict).length + stale.length + absent.length
console.log(`${counts.caught} of ${total} changes caught (${score.toFixed(1)}%), ${counts.timeouts} of them by never finishing; ${counts.survived} survived: ${counts.survived - unexplained.length} explained, ${unexplained.length} not, ${unexplained.filter(({ strict }) => strict).length} of those in a file where each must be`)
process.exitCode = failed || score < 90 ? 1 : 0
