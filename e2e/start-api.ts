// playwright.config.ts starts this as its API server (webServer), with PORT and FRONTEND_URL set. it runs the built app
// (dist/, so `pnpm build` first) against its own database, ckauth_e2e, so neither development data nor `pnpm test`'s
// ckauth_test is touched, and both suites can run at once.
// .ts imports with the extension: node runs this file itself and only strips the types
import 'dotenv/config'
import { generateKeyPairSync } from 'node:crypto'
import { prepareDatabase } from '../test/global-setup.ts'
import { e2eDatabaseUrl } from './database-url.ts'
import { E2E_TOTP_KEY } from './totp-key.ts'

// set before the app is imported, so these win over .env (dotenv never overrides a variable that is already set)
process.env.NODE_ENV = 'test'
process.env.DATABASE_URL = e2eDatabaseUrl()

// mails stay in memory; the tests read them through GET /dev/outbox, the way a user would open their inbox
process.env.MAIL_TRANSPORT = 'memory'
process.env.RESEND_API_KEY = 're_test_unused'
process.env.EMAIL_FROM = 'CKAuth <no-reply@ckauth.test>'

// warnings and errors still reach the terminal; one line per request would bury them
process.env.LOG_LEVEL = 'warn'

// no redis: rate limits are counted in this process's memory, so every test shares them (see fixtures.ts, fake IPs)
process.env.REDIS_URL = ''
process.env.IMAGEKIT_PRIVATE_KEY = ''

process.env.ACCESS_TOKEN_SECRET_KEY = 'e2e-access-secret'
process.env.REFRESH_TOKEN_SECRET_KEY = 'e2e-refresh-secret'
process.env.ACCESS_TOKEN_EXPIRY = '15m'
process.env.REFRESH_TOKEN_EXPIRY = '1d'

// sign in with ckauth (behind its kill switch in production), with throwaway signing keys for this run
process.env.OIDC_ENABLED = 'true'
process.env.OIDC_SIGNING_KEY = generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey.export({type: 'pkcs8', format: 'pem'}) as string
process.env.OIDC_RSA_SIGNING_KEY = generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey.export({type: 'pkcs8', format: 'pem'}) as string

// the same for the tests, which run manage-users themselves (admin-code.spec.ts)
process.env.TOTP_ENCRYPTION_KEY = E2E_TOTP_KEY

await prepareDatabase(process.env.DATABASE_URL)
await import('../dist/index.js')
