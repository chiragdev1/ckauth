import type { oauthClientTypes } from '../oidc/constants.js'

// which addresses an app may register, and what ckauth works out from them (docs/specs/04-admin-apps.md, A2 to A11;
// docs/OIDC.md, rule 7). /authorize compares addresses as text, so nothing is corrected here: an address is stored exactly as
// typed or refused, and the refusal shows the form to copy. the database checks the rough shape again (schema.ts)

export type AppType = typeof oauthClientTypes[number]

// where an address leads. web: a site on its own host. mobile: an app that owns a private scheme. device: any program
// listening on this computer
export type AppPlace = {kind: 'web' | 'mobile' | 'device', host: string}

type Checked = {place: AppPlace} | {problem: string}
export type AddressIssue = {path: ('redirectUris' | 'postLogoutRedirectUris' | number)[], message: string}

export const MAX_ADDRESSES = 10
const MAX_ADDRESS_LENGTH = 512
const LOOPBACK = '127.0.0.1'

// names that never belong to a public site (rfc 6761, rfc 9476 and what home routers use)
const reservedNames = new Set(['localhost', 'test', 'invalid', 'local', 'internal'])
// ckauth adds these to the address itself (A5). one already there would arrive twice, and the app might read the wrong one
const answerParams = new Set(['code', 'state', 'iss', 'error', 'error_description', 'error_uri'])

const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
// com.example.app: at least one dot, so javascript:, data: and other schemes with a meaning of their own never match
const reverseDomainScheme = /^[a-z][a-z0-9+-]*(?:\.[a-z0-9+-]+)+$/
// what rfc 3986 allows in a path and a query. the url parser lets a few more through, such as | and [
const pathAndQuery = /^\/(?:[\w\-.~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*(?:\?(?:[\w\-.~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*)?$/

// where a registered address leads, for the pages that show it (A11)
export function placeOf(uri: string): AppPlace {
  if(uri.startsWith('https://')) {
    return {kind: 'web', host: new URL(uri).hostname}
  }
  return uri.startsWith('http://') ? {kind: 'device', host: LOOPBACK} : {kind: 'mobile', host: uri.slice(0, uri.indexOf(':'))}
}

// one place for the whole app: a site has one host. an app on a device that has a private scheme is known by it
export function placeOfApp(redirectUris: string[]): AppPlace {
  const places = redirectUris.map(placeOf)
  return places.find(({kind}) => kind !== 'device') ?? {kind: 'device', host: LOOPBACK}
}

// a public host name, without a port
function siteProblem(url: URL, ownHost: string): string | undefined {
  if(url.port !== '') {
    return 'An https address can\'t name a port'
  }
  if(url.hostname.startsWith('[') || /^[\d.]+$/.test(url.hostname)) {
    return 'Use the site\'s name, not an IP address'
  }
  const labels = url.hostname.split('.')
  if(labels.length < 2 || url.hostname.length > 253 || !labels.every((label) => hostLabel.test(label)) || reservedNames.has(labels.at(-1)!)) {
    return 'Use a public host name, such as shop.example'
  }
  if(url.hostname === ownHost) {
    return 'This is CKAuth\'s own address'
  }
  return undefined
}

// the checks that need to know the kind of address
function kindProblem(url: URL, uri: string, type: AppType, ownHost: string): string | undefined {
  if(url.protocol === 'https:') {
    return siteProblem(url, ownHost)
  }
  if(url.protocol === 'http:') {
    return url.port === '0' ? 'The port must be between 1 and 65535' : undefined
  }
  if(uri.startsWith('//', url.protocol.length)) {
    return `Write one slash after the scheme, such as ${url.protocol}/callback`
  }
  return type === 'public' ? undefined : 'Only a public app can use a private scheme'
}

// the first thing wrong with one address. what was typed is never quoted back: it could hold a password. the corrected form
// is, once it's known to have none
function checkAddress(uri: string, type: AppType, ownHost: string): Checked {
  if(uri.length > MAX_ADDRESS_LENGTH) {
    return {problem: `Use at most ${MAX_ADDRESS_LENGTH} characters`}
  }
  const url = URL.parse(uri)
  if(!url) {
    return {problem: 'Write a full address, such as https://shop.example/callback'}
  }
  if(url.username !== '' || url.password !== '') {
    return {problem: 'Leave out the user name and password'}
  }
  if(uri.includes('#')) {
    return {problem: 'Leave out the # and everything after it'}
  }
  if(url.protocol === 'http:' && url.hostname !== LOOPBACK) {
    return {problem: `Use https. Only http://${LOOPBACK}, for apps on this device, may use http`}
  }
  if(!['https:', 'http:'].includes(url.protocol) && !reverseDomainScheme.test(url.protocol.slice(0, -1))) {
    return {problem: 'Start with https:, or for a mobile app with a scheme like com.example.app:'}
  }
  if(url.href !== uri) {
    return {problem: `Write it exactly like this: ${url.href}`}
  }
  const problem = kindProblem(url, uri, type, ownHost)
  if(problem !== undefined) {
    return {problem}
  }
  if(!pathAndQuery.test(uri.slice(url.host === '' ? url.protocol.length : `${url.protocol}//${url.host}`.length))) {
    return {problem: 'Use only letters, digits and - . _ ~ ! $ & \' ( ) * + , ; = : @ / ? and %-codes'}
  }
  const taken = [...url.searchParams.keys()].find((name) => answerParams.has(name))
  if(taken !== undefined) {
    return {problem: `Leave out "${taken}": CKAuth adds it itself`}
  }
  return {place: placeOf(uri)}
}

const samePlace = (a: AppPlace, b: AppPlace) => a.kind === b.kind && a.host === b.host

type AppAddresses = {type: AppType, redirectUris: string[], postLogoutRedirectUris: string[]}

// everything wrong with an app's two lists, each on the address it belongs to. host is the one an https app already has,
// which decides everyone's sub and so never changes (A9); null for a local or mobile app; undefined while registering
export function addressIssues({type, redirectUris, postLogoutRedirectUris}: AppAddresses, ownHost: string, host?: string | null): AddressIssue[] {
  const issues: AddressIssue[] = []
  const check = (path: 'redirectUris' | 'postLogoutRedirectUris', uris: string[]) => uris.map((uri, index) => {
    const checked = uris.indexOf(uri) < index ? {problem: 'This address is already in the list'} : checkAddress(uri, type, ownHost)
    if('problem' in checked) {
      issues.push({path: [path, index], message: checked.problem})
      return undefined
    }
    return checked.place
  })
  const places = check('redirectUris', redirectUris)
  const logoutPlaces = check('postLogoutRedirectUris', postLogoutRedirectUris)
  // how they fit together only means something once each one is right
  const [first] = places
  if(issues.length > 0 || first === undefined) {
    return issues
  }

  const site = host !== undefined ? host : first.kind === 'web' ? first.host : null
  const scheme = places.find((place) => place?.kind === 'mobile')
  places.forEach((place, index) => {
    const fits = site !== null ? place!.kind === 'web' && place!.host === site : place!.kind === 'device' || (place!.kind === 'mobile' && samePlace(place!, scheme!))
    if(!fits) {
      issues.push({path: ['redirectUris', index], message: site !== null
        ? `Every address must be on https://${site}. Another host is another app`
        : 'An app on a device uses http://127.0.0.1 or one private scheme, never https as well'})
    }
  })
  logoutPlaces.forEach((place, index) => {
    if(!places.some((known) => samePlace(known!, place!))) {
      issues.push({path: ['postLogoutRedirectUris', index], message: 'Use the same host or scheme as the redirect addresses'})
    }
  })
  return issues
}

// decides the app's sub values, once (A8). the host for a site. apps on a device have no host of their own, so each gets a
// name that can never be a real one: sharing "127.0.0.1" would let unrelated apps match their users
export function sectorOf(clientId: string, redirectUris: string[]) {
  const place = placeOfApp(redirectUris)
  return place.kind === 'web' ? place.host : `${clientId}.invalid`
}

// the pages that may call /oauth/token and /oauth/userinfo from a browser (A10): only a public app's own. a 127.0.0.1
// address without a port and a private scheme have no page
export function originsOf(type: AppType, redirectUris: string[]) {
  if(type !== 'public') {
    return []
  }
  const origins = redirectUris.map((uri) => new URL(uri)).filter((url) => url.protocol === 'https:' || url.port !== '').map((url) => url.origin)
  return [...new Set(origins)]
}
