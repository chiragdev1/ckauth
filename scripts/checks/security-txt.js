// /.well-known/security.txt tells someone who found a hole where to report it (RFC 9116, docs/specs/08-launch.md, B6). it
// carries a date after which it mustn't be trusted, so it has to be renewed: this fails a month ahead. called by check-repo.js

// Contact and Expires are the standard's own requirements; the other three are what ours promises
const REQUIRED = ['Contact', 'Expires', 'Preferred-Languages', 'Canonical', 'Policy']
const DAY = 24 * 60 * 60 * 1000
// rfc 3339, as the standard asks. Date.parse alone would also take "27 Nov 2027"
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i

const FILE = 'frontend/public/.well-known/security.txt'

// text: the file's content, or undefined when there is no file. now: the time to judge the date by
export function checkSecurityTxt(text, now = new Date()) {
  if(text === undefined) return [`${FILE} is missing`]
  const fields = new Map()
  for(const line of text.split(/\r?\n/)) {
    // field names are case-insensitive; a comment starts with #
    const [, name, value] = line.match(/^([A-Za-z-]+):\s*(\S.*?)\s*$/) ?? []
    if(name) fields.set(name.toLowerCase(), [...(fields.get(name.toLowerCase()) ?? []), value])
  }
  const failures = REQUIRED.filter(name => !fields.has(name.toLowerCase())).map(name => `${FILE}: the ${name} field is missing`)

  const expires = fields.get('expires')
  if(!expires) return failures
  if(expires.length > 1) return [...failures, `${FILE}: Expires appears more than once`]
  const at = DATE_TIME.test(expires[0]) ? Date.parse(expires[0]) : NaN
  if(Number.isNaN(at)) return [...failures, `${FILE}: Expires isn't a date and time such as 2027-11-27T00:00:00Z`]
  if(at - now.getTime() < 30 * DAY) failures.push(`${FILE}: Expires (${expires[0]}) is less than 30 days away or past: renew it`)
  if(at - now.getTime() > 365 * DAY) failures.push(`${FILE}: Expires (${expires[0]}) is more than a year away (RFC 9116 asks for less)`)
  return failures
}
