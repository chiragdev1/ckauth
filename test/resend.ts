import { mock } from 'node:test'

import { outbox } from '../src/utils/mail.js'

// a resend of our own, for tests about emails that fail: the real client runs, and only the network under it is ours. like
// the real one it remembers each key with its body, and refuses a key that comes back with another
type Sent = {key: string, to: string, subject: string, html: string, text: string, body: string}

export const resend = {
  // ok: accepts. lost: accepts, but the answer never arrives. hang: no answer until release()
  mode: 'ok' as 'ok' | 'lost' | 'hang' | {status: number, body: string},
  requests: [] as Sent[],
  // what reached an inbox; pushed to the outbox too, so lastMailTo and tokenFrom work
  delivered: [] as Sent[],
  keys: new Map<string, string>(),
  waiting: [] as ((response: Response) => void)[],
  reset() {
    this.release(200)
    Object.assign(this, {mode: 'ok', requests: [], delivered: [], keys: new Map(), waiting: []})
  },
  fail(status: number, name?: string) {
    this.mode = {status, body: JSON.stringify({name, statusCode: status, message: 'No, not to someone@quoted.test'})}
  },
  release(status: number) {
    this.waiting.splice(0).forEach((answer) => answer(new Response(JSON.stringify(status === 200 ? {id: 'late'} : {name: 'internal_server_error', statusCode: status}), {status})))
  },
}

const realFetch = globalThis.fetch

function answer(options: RequestInit): Promise<Response> {
  const body = String(options.body)
  const {to, subject, html, text} = JSON.parse(body)
  const sent = {key: new Headers(options.headers).get('idempotency-key') ?? 'none', to, subject, html, text, body}
  resend.requests.push(sent)
  const {mode} = resend
  if(typeof mode === 'object') {
    return Promise.resolve(new Response(mode.body, {status: mode.status}))
  }
  if(mode === 'hang') {
    return new Promise((resolve) => resend.waiting.push(resolve))
  }
  const before = resend.keys.get(sent.key)
  if(before !== undefined && before !== body) {
    return Promise.resolve(new Response(JSON.stringify({name: 'invalid_idempotent_request', statusCode: 409, message: 'Other body'}), {status: 409}))
  }
  if(before === undefined) {
    resend.keys.set(sent.key, body)
    resend.delivered.push(sent)
    outbox.push({to, subject, html, text})
  }
  return mode === 'lost' ? Promise.reject(new TypeError('fetch failed')) : Promise.resolve(new Response('{"id": "sent"}', {status: 200}))
}

// call it at a file's top level
export function useFakeResend() {
  process.env.MAIL_TRANSPORT = 'resend'
  mock.method(globalThis, 'fetch', (url: string | URL | Request, options: RequestInit = {}) =>
    new URL(url instanceof Request ? url.url : url).origin === 'https://api.resend.com' ? answer(options) : realFetch(url, options))
  // outside production the client prints every error
  mock.method(console, 'error', () => {})
}
