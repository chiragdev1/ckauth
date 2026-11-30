import { useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { api, ApiRequestError } from '@/lib/api.ts'
import { useAuth } from '@/lib/auth.tsx'
import { useForm } from '@/lib/use-form.ts'
import { validateEmail, validateExistingPassword } from '@/lib/validation.ts'
import { AuthShell } from '@/components/auth-shell.tsx'
import { FormAlert, PasswordField, TextField } from '@/components/form.tsx'
import { Button } from '@/components/ui/button.tsx'
import { ResendEmail } from '@/components/resend-email.tsx'
import { useDocumentTitle } from '@/lib/use-document-title.ts'
import { continuePendingRequest, pageAfterFailure } from '@/lib/oauth.ts'
import { pendingRequestId } from '@/lib/oauth-request-id.ts'
import { OauthSignInBadge, OauthSignInNote } from '@/components/oauth-sign-in.tsx'

export function SignIn() {
  useDocumentTitle('Sign in')

  const navigate = useNavigate()
  const location = useLocation()
  const { user, reloadUser, sessionEnded } = useAuth()
  const state = location.state as { notice?: string, from?: string } | null
  // a step of sign in with ckauth: /authorize saved the app's request and sent only its id (never a url, so this page
  // can't be made to redirect anywhere). GuestOnly lets a signed-in person through when the app asked them to sign in again
  // URLSearchParams, not useSearchParams: the hook would add router code to the home page's first-load bundle
  const continueId = pendingRequestId(new URLSearchParams(location.search).get('continue'))
  // set when the password was right but the email isn't confirmed, so the resend button knows where to send
  const [unverifiedEmail, setUnverifiedEmail] = useState<string | null>(null)

  const form = useForm({
    initial: { email: '', password: '' },
    validate: { email: validateEmail, password: validateExistingPassword },
    submit: async values => {
      setUnverifiedEmail(null)
      // signing in again while signed in (an app's prompt=login, or another account): the api replaces this browser's
      // session once the password is right, so a wrong one leaves the person signed in as before
      try {
        await api('/auth/sign-in', { method: 'POST', body: { email: values.email.trim(), password: values.password } })
      } catch (caught) {
        // 403 = right password, unverified email; the api has already re-sent the link if the old one expired
        if(caught instanceof ApiRequestError && caught.status === 403) {
          setUnverifiedEmail(values.email.trim())
          throw new Error('Your email isn\'t verified yet. We\'ve sent a fresh link if the last one expired, so check your inbox.')
        }
        // the api can't say which half was wrong without revealing who has an account, and neither should we
        if(caught instanceof ApiRequestError && caught.status === 401) {
          throw new Error('That email and password don\'t match. Check both and try again.')
        }
        throw caught
      }
      if(continueId) {
        // the api decides what follows: the consent screen, or straight back to an app already allowed. a full
        // navigation either way, so the button stays on "signing in" until the page unloads
        try {
          window.location.assign(await continuePendingRequest(continueId))
        } catch (caught) {
          // the sign-in itself worked, so the header must show who is signed in now before the error page appears
          await reloadUser()
          navigate(pageAfterFailure(caught instanceof ApiRequestError ? caught.status : undefined, continueId), { replace: true })
        }
        return
      }
      await reloadUser()
      navigate(state?.from ?? '/dashboard', { replace: true })
    },
  })

  return (
    <AuthShell
      eyebrow={continueId ? 'Sign in with CKAuth' : 'Sign in'}
      badge={continueId ? <OauthSignInBadge /> : undefined}
      title="Welcome back"
      subtitle={continueId ? 'Sign in to continue to the site that sent you here.' : 'Sign in to continue to your dashboard.'}
      footer={continueId
        ? <div className="space-y-2 text-left"><p>New here? <Link to="/sign-up" className="font-medium text-primary hover:underline">Create an account</Link>, then go back to the site and sign in again.</p><OauthSignInNote /></div>
        : <>New here? <Link to="/sign-up" className="font-medium text-primary hover:underline">Create an account</Link></>}
    >
      <form ref={form.formRef} onSubmit={form.onSubmit} noValidate className="space-y-5">
        {state?.notice && !form.formError && <FormAlert kind="success">{state.notice}</FormAlert>}
        {sessionEnded && !state?.notice && !form.formError && (
          <FormAlert kind="info">You've been signed out on this device. That happens when you sign it out from another device, change your password, or haven't used it for a day. Sign in again to continue.</FormAlert>
        )}
        {continueId && user && !form.formError && (
          <FormAlert kind="info">The site asked you to confirm it's you, so enter your password again. You're signed in as {user.email}; you can also sign in to a different account.</FormAlert>
        )}
        {form.formError && <FormAlert kind="error">{form.formError}</FormAlert>}
        {/* sign-in itself sends a link when the last one has expired, so the countdown starts as if one was just sent */}
        {unverifiedEmail && form.formError && <ResendEmail email={unverifiedEmail} />}
        <TextField label="Email" type="email" inputMode="email" autoComplete="email" placeholder="you@example.com" error={form.errors.email} {...form.register('email')} />
        <PasswordField
          label="Password"
          autoComplete="current-password"
          error={form.errors.password}
          action={<Link to="/forgot-password" className="text-[0.8rem] font-medium text-primary hover:underline">Forgot password?</Link>}
          {...form.register('password')}
        />
        <Button type="submit" size="lg" disabled={form.pending} className="w-full">
          {form.pending ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>
    </AuthShell>
  )
}
