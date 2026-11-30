import { rootLogger } from '../logger.js';
import { runHistoryCrawler } from './history-crawl-core.js';

const mode: 'full' | 'simple' = process.env.SERVICE_NAME === 'history-crawler' ? 'full' : 'simple';

runHistoryCrawler(mode).catch((error: unknown) => {
  if (process.exitCode === 2) return;
  const message: string = error instanceof Error ? error.message : String(error);
  const cause: unknown = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  const causeMessage: string | undefined =
    cause instanceof Error ? cause.message : cause != null ? String(cause) : undefined;
  rootLogger
    .child({ module: mode === 'full' ? 'history' : 'history-crawl' })
    .fatal({ err: message, cause: causeMessage }, 'history crawler crashed');
  process.exit(1);
});
