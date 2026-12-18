// Structured JSON logs. Secrets, auth headers and request bodies are never logged.
import pino from 'pino'
import { config } from '../config.js'

export const logger = pino({
  level: config.isTest ? 'silent' : config.logLevel,
  redact: { paths: ['*.password', '*.token', '*.authorization', 'req.headers.authorization', 'req.headers.cookie'], censor: '[redacted]' },
  base: undefined,
})
