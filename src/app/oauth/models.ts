import { z } from 'zod'

// the consent screen's answer: allow, or cancel. strict, so nothing else rides along (no scopes, no user, no redirect):
// what is granted is only ever what the pending request holds
export const consentPayloadModel = z.object({
  allow: z.boolean(),
}).strict()

// the sign-out page's answer. the app and its return address are only looked up, so a wrong one isn't a 400: the person
// is signed out all the same and stays on ckauth
export const logoutConfirmPayloadModel = z.object({
  clientId: z.string().optional(),
  postLogoutRedirectUri: z.string().optional(),
  state: z.string().optional(),
  signOut: z.boolean()
}).strict()
