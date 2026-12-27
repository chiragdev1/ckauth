// what must never be in a log line, by its shape (docs/specs/07-proof.md, P14). used by oidc-log-search.test.ts on lines whose
// values are known, and by log-search-reporter.ts on every line the whole test run writes
const shapes: [name: string, shape: RegExp][] = [
  // codes, refresh tokens, email links and hashes of them are all 32 bytes as hex
  ['a client secret', /ckauth_secret_\w+/g],
  ['a code, token or hash', /(?<![0-9a-f_])[0-9a-f]{64}(?![0-9a-f])/gi],
  ['a signed token', /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----|\\?"d\\?":\s*\\?"/g],
  ['an authenticator secret', /otpauth:\/\//g],
  ['a password in an address', /[a-z][a-z0-9+.-]*:\/\/[^\s/:@"]*:[^\s/@"]+@/gi],
  ['a parameter that carries one', /[?&"\s](?:code|state|nonce|id_token_hint|access_token|refresh_token|code_verifier|code_challenge|client_secret|token)=[^\s&"]/g],
  // not a package in a stack trace: pino@10.4.0 has a digit after the @
  ['an email', /(?<![:/\w.+-][^\s"@]*:)[\w.+-]+@[a-z][\w-]*(?:\.[\w-]+)*\.[a-z]{2,}/gi],
]

// what was found, by kind and place only: the report must not repeat the secret it found
export function findSecrets(text: string) {
  return shapes.flatMap(([name, shape]) => [...text.matchAll(shape)].map(({index}) => `${name}, on line ${text.slice(0, index).split('\n').length}`))
}
