import type { WorkerHeartbeatRecord } from '../../db/types.js';

export const HEARTBEAT_STALE_SECONDS = 90 satisfies number;

export function isWorkerHeartbeatOnline(lastBeatAt: number | null | undefined, now: number): boolean {
  return lastBeatAt != null && now - lastBeatAt <= HEARTBEAT_STALE_SECONDS;
}

export interface CrawlerAccountRef {
  accountId: string;
  configId: string | null;
}

export interface AccountWorkerHealth {
  workerKey: string;
  heartbeat?: WorkerHeartbeatRecord;
  online: boolean;
}

export function buildAccountWorkerHealth(
  accounts: readonly CrawlerAccountRef[],
  heartbeats: readonly WorkerHeartbeatRecord[],
  now: number,
): Map<string, AccountWorkerHealth> {
  const heartbeatByWorker: Map<string, WorkerHeartbeatRecord> = new Map(
    heartbeats.map((heartbeat) => [heartbeat.workerKey, heartbeat]),
  );
  return new Map(
    accounts.map((account) => {
      const workerKey: string = account.configId || account.accountId;
      const heartbeat: WorkerHeartbeatRecord | undefined = heartbeatByWorker.get(workerKey);
      return [
        account.accountId,
        {
          workerKey,
          heartbeat,
          online: isWorkerHeartbeatOnline(heartbeat?.lastBeatAt, now),
        },
      ];
    }),
  );
}
