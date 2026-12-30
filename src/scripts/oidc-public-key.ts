// prints the public half of either oidc signing key (es256 or rsa, found by reading it), as one line of json for
// OIDC_EXTRA_PUBLIC_KEYS (docs/DEPLOYMENT.md, "Changing the OIDC signing key"). the private key comes in on standard input, never as an argument, which would land in
// the shell's history and the process list. nothing of it is ever printed, whatever goes wrong
//
//   local:       pnpm build && node dist/scripts/oidc-public-key.js < key.pem
//   production:  … | docker exec -i ckauth-api-1 node dist/scripts/oidc-public-key.js
import { text } from 'node:stream/consumers'

import { publicJwkOf } from '../app/oidc/keys.js'

if(process.argv.length > 2 || process.stdin.isTTY) {
  console.error('error: send the private key on standard input, for example: oidc-public-key < key.pem')
  process.exitCode = 1
} else {
  try {
    console.log(JSON.stringify(await publicJwkOf(await text(process.stdin))))
  } catch {
    // publicJwkOf fails for one reason only, and the error isn't printed in case that ever changes
    console.error('error: the input is not one ES256 (P-256) or RSA (2048 to 4096 bits, exponent 65537) private key in PKCS #8 PEM format')
    process.exitCode = 1
  }
}
