// every response from the api has this shape (see docs/API.md, "Response format")
type ApiEnvelope<T> = {
  success: boolean
  message: string
  data: T
  // only on the few errors a client handles specially, e.g. REAUTH_REQUIRED
  code?: string
}

export class ApiRequestError extends Error {
  status: number
  code: string | undefined

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export type User = {
  id: string
  firstName: string
  lastName: string | null
  age: number | null
  email: string
  emailVerified: boolean
  role: 'user' | 'admin'
  avatarUrl: string | null
  createdAt: string
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  body?: unknown
  // only protected endpoints refresh on 401; on sign-in or verify-email a 401 means wrong password
  authed?: boolean
}

// the requests whose answer changes the session's cookies. tabs share one set of cookies and a browser keeps whichever answer
// arrives last, so a refresh crossing a confirmation in another tab could leave cookies that no longer work
const COOKIE_CHANGES = new Set(['POST /auth/refresh', 'POST /admin/reauth', 'POST /auth/logout', 'POST /auth/change-password', 'POST /oauth/logout/confirm'])

// a request that hangs in one tab must not freeze the others: after this long, go ahead without a turn
const TURN_WAIT_MS = 5000

// runs send while no other tab runs one of these. the lock is held for this one request and never around api(): a 401 on a
// confirmation refreshes, which would wait for ever for a turn its own caller holds
async function inTurn<T>(send: () => Promise<T>): Promise<T> {
  // missing in an old browser or on plain http. the worst case is one more sign-in
  const locks = globalThis.navigator?.locks
  if(!locks) return send()

  const waiting = new AbortController()
  const timer = setTimeout(() => waiting.abort(), TURN_WAIT_MS)
  // only the waiting can be given up. a flag and not the error's name: the request's own failure must never send it twice
  let started = false
  try {
    return await locks.request('ckauth-session', { signal: waiting.signal }, () => {
      started = true
      clearTimeout(timer)
      return send()
    })
  } catch (error) {
    if(started) throw error
    return send()
  } finally {
    clearTimeout(timer)
  }
}

async function rawRequest<T>(path: string, { method = 'GET', body }: RequestOptions): Promise<ApiEnvelope<T>> {
  const isForm = body instanceof FormData
  const send = () => fetch(`/api${path}`, {
    method,
    credentials: 'include',
    // the browser sets the multipart boundary itself, so FormData must not get a Content-Type
    headers: body === undefined || isForm ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  })
  const response = await (COOKIE_CHANGES.has(`${method} ${path}`) ? inTurn(send) : send())

  // caddy or a crashed api can return html or nothing, so don't assume json
  const payload = await response.json().catch(() => null) as ApiEnvelope<T> | null
  if(!response.ok || !payload) {
    throw new ApiRequestError(response.status, payload?.message ?? 'Something went wrong, please try again', payload?.code)
  }
  return payload
}

// shared by every request that hits a 401 at the same moment
let refreshInFlight: Promise<boolean> | null = null

// told when a session that existed stops working (signed out on another device, expired, account deleted, or a deploy
// that changed the token format), so the app can say why instead of silently showing the sign-in page
const sessionEndedListeners = new Set<() => void>()

export function onSessionEnded(listener: () => void) {
  sessionEndedListeners.add(listener)
  return () => { sessionEndedListeners.delete(listener) }
}

// how long to wait for another tab's new cookies before asking again
const RENEWED_ELSEWHERE_WAITS_MS = [300, 1000]

// two tabs opened together (a browser restoring its windows) send the same refresh token and only one wins. the other is
// told SESSION_RENEWED: the session is alive, and the winner's cookies are about to reach this browser, so ask again
async function requestRefresh(): Promise<unknown> {
  for(const wait of RENEWED_ELSEWHERE_WAITS_MS) {
    try {
      // rawRequest, not api(): a 401 from /auth/refresh must not trigger another refresh
      return await rawRequest('/auth/refresh', { method: 'POST' })
    } catch (error) {
      if(!(error instanceof ApiRequestError) || error.code !== 'SESSION_RENEWED') throw error
      await new Promise(resolve => setTimeout(resolve, wait))
    }
  }
  return rawRequest('/auth/refresh', { method: 'POST' })
}

// returns true if the session was refreshed and the original request is worth retrying
function refreshSession(): Promise<boolean> {
  refreshInFlight ??= requestRefresh()
    // a failed refresh means "signed out", so callers get the original 401 instead of a new error
    .then(() => true, error => {
      // "not provided" is a visitor who was never signed in. any other failure means this browser had a session that
      // no longer works: tell the app. the api has already cleared the dead cookies. never call /auth/logout from here:
      // nobody clicked, and it would end a session another tab has just renewed or started
      if(error instanceof ApiRequestError && error.status === 401 && error.code !== 'NO_SESSION') {
        sessionEndedListeners.forEach(listener => listener())
      }
      return false
    })
    // cleared only once settled, so every 401 that arrives while it runs reuses the same refresh
    .finally(() => { refreshInFlight = null })
  return refreshInFlight
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<ApiEnvelope<T>> {
  try {
    return await rawRequest<T>(path, options)
  } catch (error) {
    if(options.authed && error instanceof ApiRequestError && error.status === 401 && await refreshSession()) {
      return rawRequest<T>(path, options)
    }
    throw error
  }
}
