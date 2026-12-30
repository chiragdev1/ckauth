import { eq } from 'drizzle-orm'
import type { Request, Response } from 'express'
import { ipKeyGenerator, rateLimit, type Options, type Store } from 'express-rate-limit'
import { RedisStore, type RedisReply } from 'rate-limit-redis'
import { createClient } from 'redis'

import { db } from '../../db/index.js'
import { usersTable } from '../../db/schema.js'
import { ApiError } from '../../utils/api-error.js'
import { logger } from '../../utils/logger.js'
import { emailModel } from '../auth/models.js'
import { isMarkOf, readBrowserCookie } from '../auth/utils/known-browser.js'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE

// for the two routes that only send a mail: when a count for the email refuses, one has normally just gone out, and its
// link may still work. the same words whether or not there is an account. the website shows them (lib/validation.ts)
const USE_THE_NEWEST_EMAIL = 'Too many requests. Use the newest email we sent, or try again later'

// with REDIS_URL every instance shares one count; without it each process counts on its own, which is fine for local development.
// disableOfflineQueue: while redis is unreachable a command fails at once instead of waiting in a queue, so the limiter's
// fail-open (passOnStoreError) lets the request through straight away; queued, every limited request stalled for ~5 s
const redisClient = process.env.REDIS_URL ? createRedisClient(process.env.REDIS_URL) : null

function createRedisClient(url: string) {
  try {
    return createClient({url, disableOfflineQueue: true})
  } catch {
    // node's own error carries the whole address, password included, and an uncaught one is printed with it. the api still
    // stops here, as it did before: a limiter that silently counts in memory would hide the typo
    throw new Error('REDIS_URL is not a valid redis address')
  }
}

if(redisClient) {
  // without an error listener a lost connection would crash the process; the client reconnects on its own
  redisClient.on('error', (error) => logger.error({err: error}, 'redis error'))
  redisClient.connect().catch((error) => logger.error({err: error}, 'could not connect to redis'))
}

const PING_EVERY_MS = 30 * 1000
const PING_ANSWER_MS = 5 * 1000

// a redis that is connected but frozen raises no error: commands just wait, and limited requests with them. so it's asked
// every 30 s, and given 5 s to answer. it only reports; the limiters still fail open as before. called once, by index.ts
export function watchRedis() {
  if(!redisClient) {
    // fine locally. in production it means each process counts on its own, and counts start again at every restart
    if(process.env.NODE_ENV === 'production') {
      logger.error('rate limits counted in memory')
    }
    return
  }
  const notAnswering = (error?: unknown) => logger.error({err: error}, 'redis not answering')
  let waiting = false
  setInterval(() => {
    // the last ping is still unanswered: say so again, and don't queue another behind it
    if(waiting) {
      notAnswering()
      return
    }
    waiting = true
    let reported = false
    const late = setTimeout(() => {
      reported = true
      notAnswering()
    }, PING_ANSWER_MS).unref()
    const answered = () => {
      waiting = false
      clearTimeout(late)
    }
    // both handlers on the ping itself, never .finally(): a rejection left unhandled would end the process (utils/crash.ts)
    redisClient.ping().then(answered, (error) => {
      answered()
      // one line for each check: a ping that was already late has had its line
      if(!reported) {
        notAnswering(error)
      }
    })
  }, PING_EVERY_MS).unref()
}

// stops redis's reconnect loop, which otherwise keeps the process alive; for a clean exit (the tests, a graceful shutdown)
export function closeRateLimitStore() {
  try {
    redisClient?.destroy()
  } catch {
    // already closed
  }
}

// giving a count back when its key is gone (its window just ended, or redis restarted) would make a new key that never
// expires, with an email or an ip address in its name
const GIVE_BACK = "if redis.call('EXISTS', KEYS[1]) == 1 then return redis.call('DECR', KEYS[1]) end return 0"

// the library's scripts are sent whole with every count (a few hundred bytes), so nothing depends on when redis starts
function withoutLoading(send: (args: string[]) => Promise<RedisReply>) {
  return async (...args: string[]): Promise<RedisReply> => {
    const [command, first, script] = args
    if(command === 'SCRIPT' && first === 'LOAD' && script) {
      return script
    }
    if(command === 'DECR' && first) {
      return send(['EVAL', GIVE_BACK, '1', first])
    }
    return send(command === 'EVALSHA' ? ['EVAL', ...args.slice(1)] : args)
  }
}

function createStore(name: string): Store | undefined {
  if(!redisClient) {
    return undefined
  }
  const store = new RedisStore({
    sendCommand: withoutLoading((args) => redisClient.sendCommand(args)),
    prefix: `rl:${name}:`,
  })
  // the library gives a count back once the response has gone, and catches nothing there: redis dropping at that moment
  // would be an unhandled rejection, which ends the process. the count then stays used until its window ends
  const giveBack = store.decrement.bind(store)
  store.decrement = (key: string) => giveBack(key).catch((error) => logger.error({err: error, limiter: name}, 'rate limit count not given back'))
  return store
}

type LimiterOptions = {
  name: string
  windowMs: number
  limit: number
  key?: (req: Request, res: Response) => string | Promise<string>
  // count only failed requests, so a user who gets their password right isn't slowed down by earlier typos. asking for, or
  // refusing, a second-factor code isn't a wrong password either: those are counted in the database (auth/utils/second-factor.ts)
  failuresOnly?: boolean
  // count only successful requests, for a key a stranger can name (a public app's client_id): their failures can't use it up
  successesOnly?: boolean
  // requests this limiter leaves alone, because another one counts them
  skip?: (req: Request) => boolean | Promise<boolean>
  // what the 429 says
  message?: string
  // for a count that comes after another for the same email: the limiters before it give back what it refuses, so only
  // requests it lets through use up the earlier count
  refusalIsFree?: boolean
  // count every request except one a later count for the same email refused: one that fails or is hung up on stays counted
  givesBackLaterRefusals?: boolean
}

function createRateLimiter({name, windowMs, limit, key, failuresOnly = false, successesOnly = false, skip, message = 'Too many requests, please try again later', refusalIsFree = false, givesBackLaterRefusals = false}: LimiterOptions) {
  const store = createStore(name)
  const options: Partial<Options> = {
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests: failuresOnly || givesBackLaterRefusals,
    // what gives a count back (or, with successesOnly, keeps it)
    requestWasSuccessful: (_req, res) => res.locals.refusedByLaterCount === true || (!givesBackLaterRefusals && (res.statusCode < 400 || res.locals.passwordAccepted === true)),
    skipFailedRequests: successesOnly,
    // if Redis is down, let requests through rather than take sign in down with it; the error is still logged
    passOnStoreError: true,
    // the library's own messages, in our log with a fixed text instead of on the console
    logger: {
      // a second argument comes with a count that failed; without one it's the library's own check of how it is set up
      error: (error: unknown, problem?: unknown) => logger.error({err: error, limiter: name}, problem === undefined ? 'rate limit misconfigured' : 'rate limit not counted'),
      warn: (error: unknown) => logger.warn({err: error, limiter: name}, 'rate limit misconfigured'),
    },
    // the same 429 for every key, so a per-email limit doesn't reveal whether the email has an account
    handler: (_req, res, next) => {
      // for the request's own log line (request-logger.ts): the limit's name, never the key it was counted under, which can
      // hold an email
      res.locals.rateLimit = name
      if(refusalIsFree) {
        res.locals.refusedByLaterCount = true
      }
      next(new ApiError(429, message))
    },
    keyGenerator: key ?? ipKey,
  }
  if(skip) {
    options.skip = skip
  }
  if(store) {
    options.store = store
  }
  return rateLimit(options)
}

// ipKeyGenerator groups IPv6 addresses by /56 subnet, since one user usually controls a whole block of them
// req.ip is the real client because src/app/index.ts trusts exactly one proxy hop (caddy)
function ipKey(req: Request) {
  return `ip:${ipKeyGenerator(req.ip ?? '')}`
}

// normalised exactly like the handlers do, so " JOHN@x.com" and "john@x.com" share a limit. a missing or invalid email
// falls back to the IP, and validation then rejects the request anyway
function emailKey(req: Request) {
  const parsed = emailModel.safeParse(req.body?.email)
  return parsed.success ? `email:${parsed.data}` : ipKey(req)
}

// one address asking about one email, so each address has a count of its own
function emailFromKey(req: Request) {
  const parsed = emailModel.safeParse(req.body?.email)
  return parsed.success ? `email:${parsed.data}|${ipKey(req)}` : ipKey(req)
}

// the id in this browser's cookie, when the browser is known to the account being signed in to: the cookie was issued for
// this email, and for the password the account has now. the cookie is checked first, so without a good one nothing is read
async function findKnownBrowser(req: Request) {
  const parsed = emailModel.safeParse(req.body?.email)
  if(!parsed.success) {
    return null
  }
  const cookie = readBrowserCookie(req, parsed.data)
  if(!cookie) {
    return null
  }
  const [account] = await db.select({password: usersTable.password}).from(usersTable).where(eq(usersTable.email, parsed.data))
  return account?.password && isMarkOf(cookie.passwordMark, account.password) ? cookie.id : null
}

// several limiters of one request ask, and the account is read once
const knownBrowsers = new WeakMap<Request, Promise<string | null>>()

function knownBrowser(req: Request) {
  let found = knownBrowsers.get(req)
  if(!found) {
    found = findKnownBrowser(req)
    knownBrowsers.set(req, found)
  }
  return found
}

const isKnownBrowser = async (req: Request) => await knownBrowser(req) !== null
const isNewBrowser = async (req: Request) => await knownBrowser(req) === null

// a known browser is counted by itself, wherever it is
async function browserOrEmailFromKey(req: Request) {
  const id = await knownBrowser(req)
  return id ? `browser:${id}` : emailFromKey(req)
}

// runs after authenticateToken, so the user is known
function userKey(req: Request) {
  const userId = (req.user as any)?.id
  return userId ? `user:${userId}` : ipKey(req)
}

// runs after authenticateClient (oauth/client-auth.ts) or authenticateAccessToken (oauth/bearer.ts), so the app has
// proved who it is
function clientKey(res: Response) {
  return `client:${(res.locals.oauthClient as {id: string}).id}`
}

// runs after allowBrowserApps (oauth/cors.ts). a page on any site can post a form to /oauth/token from its visitor's address,
// so requests from an origin no app registered are counted apart: fifty junk ones would otherwise lock the visitor, and
// everyone behind the same address, out of every app that runs in the browser
function ipAndOriginKey(req: Request, res: Response) {
  return res.locals.unknownOrigin === true ? `${ipKey(req)}:unknown-origin` : ipKey(req)
}

// the two addresses other sites send a browser to. a real visit is a page of its own (a tab or a popup), and the browser says
// so. an <img> or a hidden <iframe> asking for one is counted apart: a hundred of them on any page would otherwise stop its
// visitor, and everyone behind the same address, from signing in for 15 minutes. a client that doesn't say counts as a visit
function visitKey(req: Request) {
  const destination = req.get('sec-fetch-dest')
  return destination === undefined || destination === 'document' ? ipKey(req) : `${ipKey(req)}:embedded`
}

// one app from one address, for a call a stranger can make succeed with a public app's client_id: they use up only their own
// allowance, never the app's
function clientIpKey(req: Request, res: Response) {
  return `${clientKey(res)}:${ipKey(req)}`
}

// an app with a secret is counted as one, wherever its servers are, so a stolen secret has one allowance. a public app has no
// server: each person's own browser or phone calls, and counted together one stuck refresh loop would stop everyone's sign-ins
function clientOrPersonKey(req: Request, res: Response) {
  return (res.locals.oauthClient as {type: string}).type === 'public' ? clientIpKey(req, res) : clientKey(res)
}

// a rejected request costs a redis round trip instead of a bcrypt hash, which is what keeps a flood from starving real users
export const rateLimits = {
  signinPerIp: createRateLimiter({name: 'signin-ip', windowMs: 15 * MINUTE, limit: 100}),
  // wrong passwords are counted so that the owner keeps a count of their own. first one address (or one browser known to
  // the account) by itself; then, for one email, all other browsers together, and apart from them all the known ones
  // together. a browser is known only while its cookie matches the account's current password
  signinPerEmailFrom: createRateLimiter({name: 'signin-email-from', windowMs: 15 * MINUTE, limit: 5, key: browserOrEmailFromKey, failuresOnly: true}),
  signinPerEmail: createRateLimiter({name: 'signin-email', windowMs: 15 * MINUTE, limit: 20, key: emailKey, failuresOnly: true, skip: isKnownBrowser, refusalIsFree: true}),
  signinPerEmailKnown: createRateLimiter({name: 'signin-email-known', windowMs: 15 * MINUTE, limit: 20, key: emailKey, failuresOnly: true, skip: isNewBrowser, refusalIsFree: true}),
  signupPerIp: createRateLimiter({name: 'signup-ip', windowMs: HOUR, limit: 10}),
  // sign-up's mails have a cooldown in the database, so one count per address and email is enough
  signupPerEmailFrom: createRateLimiter({name: 'signup-email-from', windowMs: HOUR, limit: 5, key: emailFromKey}),
  // these two send a mail to the address they're given: one count per address and email, which every request uses up
  // except one the next count refused, then one per email, so many addresses together can't flood an inbox
  resendVerificationPerIp: createRateLimiter({name: 'resend-verification-ip', windowMs: HOUR, limit: 10}),
  resendVerificationPerEmailFrom: createRateLimiter({name: 'resend-verification-email-from', windowMs: HOUR, limit: 3, key: emailFromKey, givesBackLaterRefusals: true, message: USE_THE_NEWEST_EMAIL}),
  resendVerificationPerEmail: createRateLimiter({name: 'resend-verification-email-15m', windowMs: 15 * MINUTE, limit: 3, key: emailKey, message: USE_THE_NEWEST_EMAIL, refusalIsFree: true}),
  forgotPasswordPerIp: createRateLimiter({name: 'forgot-ip', windowMs: HOUR, limit: 10}),
  forgotPasswordPerEmailFrom: createRateLimiter({name: 'forgot-email-from', windowMs: HOUR, limit: 3, key: emailFromKey, givesBackLaterRefusals: true, message: USE_THE_NEWEST_EMAIL}),
  forgotPasswordPerEmail: createRateLimiter({name: 'forgot-email-15m', windowMs: 15 * MINUTE, limit: 3, key: emailKey, message: USE_THE_NEWEST_EMAIL, refusalIsFree: true}),
  verifyEmailPerIp: createRateLimiter({name: 'verify-ip', windowMs: 15 * MINUTE, limit: 20}),
  resetPasswordPerIp: createRateLimiter({name: 'reset-ip', windowMs: 15 * MINUTE, limit: 20}),
  refreshPerIp: createRateLimiter({name: 'refresh-ip', windowMs: MINUTE, limit: 60}),
  changePasswordPerUser: createRateLimiter({name: 'change-password-user', windowMs: 15 * MINUTE, limit: 5, key: userKey}),
  // shared by upload and remove: both call ImageKit
  uploadAvatarPerUser: createRateLimiter({name: 'upload-avatar-user', windowMs: HOUR, limit: 10, key: userKey}),
  // sends two mails and checks the password, so every request counts, not only failures
  changeEmailPerUser: createRateLimiter({name: 'change-email-user', windowMs: HOUR, limit: 5, key: userKey}),
  // each saved edit writes an activity-log row kept for a year, so without a cap one session could fill the table and bury
  // the account's real history under it. far above what a person editing their name needs
  updateProfilePerUser: createRateLimiter({name: 'update-profile-user', windowMs: HOUR, limit: 30, key: userKey}),
  // each app disconnected writes an activity-log row, as above. far more than anyone has apps to disconnect
  disconnectAppPerUser: createRateLimiter({name: 'disconnect-app-user', windowMs: HOUR, limit: 30, key: userKey}),
  confirmEmailChangePerIp: createRateLimiter({name: 'confirm-email-ip', windowMs: 15 * MINUTE, limit: 20}),
  // a bcrypt compare, like sign-in: only wrong passwords count
  deleteAccountPerUser: createRateLimiter({name: 'delete-account-user', windowMs: 15 * MINUTE, limit: 5, key: userKey, failuresOnly: true}),
  // invites send mail and deletes can't be undone, so even a stolen admin session can only do so much per window
  adminWritePerUser: createRateLimiter({name: 'admin-write-user', windowMs: 15 * MINUTE, limit: 30, key: userKey}),
  // a bcrypt compare, like sign-in: only wrong passwords count
  adminReauthPerUser: createRateLimiter({name: 'admin-reauth-user', windowMs: 15 * MINUTE, limit: 5, key: userKey, failuresOnly: true}),
  // the page posts once per tab, so a real visitor is far below this; it only caps a script inflating the counts
  metricsVisitPerIp: createRateLimiter({name: 'metrics-visit-ip', windowMs: HOUR, limit: 30}),
  // sign in with ckauth's front door. a person signs in to a few apps an hour; a pending request is saved for 10 minutes
  // on each call, so this caps how many one address can leave waiting
  oauthAuthorizePerIp: createRateLimiter({name: 'oauth-authorize-ip', windowMs: 15 * MINUTE, limit: 100, key: visitKey}),
  // the consent screen's three calls (read, continue, answer) per pending request, which /authorize already caps per ip.
  // an answer can write an activity-log row kept for a year, so one session can't flood it either
  oauthConsentPerUser: createRateLimiter({name: 'oauth-consent-user', windowMs: 15 * MINUTE, limit: 60, key: userKey}),
  // signing out at ckauth on an app's request. per ip, since neither needs a session, and counted apart: any site can send
  // browsers to the front door, and must not be able to use up what the page needs. the sign-out itself has no limit, like
  // /auth/logout: being refused there would leave someone signed in on a shared computer
  oauthLogoutPerIp: createRateLimiter({name: 'oauth-logout-ip', windowMs: 15 * MINUTE, limit: 100, key: visitKey}),
  oauthLogoutPagePerIp: createRateLimiter({name: 'oauth-logout-page-ip', windowMs: 15 * MINUTE, limit: 100}),
  // an app's server exchanges every user's codes from one address, so successes from an ip are never capped; only failures
  // (wrong secrets, dead codes), which also caps how often one address can write a token_reuse_detected event
  oauthTokenPerIp: createRateLimiter({name: 'oauth-token-ip', windowMs: 15 * MINUTE, limit: 50, key: ipAndOriginKey, failuresOnly: true}),
  // tokens issued to one app: a backstop for a runaway refresh loop or a stolen app secret. successes only: failures have the
  // limit above
  oauthTokenPerClient: createRateLimiter({name: 'oauth-token-client', windowMs: 15 * MINUTE, limit: 600, key: clientOrPersonKey, successesOnly: true}),
  // refresh tokens thrown away by one app, from one address. an unknown token answers 200 (rfc 7009), so counting per app
  // alone would let anyone who knows a public app's client_id block its real sign-outs
  oauthRevokePerClientIp: createRateLimiter({name: 'oauth-revoke-client-ip', windowMs: 15 * MINUTE, limit: 600, key: clientIpKey}),
  // profile reads by one app, after its access token's signature checks out (rule 23). twice the token limit: an access
  // token works for 10 minutes, and an app may read the profile more than once with it. every call counts, since only
  // someone holding one of the app's tokens can be counted here. per address for every app: the token doesn't say whether the
  // app is public, and an app with a server calls from its own address anyway
  oauthUserinfoPerClientIp: createRateLimiter({name: 'oauth-userinfo-client-ip', windowMs: 15 * MINUTE, limit: 1200, key: clientIpKey}),
}
