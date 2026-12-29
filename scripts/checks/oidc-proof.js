// every security rule of docs/OIDC.md and every "Pass or fail" row of specs 01 to 06 and 09 names a test that exists and runs
// (docs/specs/07-proof.md, P1). the tables are "Proof of the rules" in docs/OIDC.md and "Every row of the specs" in
// docs/OIDC-PROOF.md. called by scripts/check-repo.js; that each test can fail is scripts/proof/breaks.js's job

// what no test can reach, with why. each must say "Not a test:" or "Not done:" in its table, so it can't pass for a tested one
export const WITHOUT_A_TEST = new Map([
  ['rule 26', 'the conformance suite is itself the evidence'],
  ['rule 33', 'code can\'t read whether the privacy policy names an app'],
  ['03-6', 'needs staging'],
])

// `session: a title` is test/session.test.ts, `e2e/x: …` is e2e/x.spec.ts and `checks/x: …` is scripts/checks/x.test.js
export function fileOf(name) {
  if(name.startsWith('e2e/')) return `${name}.spec.ts`
  if(name.startsWith('checks/')) return `scripts/${name}.test.js`
  return `test/${name}.test.ts`
}

const literal = String.raw`'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|\`((?:[^\`\\]|\\.)*)\``
const call = new RegExp(String.raw`^(\s*)(test|it|describe)((?:\.\w+)*)\((?:${literal}|(\w+)\b)(.*)$`)
const tableRow = new RegExp(String.raw`^\s*\[(?:${literal}),`)
const unescape = text => text.replace(/\\(.)/g, '$1')

// the tests of one file: [{title, skip}]. skip is null for one that always runs, else what stops it. read by line, as this
// repo writes them (one call per line, closed at its own indent). a title held in a variable comes from the file's table
// of cases, whose rows start with it
export function testsIn(source) {
  const tests = []
  const fromTable = []
  let groups = []
  let current = null
  let usesTable = false
  for(const line of source.split('\n')) {
    const indent = line.match(/^\s*/)[0].length
    if(/^\s*\}\)/.test(line)) groups = groups.filter(group => group.indent < indent)
    const found = call.exec(line)
    if(!found) {
      const row = tableRow.exec(line)
      if(row) fromTable.push(unescape(row[1] ?? row[2] ?? row[3]))
      // a test that skips itself half-way (playwright's test.skip(condition), node's t.skip())
      if(current && /\b(?:test|t|it)\.(?:skip|fixme|todo)\(/.test(line)) current.skip ??= line.trim()
      continue
    }
    const [, , kind, modifiers, single, double, template, variable, rest] = found
    const option = /\{\s*(?:skip|todo)\b[^}]*\}/.exec(rest)?.[0]
    const skip = /\.(?:skip|todo|fixme)\b/.test(modifiers) ? `${kind}${modifiers}` : option ?? null
    if(kind === 'describe') {
      // playwright's test.describe is written test.describe(…), which the pattern reads as kind "test"
      groups.push({ indent, skip })
      current = null
      continue
    }
    if(/\.(?:describe|slow|use|extend|beforeEach|afterEach)\b/.test(modifiers)) continue
    const title = single ?? double ?? template
    current = { title: title === undefined ? null : unescape(title), skip: skip ?? groups.find(group => group.skip)?.skip ?? null }
    if(title === undefined) usesTable ||= variable !== undefined
    else tests.push(current)
  }
  return usesTable ? [...tests, ...fromTable.map(title => ({ title, skip: null }))] : tests
}

// the rows under a heading, each as its cells. a "|" inside a cell is written \|
function rowsUnder(text, heading) {
  const start = text.indexOf(`\n${heading}\n`)
  if(start === -1) return []
  const section = text.slice(start + heading.length + 2)
  const level = heading.match(/^#+/)[0].length
  const end = section.search(new RegExp(`^#{1,${level}} `, 'm'))
  return (end === -1 ? section : section.slice(0, end)).split('\n')
    .filter(line => line.startsWith('| '))
    .map(line => line.slice(1, line.lastIndexOf('|')).split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|')))
}

const references = cell => [...cell.matchAll(/`((?:e2e\/|checks\/)?[\w-]+): ([^`]+)`/g)].map(([, name, title]) => ({ name, title }))

// oidc, proof: the two documents. specs: Map of path → text. read: path → text, or null when there is no such file.
// workflow: the proof workflow, which runs what is skipped where a tool is missing. breaks: scripts/proof/breaks.js's list
export function checkOidcProof({ oidc, proof, specs, read, workflow, breaks }) {
  const failures = []
  for(const [name, text] of [['OIDC.md', oidc], ['OIDC-PROOF.md', proof]]) {
    if(/\{\{\w+\}\}/.test(text)) failures.push(`docs/${name} still has a {{placeholder}} to fill in`)
  }
  const cache = new Map()
  const testsOf = file => {
    if(!cache.has(file)) {
      const source = read(file)
      cache.set(file, source === null ? null : testsIn(source))
    }
    return cache.get(file)
  }

  const checkCell = (id, cell) => {
    if(WITHOUT_A_TEST.has(id)) {
      if(!/^Not (?:a test|done): \S/.test(cell)) failures.push(`${id}: say "Not a test: …" or "Not done: …" (${WITHOUT_A_TEST.get(id)})`)
      return
    }
    const named = references(cell)
    if(named.length === 0) failures.push(`${id} names no test`)
    for(const { name, title } of named) {
      const file = fileOf(name)
      const tests = testsOf(file)
      if(tests === null) { failures.push(`${id}: ${file} doesn't exist`); continue }
      const matching = tests.filter(test => test.title.includes(title))
      if(matching.length === 0) { failures.push(`${id}: ${file} has no test called "${title}"`); continue }
      for(const { title: full, skip } of matching.filter(test => test.skip !== null)) {
        // skipped only where a tool is missing: it counts if the proof workflow names the setting that brings the tool
        const setting = /\(set (\w+)\)/.exec(skip)?.[1]
        if(!setting || !new RegExp(`^\\s*${setting}: `, 'm').test(workflow)) failures.push(`${id}: "${full}" (${file}) is skipped, which is not a pass: ${skip}`)
      }
    }
  }

  const rules = [...oidc.slice(oidc.indexOf('\n## Security requirements\n'), oidc.indexOf('\n## How this changes the existing code\n')).matchAll(/^(\d+)\. \*\*/gm)].map(([, number]) => number)
  const proved = new Map()
  for(const [number, code, tests, result] of rowsUnder(oidc, '## Proof of the rules').filter(([first]) => /^\d+$/.test(first))) {
    if(proved.has(number)) failures.push(`rule ${number} is in the proof table twice`)
    proved.set(number, tests)
    checkCell(`rule ${number}`, tests ?? '')
    for(const [, file] of (code ?? '').matchAll(/`([\w./-]+\.\w+)`/g)) {
      if(read(file) === null) failures.push(`rule ${number}: ${file} doesn't exist`)
    }
    if(!/`[\w./-]+\.\w+`/.test(code ?? '')) failures.push(`rule ${number} names no code`)
    if(!result || /\{/.test(result)) failures.push(`rule ${number} has no result`)
    if(!WITHOUT_A_TEST.has(`rule ${number}`) && !breaks.some(({ rule }) => rule === Number(number))) failures.push(`rule ${number} has no deliberate break in scripts/proof/breaks.js, so nobody saw its test fail`)
  }
  // an empty list would pass without checking anything: a renamed heading must fail here
  if(rules.length < 33) failures.push(`read only ${rules.length} rules from docs/OIDC.md: the parser no longer matches (scripts/checks/oidc-proof.js)`)
  for(const number of rules) if(!proved.has(number)) failures.push(`rule ${number} is missing from "Proof of the rules" in docs/OIDC.md`)
  for(const number of proved.keys()) if(!rules.includes(number)) failures.push(`"Proof of the rules" has a rule ${number}, which docs/OIDC.md doesn't`)

  const expected = [...specs].flatMap(([file, text]) => {
    const rows = rowsUnder(text, '## Pass or fail').map(([first]) => first).filter(first => /^\d+$/.test(first))
    if(rows.length === 0) failures.push(`${file}: no numbered "Pass or fail" row was found`)
    return rows.map(row => `${file.match(/(\d\d)-/)[1]}-${row}`)
  })
  const covered = new Set()
  for(const [id, tests] of rowsUnder(proof, '## Every row of the specs').filter(([first]) => /^\d\d-\d+$/.test(first))) {
    if(covered.has(id)) failures.push(`${id} is in docs/OIDC-PROOF.md twice`)
    covered.add(id)
    if(!expected.includes(id)) failures.push(`docs/OIDC-PROOF.md has ${id}, which no spec does`)
    checkCell(id, tests ?? '')
  }
  if(expected.length === 0) failures.push('no spec row was read at all (scripts/checks/oidc-proof.js)')
  for(const id of expected) if(!covered.has(id)) failures.push(`${id} is missing from "Every row of the specs" in docs/OIDC-PROOF.md`)

  // the threat model and the checklists name tests too, in the same form
  const elsewhere = proof.replace(/\n## Every row of the specs\n[\s\S]*?(?=\n## )/, '')
  for(const { name, title } of references(elsewhere)) checkCell(`docs/OIDC-PROOF.md (${name})`, `\`${name}: ${title}\``)
  return failures
}
