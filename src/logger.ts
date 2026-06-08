import pino from 'pino';

export type Logger = pino.Logger;

export const rootLogger: Logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: undefined, // omit default pid/hostname — docker already tags the container
  timestamp: pino.stdTimeFunctions.isoTime,
});

export function childLogger(fields: Record<string, string | number>): Logger {
  return rootLogger.child(fields);
}
