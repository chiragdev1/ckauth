import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { useAuth } from '@/lib/auth.tsx'
import { answerLogoutRequest, getLogoutRequest, type LogoutRequest } from '@/lib/oauth.ts'
import { useDocumentTitle } from '@/lib/use-document-title.ts'
import { AuthShell } from '@/components/auth-shell.tsx'
import { BetaBadge, BetaNote } from '@/components/beta-badge.tsx'
import { Spinner } from '@/components/brand.tsx'
import { AppHost, isolate } from '@/components/oauth-consent.tsx'
import { Button } from '@/components/ui/button.tsx'

// /authorize/logout: where /oauth/logout sends someone who just signed out of an app, to ask whether to sign out of ckauth
// as well. always a question (docs/specs/01-logout.md): any site can send a browser here, and one ckauth sign-in may be
// serving other apps. laid out like the consent screen, picked 20 Dec 2026 over two described rows and a one-button version
export function OauthLogout() {
  // URLSearchParams, not useSearchParams: the hook would add router code to the home page's first-load bundle
  const { search } = useLocation()
  const params = new URLSearchParams(search)
  const { loading, reloadUser } = useAuth()
  const navigate = useNavigate()
  const [request, setRequest] = useState<LogoutRequest | null>(null)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [signOutFailed, setSignOutFailed] = useState(false)
  useDocumentTitle(request && !request.signedInAs ? 'Signed out' : 'Sign out')

  // only once the first /auth/me has settled: it may be renewing the session, which replaces the session cookie. asked in
  // the middle of that, the api would find nobody, and the page would tell someone still signed in that they aren't
  useEffect(() => {
    if(loading) return
    let current = true
    getLogoutRequest(new URLSearchParams(search)).then(found => { if(current) setRequest(found) }, () => { if(current) setFailed(true) })
    return () => { current = false }
  }, [loading, search])

  // "back" after answering can bring this page out of the browser's memory as it was left: the email of someone who has
  // signed out, above disabled buttons. ask again instead
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => { if(event.persisted) window.location.reload() }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [])

  // signing out still works when the check doesn't (it has no rate limit). the page then says so by itself: asking again
  // could fail again, and would tell someone who just signed out that they may not have
  const signOutUnchecked = async () => {
    setPending(true)
    setSignOutFailed(false)
    try {
      await answerLogoutRequest(null, true)
      setFailed(false)
      setRequest({ app: null, signedInAs: null })
      void reloadUser()
    } catch {
      setSignOutFailed(true)
    }
    setPending(false)
  }

  // never claims a result it doesn't have: the person may be on a shared computer
  if(!request) {
    return failed ? (
      <Shell title="We couldn't check your sign-in" note="On a shared computer, sign out.">
        <p className="text-sm text-muted-foreground">You may still be signed in to CKAuth. Sign out now, or wait a moment and try again.</p>
        <div className="mt-7 grid gap-3 min-[22rem]:grid-cols-2">
          <Button variant="outline" onClick={() => window.location.reload()} disabled={pending}>Try again</Button>
          <Button onClick={signOutUnchecked} disabled={pending}>Sign out</Button>
        </div>
        {signOutFailed && <p role="alert" className="mt-5 text-sm text-destructive">That didn't work, and you may still be signed in. Please try again.</p>}
      </Shell>
    ) : <Spinner />
  }

  const answer = async (signOut: boolean) => {
    setPending(true)
    setFailed(false)
    try {
      const redirectTo = await answerLogoutRequest(request.app && params, signOut)
      if(redirectTo) {
        window.location.assign(redirectTo)
        // an address that opens a phone or desktop app leaves this tab as it is, so the page must tell the truth by itself
        setPending(false)
        if(signOut) {
          setRequest({ ...request, signedInAs: null })
          void reloadUser()
        }
      }
      // a full load of this page, which then finds nobody signed in and says so; the buttons stay disabled until then
      else if(signOut) window.location.replace('/authorize/logout')
      else navigate('/dashboard', { replace: true })
    } catch {
      setFailed(true)
      setPending(false)
    }
  }

  const { app, signedInAs } = request
  const error = failed && (
    <p role="alert" className="mt-5 text-sm text-destructive">
      {signedInAs ? 'That didn\'t work, and you may still be signed in. Please try again.' : 'That didn\'t work. Please try again.'}
    </p>
  )

  if(!signedInAs) {
    return (
      <Shell title="You're signed out of CKAuth">
        <p className="text-sm text-muted-foreground">Nobody is signed in to CKAuth in this browser.</p>
        {app
          // an app's name can be 80 characters without a space, so the button grows instead of overflowing
          ? <Button className="mt-7 h-auto min-h-10 w-full whitespace-normal wrap-anywhere" disabled={pending} onClick={() => answer(false)}>{`Back to ${isolate(app.name)}`}</Button>
          : <Button asChild variant="outline" className="mt-7 w-full"><Link to="/">Go to the CKAuth home page</Link></Button>}
        {error}
      </Shell>
    )
  }

  return (
    <Shell
      title="Sign out of CKAuth too?"
      subtitle={app && <span className="wrap-anywhere">You came from <bdi>{app.name}</bdi> (<AppHost host={app.host} />).</span>}
      note="On a shared computer, sign out."
    >
      <p className="text-sm text-muted-foreground">
        You're signed in to CKAuth as <span className="font-medium break-all text-foreground">{signedInAs}</span>. Staying signed in makes your next sign-in quick.
      </p>
      {/* both the same size, so neither answer is harder to give; never autofocused. dom order is the visual order. on the
          narrowest phones the two labels don't fit side by side, so they stack */}
      <div className="mt-7 grid gap-3 min-[22rem]:grid-cols-2">
        <Button variant="outline" onClick={() => answer(false)} disabled={pending}>Stay signed in</Button>
        <Button onClick={() => answer(true)} disabled={pending}>Sign out</Button>
      </div>
      {error}
    </Shell>
  )
}

type ShellProps = Pick<React.ComponentProps<typeof AuthShell>, 'title' | 'subtitle' | 'children'> & { note?: string }

function Shell({ note, ...rest }: ShellProps) {
  return (
    <AuthShell
      eyebrow="Sign in with CKAuth"
      badge={<BetaBadge />}
      footer={<div className="space-y-2">{note && <p>{note}</p>}<BetaNote /></div>}
      {...rest}
    />
  )
}
