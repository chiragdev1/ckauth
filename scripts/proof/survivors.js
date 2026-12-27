// the changes mutation testing made that no test notices, with why each is harmless (docs/specs/07-proof.md, P9). one entry
// per place: the file, a piece of its line, and the change (left out: any on that line). mutation-score.js fails on an entry
// that no longer applies

// the files that check an app's login, pkce, addresses, signatures and grants: every survivor there is killed or listed below
export const STRICT = [
  'src/app/oauth/client-auth.ts',
  'src/app/oauth/authorize-params.ts',
  'src/app/oauth/redirect-uri.ts',
  'src/app/oauth/app-addresses.ts',
  'src/app/oauth/id-token-hint.ts',
  'src/app/oauth/bearer.ts',
  'src/app/oauth/grant.ts',
  'src/app/oauth/token-controller.ts',
  'src/app/oauth/revoke.ts',
  'src/app/oauth/issue-tokens.ts',
  'src/app/oidc/keys.ts',
]

export const survivors = []
