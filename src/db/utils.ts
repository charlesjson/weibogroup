import { and, asc, desc, eq, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  groups,
  messageAssets,
  messages,
  users,
} from './schema.js';
import type * as schema from './schema.js';
import type { ParsedSearchQuery } from './types.js';

// ── Pure utilities (no db dependency) ───────────────────────────────────────

export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const tokens: string[] = raw.match(/(?:from:)?"[^"]+"|\S+/g) || [];
  const parsed: ParsedSearchQuery = { senderTerms: [], textTerms: [], mediaTypeFilters: [] };

  for (const token of tokens) {
    const quotedSender: RegExpMatchArray | null = token.match(/^from:"([^"]+)"$/i);
    if (quotedSender) {
      parsed.senderTerms.push(quotedSender[1]!);
      continue;
    }
    const normalized: string = token.replace(/^"|"$/g, '').trim();
    if (!normalized) continue;
    if (normalized.toLowerCase().startsWith('from:')) {
      const value = normalized.slice(5).trim();
      if (value) parsed.senderTerms.push(value);
      continue;
    }
    if (normalized.toLowerCase().startsWith('msgtype:')) {
      const value = normalized.slice(8).trim().toLowerCase();
      if (value) parsed.mediaTypeFilters.push(value);
      continue;
    }
    parsed.textTerms.push(normalized);
  }

  if (!parsed.senderTerms.length && !parsed.textTerms.length && !parsed.mediaTypeFilters.length && raw.trim()) {
    parsed.textTerms.push(raw.trim());
  }

  return parsed;
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

export function messageKey(row: Record<string, unknown>): string {
  return `${row.accountId}\0${row.groupId}\0${row.messageId}`;
}

export function messageIdOrderExpr(value: SQLWrapper | string): SQL<unknown> {
  const normalizedNumeric = sql`coalesce(nullif(ltrim(${value}::text, '0'), ''), '0')`;
  return sql`CASE
    WHEN ${value}::text <> '' AND translate(${value}::text, '0123456789', '') = ''
    THEN '0:' || lpad(length(${normalizedNumeric})::text, 10, '0') || ':' || ${normalizedNumeric}
    ELSE '1:' || ${value}::text
  END`;
}

// Sort/paginate key for message time: NULL times collapse to 0 (oldest) so the
// ORDER BY and the keyset cursor predicate agree on where null-time rows fall —
// otherwise pages skip or truncate around them (Postgres sorts NULLs FIRST/LAST).
export const messageTimeOrderExpr: SQL<number> = sql`coalesce(${messages.messageTime}, 0)`;

// ── DB-dependent utilities ──────────────────────────────────────────────────

type DrizzleDB = NodePgDatabase<typeof schema>;

export async function first<T>(query: { execute(): Promise<T[]> }): Promise<T | undefined> {
  const rows = await query.execute();
  return rows[0];
}

export async function assetsForRows(
  db: DrizzleDB,
  rows: Array<Record<string, unknown>>,
): Promise<Map<string, Array<Record<string, unknown>>>> {
  const grouped = new Map<string, Array<Record<string, unknown>>>();
  const chunkSize = 500;
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    const tuples = sql.join(
      chunk.map((row) => sql`(${String(row.accountId)}, ${String(row.groupId)}, ${String(row.messageId)})`),
      sql`, `,
    );
    const assets = await db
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
      .execute() as unknown as Array<Record<string, unknown>>;
    for (const asset of assets) {
      const key = messageKey(asset);
      const bucket = grouped.get(key) ?? [];
      bucket.push(asset);
      grouped.set(key, bucket);
    }
  }
  return grouped;
}

export async function queryMessages(
  db: DrizzleDB,
  where: SQL<unknown>,
  orderDesc: boolean,
  limit: number,
  options: {
    /** Optional score selected as an internal field for search presentation. */
    searchScore?: SQL<number>;
    /** Fully specified ordering, used by relevance-ranked queries. */
    orderBy?: SQL[];
    /** Select recycle-bin metadata for admin-only trash queries. */
    includeDeletedAt?: boolean;
    /** Admin-only bounded offset; public message pages use keyset cursors. */
    offset?: number;
  } = {},
): Promise<Array<Record<string, unknown>>> {
  const order: SQL[] = options.orderBy ?? (orderDesc
    ? [
      desc(messageTimeOrderExpr),
      sql`${messageIdOrderExpr(messages.messageId)} DESC`,
      desc(messages.messageId),
      desc(messages.accountId),
      desc(messages.groupId),
    ]
    : [
      asc(messageTimeOrderExpr),
      sql`${messageIdOrderExpr(messages.messageId)} ASC`,
      asc(messages.messageId),
      asc(messages.accountId),
      asc(messages.groupId),
    ]);
  const selection = {
    accountId: messages.accountId,
    groupId: messages.groupId,
    groupName: groups.name,
    messageId: messages.messageId,
    messageTime: messages.messageTime,
    senderUid: messages.senderUid,
    senderName: sql<string | null>`coalesce(nullif(${messages.senderName}, ''), nullif(${users.screenName}, ''))`,
    senderAvatarUrl: users.avatarUrl,
    senderProfileUrl: users.profileUrl,
    content: messages.content,
    messageType: messages.messageType,
    subType: messages.subType,
    mediaType: messages.mediaType,
    recallStatus: messages.recallStatus,
    isRecalled: messages.isRecalled,
    isSystem: messages.isSystem,
    messageKind: messages.messageKind,
    rawJson: messages.rawJson,
    quote: messages.quote,
    ...(options.searchScore ? { _searchScore: options.searchScore } : {}),
    ...(options.includeDeletedAt ? { deletedAt: messages.deletedAt } : {}),
  };
  return db
    .select(selection)
    .from(messages)
    .leftJoin(groups, and(eq(groups.accountId, messages.accountId), eq(groups.groupId, messages.groupId)))
    .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)))
    .where(where)
    .orderBy(...order)
    .limit(limit)
    .offset(options.offset ?? 0)
    .execute() as Promise<Array<Record<string, unknown>>>;
}

export async function hydrateMessageRows(
  db: DrizzleDB,
  rows: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  if (!rows.length) return [];
  const assetsByMessage = await assetsForRows(db, rows);
  return rows.map((row) => {
    return {
      ...row,
      assets: assetsByMessage.get(messageKey(row)) || [],
    };
  });
}
