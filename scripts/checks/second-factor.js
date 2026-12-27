// docs/specs/06-admin-mfa.md, M1: an admin's second factor is set up, shown and replaced only by manage-users, on the server.
// so the file that writes one may be imported by that script alone, only the two may add or remove a row, and nothing else may
// write the secret, under any name.
// used by scripts/check-repo.js; its own tests are second-factor.test.js

const ENROL = 'src/app/auth/utils/enrol-second-factor.ts'
const ALLOWED = 'src/scripts/manage-users.ts'
const SEAL = 'src/app/auth/utils/totp-secret.ts'

// sources: Map of path → text for every src/**/*.ts
export function checkSecondFactorEnrolment(sources) {
  // a renamed file would otherwise pass with nothing checked
  if(!sources.has(ENROL) || !/enrol-second-factor\.js/.test(sources.get(ALLOWED) ?? '')) {
    return [`the second-factor check no longer finds ${ENROL} or its use in ${ALLOWED}: fix scripts/checks/second-factor.js`]
  }
  const failures = []
  for(const [file, source] of sources) {
    if(file !== ALLOWED && /enrol-second-factor(\.js)?['"`]/.test(source)) {
      failures.push(`${file}: only ${ALLOWED} may import enrol-second-factor: a second factor is set up on the server, never through the api (docs/specs/06-admin-mfa.md, M1)`)
    }
    const writes = /\binsert\(\s*userTotpTable\s*\)/.test(source) || /\binsert\s+into\s+["'`]?user_totp\b/i.test(source)
      || (file !== SEAL && /\bsealTotpSecret\b/.test(source))
      || /\bupdate\(\s*userTotpTable\s*\)\s*\.set\(\s*\{[^}]*\bsecret\b/.test(source) || /\bupdate\s+["'`]?user_totp\b/i.test(source)
    if(file !== ENROL && writes) {
      failures.push(`${file}: writes a second factor; that belongs in ${ENROL} alone (docs/specs/06-admin-mfa.md, M1)`)
    }
    // manage-users removes it when an admin is made an ordinary user (M11)
    if(file !== ALLOWED && (/\bdelete\(\s*userTotpTable\s*\)/.test(source) || /\bdelete\s+from\s+["'`]?user_totp\b/i.test(source))) {
      failures.push(`${file}: removes a second factor; only ${ALLOWED} may (docs/specs/06-admin-mfa.md, "It must not")`)
    }
  }
  return failures
}
