import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { and, asc, desc, eq, or, sql, type SQL } from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import {
  groups,
  messageAssets,
  messages,
  users,
} from '../schema.js';
import * as schema from '../schema.js';
import type { ParsedSearchQuery } from './types.js';

export abstract class ChatDatabaseBase {
  protected readonly sqlite: Database.Database;
  protected readonly db: BetterSQLite3Database<typeof schema>;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.sqlite = new Database(path);
    this.sqlite.pragma('journal_mode = WAL');
    this.sqlite.pragma('foreign_keys = ON');
    this.db = drizzle(this.sqlite, { schema });
    this.bootstrap();
  }

  close(): void {
    this.sqlite.close();
  }

  private bootstrap(): void {
    const migrationsFolder = join(__dirname, '..', '..', 'drizzle');
    const appTablesExist = Boolean(
      this.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'accounts'").get(),
    );
    const migrationsTableExists = Boolean(
      this.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get(),
    );

    if (appTablesExist && !migrationsTableExists) {
      const applied = readMigrationFiles({ migrationsFolder });
      this.sqlite.exec(
        'CREATE TABLE IF NOT EXISTS `__drizzle_migrations` (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
      );
      const insert = this.sqlite.prepare(
        'INSERT INTO `__drizzle_migrations` ("hash", "created_at") VALUES (?, ?)',
      );
      for (const migration of applied) insert.run(migration.hash, migration.folderMillis);
    }

    migrate(this.db, { migrationsFolder });
  }

  protected assetsForRows(rows: Array<Record<string, unknown>>): Map<string, Array<Record<string, unknown>>> {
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
        .all() as Array<Record<string, unknown>>;
      for (const asset of assets) {
        const key = this.messageKey(asset);
        const bucket = grouped.get(key) ?? [];
        bucket.push(asset);
        grouped.set(key, bucket);
      }
    }
    return grouped;
  }

  protected queryMessages(where: SQL<unknown>, orderDesc: boolean, limit: number): Array<Record<string, unknown>> {
    const order = orderDesc
      ? [desc(messages.messageTime), sql`CAST(${messages.messageId} AS INTEGER) DESC`]
      : [asc(messages.messageTime), sql`CAST(${messages.messageId} AS INTEGER) ASC`];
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
      .all() as Array<Record<string, unknown>>;
  }

  protected messageKey(row: Record<string, unknown>): string {
    return `${row.accountId}:${row.groupId}:${row.messageId}`;
  }

  protected hydrateMessageRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    if (!rows.length) return [];
    const assetsByMessage = this.assetsForRows(rows);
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
