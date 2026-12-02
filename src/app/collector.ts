import { startCollector, oneShotExitCode } from '../services/collector-service.js';
import { rootLogger } from '../logger.js';

startCollector()
  .then((results) => {
    if (results) process.exitCode = oneShotExitCode(results);
  })
  .catch((error: unknown) => {
    rootLogger.fatal({ err: error instanceof Error ? error.message : String(error) }, 'collector crashed');
    process.exit(1);
  });
