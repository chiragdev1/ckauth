// the first import of src/index.ts, so it is listening before anything else can throw. without it a crash is printed as
// plain text, which the log shipper drops, and which for a failed query holds the values (an email, a token's hash).
// dotenv first: the logger reads LOG_LEVEL
import 'dotenv/config'

import { logger } from './logger.js'

// unhandled rejections arrive here too (node's default turns them into uncaught exceptions). the process still ends, and
// docker starts it again. pino writes to stdout synchronously, so the line is out before the exit
process.on('uncaughtException', (error) => {
  logger.fatal({err: error}, 'api crashed')
  process.exit(1)
})
