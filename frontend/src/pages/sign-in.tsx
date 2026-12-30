import { useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { api, ApiRequestError } from '@/lib/api.ts'
import { useAuth } from '@/lib/auth.tsx'
import { useForm } from '@/lib/use-form.ts'
import { validateCode, validateEmail, validateExistingPassword } from '@/lib/validation.ts'
import { AuthShell } from '@/components/auth-shell.tsx'
import { CodeField, FormAlert, PasswordField, TextField } from '@/components/form.tsx'
import { Button } from '@/components/ui/button.tsx'
import { ResendEmail } from '@/components/resend-email.tsx'
import { useDocumentTitle } from '@/lib/use-document-title.ts'
import { continuePendingRequest, pageAfterFailure } from '@/lib/oauth.ts'
import { pendingRequestId } from '@/lib/oauth-request-id.ts'
import { OauthSignInBadge, OauthSignInNote } from '@/components/oauth-sign-in.tsx'

type Credentials = { email: string, password: string }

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

  // the password was right and the account also needs a code: kept in memory only, to be sent again with it
  const [awaitingCode, setAwaitingCode] = useState<Credentials | null>(null)

  async function finishSignIn() {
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
  }

  const form = useForm({
    initial: { email: '', password: '' },
    validate: { email: validateEmail, password: validateExistingPassword },
    submit: async values => {
      setUnverifiedEmail(null)
      const credentials = { email: values.email.trim(), password: values.password }
      // signing in again while signed in (an app's prompt=login, or another account): the api replaces this browser's
      // session once the password is right, so a wrong one leaves the person signed in as before
      try {
        await api('/auth/sign-in', { method: 'POST', body: credentials })
      } catch (caught) {
        if(caught instanceof ApiRequestError && caught.code === 'MFA_REQUIRED') {
          setAwaitingCode(credentials)
          return
        }
        // any other 403 = right password, unverified email; the api has already re-sent the link if the old one expired
        if(caught instanceof ApiRequestError && caught.status === 403) {
          setUnverifiedEmail(credentials.email)
          throw new Error('Your email isn\'t verified yet. We\'ve sent a fresh link if the last one expired, so check your inbox.')
        }
        // the api can't say which half was wrong without revealing who has an account, and neither should we
        if(caught instanceof ApiRequestError && caught.status === 401) {
          throw new Error('That email and password don\'t match. Check both and try again.')
        }
        throw caught
      }
      await finishSignIn()
    },
  })

  function askForPasswordAgain(message?: string) {
    setAwaitingCode(null)
    form.reset()
    form.setFormError(message ?? null)
  }

  if(awaitingCode) {
    return (
      <AuthShell
        eyebrow={continueId ? 'Sign in with CKAuth' : 'Sign in'}
        badge={continueId ? <OauthSignInBadge /> : undefined}
        title="Enter your code"
        subtitle="Your password is right. This account also needs the code your authenticator app shows now."
        footer={<button type="button" onClick={() => askForPasswordAgain()} className="font-medium text-primary hover:underline">Use a different account</button>}
      >
        <CodeForm credentials={awaitingCode} onSignedIn={finishSignIn} onPasswordRefused={askForPasswordAgain} />
      </AuthShell>
    )
  }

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
          <FormAlert kind="info">You've been signed out on this device. That happens when you sign it out from another device, change or reset your password, haven't used it for 7 days, or when we end a session to protect your account. Sign in again to continue.</FormAlert>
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

// the second step, for an admin's account: the same request again, now with the code. nothing is half signed in meanwhile
function CodeForm({ credentials, onSignedIn, onPasswordRefused }: { credentials: Credentials, onSignedIn: () => Promise<void>, onPasswordRefused: (message: string) => void }) {
  const form = useForm({
    initial: { code: '' },
    validate: { code: validateCode },
    submit: async values => {
      try {
        await api('/auth/sign-in', { method: 'POST', body: { ...credentials, code: values.code } })
      } catch (caught) {
        // changed in the meantime, on another device
        if(caught instanceof ApiRequestError && caught.status === 401) {
          onPasswordRefused('That email and password don\'t match. Check both and try again.')
          return
        }
        // a refused code never works again, so the box is emptied for the next one. any other failure keeps it
        if(caught instanceof ApiRequestError && caught.code === 'MFA_INVALID') {
          form.reset()
          form.formRef.current?.querySelector('input')?.focus()
        }
        throw caught
      }
      await onSignedIn()
    },
  })

  return (
    <form ref={form.formRef} onSubmit={form.onSubmit} noValidate className="space-y-5">
      {form.formError && <FormAlert kind="error">{form.formError}</FormAlert>}
      <p className="text-sm text-muted-foreground">Signing in as <span className="font-medium break-all text-foreground">{credentials.email}</span></p>
      {/* not checked on leaving the empty box: the error would push "use a different account" away from under the pointer */}
      <CodeField autoFocus error={form.errors.code} {...form.register('code')} onBlur={undefined} />
      <Button type="submit" size="lg" disabled={form.pending} className="w-full">
        {form.pending ? 'Signing in…' : 'Sign in'}
      </Button>
    </form>
  )
}
