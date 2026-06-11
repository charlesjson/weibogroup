import { and, asc, desc, eq, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { rootLogger } from '../logger.js';
import {
  groups,
  messageAssets,
  messages,
  users,
} from './schema.js';
import * as schema from './schema.js';
import type { ParsedSearchQuery } from './types.js';

export abstract class ChatDatabaseBase {
  protected readonly pool: Pool;
  protected readonly db: NodePgDatabase<typeof schema>;

  constructor(connection: string | Pool) {
    this.pool = typeof connection === 'string'
      ? new Pool({ connectionString: connection })
      : connection;

    // pg-pool emits 'error' on idle clients when the server closes the
    // connection (e.g. 57P01 admin shutdown).  Without a listener Node.js
    // treats the unhandled error as fatal and crashes the process.
    // pg-pool will automatically create fresh connections to replace dead
    // ones — we just need to log and survive.
    this.pool.on('error', (err) => {
      rootLogger.warn({ err }, 'pg-pool idle-client error (pool will replace)');
    });

    this.db = drizzle(this.pool, { schema });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  protected async bootstrap(): Promise<void> {
    // Database was baselined from a SQLite → PostgreSQL migration.
    // Most schema is assumed to exist already, but a few additive columns are
    // cheap and safe to backfill here so older deployments can start up
    // without manual intervention.
    await this.db.execute(sql`
      ALTER TABLE telegram_bots
      ADD COLUMN IF NOT EXISTS target_chats text DEFAULT '' NOT NULL
    `);
    await this.db.execute(sql`
      ALTER TABLE telegram_bots
      ADD COLUMN IF NOT EXISTS keywords text DEFAULT '' NOT NULL
    `);
    await this.db.execute(sql`
      ALTER TABLE telegram_bots
      ADD COLUMN IF NOT EXISTS message_template text DEFAULT '' NOT NULL
    `);
    await this.db.execute(sql`
      UPDATE telegram_bots
      SET target_chats = chat_id
      WHERE target_chats = '' AND chat_id <> ''
    `);
  }

  protected async first<T>(query: { execute(): Promise<T[]> }): Promise<T | undefined> {
    const rows = await query.execute();
    return rows[0];
  }

  protected async assetsForRows(rows: Array<Record<string, unknown>>): Promise<Map<string, Array<Record<string, unknown>>>> {
    const grouped = new Map<string, Array<Record<string, unknown>>>();
    const chunkSize = 500; // PostgreSQL can handle larger IN clauses efficiently
    for (let start = 0; start < rows.length; start += chunkSize) {
      const chunk = rows.slice(start, start + chunkSize);
      // Use (a, g, m) IN ((...), (...)) for better query plan (hash join)
      const tuples = sql.join(
        chunk.map((row) => sql`(${String(row.accountId)}, ${String(row.groupId)}, ${String(row.messageId)})`),
        sql`, `,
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
        .where(sql`(${messageAssets.accountId}, ${messageAssets.groupId}, ${messageAssets.messageId}) IN (${tuples})`)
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
    return `${row.accountId}\0${row.groupId}\0${row.messageId}`;
  }

  protected messageIdOrderExpr(value: SQLWrapper | string): SQL<unknown> {
    return sql`CASE WHEN ${value}::text <> '' AND translate(${value}::text, '0123456789', '') = '' THEN lpad(${value}::text, 40, '0') ELSE ${value}::text END`;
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
