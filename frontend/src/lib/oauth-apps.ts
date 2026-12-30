import { useCallback, useEffect, useState } from 'react'
import { api } from './api.ts'
import { lockIn, type AdminLock, type Page } from './admin.ts'
import type { AppPlace } from './oauth.ts'
import { describeError } from './validation.ts'

// the apps that may use sign in with ckauth, for admins (docs/API.md, "Apps"; docs/specs/04-admin-apps.md)

export type AppType = 'confidential' | 'public'
export type IdTokenAlg = 'RS256' | 'ES256'

export type RegisteredApp = Required<AppPlace> & {
  clientId: string
  name: string
  type: AppType
  status: 'active' | 'disabled'
  redirectUris: string[]
  postLogoutRedirectUris: string[]
  allowedOrigins: string[]
  scopes: string[]
  // the algorithm its id tokens are signed with
  idTokenAlg: IdTokenAlg
  createdAt: string
  updatedAt: string | null
  // how many people allow it, never who
  people: number
  // the secret before the last renewal, while it still works
  previousSecretEndsAt: string | null
  // which state of the app this is; a change sends it back, so two admins can't undo each other
  version: string
}

// what only one answer ever holds. it lives in the page's memory until the panel is closed, and nowhere else
export type NewSecret = { app: Pick<RegisteredApp, 'clientId' | 'name'>, clientSecret: string | null }

// wraps a request whose answer may hold a secret: until it's in, leaving the page would lose it
export type AwaitSecret = <T>(request: () => Promise<T>) => Promise<T>

// wraps the request of an app's open panel, which can't be closed until it's answered
export type Work = <T>(request: () => Promise<T>) => Promise<T>

export const APPS_PAGE_SIZE = 20

export type AppSettings = Pick<RegisteredApp, 'name' | 'redirectUris' | 'postLogoutRedirectUris' | 'scopes' | 'idTokenAlg'>
export type Registration = AppSettings & { clientId: string, type: AppType, sharesHost: boolean }

const call = <T>(path: string, method: 'POST' | 'PATCH', body?: unknown) => api<T>(`/admin/apps${path}`, { method, body, authed: true }).then(({ data }) => data)

export const registerApp = (registration: Registration) => call<{ app: RegisteredApp, clientSecret?: string }>('', 'POST', registration)
export const updateApp = (app: RegisteredApp, changes: Partial<AppSettings>) => call<RegisteredApp>(`/${app.clientId}`, 'PATCH', { version: app.version, ...changes })
export const renewSecret = (app: RegisteredApp, overlapHours: number) => call<{ app: RegisteredApp, clientSecret: string }>(`/${app.clientId}/secret`, 'POST', { version: app.version, overlapHours })
export const switchApp = (app: RegisteredApp, on: boolean) => call<RegisteredApp>(`/${app.clientId}/${on ? 'enable' : 'disable'}`, 'POST')

export function useApps() {
  const [page, setPage] = useState(1)
  const [list, setList] = useState<Page<'apps', RegisteredApp> & { available: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [locked, setLocked] = useState<AdminLock | null>(null)
  const [loading, setLoading] = useState(true)
  const [reloads, setReloads] = useState(0)

  useEffect(() => {
    // a slow answer for an old page must not overwrite a newer one
    let cancelled = false
    setLoading(true)
    api<Page<'apps', RegisteredApp> & { available: boolean }>(`/admin/apps?page=${page}&limit=${APPS_PAGE_SIZE}`, { authed: true }).then(({ data }) => {
      if(cancelled) return
      setList(data)
      setError(null)
    }, caught => {
      if(cancelled) return
      setLocked(lockIn(caught))
      setError(describeError(caught).formError ?? 'Could not load the apps, please try again')
    }).finally(() => { if(!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [page, reloads])

  const reload = useCallback(() => setReloads(current => current + 1), [])
  const total = list?.pagination.total ?? 0

  return { apps: list?.apps ?? null, available: list?.available ?? true, total, page, totalPages: Math.max(1, Math.ceil(total / APPS_PAGE_SIZE)), setPage, error, locked, loading, reload }
}
