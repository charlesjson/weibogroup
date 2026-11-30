import { asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { workerHeartbeats } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import type { WorkerHeartbeatRecord } from '../types.js';
import type { QueryResult } from 'pg';

function mapHeartbeat(row: Record<string, unknown> | undefined): WorkerHeartbeatRecord | undefined {
  if (!row) return undefined;
  return {
    workerKey: String(row.workerKey),
    owner: String(row.owner),
    sessionStatus: String(row.sessionStatus || 'unknown') as WorkerHeartbeatRecord['sessionStatus'],
    breakerState: String(row.breakerState || 'closed') as WorkerHeartbeatRecord['breakerState'],
    lastBeatAt: Number(row.lastBeatAt || 0),
    lastRealtimeAt: row.lastRealtimeAt == null ? undefined : Number(row.lastRealtimeAt),
    lastPollOkAt: row.lastPollOkAt == null ? undefined : Number(row.lastPollOkAt),
    requestsLastMin: Number(row.requestsLastMin || 0),
    externalRequestsPending: Number(row.externalRequestsPending || 0),
    countersJson: row.countersJson == null ? undefined : row.countersJson,
    updatedAt: Number(row.updatedAt || 0),
  };
}

export class HeartbeatsRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async upsertHeartbeat(record: {
    workerKey: string;
    owner: string;
    sessionStatus: WorkerHeartbeatRecord['sessionStatus'];
    breakerState: WorkerHeartbeatRecord['breakerState'];
    lastBeatAt?: number;
    lastRealtimeAt?: number;
    touchLastRealtimeAt?: boolean;
    lastPollOkAt?: number;
    touchLastPollOkAt?: boolean;
    requestsLastMin?: number;
    countersJson?: unknown;
  }): Promise<void> {
    const lastRealtimeAt: number | SQL<number> | null = record.touchLastRealtimeAt
      ? nowEpochSql
      : (record.lastRealtimeAt ?? null);
    const lastPollOkAt: number | SQL<number> | null = record.touchLastPollOkAt
      ? nowEpochSql
      : (record.lastPollOkAt ?? null);
    await this.db
      .insert(workerHeartbeats)
      .values({
        workerKey: record.workerKey,
        owner: record.owner,
        sessionStatus: record.sessionStatus,
        breakerState: record.breakerState,
        lastBeatAt: record.lastBeatAt ?? nowEpochSql,
        lastRealtimeAt,
        lastPollOkAt,
        requestsLastMin: record.requestsLastMin ?? 0,
        countersJson: record.countersJson ?? null,
        updatedAt: record.lastBeatAt ?? nowEpochSql,
      })
      .onConflictDoUpdate({
        target: workerHeartbeats.workerKey,
        set: {
          owner: record.owner,
          sessionStatus: record.sessionStatus,
          breakerState: record.breakerState,
          lastBeatAt: record.lastBeatAt ?? nowEpochSql,
          lastRealtimeAt: record.touchLastRealtimeAt
            ? nowEpochSql
            : record.lastRealtimeAt == null
              ? sql`${workerHeartbeats.lastRealtimeAt}`
              : record.lastRealtimeAt,
          lastPollOkAt: record.touchLastPollOkAt
            ? nowEpochSql
            : record.lastPollOkAt == null
              ? sql`${workerHeartbeats.lastPollOkAt}`
              : record.lastPollOkAt,
          requestsLastMin: record.requestsLastMin ?? 0,
          countersJson: record.countersJson ?? null,
          updatedAt: record.lastBeatAt ?? nowEpochSql,
        },
      })
      .execute();
  }

  async getHeartbeat(workerKey: string): Promise<WorkerHeartbeatRecord | undefined> {
    const rows: (typeof workerHeartbeats.$inferSelect)[] = await this.db
      .select()
      .from(workerHeartbeats)
      .where(eq(workerHeartbeats.workerKey, workerKey))
      .limit(1);
    return mapHeartbeat(rows[0] as unknown as Record<string, unknown> | undefined);
  }

  async recordExternalRequest(workerKey: string, now?: number): Promise<void> {
    await this.db
      .insert(workerHeartbeats)
      .values({
        workerKey,
        owner: 'external',
        sessionStatus: 'unknown',
        breakerState: 'closed',
        lastBeatAt: 0,
        requestsLastMin: 0,
        externalRequestsPending: 1,
        updatedAt: now ?? nowEpochSql,
      })
      .onConflictDoUpdate({
        target: workerHeartbeats.workerKey,
        set: {
          externalRequestsPending: sql`${workerHeartbeats.externalRequestsPending} + 1`,
          updatedAt: now ?? nowEpochSql,
        },
      })
      .execute();
  }

  async consumeExternalRequests(workerKey: string, now?: number): Promise<number> {
    const updatedAt: number | SQL<number> = now ?? nowEpochSql;
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      WITH locked AS (
        SELECT external_requests_pending
        FROM worker_heartbeats
        WHERE worker_key = ${workerKey}
        FOR UPDATE
      )
      UPDATE worker_heartbeats
      SET external_requests_pending = 0,
          updated_at = GREATEST(updated_at, ${updatedAt})
      WHERE worker_key = ${workerKey}
        AND (SELECT external_requests_pending FROM locked) > 0
      RETURNING (SELECT external_requests_pending FROM locked) AS "count"
    `);
    return Number((result.rows[0] as { count?: unknown } | undefined)?.count || 0);
  }

  async listHeartbeats(keys?: string[]): Promise<WorkerHeartbeatRecord[]> {
    if (keys?.length === 0) return [];
    const rows: (typeof workerHeartbeats.$inferSelect)[] = await this.db
      .select()
      .from(workerHeartbeats)
      .where(keys ? inArray(workerHeartbeats.workerKey, keys) : undefined)
      .orderBy(asc(workerHeartbeats.workerKey))
      .execute();
    return rows
      .map((row) => mapHeartbeat(row as unknown as Record<string, unknown>))
      .filter((row): row is WorkerHeartbeatRecord => Boolean(row));
  }
}
