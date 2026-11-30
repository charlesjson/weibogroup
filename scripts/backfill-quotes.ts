/**
 * Backfill the `quote` jsonb column for existing messages.
 *
 * The same recursive matcher used by realtime/history ingestion is applied to
 * every stored quote node. This matters when a source message is itself a
 * quote: Weibo may quote that source's visible reply text rather than its
 * serialized envelope, and every nested source needs its own sender/messageId.
 *
 * Usage: npm run db:backfill-quotes -- [--account-id ID] [--group-id ID]
 *        [--message-id ID]...
 *
 * The job is safe to repeat. Each batch claims rows with `FOR UPDATE`, and
 * each write also compares the quote value observed before
 * resolution, so a concurrent collector/history crawl cannot be overwritten.
 */
import pg from 'pg';
import { compareMessageId } from '../src/utils/message-id.js';
import { parseQuoteContent } from '../src/weibo/quote-parser.js';
import type { ApiQuote } from '../src/types.js';
import {
  quoteNeedsResolution,
  quoteSourceMatchesContent,
  normalizeApiQuote,
  resolveQuoteTree,
  type QuoteBoundary,
  type QuoteSource,
} from '../src/weibo/quote-tree.js';
import type { QueryResult } from 'pg';

const BATCH_SIZE = 500 satisfies number;
const MEDIA_QUOTE_PLACEHOLDERS_SQL =
  "'图片', '文件', '视频', '链接', '微博', '表情', '动画表情'" satisfies string;
const USAGE = `Usage: npm run db:backfill-quotes -- [--account-id ID] [--group-id ID] [--message-id ID]...

Without scope flags every eligible message is scanned. Scope flags may be
combined; repeat --message-id (or use --message-id=ID) to target several rows.
` satisfies string;

interface BackfillScope {
  accountId?: string;
  groupId?: string;
  messageIds: string[];
}

interface CliOptions {
  help: boolean;
  scope: BackfillScope;
}

interface BackfillCursor {
  accountId: string;
  groupId: string;
  messageTime: number;
  messageId: string;
}

/** Parse only the explicit, parameterized scope flags accepted by this job. */
export function parseArgs(argv: readonly string[]): CliOptions {
  let accountId: string | undefined;
  let groupId: string | undefined;
  const messageIds: string[] = [];
  let help: boolean = false;

  for (let index: number = 0; index < argv.length; index++) {
    const argument: string = argv[index];
    if (argument === '--help' || argument === '-h') {
      help = true;
      continue;
    }

    const match: RegExpExecArray | null = /^(--account-id|--group-id|--message-id)(?:=(.*))?$/u.exec(
      argument,
    );
    if (!match) throw new Error(`Unknown argument: ${argument}\n${USAGE}`);

    let value: string = match[2];
    if (value === undefined) {
      value = argv[++index];
    }
    if (value == null || value.trim() === '' || value.startsWith('--')) {
      throw new Error(`Missing value for ${match[1]}\n${USAGE}`);
    }
    value = value.trim();

    if (match[1] === '--account-id') {
      if (accountId !== undefined) throw new Error('--account-id may only be provided once');
      accountId = value;
    } else if (match[1] === '--group-id') {
      if (groupId !== undefined) throw new Error('--group-id may only be provided once');
      groupId = value;
    } else if (!messageIds.includes(value)) {
      messageIds.push(value);
    }
  }

  return { help, scope: { accountId, groupId, messageIds } };
}

function describeScope(scope: BackfillScope): string {
  const parts: string[] = [
    scope.accountId ? `account=${scope.accountId}` : undefined,
    scope.groupId ? `group=${scope.groupId}` : undefined,
    scope.messageIds.length > 0 ? `messageIds=${scope.messageIds.join(',')}` : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(' ') : 'all eligible messages';
}

function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

interface SourceRow {
  message_id: string;
  message_time: number | null;
  sender_name: string | null;
  sender_uid: string | null;
  content: string | null;
  visible_text: string | null;
  quote: unknown;
}

function sourceQuoteFromRow(row: Pick<SourceRow, 'quote' | 'content'>): ApiQuote | null {
  return normalizeApiQuote(row.quote) ?? (row.content ? parseQuoteContent(row.content) : null);
}

function sourceFromRow(row: SourceRow): QuoteSource {
  const quote: ApiQuote | null = sourceQuoteFromRow(row);
  return {
    messageId: row.message_id,
    messageTime: row.message_time,
    senderName: row.sender_name,
    senderUid: row.sender_uid,
    content: row.content,
    visibleText: quote?.text ?? row.visible_text,
    quote,
  };
}

// Keep the one-off backfill's ordering identical to MessagesRepo. Weibo mids
// are numeric strings larger than Number.MAX_SAFE_INTEGER, so plain text
// comparison is not a valid chronology tie-breaker.
function messageIdOrderSql(column: string): string {
  const normalizedNumeric: string = `coalesce(nullif(ltrim(${column}::text, '0'), ''), '0')`;
  return `CASE
    WHEN ${column}::text <> '' AND translate(${column}::text, '0123456789', '') = ''
    THEN '0:' || lpad(length(${normalizedNumeric})::text, 10, '0') || ':' || ${normalizedNumeric}
    ELSE '1:' || ${column}::text
  END`;
}

async function findMessageSource(
  client: pg.Client,
  accountId: string,
  groupId: string,
  messageId: string,
): Promise<QuoteSource | undefined> {
  const result = await client.query<SourceRow>(
    `
    SELECT source.message_id, source.message_time,
           coalesce(nullif(source.sender_name, ''), nullif(source_user.screen_name, '')) AS sender_name,
           source.sender_uid,
           source.content,
           source.quote->>'text' AS visible_text,
           source.quote
    FROM messages AS source
    LEFT JOIN users AS source_user
      ON source_user.account_id = source.account_id
      AND source_user.uid = source.sender_uid
    WHERE source.account_id = $1
      AND source.group_id = $2
      AND source.is_deleted = 0
      AND source.message_id = $3
    LIMIT 1
  `,
    [accountId, groupId, messageId],
  );
  const row: SourceRow = result.rows[0];
  return row ? sourceFromRow(row) : undefined;
}

async function findQuotedMessage(
  client: pg.Client,
  accountId: string,
  groupId: string,
  quotedContent: string,
  quotedSender: string | null,
  before: QuoteBoundary,
): Promise<QuoteSource | undefined> {
  const isPrefix: boolean = quotedContent.endsWith('…');
  const contentValue: string = isPrefix ? `${escapeLike(quotedContent.slice(0, -1))}%` : quotedContent;
  const legacyVisibleText =
    "regexp_replace(source.content, '^.*」' || chr(10) || '- - - - - - - - - - - - - - -' || chr(10), '', 's')" satisfies string;
  const contentCondition: string = isPrefix
    ? `(source.content LIKE $3 ESCAPE '\\' OR source.quote->>'text' LIKE $3 ESCAPE '\\' OR (
         source.content LIKE '「%'
         AND ${legacyVisibleText} LIKE $3 ESCAPE '\\'
       ))`
    : `(source.content = $3 OR source.quote->>'text' = $3 OR (
         source.content LIKE '「%'
         AND ${legacyVisibleText} = $3
       ))`;
  const params: unknown[] = [accountId, groupId, contentValue, before.messageTime ?? 0, before.messageId];
  const chronologyCondition: string =
    before.messageTime == null
      ? `${messageIdOrderSql('source.message_id')} < ${messageIdOrderSql('$5')}`
      : `(
        coalesce(source.message_time, 0) < $4
        OR (
          coalesce(source.message_time, 0) = $4
          AND ${messageIdOrderSql('source.message_id')} < ${messageIdOrderSql('$5')}
        )
      )`;
  let query: string = `
    SELECT source.message_id, source.message_time,
           coalesce(nullif(source.sender_name, ''), nullif(source_user.screen_name, '')) AS sender_name,
           source.sender_uid,
           source.content,
           source.quote->>'text' AS visible_text,
           source.quote
    FROM messages AS source
    LEFT JOIN users AS source_user
      ON source_user.account_id = source.account_id
      AND source_user.uid = source.sender_uid
    WHERE source.account_id = $1
      AND source.group_id = $2
      AND source.is_deleted = 0
      AND ${contentCondition}
      AND source.message_id <> $5
      AND (${chronologyCondition})
  `;
  if (quotedSender) {
    // Prefer the embedded sender when it is available, but do not make a
    // historical nickname a hard requirement. The shared resolver falls back
    // to content-only matching only when the candidate is unique.
  }
  query += `
    ORDER BY coalesce(source.message_time, 0) DESC,
             ${messageIdOrderSql('source.message_id')} DESC,
             source.message_id DESC
     LIMIT 20
  `;
  const result = await client.query<SourceRow>(query, params);
  const matchingRows: SourceRow[] = result.rows.filter((row) =>
    quoteSourceMatchesContent(sourceFromRow(row), quotedContent),
  );
  const senderMatch: SourceRow | undefined = quotedSender
    ? matchingRows.find((candidate) => candidate.sender_name === quotedSender)
    : undefined;
  const row: SourceRow | undefined = senderMatch ?? (matchingRows.length === 1 ? matchingRows[0] : undefined);
  return row ? sourceFromRow(row) : undefined;
}

async function updateQuote(
  client: pg.Client,
  row: {
    account_id: string;
    group_id: string;
    message_id: string;
    quote: unknown;
    quote_is_sql_null?: boolean;
  },
  nextQuote: unknown,
): Promise<boolean> {
  const result: QueryResult = await client.query(
    `UPDATE messages
     SET quote = $1, updated_at = EXTRACT(EPOCH FROM now())::int
    WHERE account_id = $2
       AND group_id = $3
       AND message_id = $4
       AND quote IS NOT DISTINCT FROM $5::jsonb`,
    [
      JSON.stringify(nextQuote),
      row.account_id,
      row.group_id,
      row.message_id,
      quoteCasValue(row.quote, row.quote_is_sql_null),
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

interface BackfillRow {
  account_id: string;
  group_id: string;
  message_id: string;
  message_time: number | null;
  content: string | null;
  quote: unknown;
  /** pg decodes SQL NULL and JSONB `null` alike; retain the distinction. */
  quote_is_sql_null: boolean;
}

interface IndexedSource extends QuoteSource {
  accountId: string;
  groupId: string;
}

interface SourceIndex {
  byId: Map<string, IndexedSource>;
  byText: Map<string, IndexedSource[]>;
}

const sourceIndexes = new Map<string, Promise<SourceIndex>>();

function sourceKey(accountId: string, groupId: string): string {
  return `${accountId}\0${groupId}`;
}

function addSourceText(index: SourceIndex, text: string | null, source: IndexedSource): void {
  if (!text) return;
  const values: IndexedSource[] = index.byText.get(text) ?? [];
  values.push(source);
  index.byText.set(text, values);
}

async function loadSourceIndex(client: pg.Client, accountId: string, groupId: string): Promise<SourceIndex> {
  const key: string = sourceKey(accountId, groupId);
  const existing: Promise<SourceIndex> | undefined = sourceIndexes.get(key);
  if (existing) return existing;
  const loading: Promise<SourceIndex> = client
    .query<SourceRow>(
      `
    SELECT source.message_id, source.message_time,
           coalesce(nullif(source.sender_name, ''), nullif(source_user.screen_name, '')) AS sender_name,
           source.sender_uid,
           source.content,
           source.quote->>'text' AS visible_text,
           source.quote
    FROM messages AS source
    LEFT JOIN users AS source_user
      ON source_user.account_id = source.account_id AND source_user.uid = source.sender_uid
    WHERE source.account_id = $1 AND source.group_id = $2 AND source.is_deleted = 0
  `,
      [accountId, groupId],
    )
    .then((result): SourceIndex => {
      const index: SourceIndex = { byId: new Map(), byText: new Map() };
      for (const row of result.rows) {
        const sourceRow: QuoteSource = sourceFromRow(row);
        const source: IndexedSource = {
          accountId,
          groupId,
          ...sourceRow,
        };
        index.byId.set(source.messageId, source);
        addSourceText(index, source.content, source);
        addSourceText(index, source.visibleText, source);
      }
      return index;
    });
  sourceIndexes.set(key, loading);
  return loading;
}

function refreshIndexedSourceQuote(
  index: SourceIndex,
  row: BackfillRow,
  quote: ReturnType<typeof normalizeApiQuote>,
): void {
  const source: IndexedSource | undefined = index.byId.get(row.message_id);
  if (!source) return;
  for (const [text, sources] of index.byText) {
    const retained: IndexedSource[] = sources.filter((candidate) => candidate.messageId !== source.messageId);
    if (retained.length === 0) index.byText.delete(text);
    else if (retained.length !== sources.length) index.byText.set(text, retained);
  }
  source.quote = quote;
  source.visibleText = quote?.text ?? (source.content ? parseQuoteContent(source.content)?.text : null);
  addSourceText(index, source.content, source);
  addSourceText(index, source.visibleText, source);
}

function sourcePrecedes(source: QuoteSource, before: QuoteBoundary): boolean {
  if (source.messageId === before.messageId) return false;
  const sourceTime: number = source.messageTime ?? 0;
  const beforeTime: number = before.messageTime ?? 0;
  return (
    sourceTime < beforeTime ||
    (sourceTime === beforeTime && compareMessageId(source.messageId, before.messageId) < 0)
  );
}

function findIndexedSource(
  index: SourceIndex,
  messageId: string,
  before: QuoteBoundary,
): QuoteSource | undefined {
  const source: IndexedSource | undefined = index.byId.get(messageId);
  return source && sourcePrecedes(source, before) ? source : undefined;
}

function findIndexedQuotedSource(
  index: SourceIndex,
  quotedContent: string,
  quotedSender: string | null,
  before: QuoteBoundary,
): QuoteSource | undefined {
  const prefix: string | null = quotedContent.endsWith('…') ? quotedContent.slice(0, -1) : null;
  const candidates: IndexedSource[] = (
    prefix
      ? [...index.byText.entries()]
          .filter(([text]) => text.startsWith(prefix))
          .flatMap(([, sources]) => sources)
      : (index.byText.get(quotedContent) ?? [])
  ).filter((source) => sourcePrecedes(source, before));
  const unique: Map<string, IndexedSource> = new Map(candidates.map((source) => [source.messageId, source]));
  const ordered: IndexedSource[] = [...unique.values()].sort((a, b) => {
    const timeDiff: number = (b.messageTime ?? 0) - (a.messageTime ?? 0);
    return timeDiff || compareMessageId(b.messageId, a.messageId);
  });
  const senderMatch: IndexedSource | undefined = quotedSender
    ? ordered.find((source) => source.senderName === quotedSender)
    : undefined;
  return senderMatch ?? (ordered.length === 1 ? ordered[0] : undefined);
}

/** Preserve SQL NULL when binding the observed quote for the CAS predicate. */
function quoteCasValue(quote: unknown, quoteIsSqlNull = quote === null): string | null {
  if (quoteIsSqlNull) return null;
  const serialized: string = JSON.stringify(quote);
  return serialized === undefined ? null : serialized;
}

/**
 * Build the claim query with values kept entirely in the pg parameter list.
 * Keeping scope predicates separate from the full-scan eligibility predicate
 * lets an explicit message-id target return only requested rows (and use the
 * composite primary-key lookup when account/group are supplied) instead of
 * materializing every eligible message in its group.
 */
function buildBatchQuery(
  scope: BackfillScope,
  cursor: BackfillCursor | undefined,
): { text: string; values: unknown[] } {
  const values: unknown[] = [BATCH_SIZE];
  const where: string[] = [];
  const bind = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };

  if (scope.accountId !== undefined) where.push(`account_id = ${bind(scope.accountId)}`);
  if (scope.groupId !== undefined) where.push(`group_id = ${bind(scope.groupId)}`);
  if (scope.messageIds.length > 0) {
    where.push(`message_id = ANY(${bind(scope.messageIds)}::text[])`);
  } else {
    where.push(`(
      quote IS NULL
      OR quote = 'null'::jsonb
      OR quote->'nested' IS NOT NULL
      OR (
        quote->>'messageId' IS NULL
        AND quote->>'quotedContent' NOT IN (${MEDIA_QUOTE_PLACEHOLDERS_SQL})
      )
      OR (
        quote->>'messageId' IS NOT NULL
      )
    )`);
    where.push(`content LIKE '「%'
      AND content LIKE '%' || chr(10) || '- - - - - - - - - - - - - - -' || chr(10) || '%'`);
  }
  where.push('is_deleted = 0');

  if (cursor) {
    const cursorAccount: string = bind(cursor.accountId);
    const cursorGroup: string = bind(cursor.groupId);
    const cursorTime: string = bind(cursor.messageTime);
    const cursorMessageId: string = bind(cursor.messageId);
    where.push(`(
      (account_id, group_id, coalesce(message_time, 0), ${messageIdOrderSql('message_id')}, message_id)
      > (${cursorAccount}, ${cursorGroup}, ${cursorTime}, ${messageIdOrderSql(cursorMessageId)}, ${cursorMessageId})
    )`);
  }

  return {
    text: `
      SELECT account_id, group_id, message_id, message_time, content, quote,
             quote IS NULL AS quote_is_sql_null
      FROM messages
      WHERE ${where.join('\n        AND ')}
      ORDER BY account_id, group_id, coalesce(message_time, 0), ${messageIdOrderSql('message_id')}, message_id
      LIMIT $1
      FOR UPDATE
    `,
    values,
  };
}

async function main(): Promise<void> {
  const { help, scope }: CliOptions = parseArgs(process.argv.slice(2));
  if (help) {
    console.log(USAGE);
    return;
  }

  const connectionString: string =
    process.env.WEIBO_CHAT_DB_URL ??
    process.env.DATABASE_URL ??
    'postgres://postgres:postgres@localhost:5432/weibogroup';
  const client: pg.Client = new pg.Client({ connectionString });
  console.log('backfill scope:', describeScope(scope));
  await client.connect();
  console.log('connected to', connectionString);

  try {
    const column: QueryResult = await client.query(`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = 'quote'
    `);
    if (column.rowCount !== 1) throw new Error('messages.quote is missing; run database migrations first');

    let totalUpdated: number = 0;
    let totalProcessed: number = 0;
    let totalLinked: number = 0;
    let cursor: BackfillCursor | undefined;

    for (;;) {
      // Claim one batch in a short transaction. Waiting for row locks keeps
      // the monotonic cursor from skipping a row another writer is touching;
      // the compare-and-swap in updateQuote remains the final guard if that
      // writer re-crawls a row before this transaction updates it.
      await client.query('BEGIN');
      let rows: BackfillRow[];
      try {
        const claim: ReturnType<typeof buildBatchQuery> = buildBatchQuery(scope, cursor);
        ({ rows } = await client.query<BackfillRow>(claim.text, claim.values));
      } catch (error: unknown) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }

      if (rows.length === 0) {
        await client.query('COMMIT');
        break;
      }

      try {
        for (const row of rows) {
          totalProcessed++;
          const reparsed: ApiQuote | null = row.content == null ? null : parseQuoteContent(row.content);
          const stored: ApiQuote | null = normalizeApiQuote(row.quote);
          const parsed: ApiQuote | null = stored ?? reparsed;
          if (!parsed) {
            if (row.quote !== null) {
              if (await updateQuote(client, row, null)) totalUpdated++;
            }
            continue;
          }

          if (quoteNeedsResolution(parsed)) {
            const sourceIndex: SourceIndex = await loadSourceIndex(client, row.account_id, row.group_id);
            const resolved: Awaited<ReturnType<typeof resolveQuoteTree>> = await resolveQuoteTree(
              parsed,
              {
                messageId: row.message_id,
                messageTime: row.message_time,
              },
              {
                findById: (messageId) =>
                  Promise.resolve(
                    findIndexedSource(sourceIndex, messageId, {
                      messageId: row.message_id,
                      messageTime: row.message_time,
                    }),
                  ),
                findByContent: (quotedContent, quotedSender, before) =>
                  Promise.resolve(findIndexedQuotedSource(sourceIndex, quotedContent, quotedSender, before)),
              },
            );
            if (resolved.changed || !stored) {
              if (await updateQuote(client, row, resolved.quote)) {
                totalUpdated++;
                totalLinked += resolved.linkedCount;
                refreshIndexedSourceQuote(sourceIndex, row, resolved.quote);
              }
            }
          } else if (!stored) {
            if (await updateQuote(client, row, parsed)) totalUpdated++;
          }
        }
        await client.query('COMMIT');
      } catch (error: unknown) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }

      const last: BackfillRow = rows.at(-1)!;
      cursor = {
        accountId: last.account_id,
        groupId: last.group_id,
        messageTime: last.message_time ?? 0,
        messageId: last.message_id,
      };

      console.log(`processed ${totalProcessed}, updated ${totalUpdated}, linked ${totalLinked}`);
    }

    console.log(`done: ${totalProcessed} scanned, ${totalUpdated} updated, ${totalLinked} linked`);
  } finally {
    await client.end();
  }
}

// Keep the parser importable for static/unit tests without opening a database.
if (process.argv.some((argument) => /backfill-quotes\.[cm]?[tj]s$/u.test(argument))) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
