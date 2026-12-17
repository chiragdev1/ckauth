// "can this server do its job?" for the outside uptime check. GET / answers as long as node runs, even while every
// sign-in fails, so this one asks the database

type HealthCheckOptions = {
  query: () => Promise<unknown>
  onError: (error: unknown) => void
  // how long a caller waits before the answer is "no"
  timeoutMs: number
  // how long an answer is reused
  cacheMs: number
}

// the endpoint is public, so a flood of calls must not become a flood of queries: callers share the query that's running,
// and its answer for cacheMs after. that also keeps a hanging database from collecting one stuck query per call
export function createHealthCheck({query, onError, timeoutMs, cacheMs}: HealthCheckOptions) {
  let running: Promise<boolean> | null = null
  let last: {healthy: boolean, at: number} | null = null

  // always settles to a boolean: a failing error report must not turn the answer into a rejection
  async function ask() {
    let healthy = false
    try {
      await query()
      healthy = true
    } catch (error) {
      try {
        onError(error)
      } catch {
        // nowhere left to report it; the answer is still "no"
      }
    }
    last = {healthy, at: Date.now()}
    return healthy
  }

  return async function isHealthy(): Promise<boolean> {
    if(last && Date.now() - last.at < cacheMs) {
      return last.healthy
    }
    // cleared in .finally, never inside ask: a query that throws before returning a promise finishes ask synchronously,
    // before this assignment, so clearing it there would leave the finished "no" here for every later call
    running ??= ask().finally(() => { running = null })

    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
    })
    try {
      return await Promise.race([running, timeout])
    } finally {
      clearTimeout(timer)
    }
  }
}
