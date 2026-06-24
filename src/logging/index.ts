import pino, { type Logger } from 'pino';

import type { LogLevel } from '../config/index.js';

export type AppLogger = Logger;

export interface LoggerOptions {
  readonly level: LogLevel | 'silent';
}

const REDACT_PATHS = [
  'req.headers.authorization',
  'request.headers.authorization',
  'headers.authorization',
  '*.apiToken',
  '*.encryptionKey',
  '*.githubToken',
  '*.token',
  '*.password',
  '*.secret',
];

export function createLogger(options: LoggerOptions): AppLogger {
  return pino({
    level: options.level,
    base: {
      service: 'pi-cloud-control-plane',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: REDACT_PATHS,
      censor: '[redacted]',
    },
    serializers: {
      err: pino.stdSerializers.err,
    },
  });
}
