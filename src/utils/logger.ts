import { pino } from 'pino'

// one json object per line on stdout, always; pnpm dev pipes it through pino-pretty to make it readable. docker keeps it
// (rotated by daemon.json, see setup-vps.sh) and any log tool can filter on a field (level, reqId, userId, route)
// instead of grepping free text.
// redact is a backstop: the request logger already writes an allow-list of fields, so a secret only reaches these
// paths if someone logs a whole body, headers object or user row by mistake
type LoggedError = {
  type: string
  message: string
  stack?: string
  query?: string
  cause?: LoggedError
  errors?: LoggedError[]
  [field: string]: unknown
}

// fields that name a part of the system, never a value someone sent: postgres's sqlstate code and the names of what
// failed, node's system call, an http status. postgres's detail, hint and where are left out: they quote the row
// ("Key (email)=(…) already exists")
const SAFE_ERROR_FIELDS = ['code', 'severity', 'schema', 'table', 'column', 'constraint', 'routine', 'syscall', 'statusCode']

// an email anywhere in free text: a mail provider's refusal names the recipient, postgres quotes a value it couldn't cast.
// no '/' on either side of the '@', so a path such as node_modules/.pnpm/pino@10.4.0/.../x.js is never taken for one
const EMAIL_IN_TEXT = /[^\s@<>()[\]"'`,;:/]+@[^\s@<>()[\]"'`,;:/]+\.[a-z]{2,}/gi

// drizzle writes a failed query's values after "params:" in its message, and so in its stack's first line
function scrub(text: string) {
  return (text.split('\nparams: ')[0] ?? '').replace(EMAIL_IN_TEXT, '[email]')
}

function describeError(value: unknown, depth: number): LoggedError {
  if(typeof value !== 'object' || value === null) {
    return {type: typeof value, message: scrub(String(value))}
  }
  const error = value as Record<string, unknown>
  const type = value instanceof Error ? value.constructor.name : typeof error.name === 'string' ? error.name : 'Object'
  const message = typeof error.message === 'string' ? scrub(error.message) : ''
  const described: LoggedError = {type, message}
  if(typeof error.stack === 'string') {
    // the stack's first lines repeat the message, unscrubbed, so they're rebuilt from the scrubbed one. the frames below
    // are left as they are: v8 writes them from function names and file paths, which come from the code, never a request
    const frames = error.stack.split('\n').filter((line) => /^\s+at /.test(line))
    described.stack = [`${type}: ${message}`, ...frames].join('\n')
  }
  for(const field of SAFE_ERROR_FIELDS) {
    if(typeof error[field] === 'string' || typeof error[field] === 'number') {
      described[field] = error[field]
    }
  }
  // drizzle's query text has $1 placeholders where the values go
  if(typeof error.query === 'string') {
    described.query = scrub(error.query)
  }
  if(depth < 3) {
    if(error.cause !== undefined) {
      described.cause = describeError(error.cause, depth + 1)
    }
    // AggregateError: e.g. one refused connection per address localhost resolved to
    if(Array.isArray(error.errors)) {
      described.errors = error.errors.slice(0, 5).map((inner) => describeError(inner, depth + 1))
    }
  }
  return described
}

// the err serializer is an allow-list, like the request logger's fields: pino's default copies every field an error
// has, and a failed query carries the email it looked up (in drizzle's message and params, and postgres's detail).
// it never throws: a log call sits in catch blocks and in the health check, and must not fail them
export function errorSerializer(value: unknown): LoggedError {
  try {
    // pino-http hands over pino's own copy, which has folded the causes into one message; its raw is the error itself
    const raw = typeof value === 'object' && value !== null ? (value as {raw?: unknown}).raw : undefined
    return describeError(raw instanceof Error ? raw : value, 0)
  } catch {
    return {type: 'UnreadableError', message: ''}
  }
}

export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  serializers: {err: errorSerializer},
  // "warn", not pino's default 40: readable in docker compose logs, and what loki, datadog and opentelemetry expect
  formatters: {
    level: (label) => ({level: label}),
  },
  redact: {
    paths: [
      'password', 'currentPassword', 'newPassword', 'token', 'accessToken', 'refreshToken',
      '*.password', '*.currentPassword', '*.newPassword', '*.token', '*.accessToken', '*.refreshToken',
      'headers.cookie', 'headers.authorization', '*.headers.cookie', '*.headers.authorization',
      'body', '*.body',
    ],
    censor: '[redacted]',
  },
})
