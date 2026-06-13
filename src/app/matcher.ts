import { rootLogger } from '../logger.js';
import { startMatcher } from '../services/matcher-service.js';

startMatcher().catch((error) => {
  rootLogger.fatal({ err: error instanceof Error ? error.message : String(error) }, 'matcher crashed');
  process.exit(1);
});
