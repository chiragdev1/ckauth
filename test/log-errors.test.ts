import assert from 'node:assert/strict'
import { describe, mock, test } from 'node:test'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { DatabaseError } from 'pg'
import { pino, type Logger } from 'pino'

import { requestLogger } from '../src/app/middlewares/request-logger.js'
import { db } from '../src/db/index.js'
import { logger } from '../src/utils/logger.js'
import { Client, startApp } from './helpers.js'

// a logged error carries whatever its library put on it: drizzle writes a failed query's values into its message, and
// postgres writes the clashing value into detail. the privacy policy says logs hold no emails, so the err serializer is an
// allow-list. LOG_LEVEL is silent in the tests, so each test turns one logger on and catches its lines

const baseUrl = await startApp()

const EMAIL = 'leak@example.com'

// what postgres answers when two accounts claim one email: the value is in detail, never in message
function duplicateEmail() {
  return Object.assign(new DatabaseError('duplicate key value violates unique constraint "users_email_unique"', 0, 'error'), {
    code: '23505', severity: 'ERROR', schema: 'public', table: 'users', constraint: 'users_email_unique',
    detail: `Key (email)=(${EMAIL}) already exists.`,
  })
}

// pino writes every line to its stream, and children share their parent's, so swapping it on one logger catches the
// lines of that logger and every child made from it
function capture(target: Logger) {
  const loggerWithStream = target as unknown as Record<symbol, unknown>
  const previous = {stream: loggerWithStream[pino.symbols.streamSym], level: target.level}
  const lines: string[] = []
  loggerWithStream[pino.symbols.streamSym] = {write: (line: string) => { lines.push(line) }}
  target.level = 'info'
  return {
    lines,
    entries: () => lines.map((line) => JSON.parse(line)),
    restore() {
      loggerWithStream[pino.symbols.streamSym] = previous.stream
      target.level = previous.level
    },
  }
}

function logOne(err: unknown) {
  const log = capture(logger)
  try {
    logger.error({err}, 'something failed')
  } finally {
    log.restore()
  }
  assert.equal(log.lines.length, 1)
  return {line: log.lines[0]!, entry: log.entries()[0]}
}

describe('the request line of a failed request', () => {
  test('names the failed query and its postgres error, but never the values it was sent', async () => {
    const query = mock.method(db.$client, 'query', async () => { throw duplicateEmail() })
    const log = capture(requestLogger.logger)
    const result = await new Client(baseUrl).post('/auth/sign-in', {email: EMAIL, password: 'secret123'})
    log.restore()
    query.mock.restore()

    assert.equal(result.status, 500)
    const failures = log.entries().filter((entry) => entry.route === '/auth/sign-in')
    assert.equal(failures.length, 1)
    assert.doesNotMatch(log.lines.join(''), /leak@|example\.com/)

    const {err} = failures[0]
    assert.equal(err.type, 'DrizzleQueryError')
    assert.match(err.message, /^Failed query: select .* "users"\."email" = \$1/)
    assert.match(err.query, /"users"\."email" = \$1/)
    assert.match(err.stack, /^DrizzleQueryError: Failed query: /)
    assert.match(err.stack, /\n {4}at /)
    assert.equal(err.params, undefined)
    // the cause keeps postgres's own names for what failed, which is what finds the bug
    assert.equal(err.cause.type, 'DatabaseError')
    assert.equal(err.cause.code, '23505')
    assert.equal(err.cause.table, 'users')
    assert.equal(err.cause.constraint, 'users_email_unique')
    assert.equal(err.cause.detail, undefined)
  })
})

describe('the app logger', () => {
  test('keeps a failed query\'s values and postgres\'s detail out of the line', () => {
    const {line, entry} = logOne(new DrizzleQueryError('select "id" from "users" where "users"."email" = $1', [EMAIL], duplicateEmail()))
    assert.doesNotMatch(line, /leak@|example\.com/)
    assert.equal(entry.err.type, 'DrizzleQueryError')
    assert.equal(entry.err.cause.code, '23505')
  })

  test('masks an email inside any message, such as a mail provider\'s refusal', () => {
    const {line, entry} = logOne(new Error('Resend rejected the mail: You can only send testing emails to your own email address (owner@example.com).'))
    assert.doesNotMatch(line, /owner@/)
    assert.equal(entry.err.message, 'Resend rejected the mail: You can only send testing emails to your own email address ([email]).')
  })

  // pnpm installs each package at node_modules/.pnpm/<name>@<version>/..., which ends in .js like a domain: the mask
  // must still leave the frames that point into pg, drizzle and express readable
  test('leaves stack frames as they were, library paths included', () => {
    const frames = [
      '    at parseErrorMessage (/app/node_modules/.pnpm/pg-protocol@1.16.0/node_modules/pg-protocol/dist/parser.js:395:9)',
      '    at NodePgSession.query (/app/node_modules/.pnpm/drizzle-orm@1.0.0-rc.4_pg@8.23.0/node_modules/drizzle-orm/node-postgres/session.js:41:20)',
      '    at AuthController.handleSignin (/app/dist/app/auth/controller.js:150:30)',
    ]
    const error = new Error('terminating connection due to administrator command')
    error.stack = [`Error: ${error.message}`, ...frames].join('\n')
    const {entry} = logOne(error)
    assert.equal(entry.err.stack, error.stack)
  })

  test('a path in a message keeps its package versions, and an email beside it is still masked', () => {
    const {entry} = logOne(new Error(`Cannot find module '/app/node_modules/.pnpm/pino@10.4.0/node_modules/pino/lib/x.js' for ${EMAIL}`))
    assert.equal(entry.err.message, `Cannot find module '/app/node_modules/.pnpm/pino@10.4.0/node_modules/pino/lib/x.js' for [email]`)
  })

  test('keeps a failed connection\'s code and system call, for each address it tried', () => {
    const refused = (address: string) => Object.assign(new Error(`connect ECONNREFUSED ${address}:5432`), {code: 'ECONNREFUSED', syscall: 'connect', errno: -111})
    const {entry} = logOne(new AggregateError([refused('127.0.0.1'), refused('::1')]))
    assert.equal(entry.err.type, 'AggregateError')
    assert.deepEqual(entry.err.errors.map((error: {code: string, syscall: string}) => [error.code, error.syscall]), [['ECONNREFUSED', 'connect'], ['ECONNREFUSED', 'connect']])
  })

  test('masks an email in something thrown that isn\'t an error', () => {
    const {line, entry} = logOne(`no account for ${EMAIL}`)
    assert.doesNotMatch(line, /leak@/)
    assert.equal(entry.err.message, 'no account for [email]')
  })

  test('still writes the line when the error can\'t be read', () => {
    const unreadable = Object.defineProperty(new Error('x'), 'message', {get() { throw new Error('getter failed') }})
    const {entry} = logOne(unreadable)
    assert.equal(entry.msg, 'something failed')
    assert.equal(entry.err.type, 'UnreadableError')
  })
})
