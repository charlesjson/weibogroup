import {
  and,
  asc,
  cosineDistance,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  escapeLikePattern,
  messageIdOrderExpr,
  messageTimeOrderExpr,
  searchExpressionCondition,
} from '../utils.js';
import { accounts, messageEmbeddings, messages, users } from '../schema.js';
import type * as schema from '../schema.js';
import type { SearchExpression } from '../types.js';
import { nowEpochSql } from '../shared.js';

export type MessageEmbeddingStatus = 'pending' | 'processing' | 'ready' | 'failed';

export interface MessageEmbeddingWorkItem {
  accountId: string;
  groupId: string;
  messageId: string;
  sourceRevision: number;
  attemptCount: number;
  content: string;
}

export interface SemanticCandidate {
  accountId: string;
  groupId: string;
  messageId: string;
  messageTime: number;
  semanticScore: number;
}

export interface SemanticCandidateQuery {
  ownerUserId?: string;
  accountId?: string;
  groupId?: string;
  senderUid?: string;
  senderTerms: string[];
  /** Full lexical expression, when semantic ranking must honor its filters. */
  searchExpression?: SearchExpression;
  fromTs?: number;
  toTs?: number;
  model: string;
  embedding: number[];
  limit: number;
}

export interface MessageEmbeddingStats {
  eligible: number;
  ready: number;
  pending: number;
  failed: number;
}

function messageJoinCondition(): SQL {
  return and(
    eq(messageEmbeddings.accountId, messages.accountId),
    eq(messageEmbeddings.groupId, messages.groupId),
    eq(messageEmbeddings.messageId, messages.messageId),
  )!;
}

function nonBlankContentCondition(): SQL {
  return sql`length(btrim(coalesce(${messages.content}, ''))) > 0`;
}

export class MessageEmbeddingsRepo {
  constructor(private readonly db: NodePgDatabase<typeof schema>) {}

  /** Materialize bounded pending state rows for new, changed, or newly configured-model messages. */
  async reconcilePending(model: string, limit: number): Promise<number> {
    const candidates = await this.db
      .select({
        accountId: messages.accountId,
        groupId: messages.groupId,
        messageId: messages.messageId,
        sourceRevision: messages.embeddingRevision,
      })
      .from(messages)
      .leftJoin(messageEmbeddings, messageJoinCondition())
      .where(and(
        eq(messages.isDeleted, 0),
        nonBlankContentCondition(),
        or(
          isNull(messageEmbeddings.accountId),
          ne(messageEmbeddings.model, model),
          sql`${messageEmbeddings.sourceRevision} <> ${messages.embeddingRevision}`,
        ),
      ))
      .orderBy(desc(messages.updatedAt), desc(messages.accountId), desc(messages.groupId), desc(messages.messageId))
      .limit(Math.max(1, limit));
    if (candidates.length === 0) return 0;

    await this.db
      .insert(messageEmbeddings)
      .values(candidates.map((candidate) => ({
        ...candidate,
        model,
        embedding: null,
        status: 'pending',
        attemptCount: 0,
        nextRetryAt: 0,
        claimedAt: null,
        claimOwner: null,
        lastError: null,
        embeddedAt: null,
        updatedAt: nowEpochSql,
      })))
      .onConflictDoUpdate({
        target: [messageEmbeddings.accountId, messageEmbeddings.groupId, messageEmbeddings.messageId],
        set: {
          model: sql`excluded.model`,
          sourceRevision: sql`excluded.source_revision`,
          embedding: null,
          status: 'pending',
          attemptCount: 0,
          nextRetryAt: 0,
          claimedAt: null,
          claimOwner: null,
          lastError: null,
          embeddedAt: null,
          updatedAt: nowEpochSql,
        },
        setWhere: or(
          ne(messageEmbeddings.model, sql`excluded.model`),
          sql`${messageEmbeddings.sourceRevision} <> excluded.source_revision`,
        ),
      });
    return candidates.length;
  }

  /** Claim work with a lease so multiple viewer replicas never embed the same row concurrently. */
  async claimBatch(options: {
    owner: string;
    model: string;
    limit: number;
    leaseSeconds: number;
  }): Promise<MessageEmbeddingWorkItem[]> {
    const now = Math.floor(Date.now() / 1000);
    const staleClaimBefore = now - options.leaseSeconds;
    const candidates = this.db
      .select({
        accountId: messageEmbeddings.accountId,
        groupId: messageEmbeddings.groupId,
        messageId: messageEmbeddings.messageId,
      })
      .from(messageEmbeddings)
      .innerJoin(messages, messageJoinCondition())
      .where(and(
        eq(messageEmbeddings.model, options.model),
        sql`${messageEmbeddings.sourceRevision} = ${messages.embeddingRevision}`,
        eq(messages.isDeleted, 0),
        nonBlankContentCondition(),
        or(
          and(
            inArray(messageEmbeddings.status, ['pending', 'failed']),
            lte(messageEmbeddings.nextRetryAt, now),
          ),
          and(
            eq(messageEmbeddings.status, 'processing'),
            or(isNull(messageEmbeddings.claimedAt), lt(messageEmbeddings.claimedAt, staleClaimBefore)),
          ),
        ),
      ))
      .orderBy(desc(messages.updatedAt), asc(messageEmbeddings.updatedAt))
      .limit(Math.max(1, options.limit))
      .for('update', { skipLocked: true });

    const claimed = await this.db
      .update(messageEmbeddings)
      .set({ status: 'processing', claimedAt: now, claimOwner: options.owner, updatedAt: now })
      .where(sql`(
        ${messageEmbeddings.accountId}, ${messageEmbeddings.groupId}, ${messageEmbeddings.messageId}
      ) in (${candidates})`)
      .returning({
        accountId: messageEmbeddings.accountId,
        groupId: messageEmbeddings.groupId,
        messageId: messageEmbeddings.messageId,
        sourceRevision: messageEmbeddings.sourceRevision,
        attemptCount: messageEmbeddings.attemptCount,
      });
    if (claimed.length === 0) return [];

    const tuples = sql.join(
      claimed.map((item) => sql`(${item.accountId}, ${item.groupId}, ${item.messageId})`),
      sql`, `,
    );
    const rows = await this.db
      .select({
        accountId: messages.accountId,
        groupId: messages.groupId,
        messageId: messages.messageId,
        sourceRevision: messages.embeddingRevision,
        content: messages.content,
      })
      .from(messages)
      .where(and(
        eq(messages.isDeleted, 0),
        sql`(${messages.accountId}, ${messages.groupId}, ${messages.messageId}) in (${tuples})`,
      ));
    const contentByKey = new Map(rows.map((row) => [
      `${row.accountId}\0${row.groupId}\0${row.messageId}`,
      row,
    ]));
    return claimed.flatMap((item) => {
      const row = contentByKey.get(`${item.accountId}\0${item.groupId}\0${item.messageId}`);
      if (!row || row.sourceRevision !== item.sourceRevision || !row.content?.trim()) return [];
      return [{ ...item, content: row.content }];
    });
  }

  async completeBatch(owner: string, model: string, items: Array<{
    work: MessageEmbeddingWorkItem;
    embedding: number[];
  }>): Promise<number> {
    let completed = 0;
    await this.db.transaction(async (tx) => {
      for (const item of items) {
        const rows = await tx
          .update(messageEmbeddings)
          .set({
            embedding: item.embedding,
            status: 'ready',
            attemptCount: 0,
            nextRetryAt: 0,
            claimedAt: null,
            claimOwner: null,
            lastError: null,
            embeddedAt: nowEpochSql,
            updatedAt: nowEpochSql,
          })
          .where(and(
            eq(messageEmbeddings.accountId, item.work.accountId),
            eq(messageEmbeddings.groupId, item.work.groupId),
            eq(messageEmbeddings.messageId, item.work.messageId),
            eq(messageEmbeddings.model, model),
            eq(messageEmbeddings.sourceRevision, item.work.sourceRevision),
            eq(messageEmbeddings.status, 'processing'),
            eq(messageEmbeddings.claimOwner, owner),
          ))
          .returning({ messageId: messageEmbeddings.messageId });
        completed += rows.length;
      }
    });
    return completed;
  }

  async failBatch(owner: string, items: MessageEmbeddingWorkItem[], error: string): Promise<number> {
    const now = Math.floor(Date.now() / 1000);
    let failed = 0;
    await this.db.transaction(async (tx) => {
      for (const item of items) {
        const nextAttempt = item.attemptCount + 1;
        const retryDelay = Math.min(3600, 5 * (2 ** Math.min(nextAttempt - 1, 10)));
        const rows = await tx
          .update(messageEmbeddings)
          .set({
            embedding: null,
            status: 'failed',
            attemptCount: nextAttempt,
            nextRetryAt: now + retryDelay,
            claimedAt: null,
            claimOwner: null,
            lastError: error.replace(/\s+/g, ' ').trim().slice(0, 500),
            updatedAt: now,
          })
          .where(and(
            eq(messageEmbeddings.accountId, item.accountId),
            eq(messageEmbeddings.groupId, item.groupId),
            eq(messageEmbeddings.messageId, item.messageId),
            eq(messageEmbeddings.sourceRevision, item.sourceRevision),
            eq(messageEmbeddings.status, 'processing'),
            eq(messageEmbeddings.claimOwner, owner),
          ))
          .returning({ messageId: messageEmbeddings.messageId });
        failed += rows.length;
      }
    });
    return failed;
  }

  async searchCandidates(query: SemanticCandidateQuery): Promise<SemanticCandidate[]> {
    const conditions: SQL[] = [
      eq(messages.isDeleted, 0),
      nonBlankContentCondition(),
      eq(messageEmbeddings.model, query.model),
      eq(messageEmbeddings.status, 'ready'),
      isNotNull(messageEmbeddings.embedding),
      sql`${messageEmbeddings.sourceRevision} = ${messages.embeddingRevision}`,
    ];
    if (query.ownerUserId) conditions.push(inArray(
      messages.accountId,
      this.db.select({ accountId: accounts.accountId }).from(accounts)
        .where(eq(accounts.ownerUserId, query.ownerUserId)),
    ));
    if (query.accountId) conditions.push(eq(messages.accountId, query.accountId));
    if (query.groupId) conditions.push(eq(messages.groupId, query.groupId));
    if (query.senderUid) conditions.push(eq(messages.senderUid, query.senderUid));
    if (query.fromTs !== undefined) conditions.push(gte(messages.messageTime, query.fromTs));
    if (query.toTs !== undefined) conditions.push(lte(messages.messageTime, query.toTs));
    if (query.searchExpression) {
      conditions.push(searchExpressionCondition(this.db, query.searchExpression));
    } else {
      for (const senderTerm of query.senderTerms) {
        const senderPattern = `%${escapeLikePattern(senderTerm)}%`;
        const senderSubquery = this.db
          .select({ uid: users.uid })
          .from(users)
          .where(sql`${users.screenName} LIKE ${senderPattern} ESCAPE '\\'`);
        conditions.push(or(
          sql`${messages.senderName} LIKE ${senderPattern} ESCAPE '\\'`,
          inArray(messages.senderUid, senderSubquery),
        )!);
      }
    }
    const distance = cosineDistance(messageEmbeddings.embedding, query.embedding);
    const rows = await this.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('hnsw.iterative_scan', 'strict_order', true)`);
      await tx.execute(sql`select set_config('hnsw.ef_search', ${String(Math.max(40, Math.min(query.limit * 2, 1000)))}, true)`);
      return tx
        .select({
          accountId: messages.accountId,
          groupId: messages.groupId,
          messageId: messages.messageId,
          messageTime: messageTimeOrderExpr,
          semanticScore: sql<number>`1 - (${distance})`,
        })
        .from(messageEmbeddings)
        .innerJoin(messages, messageJoinCondition())
        .where(and(...conditions))
        .orderBy(
          distance,
          desc(messageTimeOrderExpr),
          sql`${messageIdOrderExpr(messages.messageId)} DESC`,
          desc(messages.messageId),
          desc(messages.accountId),
          desc(messages.groupId),
        )
        .limit(Math.max(1, query.limit));
    });
    return rows.map((row) => ({ ...row, semanticScore: Number(row.semanticScore) }));
  }

  async stats(model: string, ownerUserId?: string): Promise<MessageEmbeddingStats> {
    const [row] = await this.db
      .select({
        eligible: sql<number>`count(*)::int`,
        ready: sql<number>`count(*) filter (where
          ${messageEmbeddings.model} = ${model}
          and ${messageEmbeddings.status} = 'ready'
          and ${messageEmbeddings.sourceRevision} = ${messages.embeddingRevision}
          and ${messageEmbeddings.embedding} is not null
        )::int`,
        pending: sql<number>`count(*) filter (where
          ${messageEmbeddings.accountId} is null
          or ${messageEmbeddings.model} <> ${model}
          or ${messageEmbeddings.sourceRevision} <> ${messages.embeddingRevision}
          or ${messageEmbeddings.status} in ('pending', 'processing')
          or (${messageEmbeddings.status} = 'ready' and ${messageEmbeddings.embedding} is null)
        )::int`,
        failed: sql<number>`count(*) filter (where
          ${messageEmbeddings.model} = ${model}
          and ${messageEmbeddings.sourceRevision} = ${messages.embeddingRevision}
          and ${messageEmbeddings.status} = 'failed'
        )::int`,
      })
      .from(messages)
      .leftJoin(messageEmbeddings, messageJoinCondition())
      .where(and(
        eq(messages.isDeleted, 0),
        nonBlankContentCondition(),
        ownerUserId ? inArray(
          messages.accountId,
          this.db.select({ accountId: accounts.accountId }).from(accounts)
            .where(eq(accounts.ownerUserId, ownerUserId)),
        ) : undefined,
      ));
    return {
      eligible: Number(row?.eligible ?? 0),
      ready: Number(row?.ready ?? 0),
      pending: Number(row?.pending ?? 0),
      failed: Number(row?.failed ?? 0),
    };
  }

  async reset(model: string): Promise<number> {
    const rows = await this.db
      .update(messageEmbeddings)
      .set({
        model,
        sourceRevision: 0,
        embedding: null,
        status: 'pending',
        attemptCount: 0,
        nextRetryAt: 0,
        claimedAt: null,
        claimOwner: null,
        lastError: null,
        embeddedAt: null,
        updatedAt: nowEpochSql,
      })
      .returning({ messageId: messageEmbeddings.messageId });
    return rows.length;
  }
}
