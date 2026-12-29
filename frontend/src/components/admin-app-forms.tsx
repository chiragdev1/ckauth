import { useId, useState, type MouseEvent, type ReactNode } from 'react'
import { ApiRequestError } from '@/lib/api.ts'
import { registerApp, updateApp, type AppSettings, type AppType, type AwaitSecret, type IdTokenAlg, type NewSecret, type RegisteredApp, type Work } from '@/lib/oauth-apps.ts'
import { useForm } from '@/lib/use-form.ts'
import { useReauth } from '@/components/admin-frame.tsx'
import { FormAlert, TextAreaField, TextField } from '@/components/form.tsx'
import { Button } from '@/components/ui/button.tsx'

// registering and changing an app (docs/specs/04-admin-apps.md). the api alone decides what a good address is, and its
// answers say what to type instead, so nothing is checked twice here

// one address per line. spaces around it and empty lines come from pasting
const linesOf = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean)
// in any order. both ways round: a line pasted twice over another has the same length, and all of it is in the old list
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every(item => b.includes(item)) && b.every(item => a.includes(item))

// a press that doesn't take the focus: leaving a field that is still empty shows an error under it, which would push the
// button down from under the pointer, and the click would miss
export const keepFocus = (event: MouseEvent) => event.preventDefault()

const scopeChoices = [
  { scope: 'openid', label: 'Who they are', note: 'An ID only this app gets. Always included.' },
  { scope: 'profile', label: 'Name' },
  { scope: 'email', label: 'Email address' },
  { scope: 'offline_access', label: 'Stay connected', note: 'Refresh tokens, for up to 30 days.' },
]

const typeChoices: { type: AppType, label: string, note: string }[] = [
  { type: 'confidential', label: 'Has its own server', note: 'It gets a secret, which only the server may know. CKAuth counts its token requests together, 600 in 15 minutes for the whole app.' },
  { type: 'public', label: 'Runs in a browser, on a phone or on a computer', note: 'It gets no secret, since anyone could read it there. CKAuth counts its token requests for each visitor\'s IP address.' },
]

const algChoices: { alg: IdTokenAlg, note: string }[] = [
  { alg: 'RS256', note: 'What most libraries expect.' },
  { alg: 'ES256', note: 'Only if the app is set to accept it.' },
]

function Choice({ label, note, ...props }: { label: string, note?: ReactNode } & React.ComponentProps<'input'>) {
  return (
    <label className="flex items-start gap-3 text-sm">
      <input className="mt-0.5 size-4 shrink-0 accent-primary focus-visible:ring-[3px] focus-visible:ring-ring/50" {...props} />
      <span className="min-w-0">
        <span className="font-medium">{label}</span>
        {note && <span className="block text-[0.8rem] text-muted-foreground">{note}</span>}
      </span>
    </label>
  )
}

function Choices({ legend, children }: { legend: string, children: ReactNode }) {
  return (
    <fieldset className="space-y-3">
      <legend className="mb-2 text-[0.8rem] font-medium tracking-wide">{legend}</legend>
      {children}
    </fieldset>
  )
}

function ScopeChoices({ scopes, onChange, hint }: { scopes: string[], onChange: (scopes: string[]) => void, hint?: string }) {
  return (
    <Choices legend="What it may ask people for">
      {scopeChoices.map(({ scope, label, note }) => (
        <Choice key={scope} type="checkbox" label={label} note={note} checked={scopes.includes(scope)} disabled={scope === 'openid'}
          onChange={event => onChange(event.target.checked ? [...scopes, scope] : scopes.filter(item => item !== scope))} />
      ))}
      {hint && <p className="text-[0.8rem] text-muted-foreground">{hint}</p>}
    </Choices>
  )
}

function AlgChoices({ value, onChange, hint }: { value: IdTokenAlg, onChange: (alg: IdTokenAlg) => void, hint: string }) {
  return (
    <Choices legend="How its ID tokens are signed">
      {algChoices.map(({ alg, note }) => <Choice key={alg} type="radio" name="idTokenAlg" label={alg} note={note} checked={value === alg} onChange={() => onChange(alg)} />)}
      <p className="text-[0.8rem] text-muted-foreground">{hint}</p>
    </Choices>
  )
}

const redirectHint = 'One per line, exactly as the app sends it. A site: https://shop.example/callback. On a computer: http://127.0.0.1/callback. On a phone: com.example.app:/callback'
const logoutHint = 'Where people may return after signing out. One per line, on the same host or scheme.'

const required = (message: string) => (value: string) => value.trim() ? undefined : message
const validate = { name: required('Enter the app\'s name'), redirectUris: required('Enter at least one address') }

type RegisterProps = { awaitSecret: AwaitSecret, onRegistered: (created: NewSecret) => void, onChanged: () => void }

export function RegisterAppForm({ awaitSecret, onRegistered, onChanged }: RegisterProps) {
  const runWithReauth = useReauth()
  const idPrefix = useId()
  // made once per form, so the same press sent twice registers one app
  const [clientId] = useState(() => crypto.randomUUID())
  const [type, setType] = useState<AppType>('confidential')
  const [scopes, setScopes] = useState(['openid', 'profile', 'email'])
  const [idTokenAlg, setIdTokenAlg] = useState<IdTokenAlg>('RS256')
  const [inPolicy, setInPolicy] = useState(false)
  const [policyError, setPolicyError] = useState(false)
  // the api found another app on this host: what it said, and for which addresses
  const [neighbour, setNeighbour] = useState<{ message: string, addresses: string } | null>(null)
  const [sharesHost, setSharesHost] = useState(false)

  const form = useForm({
    idPrefix,
    initial: { name: '', redirectUris: '', postLogoutRedirectUris: '' },
    validate,
    submit: async values => {
      if(!inPolicy) {
        setPolicyError(true)
        return
      }
      const registration = {
        clientId, type, scopes, idTokenAlg, name: values.name, sharesHost: sharesHost && neighbour?.addresses === values.redirectUris,
        redirectUris: linesOf(values.redirectUris), postLogoutRedirectUris: linesOf(values.postLogoutRedirectUris),
      }
      try {
        const { app, clientSecret } = await runWithReauth(() => awaitSecret(() => registerApp(registration)))
        onRegistered({ app, clientSecret: clientSecret ?? null })
      } catch (caught) {
        if(caught instanceof ApiRequestError && caught.code === 'HOST_IN_USE') {
          setNeighbour({ message: caught.message, addresses: values.redirectUris })
          setSharesHost(false)
          return
        }
        // registered by an earlier press whose answer never came: the list below then has it
        if(caught instanceof ApiRequestError && caught.code === 'ALREADY_REGISTERED') onChanged()
        throw caught
      }
    },
  })

  return (
    <form ref={form.formRef} onSubmit={form.onSubmit} noValidate className="space-y-5">
      <TextField label="Name" autoComplete="off" hint="People see it when they're asked to allow the app." error={form.errors.name} {...form.register('name')} />
      <Choices legend="Kind of app">
        {typeChoices.map(choice => <Choice key={choice.type} type="radio" name="type" label={choice.label} note={choice.note} checked={type === choice.type} onChange={() => setType(choice.type)} />)}
      </Choices>
      <TextAreaField label="Redirect addresses" hint={redirectHint} error={form.errors.redirectUris} {...form.register('redirectUris')} />
      <TextAreaField label="After sign-out" optional rows={2} hint={logoutHint} error={form.errors.postLogoutRedirectUris} {...form.register('postLogoutRedirectUris')} />
      <ScopeChoices scopes={scopes} onChange={setScopes} />
      <AlgChoices value={idTokenAlg} onChange={setIdTokenAlg} hint="The app and CKAuth must agree on it." />
      <p className="text-sm text-muted-foreground">The kind of app and its host can't be changed later. People get one ID per host, so an app on a new host is a new app.</p>
      <div className="space-y-2">
        <Choice type="checkbox" label="The Privacy Policy already names this app" note={<>Everyone must be able to read who gets their details before the first person signs in. <a href="/privacy" target="_blank" rel="noreferrer" className="font-medium text-primary underline underline-offset-4">Read the policy</a></>}
          checked={inPolicy} onChange={event => { setInPolicy(event.target.checked); setPolicyError(false) }} aria-describedby={policyError ? 'policy-error' : undefined} />
        {policyError && <p id="policy-error" role="alert" className="text-[0.8rem] text-destructive">Add the app to the Privacy Policy first, then tick this.</p>}
      </div>
      {neighbour && (
        <div className="space-y-3">
          <FormAlert kind="info"><span className="wrap-anywhere">{neighbour.message}.</span></FormAlert>
          <Choice type="checkbox" label="Both apps may know each person by the same ID" note="It can't be undone. Tick it only when the same people run both." checked={sharesHost} onChange={event => setSharesHost(event.target.checked)} />
        </div>
      )}
      {form.formError && <FormAlert kind="error">{form.formError}</FormAlert>}
      <Button type="submit" disabled={form.pending} onMouseDown={keepFocus}>{form.pending ? 'Registering…' : 'Register'}</Button>
    </form>
  )
}

// app: as it was when the form opened. latest: as the list has it now, which may be newer
type EditProps = { app: RegisteredApp, latest: RegisteredApp, work: Work, onSaved: () => void, onReload: () => void, onRestart: () => void, onCancel: () => void }

export function EditAppForm({ app, latest, work, onSaved, onReload, onRestart, onCancel }: EditProps) {
  const runWithReauth = useReauth()
  const [scopes, setScopes] = useState(app.scopes)
  const [idTokenAlg, setIdTokenAlg] = useState(app.idTokenAlg)
  const idPrefix = useId()
  // the app changed since this form opened. what was typed stays on screen until the admin lets it go
  const [refused, setRefused] = useState(false)
  const newer = latest.version !== app.version
  const outdated = refused || newer

  const form = useForm({
    idPrefix,
    initial: { name: app.name, redirectUris: app.redirectUris.join('\n'), postLogoutRedirectUris: app.postLogoutRedirectUris.join('\n') },
    validate,
    submit: async values => {
      const redirectUris = linesOf(values.redirectUris)
      const postLogoutRedirectUris = linesOf(values.postLogoutRedirectUris)
      const changes: Partial<AppSettings> = {
        ...(values.name.trim() !== app.name && { name: values.name }),
        ...(!sameList(redirectUris, app.redirectUris) && { redirectUris }),
        ...(!sameList(postLogoutRedirectUris, app.postLogoutRedirectUris) && { postLogoutRedirectUris }),
        ...(!sameList(scopes, app.scopes) && { scopes }),
        ...(idTokenAlg !== app.idTokenAlg && { idTokenAlg }),
      }
      if(Object.keys(changes).length === 0) {
        onCancel()
        return
      }
      try {
        await work(() => runWithReauth(() => updateApp(app, changes)))
        onSaved()
      } catch (caught) {
        if(caught instanceof ApiRequestError && caught.code === 'APP_CHANGED') {
          setRefused(true)
          onReload()
          return
        }
        throw caught
      }
    },
  })

  return (
    <form ref={form.formRef} onSubmit={form.onSubmit} noValidate className="space-y-5">
      <TextField label="Name" autoComplete="off" error={form.errors.name} {...form.register('name')} />
      <TextAreaField label="Redirect addresses" hint="One per line. Removing one ends the sign-ins on their way to it. People already signed in stay signed in; to end those too, switch the app off and on." error={form.errors.redirectUris} {...form.register('redirectUris')} />
      <TextAreaField label="After sign-out" optional rows={2} hint={logoutHint} error={form.errors.postLogoutRedirectUris} {...form.register('postLogoutRedirectUris')} />
      <ScopeChoices scopes={scopes} onChange={setScopes} hint="Removing one signs out everyone who allowed it. Added back, they are asked again." />
      <AlgChoices value={idTokenAlg} onChange={setIdTokenAlg} hint="The app and CKAuth must agree, so change it in the app too. It applies from the next sign-in or refresh." />
      {form.formError && <FormAlert kind="error">{form.formError}</FormAlert>}
      {outdated && (
        <div className="space-y-3">
          <FormAlert kind="error">This app was changed after you opened it, so what you typed isn't saved. Copy what you still need, then load the latest version.</FormAlert>
          <Button type="button" variant="outline" size="sm" onClick={newer ? onRestart : onReload}>Load the latest version</Button>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={form.pending || outdated} onMouseDown={keepFocus}>{form.pending ? 'Saving…' : 'Save'}</Button>
        <Button type="button" variant="ghost" onMouseDown={keepFocus} onClick={onCancel} disabled={form.pending}>Cancel</Button>
      </div>
    </form>
  )
}
