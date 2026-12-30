// the alerts find a line by its message, and the log shipper keeps a message only if it is letters and spaces, 60 at most
// (anything else could be carrying a value). so every message in src/ has to be fixed text of that shape, and every one an
// alert reads has to still be logged. typescript 7 has no parser to call from node, so this reads the text itself: comments
// and regex literals are skipped, brackets and quotes matched, and a file that ends inside an open one fails.
// called by check-repo.js

const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace']
const RECEIVERS = ['logger', 'req.log', 'log']
const ANY = LEVELS
const FAULT = ['error', 'fatal']

// the messages the alerts read (the monitoring's rules, kept outside this repo), each with the levels its rule reads. a message
// added to a rule there goes here too
export const ALERTED = {
  'server started': ANY, // ApiRestarting
  'mail failed': ['error'], // MailFailing
  'security notice not delivered': ['error'], // SecurityNoticeLost
  'redis error': ['error'], // RedisDown, with the next three
  'could not connect to redis': ['error'],
  'rate limit not counted': ['error'],
  'redis not answering': ['error'],
  'rate limit misconfigured': ['error', 'warn'], // RateLimitMisconfigured
  'oauth token reuse detected': ANY, // OauthTokenReuse
  // ApiFault, from here down
  'audit event pruning failed': FAULT,
  'oauth request pruning failed': FAULT,
  'oauth grant pruning failed': FAULT,
  'session pruning failed': FAULT,
  'email change clearing failed': FAULT,
  'failed email not saved': FAULT,
  'email retries failed': FAULT,
  'failed email pruning failed': FAULT,
  'photo deletion failed': FAULT,
  'photo retries failed': FAULT,
  'background task failed': FAULT,
  'totp key unusable': FAULT,
  'totp secret does not open': FAULT,
  'oidc keys unusable': FAULT,
  'rate limits counted in memory': FAULT,
  'api crashed': FAULT,
  'could not start the http server': FAULT,
}

const OPENING = { '(': ')', '[': ']', '{': '}' }
const CLOSING = new Set(Object.values(OPENING))
// after one of these a "/" starts a regex, not a division
const BEFORE_A_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await'])

const NAME_START = /[\p{ID_Start}$_]/u
const NAME = /[\p{ID_Continue}$]*/uy

// the source as a list of {type, value, line}. a template with ${…} becomes open … close around what is inside it
function tokenize(source) {
  const tokens = []
  const open = [] // what has to close next, innermost last
  let line = 1
  let at = 0
  const fail = what => { throw new Error(`line ${line}: ${what}`) }
  const push = (type, value) => tokens.push({ type, value, line })

  const divides = () => {
    const last = tokens.at(-1)
    if (!last) return false
    if (last.type === 'name') return !BEFORE_A_REGEX.has(last.value)
    if (last.value === '!') {
      // "x! / 2" is typescript's not-null, "! /re/.test(x)" is not
      const before = tokens.at(-2)
      return before?.type === 'name' ? !BEFORE_A_REGEX.has(before.value) : before?.value === ')' || before?.value === ']'
    }
    // a value has just ended, unless this is an operator or a bracket opening
    return last.type !== 'punct' && last.type !== 'open'
  }

  // the text of a template from here to its closing backtick or its next ${
  const template = () => {
    const from = at
    while (at < source.length) {
      if (source[at] === '\\') at += 2
      else if (source[at] === '`') return { text: source.slice(from, at++), ended: true }
      else if (source.startsWith('${', at)) {
        const text = source.slice(from, at)
        at += 2
        return { text, ended: false }
      } else if (source[at++] === '\n') line++
    }
    return fail('a ` is never closed')
  }

  while (at < source.length) {
    const char = source[at]
    if (char === '\n') {
      line++
      at++
    } else if (/\s/.test(char)) {
      at++
    } else if (source.startsWith('//', at)) {
      const end = source.indexOf('\n', at)
      at = end === -1 ? source.length : end
    } else if (source.startsWith('/*', at)) {
      const end = source.indexOf('*/', at + 2)
      if (end === -1) fail('a /* comment is never closed')
      line += source.slice(at, end).split('\n').length - 1
      at = end + 2
    } else if (char === '\'' || char === '"') {
      let end = at + 1
      while (end < source.length && source[end] !== char && source[end] !== '\n') end += source[end] === '\\' ? 2 : 1
      if (source[end] !== char) fail(`a ${char} is never closed`)
      push('text', source.slice(at + 1, end))
      at = end + 1
    } else if (char === '`') {
      at++
      const { text, ended } = template()
      if (ended) push('text', text)
      else {
        push('open', '`')
        open.push('`')
      }
    } else if (char === '/' && !divides()) {
      let end = at + 1
      let inClass = false
      while (end < source.length && source[end] !== '\n' && (inClass || source[end] !== '/')) {
        if (source[end] === '[') inClass = true
        else if (source[end] === ']') inClass = false
        end += source[end] === '\\' ? 2 : 1
      }
      if (source[end] !== '/') fail('a regex is never closed')
      at = end + 1
      NAME.lastIndex = at
      at += NAME.exec(source)[0].length // its flags
      push('regex', '')
    } else if (NAME_START.test(char)) {
      NAME.lastIndex = at + 1
      const name = char + NAME.exec(source)[0]
      push('name', name)
      at += name.length
    } else if (/\d/.test(char)) {
      const number = /[\w.]+/y
      number.lastIndex = at
      const value = number.exec(source)[0]
      push('number', value)
      at += value.length
    } else if (Object.hasOwn(OPENING, char)) {
      push('open', char)
      open.push(OPENING[char])
      at++
    } else if (CLOSING.has(char)) {
      const expected = open.pop()
      if (char === '}' && expected === '`') {
        // the end of a ${…}: the template goes on
        at++
        const { ended } = template()
        if (ended) push('close', '`')
        else open.push('`')
      } else {
        if (expected !== char) fail(`a ${char} closes nothing`)
        push('close', char)
        at++
      }
    } else {
      const value = ['...', '?.', '??'].find(long => source.startsWith(long, at)) ?? char
      push('punct', value)
      at += value.length
    }
  }
  if (open.length) fail(`the file ends inside an open ${open.at(-1) === '`' ? '`' : 'bracket'}`)
  return tokens
}

const depthOf = token => token.type === 'open' ? 1 : token.type === 'close' ? -1 : 0

// the arguments of the call whose "(" is at this index, each as its tokens
function argumentsAt(tokens, at) {
  const found = [[]]
  let depth = 0
  for (const token of tokens.slice(at)) {
    depth += depthOf(token)
    if (depth === 0) break
    if (depth === 1 && token.value === '(' && found.length === 1 && !found[0].length) continue
    if (depth === 1 && token.value === ',') found.push([])
    else found.at(-1).push(token)
  }
  return found.filter(argument => argument.length)
}

// the texts an expression can be, if it is fixed: one literal, or a choice between fixed ones. otherwise null
function fixedTexts(expression) {
  if (expression.length === 1) return expression[0].type === 'text' ? [expression[0].value] : null
  let depth = 0
  let question = -1
  let choices = 0
  for (const [at, token] of expression.entries()) {
    depth += depthOf(token)
    if (depth !== 0) continue
    if (token.value === '?') {
      if (question === -1) question = at
      choices++
    } else if (token.value === ':' && question !== -1 && --choices === 0) {
      const first = fixedTexts(expression.slice(question + 1, at))
      const second = fixedTexts(expression.slice(at + 1))
      return first && second ? [...first, ...second] : null
    }
  }
  return null
}

// the name a logger method is called on: "logger", "req.log", "log", "console", or null for anything else
function receiverOf(tokens, at) {
  const name = index => tokens[index]?.type === 'name' ? tokens[index].value : null
  const isMember = index => tokens[index]?.value === '.' || tokens[index]?.value === '?.'
  const last = name(at - 2)
  if (!last) return null
  if (!isMember(at - 3)) return ['logger', 'log', 'console'].includes(last) ? last : null
  return last === 'log' && name(at - 4) === 'req' && !isMember(at - 5) ? 'req.log' : null
}

// an object written out, {…}: the only first argument pino can't take for the message
const isObject = argument => argument[0].value === '{' && argument.at(-1).value === '}'

// a logger used in a way that hides which message is logged: logger[level], logger.error handed on or called through
// something else, or its methods taken out of it (const {error} = logger)
function hidesItsCalls(tokens, at) {
  const { type, value } = tokens[at]
  if (type !== 'name') return false
  if (LEVELS.includes(value) && ['.', '?.'].includes(tokens[at - 1]?.value)) {
    return RECEIVERS.includes(receiverOf(tokens, at)) && tokens[at + 1]?.value !== '('
  }
  // receiverOf reads the name two before the one it is asked about
  if (!RECEIVERS.includes(receiverOf(tokens, at + 2))) return false
  const start = value === 'log' && tokens[at - 1]?.value === '.' ? at - 2 : at
  return tokens[at + 1]?.value === '[' || (tokens[start - 1]?.value === '=' && tokens[start - 2]?.value === '}')
}

// files: path to source, for everything in src/
export function checkLogMessages(files, alerted = ALERTED) {
  const failures = []
  const calls = Object.fromEntries(RECEIVERS.map(receiver => [receiver, 0]))
  const logged = new Map() // message to the levels it is logged at

  for (const [file, source] of Object.entries(files)) {
    let tokens
    try {
      tokens = tokenize(source)
    } catch (error) {
      failures.push(`${file}: ${error.message}, so its log messages can't be checked (scripts/checks/log-messages.js)`)
      continue
    }
    for (const [at, token] of tokens.entries()) {
      if (hidesItsCalls(tokens, at)) {
        failures.push(`${file}:${token.line}: call its level methods directly on a logger, or its messages aren't checked (scripts/checks/log-messages.js)`)
        continue
      }
      const isCall = token.type === 'name' && LEVELS.includes(token.value)
        && (tokens[at - 1]?.value === '.' || tokens[at - 1]?.value === '?.') && tokens[at + 1]?.value === '('
      if (!isCall) continue
      const where = `${file}:${token.line}`
      const receiver = receiverOf(tokens, at)
      if (receiver === 'console') continue
      if (receiver === null) {
        failures.push(`${where}: .${token.value}( on something other than logger, req.log or log, so its message isn't checked (scripts/checks/log-messages.js)`)
        continue
      }
      calls[receiver]++

      const [first, second] = argumentsAt(tokens, at + 1)
      // pino takes the message first, or second after an object of fields. a text in first place is the message whatever follows
      if (second && !isObject(first)) {
        failures.push(`${where}: a log call's first argument must be an object written out ({...fields}) when a message follows it`)
        continue
      }
      const texts = first && fixedTexts(second ?? first)
      if (!texts) {
        const missing = !second && (!first || first[0].value === '{')
        failures.push(`${where}: ${missing ? 'a log call with no message' : 'a log message must be fixed text, with the rest as fields'}`)
        continue
      }
      for (const text of texts) {
        if (!/^[A-Za-z ]{1,60}$/.test(text)) {
          failures.push(`${where}: "${text}" would be withheld from the alerts: letters and spaces only, 60 at most`)
        }
        logged.set(text, (logged.get(text) ?? new Set()).add(token.value))
      }
    }
  }

  for (const [receiver, count] of Object.entries(calls)) {
    if (!count) failures.push(`no ${receiver}.…( call found in src/: the log message check no longer reads them (scripts/checks/log-messages.js)`)
  }
  for (const [message, levels] of Object.entries(alerted)) {
    if (!levels.some(level => logged.get(message)?.has(level))) {
      failures.push(`an alert reads "${message}" at ${levels.join(' or ')}, and src/ no longer logs it there (change scripts/checks/log-messages.js and the alert rules together)`)
    }
  }
  return failures
}
