import { and, asc, desc, eq, gt, gte, inArray, isNull, like, lt, lte, notExists, or, sql, type SQL } from 'drizzle-orm';
import { classifyMessage } from '../weibo/classifier.js';
import { compareMessageId } from '../utils/message-id.js';
import {
  accounts,
  crawlSessions,
  alertEvents,
  groupMembers,
  groups,
  historyJobs,
  keywordHitDeliveries,
  keywordHits,
  keywordAlerts,
  messageAssets,
  messages,
  proxyCache,
  telegramBots,
  telegramRoutes,
  telegramJobs,
  userProfiles,
  users,
} from './schema.js';
import { ChatDatabaseUsers } from './users.js';
import {
  mapCrawlSessionRow,
  mapHistoryJobRow,
  type CachedAsset,
  type CrawlSessionRecord,
  type GapRecord,
  type GroupRealtimeState,
  type HistoryJobRecord,
  type HistoryJobStatus,
  type MessageContextQuery,
  type MessageQuery,
  type MessageWindowQuery,
  type StoredAccount,
  type StoredAsset,
  type StoredMessage,
  type StoredUser,
} from './types.js';
import { nowEpochSql } from './shared.js';

export class ChatDatabaseRecords extends ChatDatabaseUsers {
  private escapeLikePattern(value: string): string {
    return value.replace(/[%_\\]/g, '\\$&');
  }

  async upsertUser(user: StoredUser): Promise<void> {
    await this.db
      .insert(users)
      .values({
        accountId: user.accountId,
        uid: user.uid,
        screenName: user.screenName ?? null,
        profileUrl: user.profileUrl ?? null,
        avatarUrl: user.avatarUrl ?? null,
        rawJson: JSON.stringify(user.rawJson),
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [users.accountId, users.uid],
        set: {
          screenName: sql`coalesce(excluded.screen_name, users.screen_name)`,
          profileUrl: sql`coalesce(excluded.profile_url, users.profile_url)`,
          avatarUrl: sql`coalesce(excluded.avatar_url, users.avatar_url)`,
          rawJson: sql`excluded.raw_json`,
          updatedAt: nowEpochSql,
        },
      })
      .execute();
  }

  async upsertMessage(message: StoredMessage): Promise<{ changed: boolean; inserted: boolean }> {
    const classification = classifyMessage(message);
    const isSystem = message.isSystem ?? classification.isSystem;
    const messageKind = message.messageKind ?? classification.messageKind;
    const result = await this.db
      .insert(messages)
      .values({
        accountId: message.accountId,
        groupId: message.groupId,
        messageId: message.messageId,
        messageTime: message.messageTime ?? null,
        senderUid: message.senderUid ?? null,
        senderName: message.senderName ?? null,
        content: message.content ?? null,
        messageType: message.messageType ?? null,
        subType: message.subType ?? null,
        mediaType: message.mediaType ?? null,
        recallStatus: message.recallStatus ?? null,
        isSystem: isSystem ? 1 : 0,
        messageKind,
        rawJson: JSON.stringify(message.rawJson),
        insertedAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [messages.accountId, messages.groupId, messages.messageId],
        set: {
          messageTime: sql`excluded.message_time`,
          senderUid: sql`excluded.sender_uid`,
          senderName: sql`excluded.sender_name`,
          content: sql`excluded.content`,
          messageType: sql`excluded.message_type`,
          subType: sql`excluded.sub_type`,
          mediaType: sql`excluded.media_type`,
          recallStatus: sql`excluded.recall_status`,
          isSystem: sql`excluded.is_system`,
          messageKind: sql`excluded.message_kind`,
          rawJson: sql`excluded.raw_json`,
          updatedAt: nowEpochSql,
        },
        setWhere: sql`
          coalesce(${messages.messageTime}::text, '__null__') <> coalesce(excluded.message_time::text, '__null__')
          OR coalesce(${messages.senderUid}::text, '__null__') <> coalesce(excluded.sender_uid::text, '__null__')
          OR coalesce(${messages.senderName}::text, '__null__') <> coalesce(excluded.sender_name::text, '__null__')
          OR coalesce(${messages.content}::text, '__null__') <> coalesce(excluded.content::text, '__null__')
          OR coalesce(${messages.messageType}::text, '__null__') <> coalesce(excluded.message_type::text, '__null__')
          OR coalesce(${messages.subType}::text, '__null__') <> coalesce(excluded.sub_type::text, '__null__')
          OR coalesce(${messages.mediaType}::text, '__null__') <> coalesce(excluded.media_type::text, '__null__')
          OR coalesce(${messages.recallStatus}::text, '__null__') <> coalesce(excluded.recall_status::text, '__null__')
          OR coalesce(${messages.isSystem}::text, '__null__') <> coalesce(excluded.is_system::text, '__null__')
          OR coalesce(${messages.messageKind}::text, '__null__') <> coalesce(excluded.message_kind::text, '__null__')
          OR coalesce(${messages.rawJson}::text, '__null__') <> coalesce(excluded.raw_json::text, '__null__')
        `,
      })
      .returning({ inserted: sql<boolean>`xmax = 0` })
      .execute();

    const row = result[0];
    return {
      changed: Boolean(row),
      inserted: Boolean(row?.inserted),
    };
  }

  async listBrokenFidAssets(): Promise<Array<{ accountId: string; groupId: string; messageId: string; assetKey: string }>> {
    return this.db
      .select({
        accountId: messageAssets.accountId,
        groupId: messageAssets.groupId,
        messageId: messageAssets.messageId,
        assetKey: messageAssets.assetKey,
      })
      .from(messageAssets)
      .where(and(eq(messageAssets.assetType, 'fid'), or(isNull(messageAssets.url), eq(messageAssets.url, ''))))
      .orderBy(desc(messageAssets.messageId))
      .execute();
  }

  async getCachedAsset(cacheKey: string): Promise<CachedAsset | undefined> {
    const now = Math.floor(Date.now() / 1000);
    const row = await this.first(this.db
      .select({ contentType: proxyCache.contentType, data: proxyCache.data, expiresAt: proxyCache.expiresAt })
      .from(proxyCache)
      .where(and(eq(proxyCache.cacheKey, cacheKey), gt(proxyCache.expiresAt, now)))
      .limit(1));
    if (!row) return undefined;
    return { contentType: row.contentType, data: row.data as Buffer, expiresAt: row.expiresAt * 1000 };
  }

  async setCachedAsset(cacheKey: string, entry: CachedAsset): Promise<void> {
    await this.db
      .insert(proxyCache)
      .values({
        cacheKey,
        contentType: entry.contentType,
        data: entry.data,
        expiresAt: Math.floor(entry.expiresAt / 1000),
      })
      .onConflictDoUpdate({
        target: proxyCache.cacheKey,
        set: {
          contentType: sql`excluded.content_type`,
          data: sql`excluded.data`,
          expiresAt: sql`excluded.expires_at`,
        },
      })
      .execute();
  }

  async evictExpiredCachedAssets(): Promise<number> {
    const now = Math.floor(Date.now() / 1000);
    const result = await this.db.delete(proxyCache).where(lte(proxyCache.expiresAt, now)).execute();
    return Number(result.rowCount || 0);
  }

  async upsertAsset(asset: StoredAsset): Promise<void> {
    await this.db
      .insert(messageAssets)
      .values({
        accountId: asset.accountId,
        groupId: asset.groupId,
        messageId: asset.messageId,
        assetType: asset.assetType,
        assetKey: asset.assetKey,
        url: asset.url ?? null,
        title: asset.title ?? null,
        rawJson: asset.rawJson == null ? null : JSON.stringify(asset.rawJson),
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [messageAssets.accountId, messageAssets.groupId, messageAssets.messageId, messageAssets.assetType, messageAssets.assetKey],
        set: {
          url: sql`coalesce(excluded.url, message_assets.url)`,
          title: sql`coalesce(excluded.title, message_assets.title)`,
          rawJson: sql`coalesce(excluded.raw_json, message_assets.raw_json)`,
          updatedAt: nowEpochSql,
        },
        setWhere: sql`
          coalesce(${messageAssets.url}::text, '__null__') <> coalesce(excluded.url::text, '__null__')
          OR coalesce(${messageAssets.title}::text, '__null__') <> coalesce(excluded.title::text, '__null__')
          OR coalesce(${messageAssets.rawJson}::text, '__null__') <> coalesce(excluded.raw_json::text, '__null__')
        `,
      })
      .execute();
  }

  async latestSession(accountId: string, groupId: string): Promise<CrawlSessionRecord | undefined> {
    const row = await this.first(this.db
      .select()
      .from(crawlSessions)
      .where(and(eq(crawlSessions.accountId, accountId), eq(crawlSessions.groupId, groupId)))
      .orderBy(desc(crawlSessions.createdAt), desc(crawlSessions.id))
      .limit(1));
    return mapCrawlSessionRow(row as unknown as Record<string, unknown> | undefined);
  }

  async newestMessageId(accountId: string, groupId: string): Promise<string | undefined> {
    const row = await this.first(this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0)))
      .orderBy(desc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} DESC`)
      .limit(1));
    return row?.messageId;
  }

  async updateState(accountId: string, groupId: string, patch: { oldestMid?: string; lastHistoryAt?: number; lastPollAt?: number }): Promise<void> {
    let session = await this.latestSession(accountId, groupId);
    if (!session) {
      // No crawl session exists yet — auto-bootstrap one so the cursor state
      // persists across restarts.  This happens when the history crawler or
      // polling loop runs before a session has been explicitly created.
      const newestMid = await this.newestMessageId(accountId, groupId);
      const oldestMid = patch.oldestMid ?? (await this.oldestMessageId(accountId, groupId));
      session = await this.createSession(accountId, groupId, newestMid ?? '0', oldestMid ?? newestMid ?? '0');
    }
    const now = Math.floor(Date.now() / 1000);

    const sessionOldest =
      patch.oldestMid != null && compareMessageId(patch.oldestMid, session.sessionOldest) < 0
        ? patch.oldestMid
        : undefined;

    if (sessionOldest == null && patch.lastHistoryAt == null && patch.lastPollAt == null) return;

    await this.db
      .update(crawlSessions)
      .set({
        ...(sessionOldest != null ? { sessionOldest } : {}),
        ...(patch.lastHistoryAt != null ? { lastHistoryAt: patch.lastHistoryAt } : {}),
        ...(patch.lastPollAt != null ? { lastPollAt: patch.lastPollAt } : {}),
        updatedAt: now,
      })
      .where(eq(crawlSessions.id, session.id))
      .execute();
  }

  async getState(accountId: string, groupId: string): Promise<{ newestMid?: string; oldestMid?: string; lastPollAt?: number; lastHistoryAt?: number }> {
    const session = await this.latestSession(accountId, groupId);
    if (!session) return {};
    return {
      newestMid: session.sessionNewest,
      oldestMid: session.sessionOldest,
      lastPollAt: session.lastPollAt,
      lastHistoryAt: session.lastHistoryAt,
    };
  }

  async sealGap(sessionId: number): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .update(crawlSessions)
      .set({ gapFilledAt: now, updatedAt: now })
      .where(eq(crawlSessions.id, sessionId))
      .execute();
  }

  async pruneOldSessions(accountId: string, groupId: string, keepCount = 10): Promise<void> {
    const sessions = await this.listSessions(accountId, groupId);
    if (sessions.length <= keepCount) return;
    const candidates = sessions.slice(0, sessions.length - keepCount);
    const idsToDelete = candidates
      .filter((s) => s.gapFilledAt != null)
      .map((s) => s.id);
    if (idsToDelete.length === 0) return;
    await this.db.delete(crawlSessions).where(inArray(crawlSessions.id, idsToDelete)).execute();
  }

  async getActiveHistoryJob(accountId: string, groupId: string): Promise<HistoryJobRecord | undefined> {
    const row = await this.first(this.db
      .select()
      .from(historyJobs)
      .where(
        and(
          eq(historyJobs.accountId, accountId),
          eq(historyJobs.groupId, groupId),
          inArray(historyJobs.status, ['queued', 'running']),
        ),
      )
      .orderBy(desc(historyJobs.createdAt), desc(historyJobs.id))
      .limit(1));
    return mapHistoryJobRow(row as unknown as Record<string, unknown> | undefined);
  }

  async enqueueHistoryJob(accountId: string, groupId: string, requestCount: number, requestedPages = 1): Promise<HistoryJobRecord> {
    const now = Math.floor(Date.now() / 1000);
    const existing = await this.getActiveHistoryJob(accountId, groupId);
    if (existing) return existing;

    const cursorMid = (await this.oldestMessageId(accountId, groupId)) || '0';
    const [inserted] = await this.db
      .insert(historyJobs)
      .values({
        accountId,
        groupId,
        status: 'queued',
        requestCount,
        requestedPages,
        fetchedCount: 0,
        savedCount: 0,
        exhausted: 0,
        cursorMid,
        error: null,
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        updatedAt: now,
      })
      .returning({ id: historyJobs.id });

    return await this.getHistoryJob(Number(inserted.id)) as HistoryJobRecord;
  }

  async claimNextHistoryJob(accountId: string): Promise<HistoryJobRecord | undefined> {
    const now = Math.floor(Date.now() / 1000);
    const result = await this.db.execute(sql`
      UPDATE history_jobs
      SET
        status = 'running',
        started_at = coalesce(started_at, ${now}),
        finished_at = NULL,
        error = NULL,
        updated_at = ${now}
      WHERE id = (
        SELECT id
        FROM history_jobs
        WHERE account_id = ${accountId}
          AND status = 'queued'
        ORDER BY
          CASE WHEN job_kind = 'catchup' THEN 0 ELSE 1 END,
          created_at ASC,
          id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      RETURNING id
    `);
    const jobId = (result.rows[0] as { id?: number } | undefined)?.id;
    return jobId != null ? await this.getHistoryJob(Number(jobId)) : undefined;
  }

  async completeHistoryJob(
    id: number,
    patch: { fetchedCount: number; savedCount: number; exhausted: boolean; cursorMid?: string; error?: string },
  ): Promise<HistoryJobRecord | undefined> {
    const now = Math.floor(Date.now() / 1000);
    const status = patch.error ? 'failed' : 'succeeded';
    await this.db
      .update(historyJobs)
      .set({
        status,
        fetchedCount: patch.fetchedCount,
        savedCount: patch.savedCount,
        exhausted: patch.exhausted ? 1 : 0,
        cursorMid: patch.cursorMid ?? null,
        error: patch.error ?? null,
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(historyJobs.id, id))
      .execute();
    return this.getHistoryJob(id);
  }

  async failHistoryJob(id: number, error: string): Promise<HistoryJobRecord | undefined> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .update(historyJobs)
      .set({ status: 'failed', error, finishedAt: now, updatedAt: now })
      .where(eq(historyJobs.id, id))
      .execute();
    return this.getHistoryJob(id);
  }

  async getHistoryJob(id: number): Promise<HistoryJobRecord | undefined> {
    const row = await this.first(this.db
      .select()
      .from(historyJobs)
      .where(eq(historyJobs.id, id))
      .limit(1));
    return mapHistoryJobRow(row as unknown as Record<string, unknown> | undefined);
  }

  async listRecentHistoryJobs(sinceUpdatedAt?: number): Promise<HistoryJobRecord[]> {
    const rows = await this.db
      .select()
      .from(historyJobs)
      .where(gt(historyJobs.updatedAt, sinceUpdatedAt ?? 0))
      .orderBy(asc(historyJobs.updatedAt), asc(historyJobs.id))
      .execute();
    return rows
      .map((row) => mapHistoryJobRow(row as unknown as Record<string, unknown>))
      .filter((row): row is HistoryJobRecord => Boolean(row));
  }

  async updateHistoryJobCursor(id: number, cursorMid: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .update(historyJobs)
      .set({ cursorMid, updatedAt: now })
      .where(eq(historyJobs.id, id))
      .execute();
  }

  async resetRunningJobs(accountId: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .update(historyJobs)
      .set({ status: 'queued', startedAt: null, updatedAt: now })
      .where(and(eq(historyJobs.accountId, accountId), eq(historyJobs.status, 'running')))
      .execute();
  }

  async createSession(accountId: string, groupId: string, sessionNewest: string, sessionOldest: string): Promise<CrawlSessionRecord> {
    const now = Math.floor(Date.now() / 1000);
    const prev = await this.latestSession(accountId, groupId);
    const gapFilledAt = (!prev || compareMessageId(sessionOldest, prev.sessionNewest) <= 0) ? now : null;

    const [inserted] = await this.db
      .insert(crawlSessions)
      .values({ accountId, groupId, sessionNewest, sessionOldest, gapFilledAt, createdAt: now, updatedAt: now })
      .returning();
    const session = mapCrawlSessionRow(inserted as unknown as Record<string, unknown>) as CrawlSessionRecord;
    await this.pruneOldSessions(accountId, groupId);
    return session;
  }

  async updateSessionOldest(sessionId: number, sessionOldest: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .update(crawlSessions)
      .set({ sessionOldest, updatedAt: now })
      .where(eq(crawlSessions.id, sessionId))
      .execute();
  }

  async listSessions(accountId: string, groupId: string): Promise<CrawlSessionRecord[]> {
    const rows = await this.db
      .select()
      .from(crawlSessions)
      .where(and(eq(crawlSessions.accountId, accountId), eq(crawlSessions.groupId, groupId)))
      .orderBy(asc(crawlSessions.createdAt), asc(crawlSessions.id))
      .execute();
    return rows
      .map((row) => mapCrawlSessionRow(row as unknown as Record<string, unknown>))
      .filter((row): row is CrawlSessionRecord => Boolean(row));
  }

  async findGaps(accountId: string, groupId: string): Promise<GapRecord[]> {
    const sessions = await this.listSessions(accountId, groupId);
    const gaps: GapRecord[] = [];
    for (let i = 1; i < sessions.length; i++) {
      if (sessions[i].gapFilledAt == null) {
        gaps.push({
          sessionId: sessions[i].id,
          cursorMid: sessions[i].sessionOldest,
          targetMid: sessions[i - 1].sessionNewest,
        });
      }
    }
    return gaps;
  }

  async enqueueCatchupJob(opts: {
    accountId: string;
    groupId: string;
    cursorMid: string;
    targetMid: string;
    sessionId: number;
    requestCount: number;
  }): Promise<HistoryJobRecord> {
    const existing = await this.getActiveCatchupJobForSession(opts.sessionId);
    if (existing) return existing;

    const now = Math.floor(Date.now() / 1000);
    const [inserted] = await this.db
      .insert(historyJobs)
      .values({
        accountId: opts.accountId,
        groupId: opts.groupId,
        status: 'queued',
        jobKind: 'catchup',
        requestCount: opts.requestCount,
        requestedPages: 0,
        fetchedCount: 0,
        savedCount: 0,
        exhausted: 0,
        cursorMid: opts.cursorMid,
        targetMid: opts.targetMid,
        sessionId: opts.sessionId,
        error: null,
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        updatedAt: now,
      })
      .returning({ id: historyJobs.id });
    return await this.getHistoryJob(Number(inserted.id)) as HistoryJobRecord;
  }

  async getActiveCatchupJobForSession(sessionId: number): Promise<HistoryJobRecord | undefined> {
    const row = await this.first(this.db
      .select()
      .from(historyJobs)
      .where(
        and(
          eq(historyJobs.sessionId, sessionId),
          inArray(historyJobs.status, ['queued', 'running']),
        ),
      )
      .limit(1));
    return mapHistoryJobRow(row as unknown as Record<string, unknown> | undefined);
  }

  async exportMessages(opts: {
    accountId: string;
    groupId: string;
    from?: number;
    to?: number;
  }): Promise<Array<{ messageId: string; messageTime: number | null; senderUid: string | null; senderName: string | null; content: string | null; messageKind: string }>> {
    const conditions: (SQL<unknown> | undefined)[] = [
      eq(messages.isDeleted, 0),
      eq(messages.accountId, opts.accountId),
      eq(messages.groupId, opts.groupId),
    ];
    if (opts.from != null) conditions.push(gte(messages.messageTime, opts.from));
    if (opts.to != null) conditions.push(lte(messages.messageTime, opts.to));
    const rows = await this.db
      .select({
        messageId: messages.messageId,
        messageTime: messages.messageTime,
        senderUid: messages.senderUid,
        senderName: sql<string | null>`coalesce(${messages.senderName}, ${users.screenName})`,
        content: messages.content,
        messageKind: messages.messageKind,
      })
      .from(messages)
      .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)))
      .where(and(...conditions))
      .orderBy(asc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} ASC`)
      .execute();
    return rows.map((row) => ({
      messageId: String(row.messageId),
      messageTime: row.messageTime != null ? Number(row.messageTime) : null,
      senderUid: row.senderUid != null ? String(row.senderUid) : null,
      senderName: row.senderName != null ? String(row.senderName) : null,
      content: row.content != null ? String(row.content) : null,
      messageKind: String(row.messageKind),
    }));
  }

  async findFirstMessageInRange(accountId: string, groupId: string, fromTs: number, toTs: number): Promise<string | undefined> {
    const row = await this.first(this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(
        eq(messages.accountId, accountId),
        eq(messages.groupId, groupId),
        eq(messages.isDeleted, 0),
        gte(messages.messageTime, fromTs),
        lte(messages.messageTime, toTs),
      ))
      .orderBy(asc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} ASC`)
      .limit(1));
    return row?.messageId;
  }

  async getKeywordTimeSeries(
    keyword: string,
    period: 'daily' | 'weekly' | 'monthly',
    accountId?: string,
    groupId?: string,
  ): Promise<Array<{ label: string; count: number }>> {
    const bucket = period === 'daily'
      ? sql<string>`to_char(to_timestamp(${keywordHits.messageTime}), 'YYYY-MM-DD')`
      : period === 'weekly'
        ? sql<string>`to_char(to_timestamp(${keywordHits.messageTime}), 'IYYY-"W"IW')`
        : sql<string>`to_char(to_timestamp(${keywordHits.messageTime}), 'YYYY-MM')`;
    const cnt = sql<number>`count(*)`;
    const conditions: (SQL<unknown> | undefined)[] = [
      eq(keywordHits.keyword, keyword),
    ];
    if (accountId) conditions.push(eq(keywordHits.accountId, accountId));
    if (groupId) conditions.push(eq(keywordHits.groupId, groupId));
    const rows = await this.db
      .select({ label: bucket, count: cnt })
      .from(keywordHits)
      .where(and(...conditions))
      .groupBy(bucket)
      .orderBy(asc(bucket))
      .execute();
    const mapped = rows
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
    if (mapped.length > 0) return mapped;

    const fallbackBucket = period === 'daily'
      ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM-DD')`
      : period === 'weekly'
        ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'IYYY-"W"IW')`
        : sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM')`;
    const pattern = `%${keyword.replace(/[%_\\]/g, '\\$&')}%`;
    const fallbackConditions: (SQL<unknown> | undefined)[] = [
      eq(messages.isDeleted, 0),
      sql`${messages.content} LIKE ${pattern} ESCAPE '\\'`,
    ];
    if (accountId) fallbackConditions.push(eq(messages.accountId, accountId));
    if (groupId) fallbackConditions.push(eq(messages.groupId, groupId));
    const fallbackRows = await this.db
      .select({ label: fallbackBucket, count: cnt })
      .from(messages)
      .where(and(...fallbackConditions))
      .groupBy(fallbackBucket)
      .orderBy(asc(fallbackBucket))
      .execute();
    return fallbackRows
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
  }

  async listHistoryJobsAdmin(opts: {
    accountId?: string;
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ jobs: Array<HistoryJobRecord & { groupName?: string; accountLabel?: string }>; total: number }> {
    const lim = Math.min(opts.limit ?? 50, 200);
    const off = opts.offset ?? 0;
    const conditions: (SQL<unknown> | undefined)[] = [];
    if (opts.accountId) conditions.push(eq(historyJobs.accountId, opts.accountId));
    if (opts.status && opts.status !== 'all') conditions.push(eq(historyJobs.status, opts.status as HistoryJobStatus));
    const where = conditions.length ? and(...conditions) : undefined;
    const cnt = sql<number>`count(*)`;
    const totalRow = await this.first(this.db.select({ cnt }).from(historyJobs).where(where).limit(1));
    const total = Number(totalRow?.cnt ?? 0);
    const rows = await this.db
      .select({
        id: historyJobs.id,
        accountId: historyJobs.accountId,
        groupId: historyJobs.groupId,
        status: historyJobs.status,
        jobKind: historyJobs.jobKind,
        requestCount: historyJobs.requestCount,
        requestedPages: historyJobs.requestedPages,
        fetchedCount: historyJobs.fetchedCount,
        savedCount: historyJobs.savedCount,
        exhausted: historyJobs.exhausted,
        cursorMid: historyJobs.cursorMid,
        targetMid: historyJobs.targetMid,
        sessionId: historyJobs.sessionId,
        error: historyJobs.error,
        createdAt: historyJobs.createdAt,
        startedAt: historyJobs.startedAt,
        finishedAt: historyJobs.finishedAt,
        updatedAt: historyJobs.updatedAt,
        groupName: groups.name,
        accountLabel: sql<string | null>`coalesce(${accounts.screenName}, ${accounts.label}, ${historyJobs.accountId})`,
      })
      .from(historyJobs)
      .leftJoin(groups, and(eq(groups.accountId, historyJobs.accountId), eq(groups.groupId, historyJobs.groupId)))
      .leftJoin(accounts, eq(accounts.accountId, historyJobs.accountId))
      .where(where)
      .orderBy(desc(historyJobs.createdAt), desc(historyJobs.id))
      .limit(lim)
      .offset(off)
      .execute();
    const jobs = rows
      .map((row) => {
        const base = mapHistoryJobRow(row as unknown as Record<string, unknown>);
        if (!base) return null;
        return {
          ...base,
          groupName: (row as { groupName?: string | null }).groupName ?? undefined,
          accountLabel: (row as { accountLabel?: string | null }).accountLabel ?? undefined,
        };
      })
      .filter((j): j is NonNullable<typeof j> => j !== null);
    return { jobs, total };
  }

  async getMessageTimeSeries(
    period: 'daily' | 'weekly' | 'monthly',
    accountId?: string,
    groupId?: string,
  ): Promise<Array<{ label: string; count: number }>> {
    const bucket = period === 'daily'
      ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM-DD')`
      : period === 'weekly'
        ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'IYYY-"W"IW')`
        : sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM')`;
    const cnt = sql<number>`count(*)`;
    const conditions: (SQL<unknown> | undefined)[] = [eq(messages.isDeleted, 0)];
    if (accountId) conditions.push(eq(messages.accountId, accountId));
    if (groupId) conditions.push(eq(messages.groupId, groupId));
    const rows = await this.db
      .select({ label: bucket, count: cnt })
      .from(messages)
      .where(and(...conditions))
      .groupBy(bucket)
      .orderBy(asc(bucket))
      .execute();
    return rows
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
  }

  async getAdminStats(): Promise<{ trackedGroups: number; totalMessages: number; scrapedUsers: number; totalMembers: number }> {
    const cnt = sql<number>`count(*)`;
    const trackedGroups = await this.first(this.db.select({ cnt }).from(groups).where(eq(groups.tracked, 1)).limit(1));
    const totalMessages = await this.first(this.db.select({ cnt }).from(messages).where(eq(messages.isDeleted, 0)).limit(1));
    const scrapedUsers = await this.first(this.db.select({ cnt }).from(userProfiles).limit(1));
    const totalMembers = await this.first(this.db.select({ cnt }).from(groupMembers).limit(1));
    return {
      trackedGroups: Number(trackedGroups?.cnt ?? 0),
      totalMessages: Number(totalMessages?.cnt ?? 0),
      scrapedUsers: Number(scrapedUsers?.cnt ?? 0),
      totalMembers: Number(totalMembers?.cnt ?? 0),
    };
  }

  async getUserMessageStats(accountId: string, groupId?: string): Promise<Array<{
    uid: string | null;
    screenName: string | null;
    msgCount: number;
    lastMessageTime: number | null;
  }>> {
    const base = and(
      eq(messages.isDeleted, 0),
      eq(messages.accountId, accountId),
      ...(groupId ? [eq(messages.groupId, groupId)] : []),
    );
    const rows = await this.db
      .select({
        uid: messages.senderUid,
        screenName: sql<string | null>`coalesce(max(${users.screenName}::text), max(${messages.senderName}::text))`,
        msgCount: sql<number>`count(*)::int`,
        lastMessageTime: sql<number | null>`max(${messages.messageTime})`,
      })
      .from(messages)
      .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)))
      .where(base)
      .groupBy(messages.senderUid)
      .orderBy(sql`count(*) DESC`)
      .limit(200)
      .execute();
    return rows;
  }

  async oldestMessageId(accountId: string, groupId: string): Promise<string | undefined> {
    const row = await this.first(this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0)))
      .orderBy(asc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} ASC`)
      .limit(1));
    return row?.messageId;
  }

  async listMessages(query: MessageQuery): Promise<Array<Record<string, unknown>>> {
    const conditions: (SQL<unknown> | undefined)[] = [eq(messages.isDeleted, 0)];
    if (query.accountId) conditions.push(eq(messages.accountId, query.accountId));
    if (query.groupId) conditions.push(eq(messages.groupId, query.groupId));
    if (query.senderUid) conditions.push(eq(messages.senderUid, query.senderUid));
    if (query.search?.trim()) {
      const parsed = this.parseSearchQuery(query.search);
      for (const senderTerm of parsed.senderTerms) {
        const senderPattern = `%${this.escapeLikePattern(senderTerm)}%`;
        const senderSubq = this.db
          .select({ uid: users.uid })
          .from(users)
          .where(sql`${users.screenName} LIKE ${senderPattern} ESCAPE '\\'`);
        conditions.push(or(
          sql`${messages.senderName} LIKE ${senderPattern} ESCAPE '\\'`,
          inArray(messages.senderUid, senderSubq),
        ));
      }
      for (const textTerm of parsed.textTerms) {
        const textPattern = `%${this.escapeLikePattern(textTerm)}%`;
        conditions.push(or(
          sql`${messages.content} LIKE ${textPattern} ESCAPE '\\'`,
          sql`${messages.senderName} LIKE ${textPattern} ESCAPE '\\'`,
          sql`${messages.senderUid} LIKE ${textPattern} ESCAPE '\\'`,
        ));
      }
    }

    const selected = this.db
      .select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(desc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} DESC`)
      .limit(query.limit)
      .as('selected');

    const rows = await this.db
      .select({
        accountId: selected.accountId,
        groupId: selected.groupId,
        groupName: groups.name,
        messageId: selected.messageId,
        messageTime: selected.messageTime,
        senderUid: selected.senderUid,
        senderName: sql<string | null>`coalesce(${selected.senderName}, ${users.screenName})`,
        senderAvatarUrl: users.avatarUrl,
        senderProfileUrl: users.profileUrl,
        content: selected.content,
        messageType: selected.messageType,
        subType: selected.subType,
        mediaType: selected.mediaType,
        recallStatus: selected.recallStatus,
        isSystem: selected.isSystem,
        messageKind: selected.messageKind,
        rawJson: selected.rawJson,
      })
      .from(selected)
      .leftJoin(groups, and(eq(groups.accountId, selected.accountId), eq(groups.groupId, selected.groupId)))
      .leftJoin(users, and(eq(users.accountId, selected.accountId), eq(users.uid, selected.senderUid)))
      .orderBy(asc(selected.messageTime), sql`${this.messageIdOrderExpr(selected.messageId)} ASC`)
      .execute() as Array<Record<string, unknown>>;

    return this.hydrateMessageRows(rows);
  }

  async messageContext(query: MessageContextQuery): Promise<Array<Record<string, unknown>>> {
    const before = Math.max(0, query.before ?? 30);
    const after = Math.max(0, query.after ?? 30);
    const target = await this.first(this.db
      .select({
        accountId: messages.accountId,
        groupId: messages.groupId,
        messageId: messages.messageId,
        messageTime: messages.messageTime,
      })
      .from(messages)
      .where(and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.messageId, query.messageId)))
      .limit(1));
    if (!target) return [];

    const t = target.messageTime ?? 0;
    const mid = query.messageId;
    const base = and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.isDeleted, 0))!;

    const older = (await this.queryMessages(
      and(base, or(
        lt(messages.messageTime, t),
        and(eq(messages.messageTime, t), lte(this.messageIdOrderExpr(messages.messageId), this.messageIdOrderExpr(mid))),
      ))!,
      true, before + 1,
    )).reverse();

    const newer = await this.queryMessages(
      and(base, or(
        gt(messages.messageTime, t),
        and(eq(messages.messageTime, t), gt(this.messageIdOrderExpr(messages.messageId), this.messageIdOrderExpr(mid))),
      ))!,
      false, after,
    );

    const deduped = new Map<string, Record<string, unknown>>();
    for (const row of [...older, ...newer]) deduped.set(this.messageKey(row), row);
    return this.hydrateMessageRows([...deduped.values()].sort((a, b) => {
      const timeA = Number(a.messageTime || 0);
      const timeB = Number(b.messageTime || 0);
      if (timeA !== timeB) return timeA - timeB;
      return compareMessageId(String(a.messageId), String(b.messageId));
    }));
  }

  async messageWindow(query: MessageWindowQuery): Promise<Array<Record<string, unknown>>> {
    const limit = Math.max(1, query.limit);
    const base = and(
      eq(messages.accountId, query.accountId),
      eq(messages.groupId, query.groupId),
      eq(messages.isDeleted, 0),
      ...(query.senderUid ? [eq(messages.senderUid, query.senderUid)] : []),
    )!;

    const cursorWhere = and(
      eq(messages.accountId, query.accountId),
      eq(messages.groupId, query.groupId),
      eq(messages.messageId, query.beforeMessageId || query.afterMessageId || ''),
      ...(query.senderUid ? [eq(messages.senderUid, query.senderUid)] : []),
    );

    if (query.beforeMessageId) {
      const cursor = await this.first(this.db
        .select({ messageTime: messages.messageTime })
        .from(messages)
        .where(cursorWhere)
        .limit(1));
      if (!cursor) return [];
      const t = cursor.messageTime ?? 0;
      return this.hydrateMessageRows((await this.queryMessages(
        and(base, or(
          lt(messages.messageTime, t),
          and(eq(messages.messageTime, t), lt(this.messageIdOrderExpr(messages.messageId), this.messageIdOrderExpr(query.beforeMessageId))),
        ))!,
        true, limit,
      )).reverse());
    }

    if (query.afterMessageId) {
      const cursor = await this.first(this.db
        .select({ messageTime: messages.messageTime })
        .from(messages)
        .where(cursorWhere)
        .limit(1));
      if (!cursor) return [];
      const t = cursor.messageTime ?? 0;
      return this.hydrateMessageRows(await this.queryMessages(
        and(base, or(
          gt(messages.messageTime, t),
          and(eq(messages.messageTime, t), gt(this.messageIdOrderExpr(messages.messageId), this.messageIdOrderExpr(query.afterMessageId))),
        ))!,
        false, limit,
      ));
    }

    return this.hydrateMessageRows((await this.queryMessages(base, true, limit)).reverse());
  }

  async deleteMessages(accountId: string, groupId?: string): Promise<number> {
    const messageWhere = groupId
      ? and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0))
      : and(eq(messages.accountId, accountId), eq(messages.isDeleted, 0));
    const result = await this.db
      .update(messages)
      .set({ isDeleted: 1, updatedAt: nowEpochSql })
      .where(messageWhere)
      .execute();
    return Number(result.rowCount ?? 0);
  }

  async pruneNonGroupConversations(accountId: string): Promise<number> {
    const untracked = await this.db
      .select({ accountId: groups.accountId, groupId: groups.groupId, rawJson: groups.rawJson })
      .from(groups)
      .where(and(
        eq(groups.accountId, accountId),
        eq(groups.tracked, 0),
        notExists(
          this.db
            .select({ one: sql<number>`1` })
            .from(messages)
            .where(and(eq(messages.accountId, groups.accountId), eq(messages.groupId, groups.groupId), eq(messages.isDeleted, 0))),
        ),
      ))
      .execute();

    // Filter out type-2 groups (non-group conversations) in JS and collect IDs
    const toDelete: Array<{ accountId: string; groupId: string }> = [];
    for (const row of untracked) {
      const raw = row.rawJson ? this.safeParseJson(row.rawJson) : undefined;
      const type = typeof raw === 'object' && raw !== null && 'type' in raw ? Number((raw as { type?: unknown }).type) : undefined;
      if (type === 2) continue;
      toDelete.push(row);
    }
    if (toDelete.length === 0) return 0;

    // Batch delete with a single IN clause
    const tuples = sql.join(
      toDelete.map((g) => sql`(${g.accountId}, ${g.groupId})`),
      sql`, `,
    );
    const result = await this.db
      .delete(groups)
      .where(sql`(${groups.accountId}, ${groups.groupId}) IN (${tuples})`)
      .execute();
    return Number(result.rowCount || 0);
  }

  // ── Keyword alerts ─────────────────────────────────────────────────────────

  async getEnabledKeywords(): Promise<string[]> {
    const rows = await this.db
      .select({ keyword: keywordAlerts.keyword })
      .from(keywordAlerts)
      .where(eq(keywordAlerts.enabled, 1))
      .execute();
    return rows.map((r) => r.keyword);
  }

  async recordKeywordHits(entries: Array<{
    accountId: string;
    groupId: string;
    messageId: string;
    keyword: string;
    messageTime?: number;
    senderUid?: string;
    senderName?: string;
  }>): Promise<Map<string, number>> {
    const hitIds = new Map<string, number>();
    if (entries.length === 0) return hitIds;

    // Batch-insert all entries in a single query to avoid N+1 round-trips
    const rows = await this.db
      .insert(keywordHits)
      .values(
        entries.map((entry) => ({
          accountId: entry.accountId,
          groupId: entry.groupId,
          messageId: entry.messageId,
          keyword: entry.keyword,
          messageTime: entry.messageTime ?? null,
          senderUid: entry.senderUid ?? null,
          senderName: entry.senderName ?? null,
          createdAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })),
      )
      .onConflictDoUpdate({
        target: [keywordHits.accountId, keywordHits.groupId, keywordHits.messageId, keywordHits.keyword],
        set: {
          messageTime: sql`coalesce(excluded.message_time, ${keywordHits.messageTime})`,
          senderUid: sql`coalesce(excluded.sender_uid, ${keywordHits.senderUid})`,
          senderName: sql`coalesce(excluded.sender_name, ${keywordHits.senderName})`,
          updatedAt: nowEpochSql,
        },
      })
      .returning({ id: keywordHits.id, keyword: keywordHits.keyword, messageId: keywordHits.messageId })
      .execute();

    for (const row of rows) {
      hitIds.set(`${row.messageId}\0${row.keyword}`, Number(row.id));
    }

    return hitIds;
  }

  async upsertKeywordHitDelivery(entry: {
    hitId: number;
    botId: number;
    botLabel: string;
    source: string;
    targetCount: number;
    successCount: number;
    failureCount: number;
    lastError?: string;
  }): Promise<void> {
    await this.db
      .insert(keywordHitDeliveries)
      .values({
        hitId: entry.hitId,
        botId: entry.botId,
        botLabel: entry.botLabel,
        source: entry.source,
        targetCount: entry.targetCount,
        successCount: entry.successCount,
        failureCount: entry.failureCount,
        lastError: entry.lastError ?? null,
        createdAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [keywordHitDeliveries.hitId, keywordHitDeliveries.botId],
        set: {
          source: sql`excluded.source`,
          targetCount: sql`excluded.target_count`,
          successCount: sql`excluded.success_count`,
          failureCount: sql`excluded.failure_count`,
          lastError: sql`excluded.last_error`,
          updatedAt: nowEpochSql,
        },
      })
      .execute();
  }

  async listKeywordAlerts(): Promise<Array<{
    id: number;
    keyword: string;
    enabled: number;
    createdAt: number;
    updatedAt: number;
    hitCount: number;
    lastHitAt: number | null;
  }>> {
    return this.db
      .select({
        id: keywordAlerts.id,
        keyword: keywordAlerts.keyword,
        enabled: keywordAlerts.enabled,
        createdAt: keywordAlerts.createdAt,
        updatedAt: keywordAlerts.updatedAt,
        hitCount: sql<number>`count(${keywordHits.id})::int`,
        lastHitAt: sql<number | null>`max(${keywordHits.messageTime})`,
      })
      .from(keywordAlerts)
      .leftJoin(keywordHits, eq(keywordHits.keyword, keywordAlerts.keyword))
      .groupBy(
        keywordAlerts.id,
        keywordAlerts.keyword,
        keywordAlerts.enabled,
        keywordAlerts.createdAt,
        keywordAlerts.updatedAt,
      )
      .orderBy(asc(keywordAlerts.createdAt))
      .execute();
  }

  async addKeywordAlert(keyword: string): Promise<{ id: number; keyword: string }> {
    const existing = await this.db
      .select({ id: keywordAlerts.id })
      .from(keywordAlerts)
      .where(eq(keywordAlerts.keyword, keyword))
      .execute();
    if (existing.length > 0) {
      throw new Error(`关键词 "${keyword}" 已存在`);
    }
    const result = await this.db
      .insert(keywordAlerts)
      .values({ keyword, enabled: 1, createdAt: nowEpochSql, updatedAt: nowEpochSql })
      .returning({ id: keywordAlerts.id, keyword: keywordAlerts.keyword })
      .execute();
    return result[0];
  }

  async deleteKeywordAlert(id: number): Promise<void> {
    await this.db.delete(keywordAlerts).where(eq(keywordAlerts.id, id)).execute();
  }

  async setKeywordEnabled(id: number, enabled: boolean): Promise<void> {
    await this.db
      .update(keywordAlerts)
      .set({ enabled: enabled ? 1 : 0, updatedAt: nowEpochSql })
      .where(eq(keywordAlerts.id, id))
      .execute();
  }

  // ── Telegram bots ─────────────────────────────────────────────────────────

  async listEnabledTelegramBots(): Promise<Array<{
    id: number;
    label: string;
    botToken: string;
    enabled: number;
    proxyType: string;
    proxyHost: string;
    proxyPort: number;
    proxyUsername: string;
    proxyPassword: string;
  }>> {
    const rows = await this.db
      .select({
        id: telegramBots.id,
        label: telegramBots.label,
        botToken: telegramBots.botToken,
        enabled: telegramBots.enabled,
        proxyType: telegramBots.proxyType,
        proxyHost: telegramBots.proxyHost,
        proxyPort: telegramBots.proxyPort,
        proxyUsername: telegramBots.proxyUsername,
        proxyPassword: telegramBots.proxyPassword,
      })
      .from(telegramBots)
      .where(eq(telegramBots.enabled, 1))
      .execute();
    return rows;
  }

  async listTelegramBots(): Promise<Array<{
    id: number;
    label: string;
    botToken: string;
    chatId: string;
    enabled: number;
    proxyType: string;
    proxyHost: string;
    proxyPort: number;
    proxyUsername: string;
    createdAt: number;
    updatedAt: number;
  }>> {
    return this.db
      .select({
        id: telegramBots.id,
        label: telegramBots.label,
        botToken: telegramBots.botToken,
        chatId: telegramBots.chatId,
        enabled: telegramBots.enabled,
        proxyType: telegramBots.proxyType,
        proxyHost: telegramBots.proxyHost,
        proxyPort: telegramBots.proxyPort,
        proxyUsername: telegramBots.proxyUsername,
        createdAt: telegramBots.createdAt,
        updatedAt: telegramBots.updatedAt,
      })
      .from(telegramBots)
      .orderBy(asc(telegramBots.createdAt))
      .execute();
  }

  async upsertTelegramBot(bot: {
    id?: number;
    label: string;
    botToken: string;
    chatId?: string;
    enabled?: boolean;
    proxyType?: string;
    proxyHost?: string;
    proxyPort?: number;
    proxyUsername?: string;
    proxyPassword?: string;
  }): Promise<{ id: number }> {
    const now = nowEpochSql;
    if (bot.id != null) {
      const update: Record<string, unknown> = { label: bot.label, updatedAt: now };
      if (bot.botToken) update.botToken = bot.botToken;
      if (bot.chatId !== undefined) update.chatId = bot.chatId;
      if (bot.enabled !== undefined) update.enabled = bot.enabled ? 1 : 0;
      if (bot.proxyType !== undefined) update.proxyType = bot.proxyType;
      if (bot.proxyHost !== undefined) update.proxyHost = bot.proxyHost;
      if (bot.proxyPort !== undefined) update.proxyPort = bot.proxyPort;
      if (bot.proxyUsername !== undefined) update.proxyUsername = bot.proxyUsername;
      if (bot.proxyPassword !== undefined) update.proxyPassword = bot.proxyPassword;
      await this.db.update(telegramBots).set(update).where(eq(telegramBots.id, bot.id)).execute();
      return { id: bot.id };
    }
    const result = await this.db
      .insert(telegramBots)
      .values({
        label: bot.label,
        botToken: bot.botToken,
        chatId: bot.chatId || '',
        enabled: bot.enabled === false ? 0 : 1,
        proxyType: bot.proxyType || '',
        proxyHost: bot.proxyHost || '',
        proxyPort: bot.proxyPort || 0,
        proxyUsername: bot.proxyUsername || '',
        proxyPassword: bot.proxyPassword || '',
        targetChats: '',
        keywords: '',
        messageTemplate: '',
        filterAccounts: '',
        filterGroups: '',
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: telegramBots.id })
      .execute();
    return result[0];
  }

  async getTelegramBotById(id: number): Promise<{
    id: number;
    label: string;
    botToken: string;
    chatId: string;
    enabled: number;
    proxyType: string;
    proxyHost: string;
    proxyPort: number;
    proxyUsername: string;
    proxyPassword: string;
    createdAt: number;
    updatedAt: number;
  } | undefined> {
    const rows = await this.db
      .select({
        id: telegramBots.id,
        label: telegramBots.label,
        botToken: telegramBots.botToken,
        chatId: telegramBots.chatId,
        enabled: telegramBots.enabled,
        proxyType: telegramBots.proxyType,
        proxyHost: telegramBots.proxyHost,
        proxyPort: telegramBots.proxyPort,
        proxyUsername: telegramBots.proxyUsername,
        proxyPassword: telegramBots.proxyPassword,
        createdAt: telegramBots.createdAt,
        updatedAt: telegramBots.updatedAt,
      })
      .from(telegramBots)
      .where(eq(telegramBots.id, id))
      .execute();
    return rows[0];
  }

  async deleteTelegramBot(id: number): Promise<void> {
    await this.db.delete(telegramBots).where(eq(telegramBots.id, id)).execute();
  }

  async setTelegramBotEnabled(id: number, enabled: boolean): Promise<void> {
    await this.db
      .update(telegramBots)
      .set({ enabled: enabled ? 1 : 0, updatedAt: nowEpochSql })
      .where(eq(telegramBots.id, id))
      .execute();
  }

  // ── Telegram routes ───────────────────────────────────────────────────────

  async listEnabledTelegramRoutes(): Promise<Array<{
    id: number;
    botId: number;
    label: string;
    targetChats: string;
    keywords: string;
    messageTemplate: string;
    filterAccounts: string;
    filterGroups: string;
    filterSenderUids: string;
    filterSenderNames: string;
    commandManaged: number;
  }>> {
    return this.db
      .select({
        id: telegramRoutes.id,
        botId: telegramRoutes.botId,
        label: telegramRoutes.label,
        targetChats: telegramRoutes.targetChats,
        keywords: telegramRoutes.keywords,
        messageTemplate: telegramRoutes.messageTemplate,
        filterAccounts: telegramRoutes.filterAccounts,
        filterGroups: telegramRoutes.filterGroups,
        filterSenderUids: telegramRoutes.filterSenderUids,
        filterSenderNames: telegramRoutes.filterSenderNames,
        commandManaged: telegramRoutes.commandManaged,
      })
      .from(telegramRoutes)
      .innerJoin(telegramBots, eq(telegramBots.id, telegramRoutes.botId))
      .where(and(eq(telegramRoutes.enabled, 1), eq(telegramBots.enabled, 1)))
      .orderBy(asc(telegramRoutes.createdAt))
      .execute();
  }

  async listTelegramRoutes(): Promise<Array<{
    id: number;
    botId: number;
    label: string;
    targetChats: string;
    keywords: string;
    messageTemplate: string;
    enabled: number;
    filterAccounts: string;
    filterGroups: string;
    filterSenderUids: string;
    filterSenderNames: string;
    commandManaged: number;
    createdAt: number;
    updatedAt: number;
  }>> {
    return this.db
      .select({
        id: telegramRoutes.id,
        botId: telegramRoutes.botId,
        label: telegramRoutes.label,
        targetChats: telegramRoutes.targetChats,
        keywords: telegramRoutes.keywords,
        messageTemplate: telegramRoutes.messageTemplate,
        enabled: telegramRoutes.enabled,
        filterAccounts: telegramRoutes.filterAccounts,
        filterGroups: telegramRoutes.filterGroups,
        filterSenderUids: telegramRoutes.filterSenderUids,
        filterSenderNames: telegramRoutes.filterSenderNames,
        commandManaged: telegramRoutes.commandManaged,
        createdAt: telegramRoutes.createdAt,
        updatedAt: telegramRoutes.updatedAt,
      })
      .from(telegramRoutes)
      .orderBy(asc(telegramRoutes.createdAt))
      .execute();
  }

  async createTelegramRoute(route: {
    botId: number;
    label: string;
    targetChats: string;
    keywords?: string;
    messageTemplate?: string;
    enabled?: boolean;
    filterAccounts?: string;
    filterGroups?: string;
    filterSenderUids?: string;
    filterSenderNames?: string;
    commandManaged?: boolean;
  }): Promise<{ id: number }> {
    const result = await this.db
      .insert(telegramRoutes)
      .values({
        botId: route.botId,
        label: route.label,
        targetChats: route.targetChats,
        keywords: route.keywords || '',
        messageTemplate: route.messageTemplate || '',
        enabled: route.enabled === false ? 0 : 1,
        filterAccounts: route.filterAccounts || '',
        filterGroups: route.filterGroups || '',
        filterSenderUids: route.filterSenderUids || '',
        filterSenderNames: route.filterSenderNames || '',
        commandManaged: route.commandManaged ? 1 : 0,
        createdAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .returning({ id: telegramRoutes.id })
      .execute();
    return result[0];
  }

  async updateTelegramRoute(route: {
    id: number;
    botId?: number;
    label?: string;
    targetChats?: string;
    keywords?: string;
    messageTemplate?: string;
    enabled?: boolean;
    filterAccounts?: string;
    filterGroups?: string;
    filterSenderUids?: string;
    filterSenderNames?: string;
    commandManaged?: boolean;
  }): Promise<void> {
    const update: Record<string, unknown> = { updatedAt: nowEpochSql };
    if (route.botId !== undefined) update.botId = route.botId;
    if (route.label !== undefined) update.label = route.label;
    if (route.targetChats !== undefined) update.targetChats = route.targetChats;
    if (route.keywords !== undefined) update.keywords = route.keywords;
    if (route.messageTemplate !== undefined) update.messageTemplate = route.messageTemplate;
    if (route.enabled !== undefined) update.enabled = route.enabled ? 1 : 0;
    if (route.filterAccounts !== undefined) update.filterAccounts = route.filterAccounts;
    if (route.filterGroups !== undefined) update.filterGroups = route.filterGroups;
    if (route.filterSenderUids !== undefined) update.filterSenderUids = route.filterSenderUids;
    if (route.filterSenderNames !== undefined) update.filterSenderNames = route.filterSenderNames;
    if (route.commandManaged !== undefined) update.commandManaged = route.commandManaged ? 1 : 0;
    await this.db.update(telegramRoutes).set(update).where(eq(telegramRoutes.id, route.id)).execute();
  }

  async deleteTelegramRoute(id: number): Promise<void> {
    await this.db.delete(telegramRoutes).where(eq(telegramRoutes.id, id)).execute();
  }

  async getCommandManagedTelegramRoute(botId: number): Promise<{
    id: number;
    botId: number;
    keywords: string;
  } | undefined> {
    const rows = await this.db
      .select({
        id: telegramRoutes.id,
        botId: telegramRoutes.botId,
        keywords: telegramRoutes.keywords,
      })
      .from(telegramRoutes)
      .where(and(eq(telegramRoutes.botId, botId), eq(telegramRoutes.commandManaged, 1)))
      .orderBy(asc(telegramRoutes.createdAt))
      .limit(1)
      .execute();
    return rows[0];
  }

  async ensureCommandManagedTelegramRoute(botId: number, label = '默认规则'): Promise<number> {
    const existing = await this.getCommandManagedTelegramRoute(botId);
    if (existing) return existing.id;
    const result = await this.createTelegramRoute({
      botId,
      label,
      targetChats: '',
      commandManaged: true,
    });
    return result.id;
  }

  // ── alert_events ────────────────────────────────────────────────────────────

  async insertAlertEvent(event: {
    accountId: string;
    groupId: string;
    messageId: string;
    source: string;
    payloadJson: string;
  }): Promise<void> {
    await this.db
      .insert(alertEvents)
      .values({
        accountId: event.accountId,
        groupId: event.groupId,
        messageId: event.messageId,
        source: event.source,
        payloadJson: event.payloadJson,
        status: 'pending',
        createdAt: nowEpochSql,
      })
      .onConflictDoNothing()
      .execute();
  }

  async backfillAlertEventsFromMessages(limit: number): Promise<number> {
    const result = await this.pool.query(
      `
        INSERT INTO alert_events (
          account_id,
          group_id,
          message_id,
          source,
          payload_json,
          status,
          created_at
        )
        SELECT
          m.account_id,
          m.group_id,
          m.message_id,
          'weibo-collector',
          json_build_object(
            'content', m.content,
            'senderUid', m.sender_uid,
            'senderName', coalesce(m.sender_name, u.screen_name),
            'messageTime', m.message_time,
            'groupName', g.name
          )::text,
          'pending',
          m.inserted_at
        FROM messages m
        LEFT JOIN alert_events ae
          ON ae.account_id = m.account_id
         AND ae.group_id = m.group_id
         AND ae.message_id = m.message_id
        LEFT JOIN groups g
          ON g.account_id = m.account_id
         AND g.group_id = m.group_id
        LEFT JOIN users u
          ON u.account_id = m.account_id
         AND u.uid = m.sender_uid
        WHERE ae.id IS NULL
          AND coalesce(m.is_deleted, 0) = 0
        ORDER BY m.inserted_at
        LIMIT $1
        ON CONFLICT DO NOTHING
      `,
      [limit],
    );
    return result.rowCount ?? 0;
  }

  async claimPendingAlertEvents(limit: number): Promise<Array<{
    id: number;
    accountId: string;
    groupId: string;
    messageId: string;
    source: string;
    payloadJson: string;
  }>> {
    const staleEpoch = sql`${nowEpochSql} - 300`;
    const claimed = await this.db
      .update(alertEvents)
      .set({ status: 'processing', claimedAt: nowEpochSql })
      .where(
        sql`id IN (
          SELECT id
          FROM ${alertEvents}
          WHERE status = 'pending'
             OR (status = 'processing' AND claimed_at IS NOT NULL AND claimed_at <= ${staleEpoch})
          ORDER BY id
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )`,
      )
      .returning({
        id: alertEvents.id,
        accountId: alertEvents.accountId,
        groupId: alertEvents.groupId,
        messageId: alertEvents.messageId,
        source: alertEvents.source,
        payloadJson: alertEvents.payloadJson,
      })
      .execute();
    return claimed;
  }

  async markAlertEventDone(id: number): Promise<void> {
    await this.db
      .update(alertEvents)
      .set({ status: 'done', processedAt: nowEpochSql })
      .where(eq(alertEvents.id, id))
      .execute();
  }

  async markAlertEventDead(id: number, error: string): Promise<void> {
    await this.db
      .update(alertEvents)
      .set({ status: 'dead', processedAt: nowEpochSql, error })
      .where(eq(alertEvents.id, id))
      .execute();
  }

  // ── telegram_jobs ───────────────────────────────────────────────────────────

  async insertTelegramJobs(jobs: Array<{
    alertEventId: number;
    routeId: number;
    botId: number;
    targetChat: string;
    keywords: string[];
    keywordHitIds: number[];
    alertJson: string;
    template?: string;
  }>): Promise<void> {
    if (jobs.length === 0) return;
    const now = nowEpochSql;
    await this.db
      .insert(telegramJobs)
      .values(
        jobs.map((j) => ({
          alertEventId: j.alertEventId,
          routeId: j.routeId,
          botId: j.botId,
          targetChat: j.targetChat,
          keywords: j.keywords,
          keywordHitIds: j.keywordHitIds,
          alertJson: j.alertJson,
          template: j.template,
          status: 'queued',
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .onConflictDoNothing({
        target: [telegramJobs.alertEventId, telegramJobs.routeId, telegramJobs.targetChat],
      })
      .execute();
  }

  async claimTelegramJobs(limit: number): Promise<Array<{
    id: number;
    routeId: number | null;
    botId: number;
    targetChat: string;
    keywords: string[];
    keywordHitIds: number[];
    alertJson: string;
    template: string | null;
    attempts: number;
  }>> {
    const staleEpoch = sql`${nowEpochSql} - 900`;
    const claimed = await this.db
      .update(telegramJobs)
      .set({ status: 'sending', claimedAt: nowEpochSql })
      .where(
        sql`id IN (
          SELECT id FROM ${telegramJobs}
          WHERE (
              status IN ('queued', 'failed')
              AND (next_retry_at IS NULL OR next_retry_at <= ${nowEpochSql})
            )
             OR (
              status = 'sending'
              AND claimed_at IS NOT NULL
              AND claimed_at <= ${staleEpoch}
            )
          ORDER BY created_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )`,
      )
      .returning({
        id: telegramJobs.id,
        routeId: telegramJobs.routeId,
        botId: telegramJobs.botId,
        targetChat: telegramJobs.targetChat,
        keywords: telegramJobs.keywords,
        keywordHitIds: telegramJobs.keywordHitIds,
        alertJson: telegramJobs.alertJson,
        template: telegramJobs.template,
        attempts: telegramJobs.attempts,
      })
      .execute();
    return claimed;
  }

  async markTelegramJobSent(id: number): Promise<void> {
    await this.db
      .update(telegramJobs)
      .set({ status: 'sent', sentAt: nowEpochSql, nextRetryAt: null, lastError: null, updatedAt: nowEpochSql })
      .where(eq(telegramJobs.id, id))
      .execute();
  }

  async markTelegramJobFailed(id: number, error: string, nextRetryDelaySec: number): Promise<void> {
    const now = nowEpochSql;
    await this.db
      .update(telegramJobs)
      .set({
        status: 'failed',
        attempts: sql`${telegramJobs.attempts} + 1`,
        nextRetryAt: sql`${now} + ${nextRetryDelaySec}`,
        lastError: error,
        updatedAt: now,
      })
      .where(eq(telegramJobs.id, id))
      .execute();
  }

  async markTelegramJobDead(id: number, error: string): Promise<void> {
    await this.db
      .update(telegramJobs)
      .set({ status: 'dead', lastError: error, updatedAt: nowEpochSql })
      .where(eq(telegramJobs.id, id))
      .execute();
  }

  async cancelBotTelegramJobs(botId: number): Promise<void> {
    await this.db
      .update(telegramJobs)
      .set({ status: 'cancelled', updatedAt: nowEpochSql })
      .where(and(eq(telegramJobs.botId, botId), sql`status IN ('queued', 'failed')`))
      .execute();
  }

  async listRecentTelegramJobs(limit: number): Promise<Array<{
    id: number;
    routeId: number | null;
    routeLabel: string | null;
    botId: number;
    botLabel: string | null;
    targetChat: string;
    status: string;
    attempts: number;
    lastError: string | null;
    createdAt: number;
    updatedAt: number;
    sentAt: number | null;
    alertJson: string;
  }>> {
    return this.db
      .select({
        id: telegramJobs.id,
        routeId: telegramJobs.routeId,
        routeLabel: telegramRoutes.label,
        botId: telegramJobs.botId,
        botLabel: telegramBots.label,
        targetChat: telegramJobs.targetChat,
        status: telegramJobs.status,
        attempts: telegramJobs.attempts,
        lastError: telegramJobs.lastError,
        createdAt: telegramJobs.createdAt,
        updatedAt: telegramJobs.updatedAt,
        sentAt: telegramJobs.sentAt,
        alertJson: telegramJobs.alertJson,
      })
      .from(telegramJobs)
      .leftJoin(telegramRoutes, eq(telegramRoutes.id, telegramJobs.routeId))
      .leftJoin(telegramBots, eq(telegramBots.id, telegramJobs.botId))
      .orderBy(desc(telegramJobs.createdAt), desc(telegramJobs.id))
      .limit(limit)
      .execute();
  }
}
