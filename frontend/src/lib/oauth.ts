import { api } from './api.ts'

// sign in with ckauth's pending request (docs/API.md, "Sign in with CKAuth"): /authorize saves it and sends the browser
// here with only its id. every answer that leaves ckauth comes back as {redirectTo}, and the page navigates there itself,
// because a plain form post would be stopped by the csp's form-action 'self' (docs/OIDC.md, rule 11)

// where an app is (docs/API.md): a site by its host, a mobile app by its private scheme, or a program on this device.
// optional: an api from before it was added sends only the host
export type AppPlace = { host: string, kind?: 'web' | 'mobile' | 'device' }

export type PendingRequest = { app: AppPlace & { name: string }, scopes: string[] }

type Redirect = { redirectTo: string }

export async function getPendingRequest(id: string) {
  return (await api<PendingRequest>(`/oauth/requests/${id}`, { authed: true })).data
}

// after sign-in: the api decides whether that was enough, whether the consent screen is needed, or whether the app is
// already allowed
export async function continuePendingRequest(id: string) {
  return (await api<Redirect>(`/oauth/requests/${id}/continue`, { method: 'POST', authed: true })).data.redirectTo
}

// account is the person the screen showed: signed in as someone else since (another tab), the api shows the screen again
export async function answerPendingRequest(id: string, allow: boolean, account: string) {
  return (await api<Redirect>(`/oauth/requests/${id}/consent`, { method: 'POST', body: { allow, account }, authed: true })).data.redirectTo
}

// the codes /authorize/error explains; anything else in its url gets the generic text, never shown as it came
export const oauthErrorCodes = ['invalid_client', 'invalid_redirect_uri', 'invalid_request', 'temporarily_unavailable', 'server_error', 'request_expired', 'invalid_logout'] as const
export type OauthErrorCode = typeof oauthErrorCodes[number]

// where a failed call sends the person. the session ended (401: signed out in another tab, or expired): sign in again,
// and the request, still waiting, carries on. otherwise an error page: the request is gone (404), too many tries (429),
// or anything else
export function pageAfterFailure(status: number | undefined, id: string) {
  if(status === 401) return `/sign-in?continue=${id}`
  const code: OauthErrorCode = status === 404 ? 'request_expired' : status === 429 ? 'temporarily_unavailable' : 'server_error'
  return `/authorize/error?error=${code}`
}

// signing out at ckauth on an app's request (docs/specs/01-logout.md). the page's url is anyone's to write, so it only
// passes the values on: the api decides which app this is and whether its address is one to go back to

export type LogoutRequest = { app: AppPlace & { name: string } | null, signedInAs: string | null }

// no `authed` on either: they work without a live access token, like /auth/logout
export async function getLogoutRequest(params: URLSearchParams) {
  return (await api<LogoutRequest>(`/oauth/logout/request?${params}`)).data
}

// null when there is no checked address: stay on ckauth. params is null when the page named no app: then none is sent, so
// nobody lands on an app they weren't told about. a value sent twice is left out, as the api does
export async function answerLogoutRequest(params: URLSearchParams | null, signOut: boolean) {
  const value = (name: string) => params?.getAll(name).length === 1 ? params.get(name) ?? undefined : undefined
  const body = { clientId: value('client_id'), postLogoutRedirectUri: value('post_logout_redirect_uri'), state: value('state'), signOut }
  return (await api<{ redirectTo: string | null }>('/oauth/logout/confirm', { method: 'POST', body })).data.redirectTo
}

// the apps this person allowed, on their dashboard (docs/specs/05-connected-apps.md)

export type ConnectedApp = AppPlace & {
  clientId: string
  name: string
  // disabled: ckauth switched it off, and it can't sign anyone in until it's switched on again
  status: 'active' | 'disabled'
  scopes: string[]
  allowedAt: string
  // null until it was allowed something more
  changedAt: string | null
}

// available: whether this ckauth offers sign in with ckauth at all
export async function getConnectedApps() {
  return (await api<{ available: boolean, apps: ConnectedApp[] }>('/auth/apps', { authed: true })).data
}

export async function disconnectApp(clientId: string) {
  await api(`/auth/apps/${clientId}`, { method: 'DELETE', authed: true })
}
