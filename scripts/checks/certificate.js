// is the live certificate being renewed? caddy renews with a third of its lifetime left, so under a quarter means renewals
// have been failing. a share of the lifetime, not a number of days: let's encrypt's certificates are getting shorter (64
// days from february 2027, 45 from february 2028), and 21 days would fail on a healthy site.
// called by scripts/check-live-certificate.js

// validFrom and validTo are the certificate's own dates, as node gives them
export function checkCertificate({ validFrom, validTo, now = Date.now() }) {
  const from = Date.parse(validFrom)
  const to = Date.parse(validTo)
  if (!(to > from)) return [`the certificate's dates can't be read: from "${validFrom}" to "${validTo}"`]
  const left = to - now
  if (left >= (to - from) / 4) return []
  const days = ms => Math.floor(ms / 86_400_000)
  return [`the certificate ${left > 0 ? `has ${days(left)} of its ${days(to - from)} days left, under a quarter` : 'has expired'} (valid to ${validTo}): caddy is not renewing it`]
}
