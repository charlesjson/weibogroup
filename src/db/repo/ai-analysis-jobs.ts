import { and, desc, eq, getTableColumns, inArray, isNull, isNotNull, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { aiAnalysisJobs, aiSummaryScheduleRuns, aiSummarySchedules } from '../schema.js';
import type * as schema from '../schema.js';
import { promptTemplateForOperation, type PromptOperationMetadata } from '../../llm/prompts/metadata.js';

export type AiAnalysisKind = 'summary' | 'ask';
export type AiAnalysisJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export const AI_WRITE_RESULT_UNCERTAIN = 'AI_WRITE_RESULT_UNCERTAIN' satisfies string;
export const AI_WRITE_RESULT_UNCERTAIN_MESSAGE =
  'A message send was started and may already have been delivered. Automatic retries are disabled; check the group before submitting another request.' satisfies string;

export type UnreadSnapshot = { ids: string[]; total: number };

export interface AiAnalysisJob {
  id: string;
  ownerUserId: string;
  accountId: string;
  groupId: string;
  fromDate: string;
  toDate: string;
  kind: AiAnalysisKind;
  question: string | null;
  summaryPrompt: string | null;
  unreadSnapshot?: UnreadSnapshot | null;
  promptTemplateId: string;
  promptTemplateVersion: number;
  promptProfileId: string | null;
  promptProfileVersion: number | null;
  promptProfileName: string | null;
  timeZone: string | null;
  allowSend: boolean;
  status: AiAnalysisJobStatus;
  claimToken: string | null;
  runAttempts: number;
  writeStartedAt: number | null;
  scheduleRunId: string | null;
  messageCount: number;
  sampledMessageCount: number;
  processedChunks: number;
  totalChunks: number;
  usedMessageCount: number;
  truncated: boolean;
  model: string | null;
  content: string | null;
  errorCode: string | null;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
}

export interface CreateAiAnalysisJobInput {
  ownerUserId: string;
  accountId: string;
  groupId: string;
  fromDate: string;
  toDate: string;
  kind: AiAnalysisKind;
  question?: string | null;
  summaryPrompt?: string | null;
  unreadSnapshot?: UnreadSnapshot | null;
  promptTemplateId?: string;
  promptTemplateVersion?: number;
  promptProfileId?: string | null;
  promptProfileVersion?: number | null;
  promptProfileName?: string | null;
  timeZone?: string | null;
  allowSend?: boolean;
  scheduleRunId?: string | null;
  messageCount: number;
  sampledMessageCount: number;
  truncated: boolean;
}

export interface AiAnalysisJobIdentity {
  ownerUserId: string;
  accountId: string;
  groupId: string;
  fromDate: string;
  toDate: string;
  kind: AiAnalysisKind;
  question?: string | null;
  summaryPrompt?: string | null;
  unreadSnapshot?: UnreadSnapshot | null;
  promptTemplateId?: string;
  promptTemplateVersion?: number;
  promptProfileId?: string | null;
  promptProfileVersion?: number | null;
  timeZone?: string | null;
  allowSend?: boolean;
  scheduleRunId?: string | null;
}

export type CreateAiAnalysisJobResult = { job: AiAnalysisJob; reused: boolean } | { limited: true };

const defaultTemplate = (kind: AiAnalysisKind): PromptOperationMetadata => promptTemplateForOperation(kind);

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function fromRow(row: typeof aiAnalysisJobs.$inferSelect): AiAnalysisJob {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    accountId: row.accountId,
    groupId: row.groupId,
    fromDate: row.fromDate,
    toDate: row.toDate,
    kind: row.kind as AiAnalysisKind,
    question: row.question,
    summaryPrompt: row.summaryPrompt,
    unreadSnapshot: row.unreadSnapshot,
    promptTemplateId: row.promptTemplateId,
    promptTemplateVersion: row.promptTemplateVersion,
    promptProfileId: row.promptProfileId,
    promptProfileVersion: row.promptProfileVersion,
    promptProfileName: row.promptProfileName,
    timeZone: row.timeZone,
    allowSend: row.allowSend === 1,
    status: row.status as AiAnalysisJobStatus,
    claimToken: row.claimToken,
    runAttempts: row.runAttempts,
    writeStartedAt: row.writeStartedAt,
    scheduleRunId: row.scheduleRunId,
    messageCount: row.messageCount,
    sampledMessageCount: row.sampledMessageCount,
    processedChunks: row.processedChunks,
    totalChunks: row.totalChunks,
    usedMessageCount: row.usedMessageCount,
    truncated: row.truncated === 1,
    model: row.model,
    content: row.content,
    errorCode: row.errorCode,
    error: row.error,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    updatedAt: row.updatedAt,
  };
}

export class AiAnalysisJobsRepo {
  constructor(private readonly db: NodePgDatabase<typeof schema>) {}

  async create(input: CreateAiAnalysisJobInput): Promise<AiAnalysisJob> {
    const now: number = nowSeconds();
    const row = {
      id: randomUUID(),
      ...input,
      question: input.question ?? null,
      summaryPrompt: input.summaryPrompt ?? null,
      promptTemplateId: input.promptTemplateId ?? defaultTemplate(input.kind).id,
      promptTemplateVersion: input.promptTemplateVersion ?? defaultTemplate(input.kind).version,
      promptProfileId: input.promptProfileId ?? null,
      promptProfileVersion: input.promptProfileVersion ?? null,
      promptProfileName: input.promptProfileName ?? null,
      timeZone: input.timeZone ?? null,
      allowSend: input.allowSend === false ? 0 : 1,
      status: 'queued' as const,
      claimToken: null,
      runAttempts: 0,
      writeStartedAt: null,
      scheduleRunId: input.scheduleRunId ?? null,
      processedChunks: 0,
      totalChunks: 0,
      usedMessageCount: 0,
      truncated: input.truncated ? 1 : 0,
      errorCode: null,
      createdAt: now,
      updatedAt: now,
    } satisfies typeof aiAnalysisJobs.$inferInsert;
    await this.db.insert(aiAnalysisJobs).values(row).execute();
    return fromRow({
      ...row,
      unreadSnapshot: row.unreadSnapshot ?? null,
      startedAt: null,
      finishedAt: null,
      model: null,
      content: null,
      errorCode: null,
      error: null,
    });
  }

  private identityConditions(input: AiAnalysisJobIdentity): SQL<unknown>[] {
    return [
      eq(aiAnalysisJobs.ownerUserId, input.ownerUserId),
      eq(aiAnalysisJobs.accountId, input.accountId),
      eq(aiAnalysisJobs.groupId, input.groupId),
      eq(aiAnalysisJobs.fromDate, input.fromDate),
      eq(aiAnalysisJobs.toDate, input.toDate),
      eq(aiAnalysisJobs.kind, input.kind),
      input.question == null ? isNull(aiAnalysisJobs.question) : eq(aiAnalysisJobs.question, input.question),
      input.unreadSnapshot
        ? eq(aiAnalysisJobs.unreadSnapshot, input.unreadSnapshot)
        : isNull(aiAnalysisJobs.unreadSnapshot),
      input.summaryPrompt == null
        ? isNull(aiAnalysisJobs.summaryPrompt)
        : eq(aiAnalysisJobs.summaryPrompt, input.summaryPrompt),
      eq(aiAnalysisJobs.promptTemplateId, input.promptTemplateId ?? defaultTemplate(input.kind).id),
      eq(
        aiAnalysisJobs.promptTemplateVersion,
        input.promptTemplateVersion ?? defaultTemplate(input.kind).version,
      ),
      input.promptProfileId == null
        ? isNull(aiAnalysisJobs.promptProfileId)
        : eq(aiAnalysisJobs.promptProfileId, input.promptProfileId),
      input.promptProfileVersion == null
        ? isNull(aiAnalysisJobs.promptProfileVersion)
        : eq(aiAnalysisJobs.promptProfileVersion, input.promptProfileVersion),
      input.timeZone == null ? isNull(aiAnalysisJobs.timeZone) : eq(aiAnalysisJobs.timeZone, input.timeZone),
      eq(aiAnalysisJobs.allowSend, input.allowSend === false ? 0 : 1),
      input.scheduleRunId == null
        ? isNull(aiAnalysisJobs.scheduleRunId)
        : eq(aiAnalysisJobs.scheduleRunId, input.scheduleRunId),
      inArray(aiAnalysisJobs.status, ['queued', 'running']),
    ];
  }

  async findActive(input: AiAnalysisJobIdentity): Promise<AiAnalysisJob | undefined> {
    const rows: (typeof aiAnalysisJobs.$inferSelect)[] = await this.db
      .select()
      .from(aiAnalysisJobs)
      .where(and(...this.identityConditions(input)))
      .orderBy(desc(aiAnalysisJobs.createdAt), desc(aiAnalysisJobs.id))
      .limit(1);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async findForScheduleRun(scheduleRunId: string, ownerUserId: string): Promise<AiAnalysisJob | undefined> {
    const [row]: (typeof aiAnalysisJobs.$inferSelect)[] = await this.db
      .select()
      .from(aiAnalysisJobs)
      .where(
        and(eq(aiAnalysisJobs.scheduleRunId, scheduleRunId), eq(aiAnalysisJobs.ownerUserId, ownerUserId)),
      )
      .limit(1);
    return row ? fromRow(row) : undefined;
  }

  /** Fast preflight used before range/message counting; createOrReuse remains the atomic guard. */
  async hasAvailableSlot(ownerUserId: string, maxActiveJobs: number): Promise<boolean> {
    if (!Number.isSafeInteger(maxActiveJobs) || maxActiveJobs < 1) return false;
    const rows: { id: string }[] = await this.db
      .select({ id: aiAnalysisJobs.id })
      .from(aiAnalysisJobs)
      .where(
        and(
          eq(aiAnalysisJobs.ownerUserId, ownerUserId),
          inArray(aiAnalysisJobs.status, ['queued', 'running']),
        ),
      )
      .limit(maxActiveJobs);
    return rows.length < maxActiveJobs;
  }

  /**
   * Atomically deduplicate a request and enforce the per-owner active-job
   * budget. The advisory lock is transaction-scoped, so concurrent viewer
   * processes cannot both observe free queue capacity for the same owner.
   */
  async createOrReuse(
    input: CreateAiAnalysisJobInput,
    maxActiveJobs: number,
  ): Promise<CreateAiAnalysisJobResult> {
    if (!Number.isSafeInteger(maxActiveJobs) || maxActiveJobs < 1) {
      throw new Error('maxActiveJobs must be a positive safe integer');
    }
    const identity: AiAnalysisJobIdentity = {
      ...input,
      promptTemplateId: input.promptTemplateId ?? defaultTemplate(input.kind).id,
      promptTemplateVersion: input.promptTemplateVersion ?? defaultTemplate(input.kind).version,
    };
    return this.db.transaction(async (tx): Promise<CreateAiAnalysisJobResult> => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`weibogroup:ai-analysis:${input.ownerUserId}`}))`,
      );
      if (input.scheduleRunId) {
        const [run]: { summaryDate: string }[] = await tx
          .select({ summaryDate: aiSummaryScheduleRuns.summaryDate })
          .from(aiSummaryScheduleRuns)
          .innerJoin(aiSummarySchedules, eq(aiSummaryScheduleRuns.scheduleId, aiSummarySchedules.id))
          .where(
            and(
              eq(aiSummaryScheduleRuns.id, input.scheduleRunId),
              eq(aiSummarySchedules.ownerUserId, input.ownerUserId),
              eq(aiSummarySchedules.accountId, input.accountId),
              eq(aiSummarySchedules.groupId, input.groupId),
            ),
          )
          .limit(1);
        if (
          !run ||
          input.kind !== 'summary' ||
          input.fromDate !== run.summaryDate ||
          input.toDate !== run.summaryDate
        ) {
          throw new Error('Scheduled AI job does not match an owned schedule run');
        }
      }
      const existingRows: (typeof aiAnalysisJobs.$inferSelect)[] = await tx
        .select()
        .from(aiAnalysisJobs)
        .where(
          input.scheduleRunId
            ? and(
                eq(aiAnalysisJobs.ownerUserId, input.ownerUserId),
                eq(aiAnalysisJobs.scheduleRunId, input.scheduleRunId),
              )
            : and(...this.identityConditions(identity)),
        )
        .orderBy(desc(aiAnalysisJobs.createdAt), desc(aiAnalysisJobs.id))
        .limit(1);
      const existing: (typeof existingRows)[number] = existingRows[0];
      if (existing) return { job: fromRow(existing), reused: true };
      const activeRows: (typeof aiAnalysisJobs.$inferSelect)[] = await tx
        .select()
        .from(aiAnalysisJobs)
        .where(
          and(
            eq(aiAnalysisJobs.ownerUserId, input.ownerUserId),
            inArray(aiAnalysisJobs.status, ['queued', 'running']),
          ),
        )
        .orderBy(desc(aiAnalysisJobs.createdAt), desc(aiAnalysisJobs.id))
        .limit(maxActiveJobs + 1);
      if (activeRows.length >= maxActiveJobs) return { limited: true };

      const now: number = nowSeconds();
      const row = {
        id: randomUUID(),
        ...input,
        question: input.question ?? null,
        summaryPrompt: input.summaryPrompt ?? null,
        promptTemplateId: input.promptTemplateId ?? defaultTemplate(input.kind).id,
        promptTemplateVersion: input.promptTemplateVersion ?? defaultTemplate(input.kind).version,
        promptProfileId: input.promptProfileId ?? null,
        promptProfileVersion: input.promptProfileVersion ?? null,
        promptProfileName: input.promptProfileName ?? null,
        timeZone: input.timeZone ?? null,
        allowSend: input.allowSend === false ? 0 : 1,
        status: 'queued' as const,
        claimToken: null,
        runAttempts: 0,
        writeStartedAt: null,
        scheduleRunId: input.scheduleRunId ?? null,
        processedChunks: 0,
        totalChunks: 0,
        usedMessageCount: 0,
        truncated: input.truncated ? 1 : 0,
        errorCode: null,
        createdAt: now,
        updatedAt: now,
      } satisfies typeof aiAnalysisJobs.$inferInsert;
      const inserted: (typeof aiAnalysisJobs.$inferSelect)[] = await tx
        .insert(aiAnalysisJobs)
        .values(row)
        .returning();
      const created: (typeof inserted)[number] = inserted[0];
      if (!created) throw new Error('failed to create AI analysis job');
      return { job: fromRow(created), reused: false };
    });
  }

  async getForOwner(id: string, ownerUserId: string): Promise<AiAnalysisJob | undefined> {
    const rows: (typeof aiAnalysisJobs.$inferSelect)[] = await this.db
      .select()
      .from(aiAnalysisJobs)
      .where(and(eq(aiAnalysisJobs.id, id), eq(aiAnalysisJobs.ownerUserId, ownerUserId)))
      .limit(1);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  /** Polling reads one cursor without transferring the full evidence ID list. */
  async unreadSummaryForOwner(id: string, ownerUserId: string) {
    const [row]: (typeof aiAnalysisJobs.$inferSelect & { unreadSnapshot: null; throughMessageId: string })[] =
      await this.db
        .select({
          ...getTableColumns(aiAnalysisJobs),
          unreadSnapshot: sql<null>`NULL`,
          throughMessageId: sql<string>`${aiAnalysisJobs.unreadSnapshot}->'ids'->>-1`,
        })
        .from(aiAnalysisJobs)
        .where(
          and(
            eq(aiAnalysisJobs.id, id),
            eq(aiAnalysisJobs.ownerUserId, ownerUserId),
            isNotNull(aiAnalysisJobs.unreadSnapshot),
          ),
        )
        .limit(1);
    return row && { job: fromRow(row), throughMessageId: row.throughMessageId };
  }

  async getManyForOwner(ids: string[], ownerUserId: string): Promise<AiAnalysisJob[]> {
    const rows: AiAnalysisJob[] = [];
    const unique: string[] = [...new Set(ids)];
    for (let start: number = 0; start < unique.length; start += 500) {
      rows.push(
        ...(
          await this.db
            .select()
            .from(aiAnalysisJobs)
            .where(
              and(
                eq(aiAnalysisJobs.ownerUserId, ownerUserId),
                inArray(aiAnalysisJobs.id, unique.slice(start, start + 500)),
              ),
            )
        ).map(fromRow),
      );
    }
    return rows;
  }

  async listForOwner(
    ownerUserId: string,
    options: {
      kind?: AiAnalysisKind;
      status?: AiAnalysisJobStatus;
      limit?: number;
      offset?: number;
      previewContent?: boolean;
    } = {},
  ): Promise<{ jobs: AiAnalysisJob[]; total: number }> {
    const limit: number = Math.max(1, Math.min(Math.floor(options.limit ?? 50), 200));
    const offset: number = Math.max(0, Math.floor(options.offset ?? 0));
    const conditions: SQL<unknown>[] = [eq(aiAnalysisJobs.ownerUserId, ownerUserId)];
    if (options.kind) conditions.push(eq(aiAnalysisJobs.kind, options.kind));
    if (options.status) conditions.push(eq(aiAnalysisJobs.status, options.status));
    const where: SQL<unknown> | undefined = and(...conditions);
    const [countRows, rows]: [{ count: number }[], (typeof aiAnalysisJobs.$inferSelect)[]] =
      await Promise.all([
        this.db
          .select({ count: sql<number>`count(*)::int` })
          .from(aiAnalysisJobs)
          .where(where),
        this.db
          .select({
            ...getTableColumns(aiAnalysisJobs),
            unreadSnapshot: sql<null>`NULL`,
            content: options.previewContent
              ? sql<string | null>`left(${aiAnalysisJobs.content}, 160)`
              : aiAnalysisJobs.content,
          })
          .from(aiAnalysisJobs)
          .where(where)
          .orderBy(desc(aiAnalysisJobs.createdAt), desc(aiAnalysisJobs.id))
          .limit(limit)
          .offset(offset),
      ]);
    return {
      jobs: rows.map(fromRow),
      total: Number(countRows[0]?.count ?? 0),
    };
  }

  async claim(id: string): Promise<AiAnalysisJob | undefined> {
    const now: number = nowSeconds();
    const claimToken: ReturnType<typeof randomUUID> = randomUUID();
    const rows: (typeof aiAnalysisJobs.$inferSelect)[] = await this.db
      .update(aiAnalysisJobs)
      .set({
        status: 'running',
        claimToken,
        runAttempts: sql`${aiAnalysisJobs.runAttempts} + 1`,
        startedAt: now,
        updatedAt: now,
        errorCode: null,
        error: null,
      })
      .where(and(eq(aiAnalysisJobs.id, id), eq(aiAnalysisJobs.status, 'queued')))
      .returning();
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  /**
   * Atomically claims one queued job only when the cluster-wide running budget
   * has room. The transaction lock is held for the count/update only; provider
   * I/O never owns a database connection.
   */
  async claimWithinGlobalLimit(
    id: string,
    maxConcurrent: number,
    canRunWriteJobs = true,
  ): Promise<AiAnalysisJob | undefined> {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error('maxConcurrent must be a positive safe integer');
    }
    return this.db.transaction(async (tx): Promise<AiAnalysisJob | undefined> => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('weibogroup:ai-analysis:global'))`);
      const running: { id: string }[] = await tx
        .select({ id: aiAnalysisJobs.id })
        .from(aiAnalysisJobs)
        .where(eq(aiAnalysisJobs.status, 'running'))
        .limit(maxConcurrent);
      if (running.length >= maxConcurrent) return undefined;
      const now: number = nowSeconds();
      const claimToken: ReturnType<typeof randomUUID> = randomUUID();
      const rows: (typeof aiAnalysisJobs.$inferSelect)[] = await tx
        .update(aiAnalysisJobs)
        .set({
          status: 'running',
          claimToken,
          runAttempts: sql`${aiAnalysisJobs.runAttempts} + 1`,
          startedAt: now,
          updatedAt: now,
          errorCode: null,
          error: null,
        })
        .where(
          and(
            eq(aiAnalysisJobs.id, id),
            eq(aiAnalysisJobs.status, 'queued'),
            canRunWriteJobs ? undefined : eq(aiAnalysisJobs.allowSend, 0),
          ),
        )
        .returning();
      return rows[0] ? fromRow(rows[0]) : undefined;
    });
  }

  async touch(id: string, claimToken: string): Promise<void> {
    await this.db
      .update(aiAnalysisJobs)
      .set({ updatedAt: nowSeconds() })
      .where(
        and(
          eq(aiAnalysisJobs.id, id),
          eq(aiAnalysisJobs.status, 'running'),
          eq(aiAnalysisJobs.claimToken, claimToken),
        ),
      )
      .execute();
  }

  /** Fence the external effect before making the network request. */
  async markWriteStarted(id: string, claimToken: string): Promise<boolean> {
    const now: number = nowSeconds();
    const rows: { id: string }[] = await this.db
      .update(aiAnalysisJobs)
      .set({
        writeStartedAt: sql`coalesce(${aiAnalysisJobs.writeStartedAt}, ${now})`,
        updatedAt: now,
      })
      .where(
        and(
          eq(aiAnalysisJobs.id, id),
          eq(aiAnalysisJobs.status, 'running'),
          eq(aiAnalysisJobs.claimToken, claimToken),
          eq(aiAnalysisJobs.allowSend, 1),
          eq(aiAnalysisJobs.kind, 'ask'),
        ),
      )
      .returning({ id: aiAnalysisJobs.id });
    return rows.length > 0;
  }

  private staleRecoveryValues() {
    const now: number = nowSeconds();
    const safe: SQL<unknown> = sql`${aiAnalysisJobs.writeStartedAt} IS NULL`;
    return {
      status: sql`CASE WHEN ${safe} THEN 'queued' ELSE 'failed' END`,
      claimToken: null,
      startedAt: sql`CASE WHEN ${safe} THEN NULL ELSE ${aiAnalysisJobs.startedAt} END`,
      finishedAt: sql`CASE WHEN ${safe} THEN NULL ELSE ${now}::integer END`,
      updatedAt: now,
      errorCode: sql`CASE WHEN ${safe} THEN NULL ELSE ${AI_WRITE_RESULT_UNCERTAIN} END`,
      error: sql`CASE WHEN ${safe} THEN NULL ELSE ${AI_WRITE_RESULT_UNCERTAIN_MESSAGE} END`,
    };
  }

  async listRealtimeProgress(ownerIds: string[], since: number) {
    const j: typeof aiAnalysisJobs = aiAnalysisJobs;
    return this.db
      .select({
        ownerUserId: j.ownerUserId,
        accountId: j.accountId,
        groupId: j.groupId,
        id: j.id,
        status: j.status,
        processedChunks: j.processedChunks,
        totalChunks: j.totalChunks,
        updatedAt: j.updatedAt,
      })
      .from(j)
      .where(and(inArray(j.ownerUserId, ownerIds), sql`${j.updatedAt} >= ${since}`));
  }

  async listQueued(limit: number, canRunWriteJobs = true): Promise<AiAnalysisJob[]> {
    const safeLimit: number = Math.max(1, Math.min(Math.floor(limit), 100));
    const rows: (typeof aiAnalysisJobs.$inferSelect)[] = await this.db
      .select()
      .from(aiAnalysisJobs)
      .where(
        and(
          eq(aiAnalysisJobs.status, 'queued'),
          canRunWriteJobs ? undefined : eq(aiAnalysisJobs.allowSend, 0),
        ),
      )
      .orderBy(aiAnalysisJobs.createdAt, aiAnalysisJobs.id)
      .limit(safeLimit);
    return rows.map(fromRow);
  }

  async requeueStaleJobs(staleBefore: number, limit: number): Promise<number> {
    const safeLimit: number = Math.max(1, Math.min(Math.floor(limit), 100));
    const rows: { status: string }[] = await this.db
      .update(aiAnalysisJobs)
      .set(this.staleRecoveryValues())
      .where(
        sql`${aiAnalysisJobs.id} IN (
        SELECT id FROM ${aiAnalysisJobs}
        WHERE status = 'running' AND updated_at < ${staleBefore}
        ORDER BY updated_at, id
        LIMIT ${safeLimit}
        FOR UPDATE SKIP LOCKED
      )`,
      )
      .returning({ status: aiAnalysisJobs.status });
    return rows.filter((row) => row.status === 'queued').length;
  }

  async requeueInterrupted(
    id: string,
    ownerUserId: string,
    claimToken: string,
  ): Promise<AiAnalysisJob | undefined> {
    const rows: (typeof aiAnalysisJobs.$inferSelect)[] = await this.db
      .update(aiAnalysisJobs)
      .set({
        status: 'queued',
        claimToken: null,
        startedAt: null,
        updatedAt: nowSeconds(),
        errorCode: null,
        error: null,
      })
      .where(
        and(
          eq(aiAnalysisJobs.id, id),
          eq(aiAnalysisJobs.ownerUserId, ownerUserId),
          eq(aiAnalysisJobs.status, 'running'),
          eq(aiAnalysisJobs.claimToken, claimToken),
          isNull(aiAnalysisJobs.writeStartedAt),
        ),
      )
      .returning();
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async requeueStale(
    id: string,
    ownerUserId: string,
    staleBefore: number,
  ): Promise<AiAnalysisJob | undefined> {
    const rows: (typeof aiAnalysisJobs.$inferSelect)[] = await this.db
      .update(aiAnalysisJobs)
      .set(this.staleRecoveryValues())
      .where(
        and(
          eq(aiAnalysisJobs.id, id),
          eq(aiAnalysisJobs.ownerUserId, ownerUserId),
          eq(aiAnalysisJobs.status, 'running'),
          sql`${aiAnalysisJobs.updatedAt} < ${staleBefore}`,
        ),
      )
      .returning();
    return rows[0]?.status === 'queued' ? fromRow(rows[0]) : undefined;
  }

  async reportProgress(
    id: string,
    claimToken: string,
    processedChunks: number,
    totalChunks: number,
  ): Promise<void> {
    await this.db
      .update(aiAnalysisJobs)
      .set({ processedChunks, totalChunks, updatedAt: nowSeconds() })
      .where(
        and(
          eq(aiAnalysisJobs.id, id),
          eq(aiAnalysisJobs.status, 'running'),
          eq(aiAnalysisJobs.claimToken, claimToken),
        ),
      )
      .execute();
  }

  async succeed(
    id: string,
    claimToken: string,
    output: {
      content: string;
      model: string;
      messageCount: number;
      sampledMessageCount: number;
      usedMessageCount: number;
      truncated: boolean;
      totalChunks: number;
    },
  ): Promise<boolean> {
    const now: number = nowSeconds();
    const rows: { id: string }[] = await this.db
      .update(aiAnalysisJobs)
      .set({
        status: 'succeeded',
        claimToken: null,
        content: output.content,
        model: output.model,
        errorCode: null,
        error: null,
        messageCount: output.messageCount,
        sampledMessageCount: output.sampledMessageCount,
        usedMessageCount: output.usedMessageCount,
        truncated: output.truncated ? 1 : 0,
        processedChunks: output.totalChunks,
        totalChunks: output.totalChunks,
        finishedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(aiAnalysisJobs.id, id),
          eq(aiAnalysisJobs.status, 'running'),
          eq(aiAnalysisJobs.claimToken, claimToken),
        ),
      )
      .returning({ id: aiAnalysisJobs.id });
    return rows.length > 0;
  }

  async fail(id: string, claimToken: string, errorCode: string, error: string): Promise<boolean> {
    const now: number = nowSeconds();
    const rows: { id: string }[] = await this.db
      .update(aiAnalysisJobs)
      .set({
        status: 'failed',
        claimToken: null,
        errorCode: errorCode.slice(0, 100),
        error: error.slice(0, 500),
        finishedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(aiAnalysisJobs.id, id),
          eq(aiAnalysisJobs.status, 'running'),
          eq(aiAnalysisJobs.claimToken, claimToken),
        ),
      )
      .returning({ id: aiAnalysisJobs.id });
    return rows.length > 0;
  }
}
