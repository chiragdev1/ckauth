import { spawn } from 'node:child_process'
import pg from 'pg'
// .ts sources: the same code an authenticator app would show, without a second copy of the algorithm
import { stepAt, totpCode } from '../src/app/auth/utils/totp.ts'
import { e2eDatabaseUrl } from './database-url.ts'
import { E2E_TOTP_KEY } from './totp-key.ts'

// making an admin with a sign-in code, the way the server does it, for every spec that needs one

export type User = {email: string, password: string, firstName: string}

export async function query(text: string, values: unknown[]) {
  const client = new pg.Client({connectionString: e2eDatabaseUrl()})
  await client.connect()
  try {
    return (await client.query(text, values)).rows
  } finally {
    await client.end()
  }
}

// the built command, as docker exec runs it; answer types a code once it has seen the secret
export function manageUsers(args: string[], answer?: (output: string) => string) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/scripts/manage-users.js', ...args], {env: {
      ...process.env, NODE_ENV: 'test', DATABASE_URL: e2eDatabaseUrl(), TOTP_ENCRYPTION_KEY: E2E_TOTP_KEY,
      MAIL_TRANSPORT: 'memory', RESEND_API_KEY: 're_test_unused', EMAIL_FROM: 'CKAuth <no-reply@ckauth.test>', IMAGEKIT_PRIVATE_KEY: '',
    }})
    let output = ''
    let answered = false
    const read = (chunk: Buffer) => {
      output += chunk
      if(!answered && output.includes('Code from the app: ')) {
        answered = true
        child.stdin.end(`${answer?.(output) ?? ''}\n`)
      }
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.on('error', reject)
    child.on('close', (exitCode) => exitCode === 0 ? resolve(output) : reject(new Error(output)))
  })
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function secretIn(output: string) {
  const bits = [...output.match(/[?&]secret=([A-Z2-7]+)/)![1]!].map((character) => BASE32.indexOf(character).toString(2).padStart(5, '0')).join('')
  return Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)))
}

export const codeNow = (secret: Buffer, stepsAway = 0) => totpCode(secret, stepAt(Date.now()) + stepsAway)

export async function enrol(user: User) {
  return secretIn(await manageUsers(['mfa', user.email], (output) => codeNow(secretIn(output))))
}

// each code works once, so a test would otherwise wait up to 30 seconds for the next
export const forgetUsedCodes = (user: User) => query('update user_totp set last_used_step = 0 where user_id = (select id from users where email = $1)', [user.email])
