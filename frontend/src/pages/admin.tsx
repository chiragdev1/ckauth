import { createContext, useCallback, useContext, useState, type ReactNode } from 'react'
import { Dialog } from 'radix-ui'
import { History, KeyRound, Link2, RefreshCw, Search, ShieldCheck, Trash2, UserPlus, Users, X } from 'lucide-react'
import { useNavigate } from 'react-router'
import { api, ApiRequestError } from '@/lib/api.ts'
import { useAuth } from '@/lib/auth.tsx'
import { useActivity, useAdminData, type AdminLock, type AdminStats, type AdminUser } from '@/lib/admin.ts'
import { useForm } from '@/lib/use-form.ts'
import { describeError, validateCode, validateEmail, validateExistingPassword, validateFirstName, validateLastName } from '@/lib/validation.ts'
import { useDocumentTitle } from '@/lib/use-document-title.ts'
import { timeAgo } from '@/lib/time.ts'
import { cn } from '@/lib/utils.ts'
import { CodeField, FormAlert, PasswordField, TextField, UsernameHint } from '@/components/form.tsx'
import { Spinner } from '@/components/brand.tsx'
import { AvatarLightbox } from '@/components/avatar-lightbox.tsx'
import { ActivitySection } from '@/components/admin-activity.tsx'
import { Pager } from '@/components/pager.tsx'
import { Badge } from '@/components/ui/badge.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.tsx'
import { Input } from '@/components/ui/input.tsx'

type AdminData = ReturnType<typeof useAdminData>
type UserActions = { onChanged: () => void, onShowActivity: (user: AdminUser) => void }

// one card per user, with "invite a user" as the first card in the grid
export function Admin() {
  useDocumentTitle('Admin')
  const data = useAdminData()
  const activity = useActivity()
  const { reload: reloadUsers } = data
  const { reload: reloadActivity, setFilter: setActivityFilter } = activity

  // an invite or delete changes both the list and the log
  const actions: UserActions = {
    onChanged: useCallback(() => { reloadUsers(); reloadActivity() }, [reloadUsers, reloadActivity]),
    onShowActivity: useCallback((user: AdminUser) => {
      setActivityFilter({ user: { id: user.id, label: user.email } })
      document.getElementById('activity')?.scrollIntoView({ behavior: 'smooth' })
    }, [setActivityFilter]),
  }

  if(data.locked) return <AdminLocked reason={data.locked} />

  return (
    <ReauthProvider>
      <div className="relative flex-1">
        <div aria-hidden className="bg-wall pointer-events-none absolute inset-x-0 top-0 h-72" />
        <div className="relative mx-auto max-w-6xl space-y-6 px-4 py-10 sm:px-6 sm:py-14">
          <div>
            <p className="eyebrow">Admin</p>
            <h1 className="font-display mt-1 text-4xl font-semibold">Users</h1>
            <p className="mt-1 text-sm text-muted-foreground">Everyone with a CKAuth account. Admins are managed on the server.</p>
          </div>
          <StatTiles stats={data.stats} />
          <ReferralsCard referrals={data.stats?.referrals ?? []} />
          <UsersSection data={data} actions={actions} />
          <ActivitySection activity={activity} />
        </div>
      </div>
    </ReauthProvider>
  )
}

// the api refuses every admin request until this account signs in with a code, so there is nothing else to show. the code is
// set up on the server only, so the page can say how but never do it
function AdminLocked({ reason }: { reason: AdminLock }) {
  const { signOut, user } = useAuth()
  const navigate = useNavigate()

  async function signInAgain() {
    await signOut()
    navigate('/sign-in', { replace: true, state: { from: '/admin' } })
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

function UsersSection({ data, actions }: { data: AdminData, actions: UserActions }) {
  const [inviting, setInviting] = useState(false)

  return (
    <>
      <ListHeading data={data} />
      <ListState data={data} always={inviting}>
        {/* grid-cols-1 (minmax(0, 1fr)) on phones: a bare grid column grows to the longest email, which truncate can't stop */}
        <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <li className={cn(inviting && 'sm:col-span-2 lg:col-span-3')}>
            {inviting ? (
              <Card className="dossier">
                <CardHeader className="flex flex-row items-start justify-between gap-4">
                  <div>
                    <CardTitle className="font-display text-lg font-semibold">Invite a user</CardTitle>
                    <CardDescription>They get an email to choose their own password. Choosing it also confirms their email.</CardDescription>
                  </div>
                  <Button variant="ghost" size="icon-sm" onClick={() => setInviting(false)} aria-label="Close"><X /></Button>
                </CardHeader>
                <CardContent>
                  <InviteUserForm onInvited={actions.onChanged} />
                </CardContent>
              </Card>
            ) : (
              <button
                type="button"
                onClick={() => setInviting(true)}
                className="flex h-full min-h-36 w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-border text-sm font-medium text-muted-foreground transition-colors hover:border-primary hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                <UserPlus className="size-6" />Invite a user
              </button>
            )}
          </li>
          {data.users.map(user => (
            <li key={user.id}>
              <Card className="h-full">
                <CardContent className="flex h-full flex-col gap-4">
                  <div className="flex items-center gap-3">
                    <AvatarLightbox user={user} className="size-12" />
                    <div className="min-w-0">
                      <p className="truncate font-medium">{fullName(user)}</p>
                      <p className="truncate text-sm text-muted-foreground">{user.email}</p>
                    </div>
                  </div>
                  <div className="mt-auto flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <UserBadges user={user} />
                      <span className="text-xs text-muted-foreground">
                        Joined {formatDate(user.createdAt)} · {user.lastActiveAt
                          ? <>active <time dateTime={user.lastActiveAt} title={new Date(user.lastActiveAt).toLocaleString()}>{timeAgo(user.lastActiveAt)}</time> on {user.deviceCount} {user.deviceCount === 1 ? 'device' : 'devices'}</>
                          : 'not signed in'}
                      </span>
                    </div>
                    <span className="inline-flex items-center gap-1">
                      <Button variant="ghost" size="sm" onClick={() => actions.onShowActivity(user)} aria-label={`Show activity for ${user.email}`}>
                        <History />Activity
                      </Button>
                      <DeleteUserButton user={user} onDeleted={actions.onChanged} />
                    </span>
                  </div>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      </ListState>
      <Pager data={data} />
    </>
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

function ReauthProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<{ resolve: () => void, reject: (error: Error) => void } | null>(null)

  const runWithReauth = useCallback<RunWithReauth>(async action => {
    try {
      return await action()
    } catch (error) {
      if(!(error instanceof ApiRequestError && error.code === 'REAUTH_REQUIRED')) throw error
      await new Promise<void>((resolve, reject) => setPending({ resolve, reject }))
      return action()
    }
  }, [])

  return (
    <ReauthContext.Provider value={runWithReauth}>
      {children}
      {pending && (
        <ReauthDialog
          onConfirmed={() => { pending.resolve(); setPending(null) }}
          onCancel={() => { pending.reject(new ReauthCancelled()); setPending(null) }}
        />
      )}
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
                <CardDescription>Inviting and deleting users needs your password and a new code from your authenticator app. It stays confirmed for 15 minutes.</CardDescription>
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

// the new-users tile's periods; short labels so all four fit the tile on a 320 px phone, the note spells them out
const newUserPeriods = [
  { id: '24h', name: 'Last 24 hours', key: 'newLast24Hours' },
  { id: '7d', name: 'Last 7 days', key: 'newThisWeek' },
  { id: '30d', name: 'Last 30 days', key: 'newThisMonth' },
  { id: '1y', name: 'Last 12 months', key: 'newThisYear' },
] as const satisfies readonly { id: string, name: string, key: keyof AdminStats }[]

function StatTiles({ stats }: { stats: AdminStats | null }) {
  const [period, setPeriod] = useState<typeof newUserPeriods[number]>(newUserPeriods[1])
  const verifiedShare = stats && stats.totalUsers > 0 ? Math.round(stats.verifiedUsers / stats.totalUsers * 100) : 0
  const tiles: { label: string, value: number | undefined, note?: string, control?: ReactNode }[] = [
    { label: 'Total users', value: stats?.totalUsers, note: 'All accounts' },
    { label: 'Verified', value: stats?.verifiedUsers, note: `${verifiedShare}% of users` },
    { label: 'New users', value: stats?.[period.key], note: period.name, control: <PeriodPicker value={period.id} onChange={setPeriod} /> },
    { label: 'Admins', value: stats?.admins },
  ]

  return (
    <dl className="grid grid-cols-2 gap-4 lg:grid-cols-4">
      {tiles.map(tile => (
        <div key={tile.label} className="rounded-xl border border-border bg-card p-4">
          <dt className="text-xs font-medium tracking-[0.15em] text-muted-foreground uppercase">{tile.label}</dt>
          <dd className="font-display mt-2 text-3xl font-semibold tabular-nums">{tile.value ?? '–'}</dd>
          {tile.note && <dd className="mt-1 text-xs text-muted-foreground">{tile.note}</dd>}
          {tile.control && <dd className="mt-2">{tile.control}</dd>}
        </div>
      ))}
    </dl>
  )
}

// how a ?ref= tag reads in the panel; an unlisted tag shows capitalised
const referralNames: Record<string, string> = { x: 'X' }
const referralName = (source: string) => referralNames[source] ?? source.charAt(0).toUpperCase() + source.slice(1)
const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

// sign-ups per visit, the number that says whether a place is worth posting in. one decimal, since early rates are small
function signUpRate(row: AdminStats['referrals'][number]) {
  return row.visits > 0 ? `${(row.signUps / row.visits * 100).toFixed(1)}%` : '–'
}

// hidden until a tagged link has been used: an empty card would only repeat what the docs say
function ReferralsCard({ referrals }: { referrals: AdminStats['referrals'] }) {
  if(referrals.length === 0) return null
  // busiest link first; the api sorts by tag, which says nothing
  const rows = [...referrals].sort((a, b) => b.visits - a.visits)

  return (
    <section aria-labelledby="referrals-heading" className="rounded-xl border border-border bg-card p-4">
      <h2 id="referrals-heading" className="font-display flex flex-wrap items-baseline gap-x-2 text-lg font-semibold">
        <Link2 aria-hidden className="size-5 self-center text-primary" />Where sign-ups come from
        <span className="text-sm font-normal text-muted-foreground">last 30 days</span>
      </h2>

      {/* a table from sm up; on phones five columns don't fit, so each tag becomes a short block instead */}
      <table className="mt-3 hidden w-full text-sm sm:table">
        <thead>
          <tr className="border-b border-border text-left text-xs font-medium tracking-[0.15em] text-muted-foreground uppercase">
            <th scope="col" className="py-2 pr-4 font-medium">Link</th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">Visits</th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">Sign-ups</th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">Verified</th>
            <th scope="col" className="py-2 text-right font-medium">Sign-up rate</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(row => (
            <tr key={row.source} className="border-b border-border last:border-0">
              <th scope="row" className="py-2 pr-4 text-left font-medium">{referralName(row.source)}</th>
              <td className="py-2 pr-4 text-right tabular-nums">{row.visits}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{row.signUps}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{row.verified}</td>
              <td className="py-2 text-right font-semibold tabular-nums">{signUpRate(row)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <ul className="mt-3 divide-y divide-border sm:hidden">
        {rows.map(row => (
          <li key={row.source} className="py-2">
            <div className="flex items-baseline justify-between gap-3">
              <span className="font-medium">{referralName(row.source)}</span>
              <span className="font-semibold tabular-nums">{signUpRate(row)}<span className="sr-only"> sign-up rate</span></span>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">{counted(row.visits, 'visit')} · {counted(row.signUps, 'sign-up')} · {row.verified} verified</p>
          </li>
        ))}
      </ul>
    </section>
  )
}

// a segmented control filling the tile, so it fits a 320 px phone; the counts for every period come in one stats
// response, so switching never waits on the network
function PeriodPicker({ value, onChange }: { value: string, onChange: (period: typeof newUserPeriods[number]) => void }) {
  return (
    <div role="group" aria-label="Period for new users" className="grid w-full grid-cols-4 rounded-md border border-border bg-muted p-1">
      {newUserPeriods.map(period => (
        <button
          key={period.id}
          type="button"
          aria-pressed={period.id === value}
          aria-label={period.name}
          onClick={() => onChange(period)}
          className={cn(
            'rounded py-0.5 text-xs tabular-nums transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none',
            period.id === value ? 'bg-card font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {period.id}
        </button>
      ))}
    </div>
  )
}

function ListHeading({ data }: { data: AdminData }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="font-display flex items-center gap-2 text-lg font-semibold">
        <Users className="size-5 text-primary" />{data.searching ? 'Matching users' : 'All users'}
        <span className="text-sm font-normal text-muted-foreground tabular-nums">({data.total})</span>
      </h2>
      {/* its own full-width row on phones, so the placeholder isn't cut off */}
      <div className="flex w-full items-center gap-2 sm:w-auto">
        <div className="relative flex-1 sm:w-64 sm:flex-none">
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={data.search}
            onChange={event => data.setSearch(event.target.value)}
            placeholder="Search name or email"
            aria-label="Search users by name or email"
            maxLength={100}
            className="h-9 bg-card pl-9"
          />
        </div>
        <Button variant="ghost" size="sm" onClick={data.reload} disabled={data.loading} aria-label="Refresh">
          <RefreshCw className={cn(data.loading && 'animate-spin')} />
        </Button>
      </div>
    </div>
  )
}

// loading, error and empty states; `always` keeps the grid on screen while the invite form is open, even with no users
function ListState({ data, always, children }: { data: AdminData, always?: boolean, children: ReactNode }) {
  if(data.error) return <FormAlert kind="error">{data.error}</FormAlert>
  // only the first load shows a spinner; a refresh keeps the old rows on screen until the new ones arrive
  if(data.loading && data.users.length === 0 && !data.searching) return <Spinner />
  if(data.users.length === 0 && data.searching && !always) return <p className="py-8 text-center text-sm text-muted-foreground">No users match "{data.search.trim()}".</p>
  if(data.users.length === 0 && !always) return <p className="py-8 text-center text-sm text-muted-foreground">No users yet.</p>
  return <>{children}</>
}

function UserBadges({ user }: { user: AdminUser }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {user.role === 'admin' && <Badge className="border-primary/40 bg-primary/10 text-foreground" variant="outline"><ShieldCheck />Admin</Badge>}
      {user.emailVerified
        ? <Badge className="border-success/40 bg-success/10 text-foreground" variant="outline">Verified</Badge>
        : <Badge variant="outline">Unverified</Badge>}
    </div>
  )
}

// two clicks to delete, since there is no undo; admins (including you) can't be deleted here, the api refuses too
function DeleteUserButton({ user, onDeleted }: { user: AdminUser, onDeleted: () => void }) {
  const { user: me } = useAuth()
  const runWithReauth = useContext(ReauthContext)
  const [state, setState] = useState<'idle' | 'confirm' | 'pending'>('idle')
  const [error, setError] = useState<string | null>(null)

  if(user.role === 'admin' || user.id === me?.id) {
    return <span className="text-xs text-muted-foreground">{user.id === me?.id ? 'You' : 'Protected'}</span>
  }

  async function handleDelete() {
    setState('pending')
    setError(null)
    try {
      await runWithReauth(() => api(`/admin/users/${user.id}`, { method: 'DELETE', authed: true }))
      onDeleted()
    } catch (caught) {
      setError(describeError(caught).formError ?? 'Could not delete this user')
      setState('idle')
    }
  }

  if(state === 'idle') {
    return (
      <span className="inline-flex flex-col items-end gap-1">
        <Button variant="ghost" size="sm" onClick={() => setState('confirm')} aria-label={`Delete ${user.email}`} className="text-destructive hover:text-destructive">
          <Trash2 />Delete
        </Button>
        {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
      </span>
    )
  }

  return (
    <span className="inline-flex items-center gap-1">
      <Button variant="destructive" size="sm" onClick={handleDelete} disabled={state === 'pending'} aria-label={`Confirm deleting ${user.email}`}>
        {state === 'pending' ? 'Deleting…' : 'Confirm'}
      </Button>
      <Button variant="ghost" size="sm" onClick={() => setState('idle')} disabled={state === 'pending'}>Cancel</Button>
    </span>
  )
}

function InviteUserForm({ onInvited }: { onInvited: () => void }) {
  const runWithReauth = useContext(ReauthContext)
  const [invited, setInvited] = useState<string | null>(null)

  const form = useForm({
    initial: { firstName: '', lastName: '', email: '' },
    validate: {
      firstName: validateFirstName,
      lastName: validateLastName,
      email: validateEmail,
    },
    submit: async values => {
      setInvited(null)
      const body = { firstName: values.firstName, lastName: values.lastName || null, email: values.email }
      await runWithReauth(() => api('/admin/users', { method: 'POST', authed: true, body }))
      setInvited(values.email.trim())
      form.reset()
      onInvited()
    },
  })

  return (
    <form ref={form.formRef} onSubmit={form.onSubmit} noValidate className="space-y-5">
      {form.formError && <FormAlert kind="error">{form.formError}</FormAlert>}
      {invited && !form.formError && <FormAlert kind="success">Invite sent to <span className="break-all">{invited}</span>. The link works for 72 hours.</FormAlert>}
      <div className="grid gap-5 sm:grid-cols-3">
        <TextField label="First name" autoComplete="off" error={form.errors.firstName} {...form.register('firstName')} />
        <TextField label="Last name" optional autoComplete="off" error={form.errors.lastName} {...form.register('lastName')} />
        <TextField label="Email" type="email" inputMode="email" autoComplete="off" error={form.errors.email} {...form.register('email')} />
      </div>
      <Button type="submit" disabled={form.pending}>
        {form.pending ? 'Sending…' : 'Send invite'}
      </Button>
    </form>
  )
}

function fullName(user: AdminUser) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ')
}

function formatDate(value: string) {
  return new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

