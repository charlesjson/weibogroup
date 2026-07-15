import { rootLogger } from '../logger.js';
import { startDiscordWorker } from '../services/discord-worker-service.js';

startDiscordWorker().catch((error: unknown) => {
  rootLogger.fatal({ err: error instanceof Error ? error.message : String(error) }, 'discord worker crashed');
  process.exit(1);
});
