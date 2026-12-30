import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { after } from 'node:test'
import { RedisStore } from 'rate-limit-redis'
import { createClient } from 'redis'

// the tests that count in a real redis. it may be the development one, so every key they write starts with a random prefix
// and only those are deleted: nothing here flushes, or changes the server
const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379'

// call it at a file's top level, before the app is imported. returns the prefix
export async function countInRedis(url = TEST_REDIS_URL) {
  const prefix = `test:${randomUUID()}:`
  // set by hand: a test file's own mock.restoreAll() would take a mock away, and the rest of its counts would land among the
  // development ones
  RedisStore.prototype.prefixKey = function(key: string) { return `${prefix}${this.prefix}${key}` }
  process.env.REDIS_URL = url

  const redis = createClient({url: TEST_REDIS_URL, socket: {reconnectStrategy: false}})
  redis.on('error', () => {})
  try {
    await redis.connect()
  } catch (error) {
    throw new Error(`These tests need Redis, and it isn't reachable (${error instanceof Error ? error.message : error}). Start it with: pnpm db:up`)
  }
  const keys = async () => {
    const found: string[] = []
    for await (const batch of redis.scanIterator({MATCH: `${prefix}*`, COUNT: 1000})) {
      found.push(...batch)
    }
    return found
  }
  after(async () => {
    const left = await keys()
    if(left.length) {
      await redis.del(left)
    }
    redis.destroy()
  })
  const forget = async (part: string) => {
    const found = (await keys()).filter((key) => key.includes(part))
    return found.length ? redis.del(found) : 0
  }
  return {keys, forget}
}

// stands between the app and redis, to do what a redis that restarts or drops a connection would do
export async function startRedisProxy() {
  const target = new URL(TEST_REDIS_URL)
  const sockets = new Set<net.Socket>()
  let forgotten = false
  let dropNextLoad = false
  // while frozen, what the app sends is kept and not passed on: connected, and no answer
  let held: (() => void)[] | null = null
  let pings = 0

  const server = net.createServer((client) => {
    const redis = net.connect(Number(target.port || 6379), target.hostname)
    for(const socket of [client, redis]) {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.on('close', () => { sockets.delete(socket); client.destroy(); redis.destroy() })
    }
    client.on('data', (chunk) => {
      const sent = chunk.toString('latin1')
      const loads = /\r\n(EVAL|LOAD)\r\n/.test(sent)
      if(loads && dropNextLoad) {
        dropNextLoad = false
        client.destroy()
        return
      }
      if(loads) {
        forgotten = false
      }
      pings += sent.match(/\r\nPING\r\n/g)?.length ?? 0
      // a script id redis has never seen, so the NOSCRIPT is its own
      const pass = () => redis.write(forgotten ? sent.replace(/(EVALSHA\r\n\$40\r\n)[0-9a-f]{40}/g, `$1${'0'.repeat(40)}`) : sent, 'latin1')
      if(held) {
        held.push(pass)
        return
      }
      pass()
    })
    redis.on('data', (chunk) => {
      client.write(chunk)
    })
  })

  const listen = (port: number) => new Promise<void>((resolve) => { server.listen(port, '127.0.0.1', resolve) })
  await listen(0)
  const {port} = server.address() as net.AddressInfo
  const stop = async () => {
    if(!server.listening) {
      return
    }
    const closed = new Promise((resolve) => server.close(resolve))
    for(const socket of sockets) {
      socket.destroy()
    }
    await closed
  }
  after(stop)
  return {
    url: `redis://127.0.0.1:${port}`,
    stop,
    start: () => listen(port),
    // what a restart does: redis keeps no script
    forgetScripts() { forgotten = true },
    dropNextLoad() { dropNextLoad = true },
    freeze() { held = [] },
    thaw() {
      const waiting = held ?? []
      held = null
      for(const pass of waiting) {
        pass()
      }
    },
    // how many PINGs the app has sent, answered or not
    pings: () => pings,
  }
}
