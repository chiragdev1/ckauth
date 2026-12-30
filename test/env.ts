// loaded with --import before any test file (and before the app's own `dotenv/config`), so these values win:
// dotenv never overrides a variable that is already set, even to ''
import { claimTestDatabase, testDatabaseUrl } from './database-url.js'

process.env.NODE_ENV = 'test'
// NODE_TEST_CONTEXT is set in the processes that run test files. the runner itself loads this too, and claims nothing: it
// opens no database, but must not keep the development one either
process.env.DATABASE_URL = process.env.NODE_TEST_CONTEXT ? await claimTestDatabase() : testDatabaseUrl(1)

// mails go to the in-memory outbox in src/utils/mail.ts instead of Resend
process.env.MAIL_TRANSPORT = 'memory'
process.env.RESEND_API_KEY = 're_test_unused'
process.env.EMAIL_FROM = 'CKAuth <no-reply@ckauth.test>'
process.env.FRONTEND_URL = 'http://ckauth.test'

// no request lines in the test output; request-logger.test.ts tests what would be logged directly.
// scripts/proof/log-search.js turns them on, to search them
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL ?? 'silent'

// no redis: each test file counts rate limits in its own memory, starting from zero
process.env.REDIS_URL = ''
// no imagekit: avatar deletes fail quietly (and are logged) instead of calling the real service
process.env.IMAGEKIT_PRIVATE_KEY = ''

// fixed values rather than the ones in .env, so token tests can assert exact lifetimes on any machine (and in CI, with no .env)
process.env.ACCESS_TOKEN_SECRET_KEY = 'test-access-secret'
process.env.REFRESH_TOKEN_SECRET_KEY = 'test-refresh-secret'
process.env.ACCESS_TOKEN_EXPIRY = '15m'
process.env.REFRESH_TOKEN_EXPIRY = '1d'

// encrypts the admins' second factors, made per run like the signing key below
process.env.TOTP_ENCRYPTION_KEY = randomBytes(32).toString('hex')

// sign in with ckauth is on in tests, so its routes are tested; oidc.test.ts also checks the switched-off app
process.env.OIDC_ENABLED = 'true'

// throwaway keys made per run, so the oidc tests sign and verify with real keys and none is checked in
import { generateKeyPairSync, randomBytes } from 'node:crypto'
process.env.OIDC_SIGNING_KEY = generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey.export({type: 'pkcs8', format: 'pem'}) as string
// and an rsa key for rs256. one is slow to make, so the runner makes it once and every test process inherits it
process.env.TEST_OIDC_RSA_KEY ??= generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey.export({type: 'pkcs8', format: 'pem'}) as string
process.env.OIDC_RSA_SIGNING_KEY = process.env.TEST_OIDC_RSA_KEY
