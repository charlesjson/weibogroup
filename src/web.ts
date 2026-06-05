import { startViewer } from './services/viewer-service.js';

startViewer().catch((error) => {
  console.error(error);
  process.exit(1);
});
