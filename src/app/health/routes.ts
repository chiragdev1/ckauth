import express from 'express'
import type {Request, Response, Router} from 'express'
import type { QueryConfig } from 'pg'

import { db } from '../../db/index.js'
import { ApiError } from '../../utils/api-error.js'
import { ApiResponse } from '../../utils/api-response.js'
import { logger } from '../../utils/logger.js'
import { createHealthCheck } from './check.js'

export const healthRouter: Router = express.Router()

const healthQuery: QueryConfig & {query_timeout: number} = {text: 'select 1', query_timeout: 10_000}

const isHealthy = createHealthCheck({
  // the app's own pool on purpose: if every connection is stuck, users can't sign in either
  // query_timeout drops a connection that died without saying so, or its stuck query would keep the answer at "no" after
  // the database is back
  query: () => db.$client.query(healthQuery),
  onError: (error) => logger.error({err: error}, 'health check failed'),
  timeoutMs: 2000,
  cacheMs: 5000,
})

// no auth and no rate limit: a monitor calls it for ever, and the shared answer is what makes a flood harmless.
// redis isn't checked: without it the rate limits fail open and people can still sign in, so it isn't an outage.
// the answer never says what failed; the log does
healthRouter.get('/health', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  if(!await isHealthy()) {
    throw new ApiError(503, 'Service unavailable')
  }
  return ApiResponse.ok(res, 'Healthy')
})
