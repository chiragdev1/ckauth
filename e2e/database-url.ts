// the e2e suite's own database, ckauth_e2e, on the Postgres server .env names: start-api.ts migrates it, and a spec that
// needs a row no endpoint can make yet (a registered app, before the admin page exists) writes it directly
import 'dotenv/config'

export function e2eDatabaseUrl() {
  if(process.env.E2E_DATABASE_URL) {
    return process.env.E2E_DATABASE_URL
  }
  if(!process.env.DATABASE_URL) {
    throw new Error('Set DATABASE_URL (or E2E_DATABASE_URL) in .env so the e2e tests know which Postgres server to use')
  }
  const url = new URL(process.env.DATABASE_URL)
  url.pathname = '/ckauth_e2e'
  return url.toString()
}
