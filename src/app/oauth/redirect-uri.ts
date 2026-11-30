// rule 6 (docs/OIDC.md): a request's redirect uri must be one the app registered, character for character, never a
// prefix or a pattern. the one exception, which rfc 8252 §7.3 requires (approved 25 nov 2026):
// a native app's loopback redirect, registered as http://127.0.0.1…, may arrive on any port, because the app picks a free
// one each time it runs. scheme, host, path and query still match exactly; localhost, other loopback addresses and
// https://127.0.0.1 never get it
const loopbackRedirect = /^http:\/\/127\.0\.0\.1(?::([1-9][0-9]{0,4}))?(\/[^#]*)?$/

// the part of a loopback redirect after the port (path and query, exactly as sent), or null for any other uri. no url
// parser: one would normalise the path (/a/../cb is /cb to it), and the comparison has to be on the text as sent
function loopbackPathAndQuery(uri: string) {
  const match = loopbackRedirect.exec(uri)
  if(!match || Number(match[1] ?? 80) > 65535) {
    return null
  }
  return match[2] ?? ''
}

export function isRegisteredRedirectUri(registered: readonly string[], requested: string) {
  if(registered.includes(requested)) {
    return true
  }
  const requestedPath = loopbackPathAndQuery(requested)
  return requestedPath !== null && registered.some((uri) => loopbackPathAndQuery(uri) === requestedPath)
}
