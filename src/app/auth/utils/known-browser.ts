import crypto from 'crypto'
import type { Request, Response } from 'express'
import jwt from 'jsonwebtoken'

import { cookieOptions } from './constants.js'

// a cookie that says "this browser has been signed in to that account before", so wrong passwords typed elsewhere don't
// lock its owner out (OWASP calls it a device cookie). it proves nothing about who is asking and signs nobody in: all it
// does is pick which rate limit counter is used (middlewares/rate-limit.ts). signing out keeps it
const LIFETIME_SECONDS = 180 * 24 * 60 * 60

// __Host- in production: the browser then refuses one set by a sibling site of the same domain
export function knownBrowserCookieName(secure = cookieOptions.secure) {
  return secure ? '__Host-known_browser' : 'known_browser'
}

// a key of its own, derived from the refresh secret, so this cookie can't pass as a session token, nor one as this
function signingKey() {
  const secret = process.env.REFRESH_TOKEN_SECRET_KEY
  if(!secret) {
    throw new Error('REFRESH_TOKEN_SECRET_KEY is not set')
  }
  return Buffer.from(crypto.hkdfSync('sha256', secret, '', 'ckauth known browser v1', 32))
}

// stands for the address without holding it: the cookie says nothing about who it belongs to
function emailMark(key: Buffer, email: string) {
  return crypto.createHmac('sha256', key).update(`ckauth known browser email v1:${email}`).digest('hex')
}

// stands for the password the browser signed in with, holding neither it nor its hash. a browser counts as known only
// while this is the mark of the account's current password
function passwordMark(key: Buffer, passwordHash: string) {
  return crypto.createHmac('sha256', key).update(`ckauth known browser password v1:${passwordHash}`).digest('hex')
}

export function isMarkOf(mark: string, passwordHash: string) {
  const expected = Buffer.from(passwordMark(signingKey(), passwordHash))
  const given = Buffer.from(mark)
  return given.length === expected.length && crypto.timingSafeEqual(given, expected)
}

// passwordHash: the account's stored one, which this browser has just shown it knows (or holds a session for)
export function rememberBrowser(res: Response, email: string, passwordHash: string) {
  const key = signingKey()
  const token = jwt.sign({u: emailMark(key, email), p: passwordMark(key, passwordHash)}, key, {algorithm: 'HS256', expiresIn: LIFETIME_SECONDS, jwtid: crypto.randomUUID()})
  res.cookie(knownBrowserCookieName(), token, {...cookieOptions, maxAge: LIFETIME_SECONDS * 1000})
}

// this browser's own id and password mark, when its cookie was issued for this email's account. anything wrong with the
// cookie (expired, changed, another account's, a claim missing) is the same as having none, never an error. it reads no
// database, so comparing the mark with the account's password (isMarkOf) is the caller's job
export function readBrowserCookie(req: Request, email: string): {id: string, passwordMark: string} | null {
  const token: unknown = req.cookies?.[knownBrowserCookieName()]
  if(typeof token !== 'string') {
    return null
  }
  const key = signingKey()
  try {
    const payload = jwt.verify(token, key, {algorithms: ['HS256']})
    if(typeof payload === 'string' || typeof payload.jti !== 'string' || typeof payload.p !== 'string' || payload.u !== emailMark(key, email)) {
      return null
    }
    return {id: payload.jti, passwordMark: payload.p}
  } catch {
    return null
  }
}
