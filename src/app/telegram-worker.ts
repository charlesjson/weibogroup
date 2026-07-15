import { rootLogger } from '../logger.js';
import { startTelegramWorker } from '../services/telegram-worker-service.js';

startTelegramWorker().catch((error: unknown) => {
  rootLogger.fatal({ err: error instanceof Error ? error.message : String(error) }, 'telegram worker crashed');
  process.exit(1);
});
