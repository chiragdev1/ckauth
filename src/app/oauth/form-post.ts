import express from 'express'
import type { ErrorRequestHandler, RequestHandler } from 'express'

import { handleAuthorizeFailure, showErrorPage, type ErrorPageCode } from './controller.js'

const MAX_ADDRESS_LENGTH = 8 * 1024

// kept as text, not parsed into an object, so a parameter sent twice arrives at the GET twice and is refused there
const formText = express.text({type: 'application/x-www-form-urlencoded', limit: '8kb'})

// /authorize and /logout as a form post, which their standards require: a 303 to the GET of the same address, so one
// handler does all the checking and counting. a cross-site post doesn't carry the lax session cookie, but the get after a
// 303 does (checked in three browser engines). `refusal` is the error page for a body that can't be read
export function formToGet(refusal: ErrorPageCode): (RequestHandler | ErrorRequestHandler)[] {
  const redirect: RequestHandler = (req, res) => {
    res.set('Cache-Control', 'no-store')
    // a relative address keeps the path, whatever proxy prefix it had
    const address = typeof req.body === 'string' ? `?${new URLSearchParams(req.body)}` : null
    // node refuses a request with over 16 kb of headers, so a long body can't simply become an address
    if(address === null || address.length > MAX_ADDRESS_LENGTH) {
      return showErrorPage(res, refusal)
    }
    return res.redirect(303, address)
  }
  // the browser arrived on a navigation, so a failure is a page too. a body the parser refused (too large, an unknown
  // charset) is the sender's mistake; the rest answers as /authorize does
  const failure: ErrorRequestHandler = (err, req, res, next) => {
    if(err instanceof Error && 'expose' in err && err.expose === true) {
      res.set('Cache-Control', 'no-store')
      return showErrorPage(res, refusal)
    }
    return handleAuthorizeFailure(err, req, res, next)
  }
  return [formText, redirect, failure]
}
