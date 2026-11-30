import { z } from 'zod'

// the consent screen's answer: allow, or cancel. strict, so nothing else rides along (no scopes, no user, no redirect):
// what is granted is only ever what the pending request holds
export const consentPayloadModel = z.object({
  allow: z.boolean(),
}).strict()
