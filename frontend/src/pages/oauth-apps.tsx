import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Dialog } from 'radix-ui'
import { AppWindow, Check, Copy, KeyRound, Pencil, Plus, Power, RefreshCw, X } from 'lucide-react'
import { Link } from 'react-router'
import { ApiRequestError } from '@/lib/api.ts'
import { renewSecret, switchApp, useApps, type AwaitSecret, type NewSecret, type RegisteredApp, type Work } from '@/lib/oauth-apps.ts'
import { useLeaveGuard } from '@/lib/leave-guard.ts'
import { useDocumentTitle } from '@/lib/use-document-title.ts'
import { describeError } from '@/lib/validation.ts'
import { cn } from '@/lib/utils.ts'
import { EditAppForm, RegisterAppForm } from '@/components/admin-app-forms.tsx'
import { AdminFrame, useReauth } from '@/components/admin-frame.tsx'
import { BetaBadge, BetaNote } from '@/components/beta-badge.tsx'
import { Spinner } from '@/components/brand.tsx'
import { FormAlert } from '@/components/form.tsx'
import { AppHost, isolate } from '@/components/oauth-consent.tsx'
import { Pager } from '@/components/pager.tsx'
import { When } from '@/components/when.tsx'
import { Badge } from '@/components/ui/badge.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.tsx'

type Panel = 'edit' | 'secret' | 'switch'

// /admin/apps: the apps that may use sign in with ckauth (docs/specs/04-admin-apps.md). one full-width row per app, since
// addresses are long, with the open form inside the row it's about (like the dashboard's connected apps). picked 27 Dec 2026
// over a grid like the users' and a page per app
export function OauthApps() {
  useDocumentTitle('Apps')
  const data = useApps()
  // secrets nobody has seen yet, shown one at a time: a second one mustn't replace the first
  const [created, setCreated] = useState<NewSecret[]>([])
  // where the focus was before the first of them opened
  const returnTo = useRef<HTMLElement>(null)
  const [copied, setCopied] = useState(false)
  const [awaiting, setAwaiting] = useState(0)
  const awaitSecret = useCallback<AwaitSecret>(async request => {
    setAwaiting(count => count + 1)
    try {
      return await request()
    } finally {
      setAwaiting(count => count - 1)
    }
  }, [])
  // leaving now would lose a secret for good. another page of ckauth's (the back button) is held by the router, anything
  // else by the browser's own question
  const holding = awaiting > 0 || created.some(({ clientSecret }, index) => clientSecret !== null && !(index === 0 && copied))
  const blocker = useLeaveGuard(holding)
  // they pressed back while a request ran, and it failed: there is no secret to ask about, so they stay and read the error
  useEffect(() => { if(!holding && blocker.state === 'blocked') blocker.reset() }, [holding, blocker])
  useEffect(() => {
    if(!holding) return
    const onLeave = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', onLeave)
    return () => window.removeEventListener('beforeunload', onLeave)
  }, [holding])

  function handleClose() {
    setCreated(queue => queue.slice(1))
    setCopied(false)
    // the page they were leaving for, now that nothing is left to lose; with another secret to show or on its way, they stay
    if(blocker.state === 'blocked') {
      if(created.length > 1 || awaiting > 0) blocker.reset()
      else blocker.proceed()
    }
  }

  return (
    <AdminFrame section="apps" title="Apps" badge={<BetaBadge />} locked={data.locked}
      subtitle={<>The sites and apps that may use Sign in with CKAuth. Every change is in the activity log on the <Link to="/admin" className="font-medium text-primary underline underline-offset-4">Users page</Link>, and every admin is emailed when an app gets more.</>}>
      {!data.available && <FormAlert kind="info">Sign in with CKAuth is switched off on this server. You can prepare apps here; nobody can sign in to them until it's switched on.</FormAlert>}
      <AppsSection data={data} awaiting={awaiting > 0} awaitSecret={awaitSecret} onCreated={secret => { setCreated(queue => [...queue, secret]); data.reload() }} />
      <BetaNote />
      {created[0] && (
        <CreatedDialog key={created[0].clientSecret ?? created[0].app.clientId} returnTo={returnTo} created={created[0]} copied={copied || created[0].clientSecret === null}
          leaving={blocker.state === 'blocked'} onStay={() => blocker.reset?.()} onCopied={() => setCopied(true)} onClose={handleClose} />
      )}
    </AdminFrame>
  )
}

function AppsSection({ data, awaiting, awaitSecret, onCreated }: { data: ReturnType<typeof useApps>, awaiting: boolean, awaitSecret: AwaitSecret, onCreated: (created: NewSecret) => void }) {
  const [registering, setRegistering] = useState(false)
  // the form was open and closed: its button is back and takes the focus, which would otherwise be lost with the form
  const [returning, setReturning] = useState(false)
  const closeForm = () => { setRegistering(false); setReturning(true) }
  // apps with an open panel. they stay in the list when it no longer has them (another page, or a new app pushing them onto
  // one): a panel holds what is being typed, and is the only place that can say its request failed
  const [open, setOpen] = useState<RegisteredApp[]>([])
  const handlePanel = useCallback((app: RegisteredApp, isOpen: boolean) => {
    setOpen(list => isOpen || list.some(item => item.clientId === app.clientId) ? [...list.filter(item => item.clientId !== app.clientId), ...(isOpen ? [app] : [])] : list)
  }, [])

  if(!data.apps) return data.error ? <FormAlert kind="error">{data.error}</FormAlert> : <Spinner />

  const listed = data.apps
  const shown = [...listed, ...open.filter(app => !listed.some(item => item.clientId === app.clientId))]

  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-display flex items-center gap-2 text-lg font-semibold">
          <AppWindow aria-hidden className="size-5 text-primary" />All apps
          <span className="text-sm font-normal text-muted-foreground tabular-nums">({data.total})</span>
        </h2>
        <Button variant="ghost" size="sm" onClick={data.reload} disabled={data.loading} aria-label="Refresh"><RefreshCw className={cn(data.loading && 'animate-spin')} /></Button>
      </div>
      {data.error && <FormAlert kind="error">{data.error}</FormAlert>}
      {registering ? (
        <Card className="dossier">
          <CardHeader className="flex flex-row items-start justify-between gap-4">
            <div>
              <CardTitle className="font-display text-lg font-semibold">Register an app</CardTitle>
              <CardDescription>It can then offer Sign in with CKAuth. What each person shares with it is still their own choice.</CardDescription>
            </div>
            <Button variant="ghost" size="icon-sm" onClick={closeForm} disabled={awaiting} aria-label="Close"><X /></Button>
          </CardHeader>
          <CardContent>
            <RegisterAppForm awaitSecret={awaitSecret} onChanged={data.reload} onRegistered={created => { closeForm(); onCreated(created) }} />
          </CardContent>
        </Card>
      ) : (
        <button type="button" autoFocus={returning} onClick={() => setRegistering(true)}
          className="flex min-h-20 w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed border-border text-sm font-medium text-muted-foreground transition-colors hover:border-primary hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none">
          <Plus aria-hidden className="size-5" />Register an app
        </button>
      )}
      {shown.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">No apps yet.</p>}
      {shown.length > 0 && (
        <ul className="space-y-4">
          {shown.map(app => <AppCard key={app.clientId} app={app} onPanel={handlePanel} onChanged={data.reload} awaitSecret={awaitSecret} onCreated={onCreated} />)}
        </ul>
      )}
      <Pager data={data} />
    </>
  )
}

const formatDate = (value: string) => new Date(value).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })

type AppCardProps = {
  app: RegisteredApp
  onPanel: (app: RegisteredApp, isOpen: boolean) => void
  onChanged: () => void
  awaitSecret: AwaitSecret
  onCreated: (created: NewSecret) => void
}

function AppCard({ app, onPanel, onChanged, awaitSecret, onCreated }: AppCardProps) {
  const off = app.status === 'disabled'
  const [panel, setPanel] = useState<Panel | null>(null)
  useEffect(() => onPanel(app, panel !== null), [onPanel, app, panel])
  // while a panel's request runs the panel stays, whatever is pressed: it's the only place that can say it failed
  const [busy, setBusy] = useState(false)
  const work = async <T,>(request: () => Promise<T>) => {
    setBusy(true)
    try {
      return await request()
    } finally {
      setBusy(false)
    }
  }
  // the app the edit form works from: a reload of the list mustn't take away what is being typed
  const [editing, setEditing] = useState(app)
  const cardRef = useRef<HTMLLIElement>(null)
  // the button that opened the panel is still there, so the focus goes back to it, unless it has gone elsewhere since. on
  // the body, it was on a button that was switched off while its request ran
  const close = () => {
    const focused = document.activeElement
    if(focused === document.body || cardRef.current?.querySelector('[data-panel]')?.contains(focused)) cardRef.current?.querySelector<HTMLElement>('[aria-expanded="true"]')?.focus()
    setPanel(null)
  }
  const open = (name: Panel) => {
    if(name === 'edit') setEditing(app)
    setPanel(name)
  }
  const opener = (name: Panel, label: string, icon: ReactNode) => (
    <Button variant="outline" size="sm" className="aria-disabled:cursor-default" aria-expanded={panel === name} aria-disabled={busy} aria-label={`${label}: ${isolate(app.name)}`}
      // not "disabled", which couldn't take the focus back when the panel closes
      onClick={() => { if(!busy) (panel === name ? close() : open(name)) }}>{icon}{label}</Button>
  )

  return (
    <li ref={cardRef}>
      <Card>
        <CardContent className="space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1">
              <h3 className="flex flex-wrap items-center gap-2 font-medium">
                <bdi className="min-w-0 wrap-anywhere">{app.name}</bdi>
                {off && <Badge variant="outline" className="border-destructive/40 bg-destructive/10 text-foreground">Switched off</Badge>}
              </h3>
              <p className="text-sm"><AppHost {...app} /></p>
              <p className="text-sm text-muted-foreground">
                {app.type === 'confidential' ? 'Has a secret' : 'No secret'} · {app.people} {app.people === 1 ? 'person' : 'people'} connected · registered <When value={app.createdAt} />
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              {opener('edit', 'Edit', <Pencil />)}
              {app.type === 'confidential' && opener('secret', 'New secret', <KeyRound />)}
              {opener('switch', off ? 'Switch on' : 'Switch off', <Power />)}
            </div>
          </div>
          <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-[auto_1fr]">
            <Detail label="Client ID"><Copyable value={app.clientId} label={`client ID of ${isolate(app.name)}`} /></Detail>
            <Detail label="Redirect addresses">{app.redirectUris.map(uri => <span key={uri} className="block font-mono text-xs leading-relaxed">{uri}</span>)}</Detail>
            {app.postLogoutRedirectUris.length > 0 && <Detail label="After sign-out">{app.postLogoutRedirectUris.map(uri => <span key={uri} className="block font-mono text-xs leading-relaxed">{uri}</span>)}</Detail>}
            <Detail label="May ask for">{app.scopes.join(', ')}</Detail>
            <Detail label="ID tokens">Signed with {app.idTokenAlg}</Detail>
            {app.previousSecretEndsAt && <Detail label="Old secret">Still works until <time dateTime={app.previousSecretEndsAt}>{formatDate(app.previousSecretEndsAt)}</time></Detail>}
          </dl>
          {panel === 'edit' && (
            <PanelBox title={<>Change <bdi>{app.name}</bdi></>} name="edit">
              <EditAppForm key={editing.version} app={editing} latest={app} work={work} onReload={onChanged} onRestart={() => setEditing(app)}
                onSaved={() => { close(); onChanged() }} onCancel={close} />
            </PanelBox>
          )}
          {panel === 'secret' && <RenewPanel app={app} work={work} awaitSecret={awaitSecret} onClose={close} onChanged={onChanged} onRenewed={created => { close(); onCreated(created) }} />}
          {panel === 'switch' && <SwitchPanel app={app} work={work} onClose={close} onChanged={onChanged} />}
        </CardContent>
      </Card>
    </li>
  )
}

function Detail({ label, children }: { label: string, children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground max-sm:-mb-2">{label}</dt>
      <dd className="min-w-0 wrap-anywhere">{children}</dd>
    </>
  )
}

// the question is read out, and the next tab stop is its first control. nothing in it is focused: a stray enter shouldn't answer
// onEscape: left out for a form, where one key would throw away what was typed
function PanelBox({ title, name, onEscape, children }: { title: ReactNode, name: Panel, onEscape?: () => void, children: ReactNode }) {
  const boxRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useEffect(() => { boxRef.current?.focus() }, [])
  return (
    <div ref={boxRef} data-panel={name} role="group" aria-labelledby={titleId} tabIndex={-1} onKeyDown={event => { if(event.key === 'Escape') onEscape?.() }}
      className="space-y-4 rounded-xl border p-4 text-sm wrap-anywhere outline-none">
      <p id={titleId} className="font-medium">{title}</p>
      {children}
    </div>
  )
}

const overlaps = [
  { hours: 24, label: 'For 24 hours', note: 'Time to put the new one in place.' },
  { hours: 168, label: 'For 7 days' },
  { hours: 0, label: 'Not at all', note: 'For a secret that leaked. The app can\'t sign anyone in until it has the new one.' },
]

function RenewPanel({ app, work, awaitSecret, onClose, onChanged, onRenewed }: { app: RegisteredApp, work: Work, awaitSecret: AwaitSecret, onClose: () => void, onChanged: () => void, onRenewed: (created: NewSecret) => void }) {
  const runWithReauth = useReauth()
  const [hours, setHours] = useState(24)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = useId()

  async function handleRenew() {
    setPending(true)
    setError(null)
    try {
      onRenewed(await work(() => runWithReauth(() => awaitSecret(() => renewSecret(app, hours)))))
    } catch (caught) {
      setError(caught instanceof ApiRequestError && caught.code === 'APP_CHANGED'
        ? 'This app was changed a moment ago, perhaps by your own press. The details above are up to date now: check them, then try again.'
        : describeError(caught).formError ?? 'Could not renew the secret')
      setPending(false)
      // the answer may be what got lost, not the renewal. the list then shows it, and holds the version the next try needs
      onChanged()
    }
  }

  return (
    <PanelBox title={<>A new secret for <bdi>{app.name}</bdi></>} name="secret" onEscape={pending ? undefined : onClose}>
      {app.previousSecretEndsAt && (
        <FormAlert kind="info">An older secret still works until {formatDate(app.previousSecretEndsAt)}. Only two work at a time, so renewing now ends it at once. If the app still uses that one, it stops signing people in.</FormAlert>
      )}
      <fieldset className="space-y-3">
        <legend className="mb-2">How long should the current secret go on working?</legend>
        {overlaps.map(overlap => (
          <label key={overlap.hours} className="flex items-start gap-3">
            <input type="radio" name={name} className="mt-0.5 size-4 shrink-0 accent-primary" checked={hours === overlap.hours} onChange={() => setHours(overlap.hours)} />
            <span><span className="font-medium">{overlap.label}</span>{overlap.note && <span className="block text-[0.8rem] text-muted-foreground">{overlap.note}</span>}</span>
          </label>
        ))}
      </fieldset>
      {error && <FormAlert kind="error">{error}</FormAlert>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={handleRenew} disabled={pending}>{pending ? 'Renewing…' : 'Renew the secret'}</Button>
        <Button variant="ghost" size="sm" onClick={onClose} disabled={pending}>Cancel</Button>
      </div>
    </PanelBox>
  )
}

function SwitchPanel({ app, work, onClose, onChanged }: { app: RegisteredApp, work: Work, onClose: () => void, onChanged: () => void }) {
  const runWithReauth = useReauth()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // what was asked when the panel opened. the list may reload since, and "switch off" mustn't turn into "switch on" under a
  // second press
  const [on] = useState(app.status === 'disabled')
  const already = !pending && (app.status === 'active') === on

  async function handleSwitch() {
    setPending(true)
    setError(null)
    try {
      await work(() => runWithReauth(() => switchApp(app, on)))
      onClose()
    } catch (caught) {
      setError(describeError(caught).formError ?? 'Could not change this app')
      setPending(false)
    }
    // after a failure too: the answer may be what got lost, not the change
    onChanged()
  }

  if(already) {
    return (
      <PanelBox title={<><bdi>{app.name}</bdi> is switched {on ? 'on' : 'off'} now</>} name="switch" onEscape={onClose}>
        <Button variant="outline" size="sm" onClick={onClose}>Close</Button>
      </PanelBox>
    )
  }

  return (
    <PanelBox title={<>Switch <bdi>{app.name}</bdi> {on ? 'on' : 'off'}?</>} name="switch" onEscape={pending ? undefined : onClose}>
      <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
        {on ? (
          <>
            <li>People can sign in to it again, starting now.</li>
            <li>What they allowed before still counts. Everything issued before it was switched off stays dead.</li>
          </>
        ) : (
          <>
            <li>Nobody can sign in to it, and everything CKAuth gave it stops working, starting now.</li>
            <li>It may keep people signed in on its own side for a while. CKAuth can't end that.</li>
            <li>What people allowed is kept, so you can switch it on again.</li>
          </>
        )}
      </ul>
      {error && <FormAlert kind="error">{error}</FormAlert>}
      <div className="flex flex-wrap gap-2">
        <Button variant={on ? 'default' : 'destructive'} size="sm" onClick={handleSwitch} disabled={pending}>{pending ? 'One moment…' : on ? 'Yes, switch on' : 'Yes, switch off'}</Button>
        <Button variant="ghost" size="sm" onClick={onClose} disabled={pending}>Cancel</Button>
      </div>
    </PanelBox>
  )
}

function Copyable({ value, label, onCopied }: { value: string, label: string, onCopied?: () => void }) {
  const [copied, setCopied] = useState(false)

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      onCopied?.()
    } catch {
      // no permission: the text beside the button can still be selected
      setCopied(false)
    }
  }

  return (
    <span className="flex items-start gap-2">
      <code className="min-w-0 text-xs leading-6 break-all">{value}</code>
      <Button type="button" variant="ghost" size="icon-xs" onClick={handleCopy} aria-label={copied ? `Copied the ${label}` : `Copy the ${label}`}>{copied ? <Check /> : <Copy />}</Button>
    </span>
  )
}

// the only time the secret is on a screen: ckauth stores its hash and can't show it again. escape and a click outside don't
// close it, and closing it or leaving the page without having copied it is a second question
type CreatedProps = { created: NewSecret, returnTo: RefObject<HTMLElement | null>, copied: boolean, leaving: boolean, onStay: () => void, onCopied: () => void, onClose: () => void }

function CreatedDialog({ created: { app, clientSecret }, returnTo, copied, leaving, onStay, onCopied, onClose }: CreatedProps) {
  const [closing, setClosing] = useState(false)
  // pressing "Done", or the browser's back button
  const asking = !copied && (closing || leaving)
  const stay = () => { setClosing(false); onStay() }

  return (
    <Dialog.Root open>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-background/70 backdrop-blur-sm" />
        <Dialog.Content
          // radix gives the focus back only to a dialog's own trigger, which this one doesn't have
          onOpenAutoFocus={() => { if(document.activeElement instanceof HTMLElement && document.activeElement !== document.body) returnTo.current = document.activeElement }}
          onCloseAutoFocus={event => { event.preventDefault(); returnTo.current?.focus() }}
          onEscapeKeyDown={event => event.preventDefault()} onInteractOutside={event => event.preventDefault()}
          className="fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto focus:outline-none">
          <Card className="dossier">
            <CardHeader>
              <Dialog.Title asChild>
                <CardTitle className="font-display flex items-center gap-2 text-lg font-semibold"><KeyRound aria-hidden className="size-5 shrink-0 text-primary" /><bdi className="min-w-0 wrap-anywhere">{app.name}</bdi></CardTitle>
              </Dialog.Title>
              <Dialog.Description asChild>
                <CardDescription>{clientSecret ? 'Copy the secret now: this is the only time it\'s shown. Put it in the app\'s server settings, never in a page or a repository.' : 'It\'s registered. A public app has no secret: the client ID is all it needs.'}</CardDescription>
              </Dialog.Description>
            </CardHeader>
            <CardContent className="space-y-4 text-sm">
              <div><p className="text-muted-foreground">Client ID</p><Copyable value={app.clientId} label="client ID" /></div>
              {clientSecret && <div><p className="text-muted-foreground">Client secret</p><Copyable value={clientSecret} label="client secret" onCopied={() => { onCopied(); stay() }} /></div>}
              {clientSecret && <p className="text-muted-foreground">Lost it? Renew it with "New secret". Nothing has to be registered again.</p>}
              {asking && <FormAlert kind="error">You haven't copied the secret with the button. Close anyway?</FormAlert>}
              <div className="flex flex-wrap gap-2">
                {asking
                  ? <><Button variant="outline" onClick={stay}>Keep it open</Button><Button variant="destructive" onClick={onClose}>Close without copying</Button></>
                  : <Button onClick={() => copied ? onClose() : setClosing(true)}>Done</Button>}
              </div>
            </CardContent>
          </Card>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
