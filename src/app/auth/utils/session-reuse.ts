import type { Request } from 'express'
import { eq } from 'drizzle-orm'

import { usersTable } from '../../../db/schema.js'
import { describeDevice } from '../../../utils/device.js'
import { deliver } from '../../mail/deliver.js'
import { recordEvent } from './audit.js'
import { auditActions } from './constants.js'
import { describeClient, endReusedSession, type Executor } from './sessions.js'

// ends the session a replaced refresh token belongs to, if it is one (sessions.ts), and records it in the same transaction
export async function endIfReused(tx: Executor, req: Request, refreshToken: string) {
  const ended = await endReusedSession(tx, refreshToken)
  if(!ended) {
    return null
  }
  // the same browser at the same address is most likely a renewal whose answer never arrived, not someone else
  const client = describeClient(req)
  const sameBrowser = client.userAgent === ended.userAgent && client.ipAddress !== null && client.ipAddress === ended.ipAddress
  await recordEvent(tx, req, {action: auditActions.SESSION_REUSE_DETECTED, actorId: null, targetId: ended.userId, details: {sameBrowser}})
  const [owner] = await tx.select({email: usersTable.email, firstName: usersTable.firstName}).from(usersTable).where(eq(usersTable.id, ended.userId))
  return {...ended, ...owner!, sameBrowser}
}

// after the commit. nothing is sent for the same browser; the session ended and the event is recorded either way
export function tellOfReuse(req: Request, reuse: Awaited<ReturnType<typeof endIfReused>>) {
  if(!reuse || reuse.sameBrowser) {
    return
  }
  deliver(req.log, {kind: 'session-reuse', to: reuse.email, userId: reuse.userId, details: {firstName: reuse.firstName, device: describeDevice(reuse.userAgent), ipAddress: reuse.ipAddress}})
}
