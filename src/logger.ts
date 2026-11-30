import { closeSync, createWriteStream, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';

export type Logger = pino.Logger;

let _rootLogger: Logger | undefined;

function createRootLogger(): Logger {
  const logDir: string = process.env.LOG_DIR || './logs';
  const serviceName: string = process.env.SERVICE_NAME || 'default';
  const logLevel = (process.env.LOG_LEVEL ?? 'info') as pino.Level;

  const streams: pino.StreamEntry[] = [{ level: logLevel, stream: process.stdout }];

  // Validate the destination synchronously before handing it to a WriteStream.
  // Otherwise an unwritable bind mount emits an unhandled asynchronous `error`
  // event and terminates the whole service. Container stdout remains the
  // canonical fallback and is still collected by Docker.
  try {
    mkdirSync(logDir, { recursive: true });
    const logFile: string = join(logDir, `${serviceName}.log`);
    const fd: number = openSync(logFile, 'a');
    closeSync(fd);
    const fileStream: ReturnType<typeof createWriteStream> = createWriteStream(logFile, { flags: 'a' });
    fileStream.on('error', (error) => {
      process.stderr.write(`[logger] file output disabled: ${error.message}\n`);
    });
    streams.push({ level: logLevel, stream: fileStream });
  } catch (error: unknown) {
    const message: string = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[logger] file output unavailable; using stdout only: ${message}\n`);
  }

  _rootLogger = pino(
    {
      level: logLevel,
      base: undefined,
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    pino.multistream(streams),
  );

  return _rootLogger;
}

function getRootLogger(): Logger {
  return _rootLogger ?? createRootLogger();
}

const loggerProxyTarget: Logger = {} as Logger;
const loggerProxy: Logger = new Proxy<Logger>(loggerProxyTarget, {
  get(_target: Logger, prop: string | symbol): unknown {
    const logger: Logger = getRootLogger();
    const property: unknown = Reflect.get(logger, prop, logger);
    return property;
  },
});

export const rootLogger: Logger = loggerProxy;

export function childLogger(fields: Record<string, string | number>): Logger {
  return getRootLogger().child(fields);
}
