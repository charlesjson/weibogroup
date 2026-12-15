import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  ilike,
  inArray,
  isNull,
  isNotNull,
  lt,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { accounts, aiAnalysisJobs, aiSummaryScheduleRuns, aiSummarySchedules, groups } from '../schema.js';
import type * as schema from '../schema.js';
import { promptTemplateForOperation, type PromptOperationMetadata } from '../../llm/prompts/metadata.js';
import type { LlmJobParams, ReasoningEffort } from '../../llm/config.js';
import type {
  AiHistoryDetailResponse,
  AiHistoryItem,
  AiHistoryListResponse,
  AiHistoryQuery,
} from '../../viewer/contracts/ai.js';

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
  profileId: string | null;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  reasoningContent: string | null;
  paramsJson: LlmJobParams | null;
  thinkingDurationMs: number | null;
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
  profileId?: string | null;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  paramsJson?: LlmJobParams | null;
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
  profileId?: string | null;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  paramsJson?: LlmJobParams | null;
}

export type CreateAiAnalysisJobResult = { job: AiAnalysisJob; reused: boolean } | { limited: true };

const defaultTemplate = (kind: AiAnalysisKind): PromptOperationMetadata => promptTemplateForOperation(kind);
const { unreadSnapshot: _unreadSnapshot, ...columnsWithoutUnreadSnapshot } =
  getTableColumns(aiAnalysisJobs);

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function normalizeJobParams(params: LlmJobParams | null | undefined): LlmJobParams | null {
  if (!params) return null;
  const normalized: LlmJobParams = {};
  if (typeof params.temperature === 'number' && Number.isFinite(params.temperature)) {
    normalized.temperature = params.temperature;
  }
  if (typeof params.maxTokens === 'number' && Number.isFinite(params.maxTokens)) {
    normalized.maxTokens = Math.floor(params.maxTokens);
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function normalizeThinkingDurationMs(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

function escapeIlikePattern(value: string): string {
  return value.replace(/[\\_%]/g, '\\$&');
}

function trimContentPreview(value: string | null | undefined, maxChars = 240): string {
  const trimmed: string = value?.trim() ?? '';
  if (!trimmed) return '';
  return Array.from(trimmed).slice(0, maxChars).join('');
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
    profileId: row.profileId,
    model: row.model,
    reasoningEffort: (row.reasoningEffort as ReasoningEffort | null) ?? null,
    reasoningContent: row.reasoningContent,
    paramsJson: normalizeJobParams(row.paramsJson),
    thinkingDurationMs: row.thinkingDurationMs ?? null,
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
    const paramsJson: LlmJobParams | null = normalizeJobParams(input.paramsJson);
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
      profileId: input.profileId ?? null,
      model: input.model ?? null,
      reasoningEffort: input.reasoningEffort ?? null,
      reasoningContent: null,
      paramsJson,
      thinkingDurationMs: null,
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
      thinkingDurationMs: null,
      content: null,
      errorCode: null,
      error: null,
    });
  }

  private identityConditions(input: AiAnalysisJobIdentity): SQL<unknown>[] {
    const paramsJson: LlmJobParams | null = normalizeJobParams(input.paramsJson);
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
      input.profileId == null ? isNull(aiAnalysisJobs.profileId) : eq(aiAnalysisJobs.profileId, input.profileId),
      input.model == null ? isNull(aiAnalysisJobs.model) : eq(aiAnalysisJobs.model, input.model),
      input.reasoningEffort == null
        ? isNull(aiAnalysisJobs.reasoningEffort)
        : eq(aiAnalysisJobs.reasoningEffort, input.reasoningEffort),
      paramsJson == null ? isNull(aiAnalysisJobs.paramsJson) : eq(aiAnalysisJobs.paramsJson, paramsJson),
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
      // PostgreSQL transaction-scoped advisory lock serializes per-owner admission across viewer instances.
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
      const paramsJson: LlmJobParams | null = normalizeJobParams(input.paramsJson);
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
        profileId: input.profileId ?? null,
        model: input.model ?? null,
        reasoningEffort: input.reasoningEffort ?? null,
        reasoningContent: null,
        paramsJson,
        thinkingDurationMs: null,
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
    const [row] = await this.db
      .select({
        ...columnsWithoutUnreadSnapshot,
        // PostgreSQL JSONB negative-index extraction reads the tail cursor without fetching the full ID list.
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
    return row && { job: fromRow({ ...row, unreadSnapshot: null }), throughMessageId: row.throughMessageId };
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
    const [countRows, rows] = await Promise.all([
      this.db.select({ count: count() }).from(aiAnalysisJobs).where(where),
      this.db
        .select(columnsWithoutUnreadSnapshot)
        .from(aiAnalysisJobs)
        .where(where)
        .orderBy(desc(aiAnalysisJobs.createdAt), desc(aiAnalysisJobs.id))
        .limit(limit)
        .offset(offset),
    ]);
    return {
      jobs: rows.map((row) =>
        fromRow({
          ...row,
          unreadSnapshot: null,
          content:
            options.previewContent && row.content != null
              ? Array.from(row.content).slice(0, 160).join('')
              : row.content,
        }),
      ),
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
      // PostgreSQL transaction-scoped advisory lock enforces the cluster-wide running limit.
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
    const fenceWhere: SQL<unknown> | undefined = and(
      eq(aiAnalysisJobs.id, id),
      eq(aiAnalysisJobs.status, 'running'),
      eq(aiAnalysisJobs.claimToken, claimToken),
      eq(aiAnalysisJobs.allowSend, 1),
      eq(aiAnalysisJobs.kind, 'ask'),
    );
    return this.db.transaction(async (tx): Promise<boolean> => {
      const fenced: { id: string }[] = await tx
        .update(aiAnalysisJobs)
        .set({ writeStartedAt: now, updatedAt: now })
        .where(and(fenceWhere, isNull(aiAnalysisJobs.writeStartedAt)))
        .returning({ id: aiAnalysisJobs.id });
      if (fenced.length > 0) return true;
      const existing: { id: string }[] = await tx
        .update(aiAnalysisJobs)
        .set({ updatedAt: now })
        .where(and(fenceWhere, isNotNull(aiAnalysisJobs.writeStartedAt)))
        .returning({ id: aiAnalysisJobs.id });
      return existing.length > 0;
    });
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
        reasoningContent: j.reasoningContent,
        content: j.content,
        thinkingDurationMs: j.thinkingDurationMs,
        updatedAt: j.updatedAt,
      })
      .from(j)
      .where(and(inArray(j.ownerUserId, ownerIds), gte(j.updatedAt, since)));
  }

  async listHistoryForOwner(
    ownerUserId: string,
    query: AiHistoryQuery = {},
  ): Promise<AiHistoryListResponse> {
    const limit: number = Math.max(1, Math.min(Math.floor(query.limit ?? 20), 100));
    const offset: number = Math.max(0, Math.min(Math.floor(query.offset ?? 0), 100_000));
    const conditions: SQL<unknown>[] = [eq(aiAnalysisJobs.ownerUserId, ownerUserId)];
    if (query.accountId) conditions.push(eq(aiAnalysisJobs.accountId, query.accountId));
    if (query.groupId) conditions.push(eq(aiAnalysisJobs.groupId, query.groupId));
    if (query.kind) conditions.push(eq(aiAnalysisJobs.kind, query.kind));
    if (query.status) conditions.push(eq(aiAnalysisJobs.status, query.status));
    const trimmedQuery: string = query.q?.trim() ?? '';
    if (trimmedQuery) {
      const pattern: string = `%${escapeIlikePattern(trimmedQuery)}%`;
      const searchCondition: SQL<unknown> | undefined = or(
        ilike(aiAnalysisJobs.question, pattern),
        ilike(aiAnalysisJobs.summaryPrompt, pattern),
        ilike(aiAnalysisJobs.content, pattern),
        ilike(groups.name, pattern),
      );
      if (searchCondition) conditions.push(searchCondition);
    }
    const where: SQL<unknown> | undefined = and(...conditions);
    const [countRows, rows] = await Promise.all([
      this.db
        .select({ count: count() })
        .from(aiAnalysisJobs)
        .innerJoin(
          accounts,
          and(eq(accounts.accountId, aiAnalysisJobs.accountId), eq(accounts.ownerUserId, ownerUserId)),
        )
        .leftJoin(
          groups,
          and(eq(groups.accountId, aiAnalysisJobs.accountId), eq(groups.groupId, aiAnalysisJobs.groupId)),
        )
        .where(where),
      this.db
        .select({
          id: aiAnalysisJobs.id,
          accountId: aiAnalysisJobs.accountId,
          groupId: aiAnalysisJobs.groupId,
          groupName: groups.name,
          fromDate: aiAnalysisJobs.fromDate,
          toDate: aiAnalysisJobs.toDate,
          kind: aiAnalysisJobs.kind,
          question: aiAnalysisJobs.question,
          summaryPrompt: aiAnalysisJobs.summaryPrompt,
          status: aiAnalysisJobs.status,
          messageCount: aiAnalysisJobs.messageCount,
          sampledMessageCount: aiAnalysisJobs.sampledMessageCount,
          usedMessageCount: aiAnalysisJobs.usedMessageCount,
          truncated: aiAnalysisJobs.truncated,
          profileId: aiAnalysisJobs.profileId,
          model: aiAnalysisJobs.model,
          reasoningEffort: aiAnalysisJobs.reasoningEffort,
          thinkingDurationMs: aiAnalysisJobs.thinkingDurationMs,
          errorCode: aiAnalysisJobs.errorCode,
          error: aiAnalysisJobs.error,
          isUnread: isNotNull(aiAnalysisJobs.unreadSnapshot),
          scheduleRunId: aiAnalysisJobs.scheduleRunId,
          createdAt: aiAnalysisJobs.createdAt,
          startedAt: aiAnalysisJobs.startedAt,
          finishedAt: aiAnalysisJobs.finishedAt,
          reasoningContent: aiAnalysisJobs.reasoningContent,
          content: aiAnalysisJobs.content,
        })
        .from(aiAnalysisJobs)
        .innerJoin(
          accounts,
          and(eq(accounts.accountId, aiAnalysisJobs.accountId), eq(accounts.ownerUserId, ownerUserId)),
        )
        .leftJoin(
          groups,
          and(eq(groups.accountId, aiAnalysisJobs.accountId), eq(groups.groupId, aiAnalysisJobs.groupId)),
        )
        .where(where)
        .orderBy(desc(aiAnalysisJobs.createdAt), desc(aiAnalysisJobs.id))
        .limit(limit)
        .offset(offset),
    ]);

    const items: AiHistoryItem[] = rows.map((row) => {
      const trimmedReasoning: string = row.reasoningContent?.trim() ?? '';
      const reasoningChars: number = Array.from(trimmedReasoning).length;
      return {
        id: row.id,
        accountId: row.accountId,
        groupId: row.groupId,
        groupName: row.groupName ?? null,
        fromDate: row.fromDate,
        toDate: row.toDate,
        kind: row.kind as AiAnalysisKind,
        question: row.question ?? null,
        summaryPrompt: row.summaryPrompt ?? null,
        status: row.status as AiAnalysisJobStatus,
        messageCount: row.messageCount,
        sampledMessageCount: row.sampledMessageCount,
        usedMessageCount: row.usedMessageCount,
        truncated: row.truncated === 1,
        profileId: row.profileId ?? null,
        model: row.model ?? null,
        reasoningEffort: (row.reasoningEffort as ReasoningEffort | null) ?? null,
        thinkingDurationMs: row.thinkingDurationMs ?? null,
        errorCode: row.errorCode ?? null,
        error: row.error ?? null,
        isUnread: Boolean(row.isUnread),
        isScheduled: row.scheduleRunId !== null,
        createdAt: row.createdAt,
        startedAt: row.startedAt ?? null,
        finishedAt: row.finishedAt ?? null,
        hasReasoning: reasoningChars > 0,
        reasoningChars,
        contentPreview: trimContentPreview(row.content, 240),
      };
    });

    return {
      items,
      total: Number(countRows[0]?.count ?? 0),
    };
  }

  async getHistoryDetailForOwner(
    id: string,
    ownerUserId: string,
  ): Promise<AiHistoryDetailResponse | undefined> {
    const [row] = await this.db
      .select({
        id: aiAnalysisJobs.id,
        accountId: aiAnalysisJobs.accountId,
        groupId: aiAnalysisJobs.groupId,
        groupName: groups.name,
        fromDate: aiAnalysisJobs.fromDate,
        toDate: aiAnalysisJobs.toDate,
        kind: aiAnalysisJobs.kind,
        question: aiAnalysisJobs.question,
        summaryPrompt: aiAnalysisJobs.summaryPrompt,
        status: aiAnalysisJobs.status,
        messageCount: aiAnalysisJobs.messageCount,
        sampledMessageCount: aiAnalysisJobs.sampledMessageCount,
        usedMessageCount: aiAnalysisJobs.usedMessageCount,
        truncated: aiAnalysisJobs.truncated,
        profileId: aiAnalysisJobs.profileId,
        model: aiAnalysisJobs.model,
        reasoningEffort: aiAnalysisJobs.reasoningEffort,
        thinkingDurationMs: aiAnalysisJobs.thinkingDurationMs,
        errorCode: aiAnalysisJobs.errorCode,
        error: aiAnalysisJobs.error,
        isUnread: isNotNull(aiAnalysisJobs.unreadSnapshot),
        scheduleRunId: aiAnalysisJobs.scheduleRunId,
        createdAt: aiAnalysisJobs.createdAt,
        startedAt: aiAnalysisJobs.startedAt,
        finishedAt: aiAnalysisJobs.finishedAt,
        reasoningContent: aiAnalysisJobs.reasoningContent,
        paramsJson: aiAnalysisJobs.paramsJson,
        content: aiAnalysisJobs.content,
      })
      .from(aiAnalysisJobs)
      .innerJoin(
        accounts,
        and(eq(accounts.accountId, aiAnalysisJobs.accountId), eq(accounts.ownerUserId, ownerUserId)),
      )
      .leftJoin(
        groups,
        and(eq(groups.accountId, aiAnalysisJobs.accountId), eq(groups.groupId, aiAnalysisJobs.groupId)),
      )
      .where(and(eq(aiAnalysisJobs.id, id), eq(aiAnalysisJobs.ownerUserId, ownerUserId)))
      .limit(1);
    if (!row) return undefined;
    return {
      id: row.id,
      accountId: row.accountId,
      groupId: row.groupId,
      groupName: row.groupName ?? null,
      fromDate: row.fromDate,
      toDate: row.toDate,
      kind: row.kind as AiAnalysisKind,
      question: row.question ?? null,
      summaryPrompt: row.summaryPrompt ?? null,
      status: row.status as AiAnalysisJobStatus,
      messageCount: row.messageCount,
      sampledMessageCount: row.sampledMessageCount,
      usedMessageCount: row.usedMessageCount,
      truncated: row.truncated === 1,
      profileId: row.profileId ?? null,
      model: row.model ?? null,
      reasoningEffort: (row.reasoningEffort as ReasoningEffort | null) ?? null,
      thinkingDurationMs: row.thinkingDurationMs ?? null,
      errorCode: row.errorCode ?? null,
      error: row.error ?? null,
      isUnread: Boolean(row.isUnread),
      isScheduled: row.scheduleRunId !== null,
      createdAt: row.createdAt,
      startedAt: row.startedAt ?? null,
      finishedAt: row.finishedAt ?? null,
      reasoningContent: row.reasoningContent ?? null,
      params: normalizeJobParams(row.paramsJson),
      content: row.content ?? null,
    };
  }

  async deleteHistoryForOwner(
    id: string,
    ownerUserId: string,
  ): Promise<'deleted' | 'not_found' | 'active'> {
    const [existing] = await this.db
      .select({ id: aiAnalysisJobs.id, status: aiAnalysisJobs.status })
      .from(aiAnalysisJobs)
      .innerJoin(
        accounts,
        and(eq(accounts.accountId, aiAnalysisJobs.accountId), eq(accounts.ownerUserId, ownerUserId)),
      )
      .where(and(eq(aiAnalysisJobs.id, id), eq(aiAnalysisJobs.ownerUserId, ownerUserId)))
      .limit(1);
    if (!existing) return 'not_found';
    if (existing.status === 'queued' || existing.status === 'running') return 'active';
    const deleted: { id: string }[] = await this.db
      .delete(aiAnalysisJobs)
      .where(
        and(
          eq(aiAnalysisJobs.id, id),
          eq(aiAnalysisJobs.ownerUserId, ownerUserId),
          notInArray(aiAnalysisJobs.status, ['queued', 'running']),
        ),
      )
      .returning({ id: aiAnalysisJobs.id });
    if (deleted.length > 0) return 'deleted';
    const [after] = await this.db
      .select({ status: aiAnalysisJobs.status })
      .from(aiAnalysisJobs)
      .where(and(eq(aiAnalysisJobs.id, id), eq(aiAnalysisJobs.ownerUserId, ownerUserId)))
      .limit(1);
    return after && (after.status === 'queued' || after.status === 'running') ? 'active' : 'not_found';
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
    return this.db.transaction(async (tx): Promise<number> => {
      const staleRows: { id: string }[] = await tx
        .select({ id: aiAnalysisJobs.id })
        .from(aiAnalysisJobs)
        .where(and(eq(aiAnalysisJobs.status, 'running'), lt(aiAnalysisJobs.updatedAt, staleBefore)))
        .orderBy(asc(aiAnalysisJobs.updatedAt), asc(aiAnalysisJobs.id))
        .limit(safeLimit)
        .for('update', { skipLocked: true });
      if (staleRows.length === 0) return 0;
      const staleIds: string[] = staleRows.map((row) => row.id);
      const now: number = nowSeconds();
      const requeued: { id: string }[] = await tx
        .update(aiAnalysisJobs)
        .set({
          status: 'queued',
          claimToken: null,
          startedAt: null,
          finishedAt: null,
          updatedAt: now,
          errorCode: null,
          error: null,
        })
        .where(
          and(
            inArray(aiAnalysisJobs.id, staleIds),
            eq(aiAnalysisJobs.status, 'running'),
            isNull(aiAnalysisJobs.writeStartedAt),
          ),
        )
        .returning({ id: aiAnalysisJobs.id });
      await tx
        .update(aiAnalysisJobs)
        .set({
          status: 'failed',
          claimToken: null,
          finishedAt: now,
          updatedAt: now,
          errorCode: AI_WRITE_RESULT_UNCERTAIN,
          error: AI_WRITE_RESULT_UNCERTAIN_MESSAGE,
        })
        .where(
          and(
            inArray(aiAnalysisJobs.id, staleIds),
            eq(aiAnalysisJobs.status, 'running'),
            isNotNull(aiAnalysisJobs.writeStartedAt),
          ),
        )
        .execute();
      return requeued.length;
    });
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
    return this.db.transaction(async (tx): Promise<AiAnalysisJob | undefined> => {
      const now: number = nowSeconds();
      const baseWhere: SQL<unknown> | undefined = and(
        eq(aiAnalysisJobs.id, id),
        eq(aiAnalysisJobs.ownerUserId, ownerUserId),
        eq(aiAnalysisJobs.status, 'running'),
        lt(aiAnalysisJobs.updatedAt, staleBefore),
      );
      const requeued: (typeof aiAnalysisJobs.$inferSelect)[] = await tx
        .update(aiAnalysisJobs)
        .set({
          status: 'queued',
          claimToken: null,
          startedAt: null,
          finishedAt: null,
          updatedAt: now,
          errorCode: null,
          error: null,
        })
        .where(and(baseWhere, isNull(aiAnalysisJobs.writeStartedAt)))
        .returning();
      if (requeued[0]) return fromRow(requeued[0]);
      await tx
        .update(aiAnalysisJobs)
        .set({
          status: 'failed',
          claimToken: null,
          finishedAt: now,
          updatedAt: now,
          errorCode: AI_WRITE_RESULT_UNCERTAIN,
          error: AI_WRITE_RESULT_UNCERTAIN_MESSAGE,
        })
        .where(and(baseWhere, isNotNull(aiAnalysisJobs.writeStartedAt)))
        .execute();
      return undefined;
    });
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

  async reportStreamProgress(
    id: string,
    claimToken: string,
    progress: {
      reasoningContent?: string | null;
      content?: string | null;
      thinkingDurationMs?: number | null;
    },
  ): Promise<void> {
    const updates: Partial<typeof aiAnalysisJobs.$inferInsert> = {
      updatedAt: nowSeconds(),
    };
    if (progress.reasoningContent !== undefined) {
      updates.reasoningContent = progress.reasoningContent;
    }
    if (progress.content !== undefined) {
      updates.content = progress.content;
    }
    if (progress.thinkingDurationMs !== undefined) {
      updates.thinkingDurationMs = normalizeThinkingDurationMs(progress.thinkingDurationMs);
    }
    await this.db
      .update(aiAnalysisJobs)
      .set(updates)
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
      reasoningContent?: string | null;
      thinkingDurationMs?: number | null;
      messageCount: number;
      sampledMessageCount: number;
      usedMessageCount: number;
      truncated: boolean;
      totalChunks: number;
    },
  ): Promise<boolean> {
    const now: number = nowSeconds();
    const reasoningContent: string | null = output.reasoningContent?.trim() ? output.reasoningContent.trim() : null;
    const thinkingDurationMs: number | null = normalizeThinkingDurationMs(output.thinkingDurationMs);
    const rows: { id: string }[] = await this.db
      .update(aiAnalysisJobs)
      .set({
        status: 'succeeded',
        claimToken: null,
        content: output.content,
        model: output.model,
        reasoningContent,
        thinkingDurationMs,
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

  async fail(
    id: string,
    claimToken: string,
    errorCode: string,
    error: string,
    partial?: {
      reasoningContent?: string | null;
      thinkingDurationMs?: number | null;
    },
  ): Promise<boolean> {
    const now: number = nowSeconds();
    const partialReasoning: string | undefined = partial?.reasoningContent?.trim() || undefined;
    const partialThinkingDurationMs: number | null = normalizeThinkingDurationMs(
      partial?.thinkingDurationMs,
    );
    const updates: Partial<typeof aiAnalysisJobs.$inferInsert> = {
      status: 'failed',
      claimToken: null,
      errorCode: errorCode.slice(0, 100),
      error: error.slice(0, 500),
      finishedAt: now,
      updatedAt: now,
    };
    if (partialReasoning !== undefined) {
      updates.reasoningContent = partialReasoning;
    }
    if (partialThinkingDurationMs !== null) {
      updates.thinkingDurationMs = partialThinkingDurationMs;
    }
    const rows: { id: string }[] = await this.db
      .update(aiAnalysisJobs)
      .set(updates)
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
