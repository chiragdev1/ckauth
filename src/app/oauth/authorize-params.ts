import type { Request } from 'express'

import { oidcScopes } from '../oidc/constants.js'

export type OidcScope = typeof oidcScopes[number]
export const promptValues = ['none', 'login', 'consent', 'select_account'] as const
export type PromptValue = typeof promptValues[number]

// what /authorize keeps once a request has passed every check: the fields of an oauth_requests or oauth_codes row
export type AuthorizeParams = {
  scopes: OidcScope[]
  state: string | undefined
  nonce: string | undefined
  codeChallenge: string
  prompt: PromptValue[]
  maxAge: number | undefined
}

// the error codes of rfc 6749 §4.1.2.1 and oidc core 3.1.2.6 that a check below can answer with
export type AuthorizeErrorCode = 'invalid_request' | 'unsupported_response_type' | 'invalid_scope'
  | 'request_not_supported' | 'request_uri_not_supported' | 'registration_not_supported'

export type AuthorizeParseResult =
  | {ok: true, params: AuthorizeParams}
  | {ok: false, error: AuthorizeErrorCode, description: string, state: string | undefined}

// the columns hold 512; rfc 6749 limits state to printable ascii (VSCHAR), and nonce gets the same rule, so neither can
// carry a control character into the database or back out in a url
export const printableValue = /^[\x20-\x7e]{1,512}$/
// base64url(sha256(verifier)) is always 43 characters (rule 2)
const s256Challenge = /^[A-Za-z0-9_-]{43}$/
// a non-negative integer of at most 9 digits (about 31 years), so it fits the integer column
const maxAgeValue = /^(0|[1-9][0-9]{0,8})$/

// every parameter /authorize reads (oidc core 3.1.2.1), the only names an error description may mention
const knownParams = ['client_id', 'redirect_uri', 'response_type', 'response_mode', 'scope', 'state', 'nonce',
  'code_challenge', 'code_challenge_method', 'prompt', 'max_age', 'id_token_hint', 'request', 'request_uri', 'registration'] as const

// express's query parser gives a string, or an array for a repeated parameter. undefined for absent or repeated
export function singleParam(query: Request['query'], name: string): string | undefined {
  const value = query[name]
  return typeof value === 'string' ? value : undefined
}

// the same, with an empty value read as absent: rfc 6749 §3.1 says so, and some client libraries send every option they have
function givenParam(query: Request['query'], name: string): string | undefined {
  return singleParam(query, name) || undefined
}

// the request has already passed the two checks that decide whether redirecting is safe (client, then redirect uri), so
// every problem found here goes back to the app as ?error=. the order is fixed, so one request always gets one answer
export function parseAuthorizeParams(query: Request['query'], allowedScopes: readonly OidcScope[]): AuthorizeParseResult {
  const rawState = givenParam(query, 'state')
  // echoed back only if it's one the app could have sent; an invalid one is left out rather than reflected
  const echoState = rawState !== undefined && printableValue.test(rawState) ? rawState : undefined
  const fail = (error: AuthorizeErrorCode, description: string): AuthorizeParseResult => ({ok: false, error, description, state: echoState})

  // rfc 6749 §3.1: a parameter must not appear twice. which copy wins is exactly what a parameter-pollution attack plays with.
  // the description names only a parameter of ours: a name from the request would be text of the requester's choosing
  // carried to the app's callback page (and rfc 6749 §4.1.2.1 limits error_description to a safe set of characters)
  const repeated = Object.keys(query).find((name) => typeof query[name] !== 'string')
  if(repeated !== undefined) {
    return fail('invalid_request', (knownParams as readonly string[]).includes(repeated) ? `The ${repeated} parameter must appear once` : 'A parameter appears more than once')
  }

  // request objects and dynamic registration aren't supported; discovery says so, and oidc core names the errors
  if(givenParam(query, 'request') !== undefined) {
    return fail('request_not_supported', 'Request objects are not supported')
  }
  if(givenParam(query, 'request_uri') !== undefined) {
    return fail('request_uri_not_supported', 'request_uri is not supported')
  }
  if(givenParam(query, 'registration') !== undefined) {
    return fail('registration_not_supported', 'The registration parameter is not supported')
  }

  // the authorization code flow only (rule 1): no implicit or hybrid response that puts tokens in the url
  const responseType = givenParam(query, 'response_type')
  if(responseType === undefined) {
    return fail('invalid_request', 'response_type is required')
  }
  if(responseType !== 'code') {
    return fail('unsupported_response_type', 'Only response_type=code is supported')
  }
  const responseMode = givenParam(query, 'response_mode')
  if(responseMode !== undefined && responseMode !== 'query') {
    return fail('invalid_request', 'Only response_mode=query is supported')
  }

  // space-separated, exactly one space between values (rfc 6749 §3.3). only scopes the app is registered for (rule 20)
  const requestedScopes = (givenParam(query, 'scope') ?? '').split(' ')
  if(!requestedScopes.includes('openid')) {
    return fail('invalid_scope', 'The openid scope is required')
  }
  const unknownScope = requestedScopes.find((scope) => !(allowedScopes as readonly string[]).includes(scope))
  if(unknownScope !== undefined) {
    return fail('invalid_scope', 'A requested scope is not allowed for this app')
  }
  // one fixed order, whatever order the app asked in, so the same grant always looks the same
  const scopes = oidcScopes.filter((scope) => requestedScopes.includes(scope))

  // pkce s256 for every client, confidential ones too (rules 2 and 3). an absent method means plain (rfc 7636 §4.3),
  // so it has to be named
  if(singleParam(query, 'code_challenge_method') !== 'S256') {
    return fail('invalid_request', 'code_challenge_method must be S256')
  }
  const codeChallenge = singleParam(query, 'code_challenge')
  if(codeChallenge === undefined || !s256Challenge.test(codeChallenge)) {
    return fail('invalid_request', 'code_challenge must be a base64url S256 challenge')
  }

  if(rawState !== undefined && echoState === undefined) {
    return fail('invalid_request', 'state must be at most 512 printable characters')
  }
  const nonce = givenParam(query, 'nonce')
  if(nonce !== undefined && !printableValue.test(nonce)) {
    return fail('invalid_request', 'nonce must be at most 512 printable characters')
  }

  // oidc core 3.1.2.1: none can't be combined with anything else, and these four are the only values
  const rawPrompt = givenParam(query, 'prompt')
  const prompt = rawPrompt === undefined ? [] : [...new Set(rawPrompt.split(' '))]
  if(prompt.some((value) => !(promptValues as readonly string[]).includes(value))) {
    return fail('invalid_request', 'Unknown prompt value')
  }
  if(prompt.includes('none') && prompt.length > 1) {
    return fail('invalid_request', 'prompt=none cannot be combined with other values')
  }
  const rawMaxAge = givenParam(query, 'max_age')
  if(rawMaxAge !== undefined && !maxAgeValue.test(rawMaxAge)) {
    return fail('invalid_request', 'max_age must be a whole number of seconds')
  }

  return {ok: true, params: {
    scopes,
    state: echoState,
    nonce,
    codeChallenge,
    prompt: prompt as PromptValue[],
    maxAge: rawMaxAge === undefined ? undefined : Number(rawMaxAge),
  }}
}
