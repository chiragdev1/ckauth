import { BetaBadge, BetaNote } from '@/components/beta-badge.tsx'

// the sign-in page is shared with plain ckauth sign-in; when it's a step of sign in with ckauth (/sign-in?continue=…) it
// carries the beta label and its note like every other oidc page, through these (scripts/checks/beta-badge.js)
export function OauthSignInBadge() {
  return <BetaBadge />
}

export function OauthSignInNote() {
  return <BetaNote />
}
