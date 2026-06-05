import { startCollector } from './services/collector-service.js';

startCollector().catch((error) => {
  console.error(error);
  process.exit(1);
});
