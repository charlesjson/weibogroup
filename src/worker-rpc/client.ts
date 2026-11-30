import { existsSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import type { SupportedLocale } from '../i18n/locale.js';
import type { ExportFormat } from '../exports/message-format.js';

export class WorkerRpcUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerRpcUnavailableError';
  }
}

export interface WorkerSemanticStatus {
  enabled: boolean;
  configured: boolean;
  model: string;
  dimensions: number;
  lastRunAt: number | null;
  lastIndexedCount: number;
  lastError: string | null;
}

export interface WorkerExportMessagesRequest {
  ownerUserId: string;
  accountId?: string;
  groupId?: string;
  fromTs?: number;
  toTs?: number;
  senderUid?: string;
  keyword?: string;
  order?: 'asc' | 'desc';
  format: ExportFormat;
  locale: SupportedLocale;
  timeZone: string;
  maxRows?: number;
  outputPath: string;
}

export interface WorkerExportMessagesResponse {
  rowCount: number;
  truncated: boolean;
  limit: number;
  size: number;
}

export interface WorkerExportUserRequest {
  ownerUserId: string;
  accountId: string;
  groupId: string;
  senderUid: string;
  senderName?: string;
  groupName?: string;
  from?: string;
  to?: string;
  fromTs?: number;
  toTs?: number;
  locale: SupportedLocale;
  timeZone: string;
  maxRows?: number;
  stem: string;
  outputPath: string;
}

export interface WorkerExportUserResponse {
  rowCount: number;
  truncated: boolean;
  limit: number;
  assets: {
    total: number;
    downloaded: number;
    failed: number;
    skipped: number;
  };
  size: number;
}

export function resolveWorkerSocketPath(analysisSocket?: string): string | undefined {
  const raw: string = (analysisSocket ?? process.env.AI_ANALYSIS_SOCKET ?? '').trim();
  if (!raw) return undefined;
  return join(dirname(raw), 'worker.sock');
}

export class WorkerRpcClient {
  constructor(readonly socketPath: string) {}

  isAvailable(): boolean {
    return existsSync(this.socketPath);
  }

  private requestJson<T>(
    method: 'GET' | 'POST',
    path: string,
    payload?: unknown,
    signal?: AbortSignal,
    timeoutMs = 10 * 60 * 1000,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('Aborted'));
        return;
      }
      const body: string | undefined = payload !== undefined ? JSON.stringify(payload) : undefined;
      const req: http.ClientRequest = http.request(
        {
          socketPath: this.socketPath,
          path,
          method,
          timeout: timeoutMs,
          headers:
            body !== undefined
              ? {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(body),
                }
              : undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            cleanup();
            const raw: string = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = {};
            if (raw.trim()) {
              try {
                parsed = JSON.parse(raw) as Record<string, unknown>;
              } catch {
                reject(new Error(`Worker RPC invalid JSON (HTTP ${res.statusCode ?? 0})`));
                return;
              }
            }
            if ((res.statusCode ?? 500) >= 400) {
              const message: string =
                typeof parsed.error === 'string' && parsed.error
                  ? parsed.error
                  : `Worker RPC failed (HTTP ${res.statusCode ?? 500})`;
              reject(new Error(message));
              return;
            }
            resolve(parsed as T);
          });
        },
      );

      const onAbort = (): void => {
        req.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('timeout', () => {
        req.destroy(new Error('Worker RPC timed out'));
      });
      req.on('error', (err: NodeJS.ErrnoException) => {
        cleanup();
        if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
          reject(new WorkerRpcUnavailableError(`Worker socket unavailable: ${err.code}`));
          return;
        }
        reject(err);
      });

      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  semanticStatus(signal?: AbortSignal): Promise<WorkerSemanticStatus> {
    return this.requestJson<WorkerSemanticStatus>('GET', '/semantic/status', undefined, signal, 5000);
  }

  semanticRun(signal?: AbortSignal): Promise<{ indexed: number; status?: WorkerSemanticStatus }> {
    return this.requestJson<{ indexed: number; status?: WorkerSemanticStatus }>(
      'POST',
      '/semantic/run',
      {},
      signal,
      120_000,
    );
  }

  semanticReset(signal?: AbortSignal): Promise<{ reset: number; status?: WorkerSemanticStatus }> {
    return this.requestJson<{ reset: number; status?: WorkerSemanticStatus }>(
      'POST',
      '/semantic/reset',
      {},
      signal,
      30_000,
    );
  }

  exportMessages(
    req: WorkerExportMessagesRequest,
    signal?: AbortSignal,
  ): Promise<WorkerExportMessagesResponse> {
    return this.requestJson<WorkerExportMessagesResponse>('POST', '/exports/messages', req, signal);
  }

  exportUser(req: WorkerExportUserRequest, signal?: AbortSignal): Promise<WorkerExportUserResponse> {
    return this.requestJson<WorkerExportUserResponse>('POST', '/exports/user', req, signal);
  }
}

export function createWorkerRpcClient(analysisSocket?: string): WorkerRpcClient | undefined {
  const socketPath: string | undefined = resolveWorkerSocketPath(analysisSocket);
  return socketPath ? new WorkerRpcClient(socketPath) : undefined;
}
