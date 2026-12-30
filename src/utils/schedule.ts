// the first run waits this long: after a reboot the api can start before postgres, and a prune that fails at once would
// page the owner for nothing
const FIRST_RUN_DELAY_MS = 60 * 1000

// runs a job a minute after start, then every intervalMs. no cron needed: the api is always running. unref, so a timer
// alone never keeps the process alive. the job handles its own failures
export function runEvery(intervalMs: number, job: () => unknown) {
  setTimeout(() => {
    job()
    setInterval(job, intervalMs).unref()
  }, FIRST_RUN_DELAY_MS).unref()
}
