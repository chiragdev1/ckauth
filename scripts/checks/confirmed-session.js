// an admin's confirmation is written in one place, replaceConfirmedSession (src/app/auth/utils/sessions.ts), which puts it on
// a new session.
// called by check-repo.js

const WRITTEN_IN = 'src/app/auth/utils/sessions.ts'

// what stands between the brackets of every .set(…) and .values(…), whatever is nested in it
function writesIn(source) {
  return [...source.matchAll(/\.(?:set|values)\(/g)].map(({ index, 0: call }) => {
    const start = index + call.length
    let depth = 1
    let end = start
    while (end < source.length && depth > 0) {
      if (source[end] === '(') depth += 1
      if (source[end] === ')') depth -= 1
      end += 1
    }
    return source.slice(start, end)
  })
}

// files: path to source, for everything in src/. reading the column is fine anywhere
export function checkConfirmedSession(files) {
  const writers = Object.entries(files)
    .filter(([, source]) => writesIn(source).some(write => /\breauthenticatedAt\b/.test(write)))
    .map(([file]) => file)
  const failures = writers.filter(file => file !== WRITTEN_IN)
    .map(file => `${file}: writes reauthenticatedAt. an admin's confirmation goes through replaceConfirmedSession() (${WRITTEN_IN})`)
  // renamed or moved: the check would pass without looking at anything
  if (!writers.includes(WRITTEN_IN)) {
    failures.push(`no write of reauthenticatedAt found in ${WRITTEN_IN}: the check that it is written only there no longer works (scripts/checks/confirmed-session.js)`)
  }
  return failures
}
