// decides which results of the outside checkers in scripts/proof/ still need an answer. kept apart from them, so it has tests of
// its own (proof-answers.test.js): a rule that lets too much through would look like a pass

// codeql. findings: [severity, rule, file]. explained: {rule, file, count, why}. the count is exact: one more finding of the
// same kind in the same file is a new one, and one fewer means the entry is out of date
export function unansweredFindings(findings, explained) {
  const serious = findings.filter(([severity]) => ['high', 'critical'].includes(severity))
  const left = serious.filter(([, rule, file]) => !explained.some(each => each.rule === rule && each.file === file)).length
  const wrongCount = explained.filter(({rule, file, count}) => serious.filter(each => each[1] === rule && each[2] === file).length !== count)
  return {serious: serious.length, left, wrongCount}
}

// the conformance suite. a result is a known failure only if every condition that failed is one the entry names, and the test
// came to its end: {conditions, why}
export function isKnownFailure({result, status, trouble, failed}, known) {
  return Boolean(known) && result === 'FAILED' && ['FINISHED', 'INTERRUPTED'].includes(status) && !trouble
    && failed.length > 0 && failed.every(({condition}) => known.conditions.includes(condition))
}

// mutation testing. an explained survivor is one exact change: {file, line, from, to, why}
export function explainsSurvivor(entry, {file, line, from, replacement}) {
  return entry.file === file && line.includes(entry.line) && entry.from === from && entry.to === replacement
}
