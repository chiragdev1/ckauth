import type { Logger } from 'pino'

// work a request starts and doesn't wait for, so its answer takes the same time whether or not there was anything to do
const running = new Set<Promise<void>>()

// log is the request's own, so a failure carries its request id. nothing is thrown: the answer has already gone
export function inBackground(log: Logger, details: {task: string, userId?: string}, work: () => Promise<unknown>) {
  // work starts inside the promise, so one that throws before its first await is caught too
  const done: Promise<void> = new Promise((resolve) => resolve(work()))
    .then(() => {}, (error: unknown) => {
      log.error({err: error, ...details}, 'background task failed')
    })
    .finally(() => running.delete(done))
  running.add(done)
}

// resolves once nothing started here is still running, for tests that check what was, or was not, written or sent
export async function settled() {
  while(running.size > 0) {
    await Promise.all(running)
  }
}
