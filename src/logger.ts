import { createWriteStream, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';

export type Logger = pino.Logger;

const LOG_DIR = process.env.LOG_DIR || './logs';
const SERVICE_NAME = process.env.SERVICE_NAME || 'default';

// Ensure log directory exists
mkdirSync(LOG_DIR, { recursive: true });

const logFile = join(LOG_DIR, `${SERVICE_NAME}.log`);
const fileStream = createWriteStream(logFile, { flags: 'a' });

const logLevel = (process.env.LOG_LEVEL ?? 'info') as pino.Level;

const streams: pino.StreamEntry[] = [
  { level: logLevel, stream: process.stdout },
  { level: logLevel, stream: fileStream },
];

export const rootLogger: Logger = pino({
  level: logLevel,
  base: undefined, // omit default pid/hostname — docker already tags the container
  timestamp: pino.stdTimeFunctions.isoTime,
}, pino.multistream(streams));

export function childLogger(fields: Record<string, string | number>): Logger {
  return rootLogger.child(fields);
}
