import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '../schema.js';
import { groups as groupTable, messages, quoteRepairJobs } from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { MessagesRepo } from './messages.js';
import { rootLogger } from '../../logger.js';
import { summarizeError } from '../../utils/error-summary.js';

/** Durable, bounded derived work; never runs inside an acquisition transaction. */
export class QuoteRepairRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async enqueue(accountId: string, groupId: string, messageIds: string[]): Promise<void> {
    const ids = [...new Set(messageIds)];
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
    const jobs = await this.db
      .select()
      .from(quoteRepairJobs)
      .where(lte(quoteRepairJobs.nextRunAt, nowEpochSql))
      .orderBy(asc(quoteRepairJobs.nextRunAt), asc(quoteRepairJobs.id))
      .limit(Math.max(1, Math.min(100, Math.floor(limit))));
    const groups = new Map<string, typeof jobs>();
    for (const job of jobs) {
      // Split failed batches into individual jobs. Otherwise a batch whose
      // combined cost exceeds the budget could retry forever without progress.
      const key = JSON.stringify([job.accountId, job.groupId, job.attempts > 0 ? job.id : null]);
      const batch = groups.get(key) ?? [];
      batch.push(job);
      groups.set(key, batch);
    }
    let repaired = 0;
    let deferred = 0;
    const tickDeadline = performance.now() + 5000;
    for (const batch of groups.values()) {
      if (performance.now() >= tickDeadline) break;
      const { accountId, groupId } = batch[0];
      try {
        await this.db.transaction(async (tx) => {
          const budget = Math.max(1, Math.min(5000, Math.floor(budgetMs)));
          await tx.execute(sql`SELECT set_config('statement_timeout', ${`${budget}ms`}, true)`);
          const rows = await tx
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
          const repo = new MessagesRepo(tx as unknown as NodePgDatabase<typeof schema>);
          const result = await repo.resolveQuotesForBatch(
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
          // acquisition may re-enqueue; its revision must survive this worker.
          for (const job of batch)
            await tx
              .delete(quoteRepairJobs)
              .where(and(eq(quoteRepairJobs.id, job.id), eq(quoteRepairJobs.revision, job.revision)));
        });
        repaired += batch.length;
      } catch (error) {
        // A timeout aborts only this derived transaction. Keep durable work and
        // yield to other groups; subsequent re-crawls must not reset the backoff.
        await this.db
          .update(quoteRepairJobs)
          .set({ nextRunAt: sql`${nowEpochSql} + 60`, attempts: sql`${quoteRepairJobs.attempts} + 1` })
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
    return { repaired, deferred };
  }
}
