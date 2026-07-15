import { startViewer } from '../services/viewer-service.js';
import { rootLogger } from '../logger.js';

startViewer().catch((error: unknown) => {
  rootLogger.fatal({ err: error instanceof Error ? error.message : String(error) }, 'viewer crashed');
  process.exit(1);
});
