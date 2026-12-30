import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

import { ALERTED, checkLogMessages } from './log-messages.js'

// a source with a good call through each of the three names, so a test sees only what it adds
const base = `
logger.info({port}, 'server started')
req.log.error({err: error}, 'mail failed')
log.error({err: error}, 'background task failed')
`
const check = (added, alerted = {}) => checkLogMessages({ 'src/a.ts': base + added }, alerted)
const fails = (added, what, alerted) => {
  const failures = check(added, alerted)
  assert.equal(failures.length, 1, `${added}\n${failures.join('\n')}`)
  assert.match(failures[0], what)
}

test('letters and spaces, 60 at most, pass', () => {
  assert.deepEqual(check(`logger.warn('${'a'.repeat(60)}')\nlogger.info({...deleted}, "Expired grants pruned")\nlogger.debug(\`no substitution\`)`), [])
})

test('punctuation, digits and a message over 60 characters fail', () => {
  for (const message of ['totp key unusable, admins cannot sign in', 'was it changed?', 'retried 3 times', 'a'.repeat(61), '', 'sign-in failed', 'line\\nbreak']) {
    fails(`logger.error({userId}, '${message}')`, /would be withheld from the alerts/)
  }
})

test('a message that is computed fails', () => {
  for (const call of ['logger.info(message)', 'logger.info({a}, message)', 'logger.info(`port ${port}`)', 'logger.info({a}, `for ${name}`)', 'logger.info({a}, \'for \' + name)', 'logger.info(describe(a))', 'logger.error({err}, broken ? message : \'redis error\')']) {
    fails(call, /must be fixed text/)
  }
})

test('with two arguments the first has to be an object: pino takes a text there as the message, and drops the second', () => {
  for (const first of ['String(error)', '`for ${email}`', '\'for \' + email', 'deleted', '\'fixed text\'', '{a}.a']) {
    fails(`logger.error(${first}, 'redis error')`, /first argument must be an object written out/)
  }
})

test('a level method that is not called directly on its logger fails', () => {
  for (const use of ['logger[\'error\'](\'bad: 1\')', 'req.log[level](\'x\')', 'logger.error.call(logger, \'bad: 1\')', 'logger.error!(\'bad: 1\')', 'promise.catch(logger.error)', 'const {error} = logger', 'const {error: say} = req.log']) {
    fails(use, /call its level methods directly/)
  }
})

test('a call with no message fails', () => {
  for (const call of ['logger.error()', 'logger.error({err: error})', 'req.log.info({userId, a: [1, 2]},)']) {
    fails(call, /no message/)
  }
})

test('a choice between two fixed texts passes when both do, and fails on either bad half', () => {
  const choice = (first, second) => `error: (error: unknown, problem?: unknown) => logger.error({err: error}, problem?.message ?? problem === undefined ? '${first}' : '${second}'),`
  assert.deepEqual(check(`const x = { ${choice('rate limit misconfigured', 'rate limit not counted')} }`), [])
  fails(`const x = { ${choice('bad: one', 'fine')} }`, /"bad: one"/)
  fails(`const x = { ${choice('fine', 'bad: two')} }`, /"bad: two"/)
})

test('a call through each of the three names is seen, and a name no call goes through fails', () => {
  for (const name of ['logger', 'req.log', 'log']) {
    fails(`${name}.info('bad!')`, /"bad!"/)
    fails(`${name}?.trace('bad!')`, /"bad!"/)
    const without = base.split('\n').filter((line) => !line.startsWith(`${name}.`)).join('\n')
    const failures = checkLogMessages({ 'src/a.ts': without }, {})
    assert.deepEqual(failures.map((failure) => failure.split(' call')[0]), [`no ${name}.…(`])
  }
})

test('a level method on any other receiver fails, except console', () => {
  for (const call of ['this.logger.info(\'x\')', 'request.log.error(\'x\')', 'audit.warn(\'x\')', 'pino().fatal(\'x\')', 'loggers[0].debug(\'x\')', 'a.req.log.info(\'x\')']) {
    fails(call, /something other than logger, req\.log or log/)
  }
  assert.deepEqual(check('console.error(`anything: ${value}`)\nconsole.info(value)'), [])
})

test('an alerted message that is no longer logged, or logged at a level its rule does not read, fails', () => {
  const alerted = { 'redis not answering': ['error'], 'rate limit misconfigured': ['error', 'warn'] }
  const logged = 'logger.error(\'redis not answering\')\nlogger.warn({limiter}, \'rate limit misconfigured\')'
  assert.deepEqual(check(logged, alerted), [])
  fails('logger.warn({limiter}, \'rate limit misconfigured\')', /"redis not answering" at error/, alerted)
  fails(logged.replace('logger.error(', 'logger.info('), /"redis not answering" at error/, alerted)
  fails(logged.replace('logger.warn(', 'logger.info('), /"rate limit misconfigured" at error or warn/, alerted)
  // a commented-out call, or the words in a string, are not a call
  fails(`// logger.error('redis not answering')\n/* logger.error('redis not answering') */\nconst x = "logger.error('redis not answering')"\nlogger.warn('rate limit misconfigured')`, /no longer logs it/, alerted)
})

test('comments, regexes and templates are read as what they are', () => {
  assert.deepEqual(check([
    '// logger.info(\'bad: one\') and an unmatched " (',
    '/* log.warn(\'bad: two\') { */',
    'const a = value.replace(/[^\'"`(){}\\/]+/g, \'\').split(/\\s+/)',
    'const b = ok && !/["\']/.test(a) ? total! / 2 / count : (a) / 3',
    'const c = `an ( open \\` ${a.map((x) => `{${x}}`).join(\'}\')} and ) closed`',
    'const d = {e: `${f({g: 1})}`}',
    'if(a) return /x\'y/.test(a)',
  ].join('\n')), [])
  // a call inside a template's ${…} is still a call
  fails('const h = `${logger.info(\'bad!\')}`', /"bad!"/)
})

test('a file that ends inside an open quote, template, bracket or comment fails', () => {
  for (const source of ['const a = \'never', 'const a = "never\nconst b = 1', 'const a = `never', 'const a = `${b', 'const a = `${b} never', 'function a() {', '/* never', 'const a = /never', 'a)']) {
    assert.match(check(`\n${source}`).join(), /can't be checked/, source)
  }
})

test('the real src/ passes, with every message the alerts read', () => {
  const files = readdirSync('src', { recursive: true }).filter((file) => file.endsWith('.ts'))
  const sources = Object.fromEntries(files.map((file) => [`src/${file}`, readFileSync(`src/${file}`, 'utf8')]))
  assert.deepEqual(checkLogMessages(sources), [])
  assert.ok(Object.keys(ALERTED).length >= 20)
})
