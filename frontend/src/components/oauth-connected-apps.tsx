import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { AppWindow, Unplug } from 'lucide-react'
import { ApiRequestError } from '@/lib/api.ts'
import { disconnectApp, getConnectedApps, type ConnectedApp } from '@/lib/oauth.ts'
import { scopeLabels } from '@/lib/oauth-scopes.ts'
import { describeError } from '@/lib/validation.ts'
import { BetaBadge, BetaNote } from '@/components/beta-badge.tsx'
import { FormAlert } from '@/components/form.tsx'
import { AppHost, isolate } from '@/components/oauth-consent.tsx'
import { When } from '@/components/when.tsx'
import { Badge } from '@/components/ui/badge.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.tsx'
import { Separator } from '@/components/ui/separator.tsx'

type Connected = { available: boolean, apps: ConnectedApp[] }

// loaded once for the page, which also reloads it after a password change (that disconnects every app)
export function useConnectedApps() {
  const [connected, setConnected] = useState<Connected | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setConnected(await getConnectedApps())
      setError(null)
    } catch (caught) {
      // an api from before this list existed (the two deploy separately): there's nothing to show, and nothing went wrong
      if(caught instanceof ApiRequestError && caught.status === 404) return
      setError(describeError(caught).formError ?? 'Could not load your connected apps')
    }
  }, [])

  useEffect(() => { load() }, [load])

  const remove = useCallback((clientId: string) => {
    setConnected(current => current && { ...current, apps: current.apps.filter(app => app.clientId !== clientId) })
  }, [])

  return { connected, error, load, remove }
}

// every app let in through sign in with ckauth, and a way to take that back as easy as giving it was
// (docs/specs/05-connected-apps.md). rows like the devices card's; the question opens inside the row it's about
export function ConnectedAppsCard({ connected: { connected, error, load, remove } }: { connected: ReturnType<typeof useConnectedApps> }) {
  const [asking, setAsking] = useState<string | null>(null)
  const [gone, setGone] = useState<string | null>(null)
  const goneRef = useRef<HTMLDivElement>(null)

  // the button that was pressed left with its row, so keyboard and screen-reader users continue from the result
  useEffect(() => { if(gone) goneRef.current?.focus() }, [gone])

  // nothing until it's loaded, so where sign in with ckauth is switched off the card doesn't flash and vanish. switched off,
  // it still shows as long as there is something to withdraw
  if(!connected && !error) return null
  if(connected && !connected.available && connected.apps.length === 0 && !gone) return null

  function handleDisconnected(app: ConnectedApp) {
    remove(app.clientId)
    // the person may have opened another app's question while this one was on its way
    setAsking(current => current === app.clientId ? null : current)
    setGone(app.name)
  }

  return (
    <Card id="connected-apps" className="scroll-mt-20">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <AppWindow className="size-5 text-primary" />
          <CardTitle className="font-display text-lg font-semibold">Connected apps</CardTitle>
          <BetaBadge />
        </div>
        <CardDescription>Sites and apps you allowed through Sign in with CKAuth, and what you allowed each one.</CardDescription>
      </CardHeader>
      <Separator />
      <CardContent className="space-y-4">
        {error && (
          <div className="space-y-3">
            <FormAlert kind="error">{error}</FormAlert>
            <OtherWay />
            <Button variant="outline" size="sm" onClick={load}>Try again</Button>
          </div>
        )}
        {gone && (
          <div ref={goneRef} tabIndex={-1} className="wrap-anywhere outline-none">
            <FormAlert kind="success"><span><bdi>{gone}</bdi> is disconnected.</span></FormAlert>
          </div>
        )}
        {connected?.apps.length === 0 && (
          <p className="text-sm text-muted-foreground">No connected apps. When you use Sign in with CKAuth on a site, you'll see it here.</p>
        )}
        {connected && connected.apps.length > 0 && (
          <ul className="divide-y divide-border">
            {connected.apps.map(app => (
              <AppRow key={app.clientId} app={app} asking={asking === app.clientId}
                onAsk={() => { setGone(null); setAsking(app.clientId) }}
                onCancel={() => setAsking(null)}
                onDisconnected={() => handleDisconnected(app)} />
            ))}
          </ul>
        )}
        <BetaNote />
      </CardContent>
    </Card>
  )
}

// when this card fails, or its hourly limit is reached, there is still a way to cut an app off
function OtherWay() {
  return <p className="text-sm text-muted-foreground">Can't wait? Changing your password, further down this page, disconnects every app at once.</p>
}

type AppRowProps = { app: ConnectedApp, asking: boolean, onAsk: () => void, onCancel: () => void, onDisconnected: () => void }

// names and hosts can be as long as on the consent screen (80 and 253 characters), so they wrap and are never cut short
function AppRow({ app, asking, onAsk, onCancel, onDisconnected }: AppRowProps) {
  const buttonRef = useRef<HTMLButtonElement>(null)

  function handleCancel() {
    onCancel()
    // back where they were; the button is on the page all along
    buttonRef.current?.focus()
  }

  return (
    <li className="space-y-3 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <p className="flex flex-wrap items-center gap-2 font-medium">
            <bdi className="min-w-0 wrap-anywhere">{app.name}</bdi>
            {app.status === 'disabled' && <Badge variant="outline">Switched off</Badge>}
          </p>
          <p className="text-sm"><AppHost host={app.host} /></p>
          <p className="text-sm text-muted-foreground">You allowed: {scopeLabels(app.scopes).join(' · ')}</p>
          <p className="text-xs text-muted-foreground">
            Allowed <When value={app.allowedAt} />{app.changedAt && <> · changed <When value={app.changedAt} /></>}
          </p>
          {app.status === 'disabled' && <p className="text-xs text-muted-foreground">CKAuth has switched this app off, so it can't sign you in. What you allowed is kept until you disconnect it.</p>}
        </div>
        {/* every row's button says "Disconnect", so the label names the app for screen readers */}
        <Button ref={buttonRef} variant="outline" size="sm" className="shrink-0 self-start" onClick={onAsk} aria-expanded={asking} aria-label={`Disconnect ${isolate(app.name)}`}>
          <Unplug />Disconnect
        </Button>
      </div>
      {asking && <ConfirmDisconnect app={app} onCancel={handleCancel} onDisconnected={onDisconnected} />}
    </li>
  )
}

// a question, not a password: less access is always safe, and allowing the app needed no password either. it says what
// disconnecting can't do, since ckauth has no way to take back what the app already has
function ConfirmDisconnect({ app, onCancel, onDisconnected }: Pick<AppRowProps, 'app' | 'onCancel' | 'onDisconnected'>) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()

  // the question is read out, and the next tab stop is its first button. neither is focused: a stray enter shouldn't answer
  useEffect(() => { panelRef.current?.focus() }, [])

  async function handleConfirm() {
    setPending(true)
    setError(null)
    try {
      await disconnectApp(app.clientId)
      onDisconnected()
    } catch (caught) {
      setError(describeError(caught).formError ?? 'Could not disconnect this app')
      setPending(false)
    }
  }

  return (
    <div ref={panelRef} role="group" aria-labelledby={titleId} tabIndex={-1} onKeyDown={event => { if(event.key === 'Escape' && !pending) onCancel() }}
      className="space-y-3 rounded-xl border p-4 text-sm wrap-anywhere outline-none">
      <p id={titleId} className="font-medium">Disconnect <bdi>{app.name}</bdi>?</p>
      <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
        <li>It can no longer get your details from CKAuth, starting now.</li>
        <li>It keeps what it already received, and may keep you signed in there for a while. To have your data there deleted, ask <bdi>{app.name}</bdi>.</li>
        <li>If you use it again, it will ask for your permission first, and get the same ID for you as before.</li>
      </ul>
      {error && <><FormAlert kind="error">{error}</FormAlert><OtherWay /></>}
      <div className="flex flex-wrap gap-2">
        <Button variant="destructive" size="sm" onClick={handleConfirm} disabled={pending}>{pending ? 'Disconnecting…' : 'Yes, disconnect'}</Button>
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={pending}>Cancel</Button>
      </div>
    </div>
  )
}
