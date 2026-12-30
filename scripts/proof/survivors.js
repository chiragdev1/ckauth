// the changes mutation testing made that no test notices, with why each is harmless (docs/specs/07-proof.md, P9). one entry
// per change: the file, a piece of its line, the text that was changed and what it became. all four must match, or an entry for
// one half of a condition would excuse removing all of it. mutation-score.js fails on an entry that no longer applies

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

const oauth = 'src/app/oauth'
export const survivors = [
  // the same answer either way: a pattern given undefined reads the text "undefined"
  {file: `${oauth}/authorize-params.ts`, line: 'const echoState =', from: 'rawState !== undefined', to: 'true', why: 'with no state, both sides give undefined'},
  {file: `${oauth}/authorize-params.ts`, line: "if(nonce !== undefined && !printableValue", from: 'nonce !== undefined', to: 'true', why: '"undefined" is printable, so a missing nonce still passes'},
  {file: `${oauth}/authorize-params.ts`, line: 'if(codeChallenge === undefined ||', from: 'codeChallenge === undefined', to: 'false', why: '"undefined" is not 43 characters, so a missing challenge is still refused'},
  {file: `${oauth}/authorize-params.ts`, line: "givenParam(query, 'scope') ?? ''", from: "''", to: '"Stryker was here!"', why: 'neither text names openid, so both are refused the same'},
  {file: `${oauth}/token-controller.ts`, line: 'if(verifier === undefined ||', from: 'verifier === undefined', to: 'false', why: '"undefined" is shorter than 43 characters, so a missing verifier is still refused'},
  {file: `${oauth}/grant.ts`, line: 'if(startedAt !== undefined &&', from: 'startedAt !== undefined', to: 'true', why: 'a date compared with undefined is never larger or equal'},
  {file: `${oauth}/grant.ts`, line: 'return request.maxAge !== undefined &&', from: 'request.maxAge !== undefined', to: 'true', why: 'undefined * 1000 is not a number, and nothing is larger or equal to that'},
  {file: `${oauth}/token-controller.ts`, line: 'refreshToken !== undefined ? {refresh_token: refreshToken}', from: 'refreshToken !== undefined', to: 'true', why: 'json leaves out a field that is undefined'},
  {file: `${oauth}/redirect-uri.ts`, line: "return match[2] ?? ''", from: "''", to: '"Stryker was here!"', why: 'only compared with itself, and a real path starts with a slash, so it can equal no other'},
  // a second check behind it refuses the same thing
  {file: `${oauth}/token-controller.ts`, line: 'if(redeemed.clientId !== client.id ||', from: 'redeemed.clientId !== client.id', to: 'false', why: "the code's grant id belongs to one app's consent, and grantHolder looks it up with the caller's id: another app's code finds none"},
  {file: `${oauth}/token-controller.ts`, line: 'if(outcome.deadFamily !== undefined)', from: 'outcome.deadFamily !== undefined', to: 'true', why: 'an undefined family reaches the database as null, which equals nothing'},
  {file: `${oauth}/client-auth.ts`, line: "basicCredentials.exec(header)?.[1] ?? ''", from: "''", to: '"Stryker was here!"', why: 'read as base64 it has no colon, so it is refused like the empty one'},
  {file: `${oauth}/client-auth.ts`, line: 'clientId !== undefined && uuidFormat.test(clientId)', from: 'clientId !== undefined', to: 'true', why: '"undefined" is not an id'},
  {file: `${oauth}/app-addresses.ts`, line: "uri.slice(url.host === ''", from: "url.host === ''", to: 'true', why: 'the host is checked already, and its characters and // may stand in a path too'},
  {file: `${oauth}/app-addresses.ts`, line: "places.find((place) => place?.kind === 'mobile')", from: 'place?.kind', to: 'place.kind', why: 'the list holds no undefined once every address has passed'},
  // a select made only for its lock: which columns it reads changes nothing
  {file: `${oauth}/revoke.ts`, line: 'await tx.select({id: usersTable.id})', from: '{id: usersTable.id}', to: '{}', why: 'read for its lock alone'},
  {file: `${oauth}/revoke.ts`, line: 'await tx.select({id: oauthClientsTable.id})', from: '{id: oauthClientsTable.id}', to: '{}', why: 'read for its lock alone'},
  // words nobody is shown
  {file: `${oauth}/grant.ts`, line: "'the authorization code'", from: "'the authorization code'", to: '""', why: "names the row in an internal error that can't happen while the insert works"},
  {file: `${oauth}/issue-tokens.ts`, line: "'the refresh token'", from: "'the refresh token'", to: '""', why: "names the row in an internal error that can't happen while the insert works"},
  {file: 'src/app/oidc/keys.ts', line: "throw new Error('one key exactly')", from: "'one key exactly'", to: '""', why: 'the catch right below replaces it with its own fixed text'},
  {file: 'src/app/oidc/keys.ts', line: "pem.replace(/\\\\n/g, '\\n')", from: "'\\n'", to: '""', why: 'the library drops the line breaks of a pem anyway'},
  {file: 'src/app/oidc/keys.ts', line: "throw new Error('an rsa key of another size or exponent')", from: "'an rsa key of another size or exponent'", to: '""', why: 'both callers catch it and throw their own fixed text'},
  // the trial signature of a key as it loads: made and checked in two lines, with nothing from outside
  {file: 'src/app/oidc/keys.ts', line: "new TextEncoder().encode('ckauth')", from: "'ckauth'", to: '""', why: 'only a text to sign: a damaged key fails on an empty one too'},
  {file: 'src/app/oidc/keys.ts', line: 'await jose.compactVerify(signature, published.verifyKey, {algorithms: [alg]})', from: '{algorithms: [alg]}', to: '{}', why: 'the line above wrote alg into the header itself, so the list can refuse nothing'},
  {file: `${oauth}/id-token-hint.ts`, line: 'if(hint.length > MAX_HINT_LENGTH)', from: 'hint.length > MAX_HINT_LENGTH', to: 'hint.length >= MAX_HINT_LENGTH', why: 'a hint of exactly 4096 characters is refused instead of read. the longest real one is shorter'},
]
