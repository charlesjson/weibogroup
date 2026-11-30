import { and, eq, inArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '../schema.js';
import { groups as groupTable, messages, quoteRepairJobs } from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { MessagesRepo } from './messages.js';
import { rootLogger } from '../../logger.js';
import { summarizeError } from '../../utils/error-summary.js';
import type { QueryResult } from 'pg';

const CLAIM_LEASE_SECONDS = 30 satisfies number;
const BASE_BACKOFF_SECONDS = 60 satisfies number;
const MAX_BACKOFF_EXPONENT = 6 satisfies number; // 60 * 2^6 = 3840s (~64 min)

interface ClaimedQuoteRepairJob {
  id: number;
  accountId: string;
  groupId: string;
  messageId: string;
  revision: number;
  attempts: number;
  nextRunAt: number;
}

/** Durable, bounded derived work; never runs inside an acquisition transaction. */
export class QuoteRepairRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async enqueue(accountId: string, groupId: string, messageIds: string[]): Promise<void> {
    const ids: string[] = [...new Set(messageIds)];
    if (ids.length === 0) return;
    await this.db
      .insert(quoteRepairJobs)
      .values(
        ids.map((messageId) => ({
          accountId,
          groupId,
          messageId,
          nextRunAt: nowEpochSql,
        })),
      )
      .onConflictDoUpdate({
        target: [quoteRepairJobs.accountId, quoteRepairJobs.groupId, quoteRepairJobs.messageId],
        // Keep a failing row's backoff even when the latest page sees it again.
        set: { revision: sql`${quoteRepairJobs.revision} + 1` },
      });
  }

  async runBatch(limit = 20, budgetMs = 1500): Promise<{ repaired: number; deferred: number }> {
    const batchLimit: number = Math.max(1, Math.min(100, Math.floor(limit)));
    // Short atomic claim with SKIP LOCKED prevents concurrent collectors from
    // doing duplicate work while still releasing row locks before expensive
    // quote reads (so concurrent enqueue() updates on revision never deadlock).
    const claimed: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      WITH clock AS (
        SELECT ${nowEpochSql} AS now_epoch
      ), picked AS (
        SELECT id
        FROM quote_repair_jobs, clock
        WHERE next_run_at <= clock.now_epoch
        ORDER BY next_run_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${batchLimit}
      )
      UPDATE quote_repair_jobs q
      SET next_run_at = clock.now_epoch + ${CLAIM_LEASE_SECONDS}
      FROM picked, clock
      WHERE q.id = picked.id
      RETURNING
        q.id AS "id",
        q.account_id AS "accountId",
        q.group_id AS "groupId",
        q.message_id AS "messageId",
        q.revision AS "revision",
        q.attempts AS "attempts",
        q.next_run_at AS "nextRunAt"
    `);
    const jobs: ClaimedQuoteRepairJob[] = claimed.rows.map((row) => ({
      id: Number((row as { id: unknown }).id),
      accountId: String((row as { accountId: unknown }).accountId),
      groupId: String((row as { groupId: unknown }).groupId),
      messageId: String((row as { messageId: unknown }).messageId),
      revision: Number((row as { revision: unknown }).revision),
      attempts: Number((row as { attempts: unknown }).attempts),
      nextRunAt: Number((row as { nextRunAt: unknown }).nextRunAt),
    }));
    const groups = new Map<string, ClaimedQuoteRepairJob[]>();
    for (const job of jobs) {
      // Split failed batches into individual jobs. Otherwise a batch whose
      // combined cost exceeds the budget could retry forever without progress.
      const key: string = JSON.stringify([job.accountId, job.groupId, job.attempts > 0 ? job.id : null]);
      const batch: ClaimedQuoteRepairJob[] = groups.get(key) ?? [];
      batch.push(job);
      groups.set(key, batch);
    }
    let repaired: number = 0;
    let deferred: number = 0;
    const tickDeadline: number = performance.now() + 5000;
    const processedBatches = new Set<ClaimedQuoteRepairJob[]>();
    for (const batch of groups.values()) {
      if (performance.now() >= tickDeadline) break;
      processedBatches.add(batch);
      const { accountId, groupId }: ClaimedQuoteRepairJob = batch[0];
      try {
        await this.db.transaction(async (tx) => {
          const budget: number = Math.max(1, Math.min(5000, Math.floor(budgetMs)));
          await tx.execute(sql`SELECT set_config('statement_timeout', ${`${budget}ms`}, true)`);
          const rows: Pick<
            typeof messages.$inferSelect,
            'messageId' | 'content' | 'messageTime' | 'quote'
          >[] = await tx
            .select({
              messageId: messages.messageId,
              content: messages.content,
              messageTime: messages.messageTime,
              quote: messages.quote,
            })
            .from(messages)
            .where(
              and(
                eq(messages.accountId, accountId),
                eq(messages.groupId, groupId),
                eq(messages.isDeleted, 0),
                inArray(
                  messages.messageId,
                  batch.map((job) => job.messageId),
                ),
              ),
            );
          const repo: MessagesRepo = new MessagesRepo(tx as unknown as NodePgDatabase<typeof schema>);
          const result: Awaited<ReturnType<typeof repo.resolveQuotesForBatch>> =
            await repo.resolveQuotesForBatch(
              accountId,
              groupId,
              rows.map((row) => ({ ...row, inserted: false, changed: true })),
              performance.now() + budget,
            );
          if (result.forwardLinked + result.reverseLinked > 0) {
            // A durable version lets viewer's existing reconciliation notify
            // clients even without Redis, or after a process restart.
            await tx
              .update(groupTable)
              .set({ quoteRevision: sql`${groupTable.quoteRevision} + 1` })
              .where(and(eq(groupTable.accountId, accountId), eq(groupTable.groupId, groupId)));
          }
          // No locks are held on the queue while doing expensive reads. A new
          // acquisition may re-enqueue; its revision must survive this worker
          // and become immediately eligible on the next batch.
          for (const job of batch) {
            const deleted: { id: number }[] = await tx
              .delete(quoteRepairJobs)
              .where(and(eq(quoteRepairJobs.id, job.id), eq(quoteRepairJobs.revision, job.revision)))
              .returning({ id: quoteRepairJobs.id });
            if (deleted.length === 0) {
              await tx
                .update(quoteRepairJobs)
                .set({ nextRunAt: nowEpochSql })
                .where(
                  and(eq(quoteRepairJobs.id, job.id), sql`${quoteRepairJobs.revision} <> ${job.revision}`),
                );
            }
          }
        });
        repaired += batch.length;
      } catch (error: unknown) {
        // Exponential backoff (60s, 120s, 240s, ... capped at ~64 min) keeps a
        // persistently failing/expensive row from burning every tick's budget.
        await this.db
          .update(quoteRepairJobs)
          .set({
            nextRunAt: sql`${nowEpochSql} + (${BASE_BACKOFF_SECONDS} * (1 << LEAST(${quoteRepairJobs.attempts}, ${MAX_BACKOFF_EXPONENT})))`,
            attempts: sql`${quoteRepairJobs.attempts} + 1`,
          })
          .where(
            inArray(
              quoteRepairJobs.id,
              batch.map((job) => job.id),
            ),
          );
        deferred += batch.length;
        rootLogger.warn({ accountId, groupId, error: summarizeError(error) }, 'quote repair deferred');
      }
    }
    const unprocessedIds: number[] = [...groups.values()]
      .filter((batch) => !processedBatches.has(batch))
      .flatMap((batch) => batch.map((job) => job.id));
    if (unprocessedIds.length > 0) {
      await this.db
        .update(quoteRepairJobs)
        .set({ nextRunAt: nowEpochSql })
        .where(inArray(quoteRepairJobs.id, unprocessedIds));
    }
    return { repaired, deferred };
  }
}
