import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { aiAnalysisJobs } from '../schema.js';
import type * as schema from '../schema.js';

export type AiAnalysisKind = 'summary' | 'ask';
export type AiAnalysisJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface AiAnalysisJob {
  id: string;
  ownerUserId: string;
  accountId: string;
  groupId: string;
  fromDate: string;
  toDate: string;
  kind: AiAnalysisKind;
  question: string | null;
  status: AiAnalysisJobStatus;
  messageCount: number;
  sampledMessageCount: number;
  processedChunks: number;
  totalChunks: number;
  usedMessageCount: number;
  truncated: boolean;
  model: string | null;
  content: string | null;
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
  question?: string;
  messageCount: number;
  sampledMessageCount: number;
  truncated: boolean;
}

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
    status: row.status as AiAnalysisJobStatus,
    messageCount: row.messageCount,
    sampledMessageCount: row.sampledMessageCount,
    processedChunks: row.processedChunks,
    totalChunks: row.totalChunks,
    usedMessageCount: row.usedMessageCount,
    truncated: row.truncated === 1,
    model: row.model,
    content: row.content,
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
      status: 'queued' as const,
      processedChunks: 0,
      totalChunks: 0,
      usedMessageCount: 0,
      truncated: input.truncated ? 1 : 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.db.insert(aiAnalysisJobs).values(row).execute();
    return fromRow({ ...row, startedAt: null, finishedAt: null, model: null, content: null, error: null });
  }

  async getForOwner(id: string, ownerUserId: string): Promise<AiAnalysisJob | undefined> {
    const rows = await this.db.select().from(aiAnalysisJobs)
      .where(and(eq(aiAnalysisJobs.id, id), eq(aiAnalysisJobs.ownerUserId, ownerUserId))).limit(1);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async claim(id: string): Promise<AiAnalysisJob | undefined> {
    const now: number = nowSeconds();
    const rows = await this.db.update(aiAnalysisJobs)
      .set({ status: 'running', startedAt: now, updatedAt: now, error: null })
      .where(and(eq(aiAnalysisJobs.id, id), eq(aiAnalysisJobs.status, 'queued')))
      .returning();
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async requeueInterrupted(id: string, ownerUserId: string): Promise<AiAnalysisJob | undefined> {
    const rows = await this.db.update(aiAnalysisJobs)
      .set({ status: 'queued', startedAt: null, updatedAt: nowSeconds(), error: null })
      .where(and(
        eq(aiAnalysisJobs.id, id),
        eq(aiAnalysisJobs.ownerUserId, ownerUserId),
        eq(aiAnalysisJobs.status, 'running'),
      ))
      .returning();
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async reportProgress(id: string, processedChunks: number, totalChunks: number): Promise<void> {
    await this.db.update(aiAnalysisJobs).set({ processedChunks, totalChunks, updatedAt: nowSeconds() })
      .where(and(eq(aiAnalysisJobs.id, id), eq(aiAnalysisJobs.status, 'running'))).execute();
  }

  async succeed(id: string, output: {
    content: string; model: string; usedMessageCount: number; truncated: boolean; totalChunks: number;
  }): Promise<void> {
    const now: number = nowSeconds();
    await this.db.update(aiAnalysisJobs).set({
      status: 'succeeded', content: output.content, model: output.model,
      usedMessageCount: output.usedMessageCount, truncated: output.truncated ? 1 : 0,
      processedChunks: output.totalChunks, totalChunks: output.totalChunks,
      finishedAt: now, updatedAt: now,
    }).where(and(eq(aiAnalysisJobs.id, id), eq(aiAnalysisJobs.status, 'running'))).execute();
  }

  async fail(id: string, error: string): Promise<void> {
    const now: number = nowSeconds();
    await this.db.update(aiAnalysisJobs).set({
      status: 'failed', error: error.slice(0, 500), finishedAt: now, updatedAt: now,
    }).where(and(eq(aiAnalysisJobs.id, id), eq(aiAnalysisJobs.status, 'running'))).execute();
  }
}
