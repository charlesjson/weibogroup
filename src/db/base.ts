import { join } from 'node:path';
import { and, asc, desc, eq, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { newDb } from 'pg-mem';
import { Pool } from 'pg';
import {
  groups,
  messageAssets,
  messages,
  users,
} from '../schema.js';
import * as schema from '../schema.js';
import type { ParsedSearchQuery } from './types.js';

export abstract class ChatDatabaseBase {
  protected readonly pool: Pool;
  protected readonly db: NodePgDatabase<typeof schema>;

  constructor(url: string) {
    if (url === ':memory:') {
      const memoryDb = newDb();
      const adapter = memoryDb.adapters.createPg();
      this.pool = new adapter.Pool() as unknown as Pool;
    } else {
      this.pool = new Pool({ connectionString: url });
    }
    this.db = drizzle(this.pool, { schema });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  protected async bootstrap(): Promise<void> {
    const migrationsFolder = join(__dirname, '..', '..', 'drizzle-pg');
    await migrate(this.db, { migrationsFolder });
  }

  protected async first<T>(query: { execute(): Promise<T[]> }): Promise<T | undefined> {
    const rows = await query.execute();
    return rows[0];
  }

  protected async assetsForRows(rows: Array<Record<string, unknown>>): Promise<Map<string, Array<Record<string, unknown>>>> {
    const grouped = new Map<string, Array<Record<string, unknown>>>();
    const chunkSize = 150;
    for (let start = 0; start < rows.length; start += chunkSize) {
      const chunk = rows.slice(start, start + chunkSize);
      const conditions = chunk.map((row) =>
        and(
          eq(messageAssets.accountId, String(row.accountId)),
          eq(messageAssets.groupId, String(row.groupId)),
          eq(messageAssets.messageId, String(row.messageId)),
        )!
      );
      const assets = this.db
        .select({
          accountId: messageAssets.accountId,
          groupId: messageAssets.groupId,
          messageId: messageAssets.messageId,
          assetType: messageAssets.assetType,
          assetKey: messageAssets.assetKey,
          url: messageAssets.url,
          title: messageAssets.title,
        })
        .from(messageAssets)
        .where(or(...conditions))
        .orderBy(asc(messageAssets.assetType), asc(messageAssets.id))
        .execute() as Promise<Array<Record<string, unknown>>>;
      const chunkAssets = await assets;
      for (const asset of chunkAssets) {
        const key = this.messageKey(asset);
        const bucket = grouped.get(key) ?? [];
        bucket.push(asset);
        grouped.set(key, bucket);
      }
    }
    return grouped;
  }

  protected async queryMessages(where: SQL<unknown>, orderDesc: boolean, limit: number): Promise<Array<Record<string, unknown>>> {
    const order = orderDesc
      ? [desc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} DESC`]
      : [asc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} ASC`];
    return this.db
      .select({
        accountId: messages.accountId,
        groupId: messages.groupId,
        groupName: groups.name,
        messageId: messages.messageId,
        messageTime: messages.messageTime,
        senderUid: messages.senderUid,
        senderName: sql<string | null>`coalesce(${messages.senderName}, ${users.screenName})`,
        senderAvatarUrl: users.avatarUrl,
        senderProfileUrl: users.profileUrl,
        content: messages.content,
        messageType: messages.messageType,
        subType: messages.subType,
        mediaType: messages.mediaType,
        recallStatus: messages.recallStatus,
        isSystem: messages.isSystem,
        messageKind: messages.messageKind,
        rawJson: messages.rawJson,
      })
      .from(messages)
      .leftJoin(groups, and(eq(groups.accountId, messages.accountId), eq(groups.groupId, messages.groupId)))
      .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)))
      .where(where)
      .orderBy(...order)
      .limit(limit)
      .execute() as Promise<Array<Record<string, unknown>>>;
  }

  protected messageKey(row: Record<string, unknown>): string {
    return `${row.accountId}:${row.groupId}:${row.messageId}`;
  }

  protected messageIdOrderExpr(value: SQLWrapper | string): SQL<unknown> {
    return sql`CASE WHEN ${value}::text ~ '^[0-9]+$' THEN lpad(${value}::text, 40, '0') ELSE ${value}::text END`;
  }

  protected async hydrateMessageRows(rows: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
    if (!rows.length) return [];
    const assetsByMessage = await this.assetsForRows(rows);
    return rows.map((row) => ({
      ...row,
      rawJson: this.safeParseJson(String(row.rawJson || '{}')),
      assets: assetsByMessage.get(this.messageKey(row)) || [],
    }));
  }

  protected safeParseJson(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  protected parseSearchQuery(raw: string): ParsedSearchQuery {
    const tokens = raw.match(/"[^"]+"|\S+/g) || [];
    const parsed: ParsedSearchQuery = { senderTerms: [], textTerms: [] };

    for (const token of tokens) {
      const normalized = token.replace(/^"|"$/g, '').trim();
      if (!normalized) continue;
      if (normalized.toLowerCase().startsWith('from:')) {
        const value = normalized.slice(5).trim();
        if (value) parsed.senderTerms.push(value);
        continue;
      }
      parsed.textTerms.push(normalized);
    }

    if (!parsed.senderTerms.length && !parsed.textTerms.length && raw.trim()) {
      parsed.textTerms.push(raw.trim());
    }

    return parsed;
  }
}
