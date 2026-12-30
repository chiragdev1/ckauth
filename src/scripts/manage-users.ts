// admin tasks the http api deliberately can't do: making the first admin, and demoting or removing an admin.
// running it needs shell access to the server, which is the point: a stolen admin session can't reach it.
//
//   local:       pnpm build && pnpm admin <command>
//   production:  docker exec ckauth-api-1 node dist/scripts/manage-users.js <command>   (any folder on the vps; see docs/DEPLOYMENT.md, "Admins")
//
// commands:
//   role <email> <user|admin>   set a user's role (takes effect on their next request)
//   delete <email>              delete a user and their avatar (no email is sent, unlike a delete from /admin)
//   admins                      list every admin, and whether each has a second factor
//   mfa <email>                 set up an admin's second factor, or replace it (a lost phone). it asks for a code, so in
//                               production run it with docker exec -it. signs the admin out everywhere and cancels a
//                               change of email that is waiting
import { once } from 'node:events'
import { createInterface } from 'node:readline/promises'
import { eq } from 'drizzle-orm'
import { z } from 'zod'

import { db } from '../db/index.js'
import { userTotpTable, usersTable } from '../db/schema.js'
import { emailModel, totpCodeModel } from '../app/auth/models.js'
import { auditActions, availableUserRoles, userRolesEnum } from '../app/auth/utils/constants.js'
import { recordEvent } from '../app/auth/utils/audit.js'
import { enrolSecondFactor } from '../app/auth/utils/enrol-second-factor.js'
import { base32, createTotpSecret, matchingStep, otpauthUrl } from '../app/auth/utils/totp.js'
import { loadTotpKey } from '../app/auth/utils/totp-secret.js'
import { logger } from '../utils/logger.js'
import { deletePhoto, queuePhotoDeletion } from '../app/photos/deletions.js'

const usage = 'usage: manage-users role <email> <user|admin> | delete <email> | admins | mfa <email>'

// a mistyped code or two is normal; more means the phone's clock is wrong or the secret was copied badly
const CODE_ATTEMPTS = 5

async function setRole(rawEmail: string | undefined, rawRole: string | undefined) {
  const email = emailModel.parse(rawEmail)
  const role = z.enum(availableUserRoles).parse(rawRole)

  // recorded like an api action, with no actor: whoever had shell access to the server
  const user = await db.transaction(async (tx) => {
    const [updated] = await tx.update(usersTable).set({role}).where(eq(usersTable.email, email)).returning({id: usersTable.id, emailVerified: usersTable.emailVerified})
    if(updated) {
      // only admins have a second factor. left behind, it would keep asking someone who can no longer have it replaced
      const removed = role === userRolesEnum.ADMIN ? [] : await tx.delete(userTotpTable).where(eq(userTotpTable.userId, updated.id)).returning({userId: userTotpTable.userId})
      await recordEvent(tx, null, {action: auditActions.ROLE_CHANGED, targetId: updated.id, details: {role, ...(removed.length > 0 && {secondFactorRemoved: true})}})
    }
    return updated
  })

  if(!user) {
    throw new Error(`no user with email ${email}`)
  }

  console.log(`${email} is now ${role}`)
  // authenticateToken turns unverified users away before the role is ever checked
  if(!user.emailVerified) {
    console.log('note: this account has not verified its email yet, so it cannot sign in until it does')
  }
  if(role === userRolesEnum.ADMIN) {
    console.log(`next: /admin stays closed to them until they have a second factor. set it up with: mfa ${email}`)
  }
}

async function deleteUser(rawEmail: string | undefined) {
  const email = emailModel.parse(rawEmail)

  const user = await db.transaction(async (tx) => {
    const [deleted] = await tx.delete(usersTable).where(eq(usersTable.email, email)).returning({id: usersTable.id, avatarFileId: usersTable.avatarFileId})
    if(deleted) {
      await recordEvent(tx, null, {action: auditActions.USER_DELETED, targetId: deleted.id, details: {email}})
    }
    return deleted && {...deleted, photo: await queuePhotoDeletion(tx, deleted.avatarFileId)}
  })

  if(!user) {
    throw new Error(`no user with email ${email}`)
  }

  console.log(`deleted ${email}`)

  // the row is gone either way, so a leftover file doesn't fail this. one try here; the api does the rest
  if(user.photo) {
    await deletePhoto(user.photo).catch((error) => {
      console.error(`could not delete avatar ${user.avatarFileId} from ImageKit yet, the api will keep trying:`, error instanceof Error ? error.message : error)
    })
  }
}

async function listAdmins() {
  const admins = await db.select({email: usersTable.email, firstName: usersTable.firstName, enrolled: userTotpTable.userId}).from(usersTable)
    .leftJoin(userTotpTable, eq(userTotpTable.userId, usersTable.id)).where(eq(usersTable.role, userRolesEnum.ADMIN))

  if(admins.length === 0) {
    console.log('no admins yet')
  }
  for(const admin of admins) {
    console.log(`${admin.email} (${admin.firstName}), second factor: ${admin.enrolled ? 'yes' : 'no'}`)
  }
}

async function setUpSecondFactor(rawEmail: string | undefined) {
  const email = emailModel.parse(rawEmail)
  const [user] = await db.select({id: usersTable.id, email: usersTable.email, firstName: usersTable.firstName, role: usersTable.role, emailVerified: usersTable.emailVerified})
    .from(usersTable).where(eq(usersTable.email, email))
  if(!user) {
    throw new Error(`no user with email ${email}`)
  }
  if(user.role !== userRolesEnum.ADMIN) {
    throw new Error(`${email} is not an admin, and only admins have a second factor`)
  }
  if(!user.emailVerified) {
    throw new Error(`${email} has not verified its email yet. do that first, then run this again`)
  }
  const key = loadTotpKey()
  if(!key) {
    throw new Error('TOTP_ENCRYPTION_KEY is missing or is not 64 hexadecimal characters. nothing was changed. see "Admins" in docs/DEPLOYMENT.md')
  }

  const secret = createTotpSecret()
  // only on this terminal: never in the log, an email or an event
  console.log(`In your authenticator app, add an account by typing in this key (time-based, 6 digits):

  ${base32(secret).match(/.{4}/g)?.join(' ')}

or open this address on the phone:

  ${otpauthUrl(secret, process.env.APP_NAME || 'CKAuth', email)}

Nothing is saved until a code from the app works. Clear this terminal afterwards.
`)

  const step = await askForCode(secret)
  const {replaced, sessionsEnded} = await enrolSecondFactor(key, user.id, secret, step, user.email)
  console.log(`second factor ${replaced ? 'replaced' : 'set up'} for ${email}. ${sessionsEnded} signed-in device(s) were signed out`)
  console.log('sign in again with the password and the next code the app shows: the one just typed is used up')

  // imported here, so the other commands work without the mail settings. already saved, so a failed mail is only reported.
  // waited for: the connection to the database closes when this ends
  try {
    const { deliver } = await import('../app/mail/deliver.js')
    const accepted = await deliver(logger, {kind: 'mfa-enrolled', to: user.email, userId: user.id, details: {firstName: user.firstName, replaced}})
    if(!accepted) {
      console.error('could not email them about it. the api tries again for a day, unless the line above says "refused" or "failed email not saved"')
    }
  } catch (error) {
    console.error('could not email them about it:', error instanceof Error ? error.message : error)
  }
}

// proves the app on the phone has the secret and the right time, before anything depends on it
async function askForCode(secret: Buffer) {
  const terminal = createInterface({input: process.stdin, output: process.stdout})
  // without a keyboard (docker exec with no -it) the input ends at once, and a question would then never be answered
  const closed = once(terminal, 'close').then(() => {
    throw new Error('no code was typed, so nothing was saved. in production, run this with docker exec -it')
  })
  closed.catch(() => {})
  try {
    for(let attempt = 1; attempt <= CODE_ATTEMPTS; attempt++) {
      const typed = totpCodeModel.safeParse(await Promise.race([terminal.question('Code from the app: '), closed]))
      const step = typed.success ? matchingStep(secret, typed.data) : null
      if(step !== null) {
        return step
      }
      console.log('that code doesn\'t match. check that the phone sets its time automatically, and type the newest code')
    }
    throw new Error('no right code, so nothing was saved. run the command again for a new key')
  } finally {
    terminal.close()
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)

  if(command === 'role') {
    await setRole(args[0], args[1])
  } else if(command === 'delete') {
    await deleteUser(args[0])
  } else if(command === 'admins') {
    await listAdmins()
  } else if(command === 'mfa') {
    await setUpSecondFactor(args[0])
  } else {
    throw new Error(usage)
  }
}

try {
  await main()
} catch (error) {
  // zod's message is a json dump, so show just the first issue
  const message = error instanceof z.ZodError ? error.issues[0]?.message : error instanceof Error ? error.message : String(error)
  console.error(`error: ${message}`)
  process.exitCode = 1
} finally {
  // close the pool so the process exits instead of waiting on idle connections
  await db.$client.end()
}
