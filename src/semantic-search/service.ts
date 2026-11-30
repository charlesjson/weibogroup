import { randomUUID } from 'node:crypto';
import type { SemanticSearchConfig } from '../config.js';
import type { ChatDatabase } from '../db/index.js';
import type { LexicalMessageCandidate, MessageResourceKey } from '../db/repo/messages.js';
import type { SemanticCandidate } from '../db/repo/message-embeddings.js';
import {
  type MessagePage,
  type MessagePageCursor,
  type MessagePageQuery,
  type MessageSearchMode,
  type ParsedSearchQuery,
  type SearchExpression,
} from '../db/types.js';
import { parseSearchQuery } from '../db/utils.js';
import { rootLogger } from '../logger.js';
import { compareMessageId } from '../utils/message-id.js';
import { WorkerRpcUnavailableError, type WorkerRpcClient } from '../worker-rpc/client.js';
import { EmbeddingProviderError, OpenAiEmbeddingClient, type EmbeddingProvider } from './embedding-client.js';

export type SearchFallbackReason =
  | 'not_configured'
  | 'provider_error'
  | 'index_error'
  | 'index_empty'
  | 'no_semantic_terms'
  | 'complex_expression'
  | 'cursor_pinned_lexical';

export interface SearchExecutionMetadata {
  requestedMode: MessageSearchMode;
  appliedMode: MessageSearchMode;
  semanticApplied: boolean;
  fallbackReason: SearchFallbackReason | null;
  embeddingModel: string | null;
  candidateLimit: number | null;
  semanticCandidateCount: number;
  /** True when the ranked result is bounded by the candidate window. */
  candidateSetTruncated: boolean;
}

export interface SemanticSearchStatus {
  enabled: boolean;
  model: string;
  dimensions: number;
  eligible: number;
  ready: number;
  pending: number;
  failed: number;
  coverage: number;
  lastRunAt: number | null;
  lastIndexedCount: number;
  lastError: string | null;
}

export interface SearchMessagesResult {
  page: MessagePage;
  execution: SearchExecutionMetadata | null;
}

export class InvalidSemanticCursorError extends Error {}
export class SemanticSearchUnavailableError extends Error {}

interface RankedCandidate extends MessageResourceKey {
  messageTime: number;
  score: number;
  lexicalScore?: number;
  semanticScore?: number;
}

interface SearchEmbeddingCacheEntry {
  embedding: number[];
  expiresAt: number;
}

/** Keep logs useful without copying provider payloads or search input. */
function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Semantic ranking can broaden a lone plain-text atom, but Boolean OR/NOT
 * changes lexical truth conditions in a way an embedding cannot represent
 * safely. Keep the complete predicate for explicit AND expressions so ranking
 * never returns a row that fails one of its required terms. Legacy whitespace
 * separated text terms remain semantic-broadening input for compatibility.
 */
function semanticFilterExpression(
  expression: SearchExpression,
  allowImplicitTextAnd: boolean,
): { expression?: SearchExpression; unsupported: boolean } {
  if (expression.type === 'atom') {
    return expression.atom.kind === 'text'
      ? { expression: allowImplicitTextAnd ? undefined : expression, unsupported: false }
      : { expression, unsupported: false };
  }
  if (expression.type === 'not' || expression.type === 'or') return { unsupported: true };
  const left: ReturnType<typeof semanticFilterExpression> = semanticFilterExpression(
    expression.left,
    allowImplicitTextAnd,
  );
  const right: ReturnType<typeof semanticFilterExpression> = semanticFilterExpression(
    expression.right,
    allowImplicitTextAnd,
  );
  if (left.unsupported || right.unsupported) return { unsupported: true };
  if (allowImplicitTextAnd) return { unsupported: false };
  // A compound AND still has an exact lexical truth condition. Semantic
  // similarity may rank the eligible rows, but it must never broaden an AND
  // expression (for example `from:user && "keyword"` or `foo AND bar`). Keep
  // the complete tree as the candidate predicate; only a lone text atom is
  // allowed to use semantic similarity as a broadening signal.
  return { expression, unsupported: false };
}

const RRF_K = 60 satisfies number;
const QUERY_CACHE_LIMIT = 100 satisfies number;
const QUERY_CACHE_TTL_MS: number = 5 * 60 * 1000;
const EMBEDDING_REQUEST_MAX_CHARACTERS = 120_000 satisfies number;

function candidateKey(candidate: MessageResourceKey): string {
  return `${candidate.accountId}\0${candidate.groupId}\0${candidate.messageId}`;
}

function roundScore(value: number): number {
  return Math.round(value * 1_000_000_000_000) / 1_000_000_000_000;
}

function compareRankedCandidates(left: RankedCandidate, right: RankedCandidate): number {
  if (left.score !== right.score) return right.score - left.score;
  if (left.messageTime !== right.messageTime) return right.messageTime - left.messageTime;
  const normalizedId: number = compareMessageId(right.messageId, left.messageId);
  if (normalizedId !== 0) return normalizedId;
  const rawId: number = right.messageId.localeCompare(left.messageId);
  if (rawId !== 0) return rawId;
  const account: number = right.accountId.localeCompare(left.accountId);
  return account !== 0 ? account : right.groupId.localeCompare(left.groupId);
}

function combineCandidates(
  lexical: LexicalMessageCandidate[],
  semantic: SemanticCandidate[],
  mode: 'semantic' | 'hybrid',
  config: Pick<SemanticSearchConfig, 'lexicalWeight' | 'semanticWeight'>,
): RankedCandidate[] {
  const candidates = new Map<string, RankedCandidate & { lexicalRank?: number; semanticRank?: number }>();
  lexical.forEach((candidate, index) => {
    const key: string = candidateKey(candidate);
    candidates.set(key, {
      ...candidate,
      score: 0,
      lexicalScore: candidate.lexicalScore,
      lexicalRank: index + 1,
    });
  });
  semantic.forEach((candidate, index) => {
    const key: string = candidateKey(candidate);
    const existing: ReturnType<typeof candidates.get> = candidates.get(key);
    candidates.set(key, {
      ...(existing ?? candidate),
      messageTime: existing?.messageTime ?? candidate.messageTime,
      score: 0,
      lexicalScore: existing?.lexicalScore,
      lexicalRank: existing?.lexicalRank,
      semanticScore: candidate.semanticScore,
      semanticRank: index + 1,
    });
  });

  const weightTotal: number = config.lexicalWeight + config.semanticWeight;
  const lexicalWeight: number = config.lexicalWeight / weightTotal;
  const semanticWeight: number = config.semanticWeight / weightTotal;
  const ranked: RankedCandidate[] = [...candidates.values()].map((candidate): RankedCandidate => {
    const score: number =
      mode === 'semantic'
        ? (candidate.semanticScore ?? -1)
        : (candidate.lexicalRank ? lexicalWeight / (RRF_K + candidate.lexicalRank) : 0) +
          (candidate.semanticRank ? semanticWeight / (RRF_K + candidate.semanticRank) : 0);
    return {
      accountId: candidate.accountId,
      groupId: candidate.groupId,
      messageId: candidate.messageId,
      messageTime: candidate.messageTime,
      score: roundScore(score),
      ...(candidate.lexicalScore !== undefined ? { lexicalScore: candidate.lexicalScore } : {}),
      ...(candidate.semanticScore !== undefined ? { semanticScore: candidate.semanticScore } : {}),
    };
  });
  return ranked.sort(compareRankedCandidates);
}

export class SemanticSearchService {
  private readonly owner: string = `semantic-indexer-${randomUUID()}`;
  private readonly provider?: EmbeddingProvider;
  private readonly queryCache: Map<string, SearchEmbeddingCacheEntry> = new Map();
  private timer?: NodeJS.Timeout;
  private indexRun?: Promise<number>;
  private closed: boolean = false;
  private lastRunAt: number | null = null;
  private lastIndexedCount: number = 0;
  private lastError: string | null = null;

  constructor(
    private readonly db: ChatDatabase,
    readonly config: SemanticSearchConfig,
    provider?: EmbeddingProvider,
    private readonly workerClient?: WorkerRpcClient,
  ) {
    this.provider =
      provider ??
      (config.enabled
        ? new OpenAiEmbeddingClient({
            baseUrl: config.baseUrl,
            apiKey: config.apiKey,
            model: config.model,
            dimensions: config.dimensions,
            timeoutMs: config.requestTimeoutMs,
          })
        : undefined);
  }

  start(): void {
    // When Go analysis-worker is configured via worker.sock, it owns the
    // background embedding indexing loop so viewer stays isolated from batch I/O.
    if (this.workerClient) return;
    if (this.closed || !this.config.enabled || !this.provider || this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.config.pollIntervalMs);
    this.timer.unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.indexRun?.catch(() => undefined);
  }

  private async tick(): Promise<void> {
    if (this.closed) return;
    await this.runIndexBatch();
  }

  async runIndexBatch(): Promise<number> {
    if (this.closed) return 0;
    if (this.workerClient?.isAvailable()) {
      try {
        const res: Awaited<ReturnType<typeof this.workerClient.semanticRun>> =
          await this.workerClient.semanticRun();
        if (res.status) {
          this.lastRunAt = res.status.lastRunAt;
          this.lastIndexedCount = res.status.lastIndexedCount;
          this.lastError = res.status.lastError;
        }
        return res.indexed;
      } catch (error: unknown) {
        if (!(error instanceof WorkerRpcUnavailableError)) {
          const message: string = error instanceof Error ? error.message : String(error);
          this.lastError = message.slice(0, 500);
          rootLogger.warn({ errorType: errorType(error) }, 'go semantic indexer run failed');
          return 0;
        }
      }
    }
    if (this.indexRun) return this.indexRun;
    const run: Promise<number> = this.performIndexBatch();
    this.indexRun = run;
    try {
      return await run;
    } finally {
      if (this.indexRun === run) this.indexRun = undefined;
    }
  }

  private validateEmbedding(embedding: number[] | undefined): number[] {
    if (
      !embedding ||
      embedding.length !== this.config.dimensions ||
      !embedding.every(Number.isFinite) ||
      !embedding.some((value) => value !== 0)
    ) {
      throw new EmbeddingProviderError(
        `provider returned an invalid ${this.config.dimensions}-dimension vector`,
      );
    }
    return embedding;
  }

  private async embedIndexTexts(texts: string[]): Promise<number[][]> {
    if (!this.provider) throw new SemanticSearchUnavailableError('semantic search is not configured');
    const result: number[][] = [];
    let chunk: string[] = [];
    let chunkCharacters: number = 0;
    const flush = async (): Promise<void> => {
      if (chunk.length === 0) return;
      const embeddings: number[][] = await this.provider!.embed(chunk);
      if (embeddings.length !== chunk.length)
        throw new EmbeddingProviderError('embedding batch length mismatch');
      result.push(...embeddings.map((embedding) => this.validateEmbedding(embedding)));
      chunk = [];
      chunkCharacters = 0;
    };
    for (const text of texts) {
      if (chunk.length > 0 && chunkCharacters + text.length > EMBEDDING_REQUEST_MAX_CHARACTERS) await flush();
      chunk.push(text);
      chunkCharacters += text.length;
    }
    await flush();
    return result;
  }

  private async performIndexBatch(): Promise<number> {
    if (!this.config.enabled || !this.provider) return 0;
    this.lastRunAt = Math.floor(Date.now() / 1000);
    try {
      await this.db.messageEmbeddings.reconcilePending(this.config.model, this.config.reconcileLimit);
      const work: Awaited<ReturnType<typeof this.db.messageEmbeddings.claimBatch>> =
        await this.db.messageEmbeddings.claimBatch({
          owner: this.owner,
          model: this.config.model,
          limit: this.config.batchSize,
          leaseSeconds: Math.max(60, Math.ceil(this.config.requestTimeoutMs / 1000) * 2),
        });
      if (work.length === 0) {
        this.lastIndexedCount = 0;
        return 0;
      }
      try {
        const validatedEmbeddings: number[][] = await this.embedIndexTexts(
          work.map((item) => item.content.trim().slice(0, this.config.maxInputCharacters)),
        );
        const completed: number = await this.db.messageEmbeddings.completeBatch(
          this.owner,
          this.config.model,
          work.map((item, index) => ({ work: item, embedding: validatedEmbeddings[index]! })),
        );
        this.lastIndexedCount = completed;
        this.lastError = null;
        return completed;
      } catch (error: unknown) {
        const message: string = error instanceof Error ? error.message : String(error);
        await this.db.messageEmbeddings.failBatch(this.owner, work, message);
        this.lastIndexedCount = 0;
        this.lastError = message.slice(0, 500);
        rootLogger.warn(
          { errorType: errorType(error), count: work.length },
          'semantic embedding batch failed',
        );
        return 0;
      }
    } catch (error: unknown) {
      const message: string = error instanceof Error ? error.message : String(error);
      this.lastIndexedCount = 0;
      this.lastError = message.slice(0, 500);
      rootLogger.warn({ errorType: errorType(error) }, 'semantic indexer tick failed');
      return 0;
    }
  }

  async status(ownerUserId?: string): Promise<SemanticSearchStatus> {
    const stats: Awaited<ReturnType<typeof this.db.messageEmbeddings.stats>> =
      await this.db.messageEmbeddings.stats(this.config.model, ownerUserId);
    let lastRunAt: number | null = this.lastRunAt;
    let lastIndexedCount: number = this.lastIndexedCount;
    let lastError: string | null = this.lastError;
    if (this.workerClient?.isAvailable()) {
      try {
        const remote: Awaited<ReturnType<typeof this.workerClient.semanticStatus>> =
          await this.workerClient.semanticStatus();
        lastRunAt = remote.lastRunAt;
        lastIndexedCount = remote.lastIndexedCount;
        lastError = remote.lastError;
      } catch {
        // Keep local snapshot if worker socket is temporarily restarting.
      }
    }
    return {
      enabled: this.config.enabled,
      model: this.config.model,
      dimensions: this.config.dimensions,
      ...stats,
      coverage: stats.eligible > 0 ? stats.ready / stats.eligible : 0,
      lastRunAt,
      lastIndexedCount,
      lastError,
    };
  }

  async resetIndex(): Promise<number> {
    while (this.indexRun) await this.indexRun;
    if (this.closed) return 0;
    if (this.workerClient?.isAvailable()) {
      try {
        this.queryCache.clear();
        this.lastError = null;
        this.lastIndexedCount = 0;
        const res: Awaited<ReturnType<typeof this.workerClient.semanticReset>> =
          await this.workerClient.semanticReset();
        return res.reset;
      } catch (error: unknown) {
        if (!(error instanceof WorkerRpcUnavailableError)) throw error;
      }
    }
    const resetRun: Promise<number> = (async (): Promise<number> => {
      this.queryCache.clear();
      this.lastError = null;
      this.lastIndexedCount = 0;
      const reset: number = await this.db.messageEmbeddings.reset(this.config.model);
      await this.db.messageEmbeddings.reconcilePending(this.config.model, this.config.reconcileLimit);
      return reset;
    })();
    this.indexRun = resetRun;
    try {
      return await resetRun;
    } finally {
      if (this.indexRun === resetRun) this.indexRun = undefined;
    }
  }

  private cacheEmbedding(text: string, embedding: number[]): number[] {
    const now: number = Date.now();
    this.queryCache.delete(text);
    this.queryCache.set(text, { embedding, expiresAt: now + QUERY_CACHE_TTL_MS });
    while (this.queryCache.size > QUERY_CACHE_LIMIT) {
      const oldest = this.queryCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.queryCache.delete(oldest);
    }
    return embedding;
  }

  private async queryEmbedding(text: string): Promise<number[]> {
    if (!this.provider) throw new SemanticSearchUnavailableError('semantic search is not configured');
    const cached: SearchEmbeddingCacheEntry | undefined = this.queryCache.get(text);
    if (cached && cached.expiresAt > Date.now()) {
      this.queryCache.delete(text);
      this.queryCache.set(text, cached);
      return cached.embedding;
    }
    if (cached) this.queryCache.delete(text);
    const [embedding]: number[][] = await this.provider.embed([
      text.slice(0, this.config.maxInputCharacters),
    ]);
    return this.cacheEmbedding(text, this.validateEmbedding(embedding));
  }

  private lexicalResult(
    page: MessagePage,
    requestedMode: MessageSearchMode,
    fallbackReason: SearchFallbackReason | null,
  ): SearchMessagesResult {
    const relevance: { _lexicalScore?: unknown; _searchMode: string }[] = page.messages.map((row) => ({
      ...row,
      _searchMode: 'lexical',
      ...('_searchScore' in row ? { _lexicalScore: row._searchScore } : {}),
    }));
    const nextCursor: MessagePageCursor | undefined =
      page.nextCursor && page.nextCursor.relevance !== undefined
        ? { ...page.nextCursor, searchMode: 'lexical' as const }
        : page.nextCursor;
    return {
      page: { messages: relevance, nextCursor },
      execution: {
        requestedMode,
        appliedMode: 'lexical',
        semanticApplied: false,
        fallbackReason,
        embeddingModel: null,
        candidateLimit: null,
        semanticCandidateCount: 0,
        candidateSetTruncated: false,
      },
    };
  }

  private async fallbackLexical(
    query: MessagePageQuery,
    requestedMode: MessageSearchMode,
    reason: SearchFallbackReason,
    cause?: unknown,
  ): Promise<SearchMessagesResult> {
    const fields: {
      requestedMode: MessageSearchMode;
      fallbackReason: SearchFallbackReason;
      errorType?: string;
    } = {
      requestedMode,
      fallbackReason: reason,
      ...(cause !== undefined ? { errorType: errorType(cause) } : {}),
    };
    if (reason === 'provider_error' || reason === 'index_error') {
      rootLogger.warn(fields, 'semantic search falling back to lexical');
    } else {
      // Expected configuration/capability fallbacks are useful when debug
      // logging is enabled, but should not create an info-level line per query.
      rootLogger.debug(fields, 'semantic search falling back to lexical');
    }
    return this.lexicalResult(await this.db.messages.listMessagesPage(query), requestedMode, reason);
  }

  async searchMessages(
    query: MessagePageQuery,
    requestedMode: MessageSearchMode,
  ): Promise<SearchMessagesResult> {
    if (!query.search?.trim()) {
      return { page: await this.db.messages.listMessagesPage(query), execution: null };
    }
    if (query.sort !== 'relevance' || requestedMode === 'lexical') {
      return this.lexicalResult(await this.db.messages.listMessagesPage(query), requestedMode, null);
    }

    const cursorMode: MessageSearchMode | undefined = query.cursor?.searchMode;
    if (cursorMode === 'lexical') {
      return this.fallbackLexical(query, requestedMode, 'cursor_pinned_lexical');
    }
    if (cursorMode !== undefined && cursorMode !== requestedMode) {
      throw new InvalidSemanticCursorError('search cursor mode does not match the requested mode');
    }
    if (query.cursor?.embeddingModel !== undefined && query.cursor.embeddingModel !== this.config.model) {
      throw new InvalidSemanticCursorError(
        'search cursor embedding model no longer matches the server configuration',
      );
    }
    if (!this.config.enabled || !this.provider) {
      if (cursorMode) throw new SemanticSearchUnavailableError('semantic search is no longer configured');
      return this.fallbackLexical(query, requestedMode, 'not_configured');
    }

    const parsed: ParsedSearchQuery = parseSearchQuery(query.search);
    const semanticText: string = parsed.positiveTextTerms.join(' ').trim();
    if (!semanticText) {
      if (cursorMode) throw new InvalidSemanticCursorError('semantic cursor has no semantic query terms');
      return this.fallbackLexical(query, requestedMode, 'no_semantic_terms');
    }
    const allowImplicitTextAnd: boolean =
      !parsed.hasExplicitOperators && parsed.senderTerms.length === 0 && parsed.mediaTypeFilters.length === 0;
    const semanticFilters: ReturnType<typeof semanticFilterExpression> = semanticFilterExpression(
      parsed.expression,
      allowImplicitTextAnd,
    );
    if (semanticFilters.unsupported) {
      if (cursorMode)
        throw new InvalidSemanticCursorError('semantic cursor cannot continue a complex Boolean expression');
      return this.fallbackLexical(query, requestedMode, 'complex_expression');
    }

    let embedding: number[];
    try {
      embedding = await this.queryEmbedding(semanticText);
    } catch (error: unknown) {
      if (cursorMode) {
        throw new SemanticSearchUnavailableError(error instanceof Error ? error.message : String(error));
      }
      return this.fallbackLexical(query, requestedMode, 'provider_error', error);
    }

    const candidateLimit: number = Math.max(this.config.candidateLimit, Math.min(query.limit + 1, 1000));
    // Fetch one look-ahead row so an exact candidate limit can be distinguished
    // from a candidate set that was cut off by the configured bound. The extra
    // row is never exposed as a guarantee of full-archive pagination.
    const candidateFetchLimit: number = candidateLimit + 1;
    let semanticCandidates: SemanticCandidate[];
    let lexicalCandidates: LexicalMessageCandidate[];
    try {
      [semanticCandidates, lexicalCandidates] = await Promise.all([
        this.db.messageEmbeddings.searchCandidates({
          ownerUserId: query.ownerUserId,
          accountId: query.accountId,
          groupId: query.groupId,
          senderUid: query.senderUid,
          senderTerms: parsed.positiveSenderTerms,
          ...(semanticFilters.expression ? { searchExpression: semanticFilters.expression } : {}),
          fromTs: query.fromTs,
          toTs: query.toTs,
          model: this.config.model,
          embedding,
          limit: candidateFetchLimit,
        }),
        requestedMode === 'hybrid'
          ? this.db.messages.listLexicalSearchCandidates(query, candidateFetchLimit)
          : Promise.resolve([]),
      ]);
    } catch (error: unknown) {
      if (cursorMode) {
        throw new SemanticSearchUnavailableError(error instanceof Error ? error.message : String(error));
      }
      rootLogger.warn(
        {
          requestedMode,
          errorType: errorType(error),
        },
        'semantic candidate query failed',
      );
      return this.fallbackLexical(query, requestedMode, 'index_error', error);
    }
    if (semanticCandidates.length === 0 && !cursorMode) {
      return this.fallbackLexical(query, requestedMode, 'index_empty');
    }

    const candidateSetTruncated: boolean =
      semanticCandidates.length > candidateLimit || lexicalCandidates.length > candidateLimit;
    const boundedSemanticCandidates: SemanticCandidate[] = semanticCandidates.slice(0, candidateLimit);
    const boundedLexicalCandidates: LexicalMessageCandidate[] = lexicalCandidates.slice(0, candidateLimit);
    const ranked: RankedCandidate[] = combineCandidates(
      boundedLexicalCandidates,
      boundedSemanticCandidates,
      requestedMode,
      this.config,
    );
    const cursor: MessagePageCursor | undefined = query.cursor;
    const afterCursor: RankedCandidate[] =
      cursor?.relevance !== undefined
        ? ranked.filter(
            (candidate) =>
              compareRankedCandidates(candidate, {
                accountId: cursor.accountId,
                groupId: cursor.groupId,
                messageId: cursor.messageId,
                messageTime: cursor.messageTime,
                score: cursor.relevance!,
              }) > 0,
          )
        : ranked;
    const pageCandidates: RankedCandidate[] = afterCursor.slice(0, query.limit);
    const messages: Record<string, unknown>[] = await this.db.messages.getMessagesByKeys(
      pageCandidates,
      query.ownerUserId,
    );
    const scoreByKey: Map<string, RankedCandidate> = new Map(
      pageCandidates.map((candidate) => [candidateKey(candidate), candidate]),
    );
    const pageRows: {
      _searchMode: 'semantic' | 'hybrid';
      _searchScore: number;
      _lexicalScore: number | undefined;
      _semanticScore: number | undefined;
    }[] = messages.map((row) => {
      const score: RankedCandidate | undefined = scoreByKey.get(
        candidateKey({
          accountId: String(row.accountId),
          groupId: String(row.groupId),
          messageId: String(row.messageId),
        }),
      );
      return {
        ...row,
        _searchMode: requestedMode,
        _searchScore: score?.score ?? 0,
        _lexicalScore: score?.lexicalScore,
        _semanticScore: score?.semanticScore,
      };
    });
    const hasMore: boolean = afterCursor.length > pageCandidates.length;
    const last: RankedCandidate | undefined = pageCandidates.at(-1);
    const nextCursor: MessagePageCursor | undefined =
      hasMore && last
        ? {
            accountId: last.accountId,
            groupId: last.groupId,
            messageId: last.messageId,
            messageTime: last.messageTime,
            relevance: last.score,
            searchMode: requestedMode,
            embeddingModel: this.config.model,
          }
        : undefined;
    return {
      page: { messages: pageRows, nextCursor },
      execution: {
        requestedMode,
        appliedMode: requestedMode,
        semanticApplied: true,
        fallbackReason: null,
        embeddingModel: this.config.model,
        candidateLimit,
        semanticCandidateCount: boundedSemanticCandidates.length,
        candidateSetTruncated,
      },
    };
  }
}
