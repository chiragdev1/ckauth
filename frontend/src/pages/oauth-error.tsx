import { Link, useLocation } from 'react-router'
import { oauthErrorCodes, type OauthErrorCode } from '@/lib/oauth.ts'
import { useDocumentTitle } from '@/lib/use-document-title.ts'
import { AuthShell } from '@/components/auth-shell.tsx'
import { BetaBadge, BetaNote } from '@/components/beta-badge.tsx'
import { Button } from '@/components/ui/button.tsx'

// /authorize/error?error=<code>: where sign in with ckauth stops when it isn't safe to send the browser back to the app
// (docs/OIDC.md, rule 5), or the pending request is gone. the code picks fixed text from this list; nothing from the
// url is ever shown, so a crafted link can't put its own words on a ckauth page
const messages: Record<OauthErrorCode | 'unknown', { title: string, body: string }> = {
  invalid_client: {
    title: 'This app can\'t use CKAuth',
    body: 'The site that sent you here isn\'t registered with CKAuth, or its access has been turned off. Nothing was shared with it. Go back to the site and let its owner know.',
  },
  invalid_redirect_uri: {
    title: 'This sign-in link isn\'t safe to finish',
    body: 'The site asked CKAuth to send you to an address it never registered, so CKAuth stopped here instead of sending you somewhere unknown. Nothing was shared. Go back to the site and let its owner know.',
  },
  invalid_request: {
    title: 'This sign-in link doesn\'t work',
    body: 'The site sent a sign-in request CKAuth couldn\'t read, so nothing was shared. Go back to the site and try again. If it keeps happening, let its owner know.',
  },
  temporarily_unavailable: {
    title: 'Too many attempts',
    body: 'There have been a lot of attempts from your network or your account in the last few minutes. Wait about 15 minutes, then try again from the site you came from.',
  },
  server_error: {
    title: 'Something went wrong on our side',
    body: 'CKAuth couldn\'t finish the sign-in. Nothing was shared. Go back to the site you came from and try again in a moment.',
  },
  request_expired: {
    title: 'This sign-in has expired',
    body: 'A sign-in lasts 10 minutes, works once, and only in the browser that started it. Go back to the site you came from and sign in again.',
  },
  invalid_logout: {
    title: 'This sign-out link doesn\'t work',
    body: 'The site sent a sign-out request CKAuth couldn\'t read, so nothing changed. If you\'re signed in to CKAuth, you still are: you can sign out from the menu at the top of this page.',
  },
  unknown: {
    title: 'This sign-in can\'t continue',
    body: 'Go back to the site you came from and sign in again.',
  },
}

export function OauthError() {
  // URLSearchParams, not useSearchParams: the hook would add router code to the home page's first-load bundle
  const params = new URLSearchParams(useLocation().search)
  const error = params.get('error')
  const code = oauthErrorCodes.find(known => known === error) ?? 'unknown'
  const message = messages[code]
  useDocumentTitle(message.title)

  return (
    <AuthShell eyebrow="Sign in with CKAuth" badge={<BetaBadge />} title={message.title} footer={<BetaNote />}>
      <p className="text-sm text-muted-foreground">{message.body}</p>
      <Button asChild variant="outline" className="mt-7 w-full">
        <Link to="/">Go to the CKAuth home page</Link>
      </Button>
    </AuthShell>
  )
}
