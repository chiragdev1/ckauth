import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react'
import { Dialog } from 'radix-ui'
import { AppWindow, KeyRound, ShieldCheck, Users } from 'lucide-react'
import { Link, useNavigate } from 'react-router'
import { api, ApiRequestError } from '@/lib/api.ts'
import { useAuth } from '@/lib/auth.tsx'
import type { AdminLock } from '@/lib/admin.ts'
import { useForm } from '@/lib/use-form.ts'
import { validateCode, validateExistingPassword } from '@/lib/validation.ts'
import { cn } from '@/lib/utils.ts'
import { CodeField, FormAlert, PasswordField, UsernameHint } from '@/components/form.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.tsx'

const sections = {
  users: { path: '/admin', label: 'Users', Icon: Users },
  apps: { path: '/admin/apps', label: 'Apps', Icon: AppWindow },
} as const

type Section = keyof typeof sections

type FrameProps = { section: Section, title: string, subtitle: ReactNode, badge?: ReactNode, locked: AdminLock | null, children: ReactNode }

// what every admin page shares: the heading, the way to the other pages, sudo mode, and the page shown instead while this
// account may not see any of it
export function AdminFrame({ section, title, subtitle, badge, locked, children }: FrameProps) {
  if(locked) return <AdminLocked reason={locked} section={section} />

  return (
    <ReauthProvider>
      <div className="relative flex-1">
        <div aria-hidden className="bg-wall pointer-events-none absolute inset-x-0 top-0 h-72" />
        <div className="relative mx-auto max-w-6xl space-y-6 px-4 py-10 sm:px-6 sm:py-14">
          <div>
            <p className="eyebrow">Admin</p>
            <div className="mt-1 flex flex-wrap items-center gap-3">
              <h1 className="font-display text-4xl font-semibold">{title}</h1>
              {badge}
            </div>
            <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>
          </div>
          <nav aria-label="Admin pages" className="inline-flex rounded-md border border-border bg-muted p-1 text-sm">
            {(Object.keys(sections) as Section[]).map(key => {
              const { path, label, Icon } = sections[key]
              return (
                <Link key={key} to={path} aria-current={key === section ? 'page' : undefined}
                  className={cn('inline-flex items-center gap-2 rounded px-3 py-1.5 transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none',
                    key === section ? 'bg-card font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
                  <Icon aria-hidden className="size-4" />{label}
                </Link>
              )
            })}
          </nav>
          {children}
        </div>
      </div>
    </ReauthProvider>
  )
}

// the api refuses every admin request until this account signs in with a code, so there is nothing else to show. the code is
// set up on the server only, so the page can say how but never do it
function AdminLocked({ reason, section }: { reason: AdminLock, section: Section }) {
  const { signOut, user } = useAuth()
  const navigate = useNavigate()

  async function signInAgain() {
    await signOut()
    navigate('/sign-in', { replace: true, state: { from: sections[section].path } })
  }

  return (
    <div className="mx-auto w-full max-w-xl flex-1 px-4 py-10 sm:py-14">
      <Card className="dossier">
        <CardHeader>
          <CardTitle className="font-display flex items-center gap-2 text-lg font-semibold">
            <h1 className="flex items-center gap-2"><ShieldCheck aria-hidden className="size-5 text-primary" />{reason === 'MFA_REQUIRED' ? 'Sign in with your code' : 'Set up a sign-in code first'}</h1>
          </CardTitle>
          <CardDescription>
            {reason === 'MFA_REQUIRED'
              ? 'This device was signed in without a code from your authenticator app, so the admin pages are closed here. Sign in again and type the code.'
              : 'The admin pages open only for an account that signs in with a password and a code from an authenticator app. For safety, that is set up on the server, never here.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {reason === 'MFA_ENROLL_REQUIRED' && (
            <>
              <p>On the server, run this and follow what it says. It signs you out everywhere; then sign in here with the code.</p>
              <pre className="overflow-x-auto rounded-md border border-border bg-muted p-3 text-xs"><code>manage-users mfa {user?.email}</code></pre>
              <p className="text-muted-foreground">The full command is in the deployment guide, under "Admins".</p>
            </>
          )}
          {reason === 'MFA_REQUIRED' && <Button onClick={signInAgain}>Sign in again</Button>}
        </CardContent>
      </Card>
    </div>
  )
}

// ---- sudo mode: an admin write that answers REAUTH_REQUIRED asks for the password and a code once, then runs again

class ReauthCancelled extends Error {
  constructor() {
    super('Nothing was changed: you didn\'t confirm it\'s you.')
  }
}

type RunWithReauth = <T>(action: () => Promise<T>) => Promise<T>

const ReauthContext = createContext<RunWithReauth>(action => action())
export const useReauth = () => useContext(ReauthContext)

function ReauthProvider({ children }: { children: ReactNode }) {
  const [asking, setAsking] = useState(false)
  // every action waiting for the answer: two can be sent at the same moment, and one confirmation is for all of them
  const waiting = useRef<{ resolve: () => void, reject: (error: Error) => void }[]>([])

  const runWithReauth = useCallback<RunWithReauth>(async action => {
    try {
      return await action()
    } catch (error) {
      if(!(error instanceof ApiRequestError && error.code === 'REAUTH_REQUIRED')) throw error
      await new Promise<void>((resolve, reject) => {
        waiting.current.push({ resolve, reject })
        setAsking(true)
      })
      return action()
    }
  }, [])

  function settle(answer: (action: { resolve: () => void, reject: (error: Error) => void }) => void) {
    const actions = waiting.current
    waiting.current = []
    setAsking(false)
    actions.forEach(answer)
  }

  return (
    <ReauthContext.Provider value={runWithReauth}>
      {children}
      {asking && <ReauthDialog onConfirmed={() => settle(action => action.resolve())} onCancel={() => settle(action => action.reject(new ReauthCancelled()))} />}
    </ReauthContext.Provider>
  )
}

function ReauthDialog({ onConfirmed, onCancel }: { onConfirmed: () => void, onCancel: () => void }) {
  const { user } = useAuth()
  const form = useForm({
    initial: { password: '', code: '' },
    validate: { password: validateExistingPassword, code: validateCode },
    submit: async values => {
      await api('/admin/reauth', { method: 'POST', body: { password: values.password, code: values.code }, authed: true })
      onConfirmed()
    },
  })

  // a radix dialog: focus stays inside while it's open, the page behind doesn't scroll, escape or a click outside cancels,
  // and focus goes back to the button that opened it
  return (
    <Dialog.Root open onOpenChange={open => { if(!open && !form.pending) onCancel() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-background/70 backdrop-blur-sm" />
        <Dialog.Content className="fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 focus:outline-none">
          <Card className="dossier">
            <CardHeader>
              <Dialog.Title asChild>
                <CardTitle className="font-display flex items-center gap-2 text-lg font-semibold"><KeyRound className="size-5 text-primary" />Confirm it's you</CardTitle>
              </Dialog.Title>
              <Dialog.Description asChild>
                <CardDescription>Changing users or apps needs your password and a new code from your authenticator app. It stays confirmed for 15 minutes.</CardDescription>
              </Dialog.Description>
            </CardHeader>
            <CardContent>
              <form ref={form.formRef} onSubmit={form.onSubmit} noValidate className="space-y-4">
                <UsernameHint email={user?.email} />
                {form.formError && <FormAlert kind="error">{form.formError}</FormAlert>}
                <PasswordField label="Your password" autoComplete="current-password" autoFocus error={form.errors.password} {...form.register('password')} />
                <CodeField hint="Just signed in? Wait for the next code: each one works once." error={form.errors.code} {...form.register('code')} />
                <div className="flex gap-2">
                  <Button type="submit" disabled={form.pending}>{form.pending ? 'Checking…' : 'Confirm'}</Button>
                  {/* the press doesn't take the focus: leaving the empty password box would show an error that pushes this button away */}
                  <Button type="button" variant="ghost" onMouseDown={event => event.preventDefault()} onClick={onCancel} disabled={form.pending}>Cancel</Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
