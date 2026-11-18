import { parentPort, workerData } from 'node:worker_threads';
import { renderUserExport, type UserRenderInput } from './user-export.js';

void renderUserExport(workerData as UserRenderInput).then(
  (result) => parentPort!.postMessage(result),
  (error: unknown) => {
    throw error;
  },
);
