import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { SupportedLocale } from '../i18n/locale.js';
import {
  buildMessageExport,
  type ExportArtifact,
  type ExportFormat,
  type ExportRow,
} from './message-format.js';

export interface MessageSerializationInput {
  rows: ExportRow[];
  format: ExportFormat;
  filename: string;
  timeZone: string;
  locale: SupportedLocale;
}

/** The web thread only formats small results; large work has a cancellable lifetime. */
export async function serializeMessages(
  rows: ExportRow[],
  format: ExportFormat,
  filename: string,
  timeZone: string,
  locale: SupportedLocale,
  signal?: AbortSignal,
): Promise<ExportArtifact> {
  signal?.throwIfAborted();
  if (rows.length <= 1000) return buildMessageExport(rows, format, filename, timeZone, locale);
  return runExportWorker<ExportArtifact>('message', { rows, format, filename, timeZone, locale }, signal);
}

export async function runExportWorker<T extends { body: string | Buffer }>(
  kind: 'message' | 'user',
  input: unknown,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const source: string = join(__dirname, `${kind}-worker.ts`);
  const development: boolean = existsSync(source);
  // In bundled releases __dirname is dist/app (the composition root).
  const workerFile: string = development ? source : join(__dirname, `../exports/${kind}-worker.js`);
  return new Promise<T>((resolve, reject) => {
    const worker: Worker = development
      ? new Worker(`require('tsx/cjs'); require(${JSON.stringify(workerFile)});`, {
          eval: true,
          workerData: input,
        })
      : new Worker(workerFile, { workerData: input });
    let result: T | undefined;
    const abort = (): void => {
      void worker.terminate();
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    worker.once('message', (artifact: T) => {
      const body: string | Buffer<ArrayBuffer> =
        typeof artifact.body === 'string' ? artifact.body : Buffer.from(artifact.body);
      result = { ...artifact, body };
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason ?? new Error('Export cancelled'));
      else if (result && code === 0) resolve(result);
      else reject(new Error(`Export worker exited before producing its result (${code})`));
    });
  });
}
