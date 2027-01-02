import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'

import { api, ApiRequestError, onSessionEnded } from '../src/lib/api.ts'

type Reply = { status: number, body?: unknown }
type Call = { url: string, method: string }

const realFetch = globalThis.fetch

// replaces fetch with a script: `reply` decides each response from the url, and every call is recorded
function fakeFetch(reply: (url: string, calls: Call[]) => Reply) {
  const calls: Call[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, method: init?.method ?? 'GET' })
    // yield first, so requests started together are really in flight together, as in a browser
    await new Promise(resolve => setTimeout(resolve, 5))
    const { status, body } = reply(url, calls)
    return new Response(body === undefined ? null : JSON.stringify(body), { status })
  }) as typeof fetch
  return calls
}

afterEach(() => {
  globalThis.fetch = realFetch
})

const ok = (data: unknown = null): Reply => ({ status: 200, body: { success: true, message: 'ok', data } })
const unauthorized: Reply = { status: 401, body: { success: false, message: 'Invalid or expired token' } }

describe('api()', () => {
  test('sends everything to /api with cookies included', async () => {
    const calls = fakeFetch(() => ok({ id: 'u1' }))
    const response = await api<{ id: string }>('/auth/me')
    assert.equal(response.data.id, 'u1')
    assert.equal(calls[0]?.url, '/api/auth/me')
  })

  test('an api error becomes ApiRequestError with the status, message and code', async () => {
    fakeFetch(() => ({ status: 403, body: { success: false, message: 'Confirm your password to continue', code: 'REAUTH_REQUIRED' } }))
    await assert.rejects(api('/admin/users', { method: 'DELETE', authed: true }), (error: unknown) =>
      error instanceof ApiRequestError && error.status === 403 && error.code === 'REAUTH_REQUIRED' && error.message === 'Confirm your password to continue')
  })

  test('a response that isn\'t json (a proxy error page) still becomes a clear error', async () => {
    globalThis.fetch = (async () => new Response('<html>502</html>', { status: 502 })) as typeof fetch
    await assert.rejects(api('/auth/me'), (error: unknown) => error instanceof ApiRequestError && error.status === 502)
  })

  test('an authed 401 refreshes once and retries the request', async () => {
    let refreshed = false
    const calls = fakeFetch(url => {
      if(url === '/api/auth/refresh') { refreshed = true; return ok() }
      return refreshed ? ok({ id: 'u1' }) : unauthorized
    })

    const response = await api<{ id: string }>('/auth/me', { authed: true })
    assert.equal(response.data.id, 'u1')
    assert.deepEqual(calls.map(call => call.url), ['/api/auth/me', '/api/auth/refresh', '/api/auth/me'])
  })

  test('several 401s at the same moment share a single refresh', async () => {
    let refreshed = false
    const calls = fakeFetch(url => {
      if(url === '/api/auth/refresh') { refreshed = true; return ok() }
      return refreshed ? ok() : unauthorized
    })

    await Promise.all([api('/admin/stats', { authed: true }), api('/admin/users', { authed: true }), api('/auth/me', { authed: true })])
    assert.equal(calls.filter(call => call.url === '/api/auth/refresh').length, 1)
  })

  test('a failed refresh gives back the original 401, with no loop', async () => {
    const calls = fakeFetch(() => unauthorized)
    await assert.rejects(api('/auth/me', { authed: true }), (error: unknown) => error instanceof ApiRequestError && error.status === 401)
    // one try and one refresh; never a second, and never a logout, which nobody asked for (the api clears the dead cookies)
    assert.deepEqual(calls.map(call => call.url), ['/api/auth/me', '/api/auth/refresh'])
  })

  test('a session that stopped working is reported once, and never signs anyone out by itself', async () => {
    const calls = fakeFetch(url => url.endsWith('/auth/refresh') ? { status: 401, body: { success: false, message: 'Invalid or expired refresh token' } } : unauthorized)
    let reported = 0
    const stop = onSessionEnded(() => { reported += 1 })
    await Promise.allSettled([api('/auth/me', { authed: true }), api('/auth/sessions', { authed: true })])
    stop()
    assert.equal(reported, 1)
    assert.ok(!calls.some(call => call.url === '/api/auth/logout'))
  })

  const renewed: Reply = { status: 401, body: { success: false, message: 'This session was just renewed, please try again', code: 'SESSION_RENEWED' } }

  test('a session another tab just renewed: asks again until its new cookies are here, and nothing is reported', async () => {
    let refreshes = 0
    const calls = fakeFetch(url => {
      if(url === '/api/auth/refresh') return ++refreshes < 3 ? renewed : ok()
      return refreshes >= 3 ? ok({ id: 'u1' }) : unauthorized
    })
    let reported = 0
    const stop = onSessionEnded(() => { reported += 1 })
    assert.equal((await api<{ id: string }>('/auth/me', { authed: true })).data.id, 'u1')
    stop()
    assert.equal(reported, 0)
    assert.deepEqual(calls.map(call => call.url), ['/api/auth/me', ...Array(3).fill('/api/auth/refresh'), '/api/auth/me'])
  })

  test('new cookies that never arrive: gives up after three tries, says the session ended, and leaves it alone', async () => {
    const calls = fakeFetch(url => url === '/api/auth/refresh' ? renewed : unauthorized)
    let reported = 0
    const stop = onSessionEnded(() => { reported += 1 })
    await assert.rejects(api('/auth/me', { authed: true }), (error: unknown) => error instanceof ApiRequestError && error.status === 401)
    stop()
    assert.equal(reported, 1)
    assert.deepEqual(calls.map(call => call.url), ['/api/auth/me', ...Array(3).fill('/api/auth/refresh')])
  })

  test('a visitor who was never signed in is not told they were signed out', async () => {
    const calls = fakeFetch(url => url.endsWith('/auth/refresh') ? { status: 401, body: { success: false, message: 'Refresh token not provided', code: 'NO_SESSION' } } : unauthorized)
    let reported = 0
    const stop = onSessionEnded(() => { reported += 1 })
    await assert.rejects(api('/auth/me', { authed: true }))
    stop()
    assert.equal(reported, 0)
    assert.ok(!calls.some(call => call.url === '/api/auth/logout'))
  })

  test('a 401 on an unauthed request (wrong password at sign-in) is not refreshed', async () => {
    const calls = fakeFetch(() => unauthorized)
    await assert.rejects(api('/auth/sign-in', { method: 'POST', body: {} }))
    assert.deepEqual(calls.map(call => call.url), ['/api/auth/sign-in'])
  })
})

type Locks = Pick<LockManager, 'request'>

// the browser's lock for all tabs of a site, as far as api.ts uses it: one holder at a time, in order, and a wait that can
// be given up. not node's own, so the tests don't depend on its version
function fakeLocks() {
  const names: string[] = []
  let last: Promise<unknown> = Promise.resolve()
  const request = (name: string, options: { signal?: AbortSignal }, callback: () => Promise<unknown>) => {
    names.push(name)
    let granted = false
    const abandoned = new Promise<never>((_, reject) => {
      options.signal?.addEventListener('abort', () => { if(!granted) reject(options.signal!.reason) })
    })
    const turn = last.then(() => {
      if(options.signal?.aborted) return
      granted = true
      return callback()
    })
    last = turn.catch(() => {})
    return Promise.race([turn, abandoned])
  }
  return { names, request: request as unknown as Locks['request'] }
}

function useLocks(locks: Locks | undefined) {
  Object.defineProperty(globalThis.navigator, 'locks', { configurable: true, value: locks })
}

describe('requests that change the session\'s cookies take turns', () => {
  const ownLocks = Object.getOwnPropertyDescriptor(globalThis.navigator, 'locks')
  let locks: ReturnType<typeof fakeLocks>

  beforeEach(() => {
    locks = fakeLocks()
    useLocks(locks)
  })
  afterEach(() => {
    mock.timers.reset()
    // node's own is on the prototype, where there is one
    if(ownLocks) Object.defineProperty(globalThis.navigator, 'locks', ownLocks)
    else delete (globalThis.navigator as unknown as { locks?: unknown }).locks
  })

  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

  // answers wait until they are let go, by url
  function heldFetch() {
    const sent: string[] = []
    const open = new Map<string, (reply: Response) => void>()
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = String(input)
      sent.push(url)
      return new Promise<Response>(resolve => { open.set(url, resolve) })
    }) as typeof fetch
    return {
      sent,
      async answer(url: string, { status, body }: Reply) {
        const resolve = open.get(url)
        assert.ok(resolve, `${url} was not sent`)
        open.delete(url)
        resolve(new Response(JSON.stringify(body), { status }))
        await pause(5)
      },
    }
  }

  const changes = [['/admin/reauth', true], ['/auth/logout', false], ['/auth/change-password', true], ['/oauth/logout/confirm', false]] as const

  for(const [path, authed] of changes) {
    test(`a refresh waits for the answer to POST ${path}`, async () => {
      const { sent, answer } = heldFetch()
      const change = api(path, { method: 'POST', body: {}, authed })
      await pause(5)
      const read = api('/admin/stats', { authed: true })
      await pause(5)
      await answer('/api/admin/stats', unauthorized)
      assert.deepEqual(sent, [`/api${path}`, '/api/admin/stats'])

      await answer(`/api${path}`, ok())
      assert.equal(sent.at(-1), '/api/auth/refresh')
      await answer('/api/auth/refresh', ok())
      await answer('/api/admin/stats', ok())
      await Promise.all([change, read])
      assert.deepEqual([...new Set(locks.names)], ['ckauth-session'])
    })

    test(`POST ${path} waits for the answer to a refresh`, async () => {
      const { sent, answer } = heldFetch()
      const read = api('/admin/stats', { authed: true })
      await pause(5)
      await answer('/api/admin/stats', unauthorized)
      const change = api(path, { method: 'POST', body: {}, authed })
      await pause(5)
      assert.deepEqual(sent, ['/api/admin/stats', '/api/auth/refresh'])

      await answer('/api/auth/refresh', ok())
      assert.ok(sent.includes(`/api${path}`))
      await answer(`/api${path}`, ok())
      await answer('/api/admin/stats', ok())
      await Promise.all([change, read])
    })
  }

  test('a confirmation that gets a 401 refreshes and is sent again, without waiting for itself', async () => {
    let refreshed = false
    const calls = fakeFetch(url => {
      if(url === '/api/auth/refresh') { refreshed = true; return ok() }
      return refreshed ? ok() : unauthorized
    })
    const done = api('/admin/reauth', { method: 'POST', body: {}, authed: true }).then(() => 'done')
    assert.equal(await Promise.race([done, pause(1000).then(() => 'stuck')]), 'done')
    assert.deepEqual(calls.map(call => call.url), ['/api/admin/reauth', '/api/auth/refresh', '/api/admin/reauth'])
  })

  test('a refresh that waits to ask again holds no turn meanwhile', async () => {
    const { sent, answer } = heldFetch()
    const read = api('/admin/stats', { authed: true })
    await pause(5)
    await answer('/api/admin/stats', unauthorized)
    await answer('/api/auth/refresh', { status: 401, body: { success: false, message: 'This session was just renewed, please try again', code: 'SESSION_RENEWED' } })
    const change = api('/auth/logout', { method: 'POST' })
    await pause(5)
    assert.deepEqual(sent, ['/api/admin/stats', '/api/auth/refresh', '/api/auth/logout'])

    await answer('/api/auth/logout', ok())
    await change
    await pause(350)
    await answer('/api/auth/refresh', ok())
    await answer('/api/admin/stats', ok())
    await read
  })

  test('a turn that never ends holds the next request for 5 seconds, and it is then sent once', async () => {
    void locks.request('ckauth-session', {}, () => new Promise(() => {}))
    mock.timers.enable({ apis: ['setTimeout'] })
    const sent: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      sent.push(String(input))
      return new Response(JSON.stringify(ok().body))
    }) as typeof fetch

    const request = api('/auth/logout', { method: 'POST' })
    mock.timers.tick(4999)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(sent, [])
    mock.timers.tick(1)
    await request
    assert.deepEqual(sent, ['/api/auth/logout'])
  })

  test('a request that fails in its turn is sent once, and the next one gets its turn', async () => {
    const failures = [
      () => { throw new TypeError('Failed to fetch') },
      () => { throw new DOMException('The operation was aborted', 'AbortError') },
      () => new Response(JSON.stringify({ success: false, message: 'Internal server error' }), { status: 500 }),
    ]
    for(const fail of failures) {
      let sent = 0
      globalThis.fetch = (async () => { sent += 1; return fail() }) as typeof fetch
      await assert.rejects(api('/auth/logout', { method: 'POST' }))
      assert.equal(sent, 1)
      const calls = fakeFetch(() => ok())
      await api('/auth/logout', { method: 'POST' })
      assert.equal(calls.length, 1)
    }
  })

  test('without locks in the browser, everything is sent at once', async () => {
    useLocks(undefined)
    const { sent, answer } = heldFetch()
    const requests = changes.map(([path]) => api(path, { method: 'POST', body: {} }))
    await pause(5)
    assert.deepEqual(sent, changes.map(([path]) => `/api${path}`))
    for(const [path] of changes) await answer(`/api${path}`, ok())
    await Promise.all(requests)
  })

  test('any other request goes out while a turn is taken', async () => {
    void locks.request('ckauth-session', {}, () => new Promise(() => {}))
    const calls = fakeFetch(() => ok())
    await api('/admin/users', { authed: true })
    await api('/admin/users', { method: 'POST', body: {}, authed: true })
    assert.equal(calls.length, 2)
  })
})
