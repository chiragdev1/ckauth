// the pending request's id from a url (/sign-in?continue=, /authorize/consent?request=): the oauth_requests row's uuid,
// or null for anything else, which is then ignored rather than sent to the api. its own module, with no imports, because
// GuestOnly (in the first-load bundle) needs it and the rest of lib/oauth.ts would only weigh the home page down
const requestIdFormat = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function pendingRequestId(value: string | null) {
  return value !== null && requestIdFormat.test(value) ? value : null
}
