import { parentPort, workerData } from 'node:worker_threads';
import { buildMessageExport } from './message-format.js';
import type { MessageSerializationInput } from './runtime.js';

const input = workerData as MessageSerializationInput;
parentPort!.postMessage(
  buildMessageExport(input.rows, input.format, input.filename, input.timeZone, input.locale),
);
