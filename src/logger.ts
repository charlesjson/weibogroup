import { createWriteStream, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';

export type Logger = pino.Logger;

let _rootLogger: Logger | undefined;

function createRootLogger(): Logger {
  const logDir = process.env.LOG_DIR || './logs';
  const serviceName = process.env.SERVICE_NAME || 'default';

  mkdirSync(logDir, { recursive: true });

  const logFile = join(logDir, `${serviceName}.log`);
  const fileStream = createWriteStream(logFile, { flags: 'a' });

  const logLevel = (process.env.LOG_LEVEL ?? 'info') as pino.Level;

  const streams: pino.StreamEntry[] = [
    { level: logLevel, stream: process.stdout },
    { level: logLevel, stream: fileStream },
  ];

  _rootLogger = pino({
    level: logLevel,
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
  }, pino.multistream(streams));

  return _rootLogger;
}

function getRootLogger(): Logger {
  return _rootLogger ?? createRootLogger();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const loggerProxy: Logger = new Proxy({} as any, {
  get(_, prop) {
    return (getRootLogger() as any)[prop];
  },
  apply(_, thisArg, args) {
    return (getRootLogger() as any).apply(thisArg, args);
  },
}) as unknown as Logger;

export const rootLogger: Logger = loggerProxy;

export function childLogger(fields: Record<string, string | number>): Logger {
  return getRootLogger().child(fields);
}
