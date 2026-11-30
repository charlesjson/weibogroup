import { and, eq, gte, inArray, isNull, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { ApiQuote } from '../../types.js';
import { compareMessageId } from '../../utils/message-id.js';
import { isMediaQuotePlaceholder, parseQuoteContent } from '../../weibo/quote-parser.js';
import {
  normalizeApiQuote,
  quoteNeedsResolution,
  quoteSourceMatchesContent,
  quoteSourcePrecedes,
  quoteSourceTexts,
  quoteTreeMatchesTexts,
  resolveQuoteTree,
  type QuoteSource,
} from '../../weibo/quote-tree.js';
import { legacyQuoteVisibleTextSql } from '../quote-index.js';
import type * as schema from '../schema.js';
import { MESSAGE_TEXT_INDEX_PREFIX_LENGTH, messages, users } from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { escapeLikePattern } from '../utils.js';

export interface QuoteResolutionMessage {
  messageId: string;
  content: string | null;
  messageTime: number | null;
  inserted: boolean;
  changed: boolean;
  quote: unknown;
}

interface QuoteSourceRow {
  messageId: string;
  messageTime: number | null;
  senderName: string | null;
  senderUid: string | null;
  content: string | null;
  visibleText: string | null;
  quote: unknown;
}

function quoteSourceFromRow(row: QuoteSourceRow): QuoteSource {
  const quote: ApiQuote | null =
    normalizeApiQuote(row.quote) ?? (row.content ? parseQuoteContent(row.content) : null);
  return {
    messageId: row.messageId,
    messageTime: row.messageTime,
    senderName: row.senderName,
    senderUid: row.senderUid,
    content: row.content,
    visibleText: quote?.text ?? row.visibleText,
    quote,
  };
}

function quotePrefixKey(value: string): string {
  return Array.from(value).slice(0, 2).join('\u0000');
}

function quotePrefix(value: string): string {
  // Reverse lookup does not know how many code points Weibo retained before
  // its ellipsis. One code point is the shortest valid retained prefix; using
  // two would miss a legitimate quote such as `a…` for source text `abc`.
  return Array.from(value).slice(0, 1).join('');
}

function quoteIndexPrefix(value: string): string {
  return Array.from(value).slice(0, MESSAGE_TEXT_INDEX_PREFIX_LENGTH).join('');
}

function compareQuoteSourcesDescending(left: QuoteSource, right: QuoteSource): number {
  const timeDiff: number = (right.messageTime ?? 0) - (left.messageTime ?? 0);
  if (timeDiff) return timeDiff;
  return compareMessageId(right.messageId, left.messageId) || right.messageId.localeCompare(left.messageId);
}

/**
 * After a batch of messages is upserted, resolve quote links in both
 * directions:
 *
 * 1. Forward: for each changed message that contains a quote, try to find
 *    every referenced message in its quote tree.
 * 2. Reverse: for each newly inserted or changed source message, find
 *    existing messages whose quote tree matches this message's content or
 *    visible reply text. A changed source matters when an earlier crawl
 *    stored only a placeholder body or missing sender profile.
 *
 * Each child quote is bounded by its parent's resolved source, so repeated
 * message text cannot jump across a quote chain. Updates compare the JSON
 * observed before resolution, which keeps concurrent collector/history
 * writers from clobbering a newer quote tree.
 */
export async function resolveMessageQuotes(
  db: NodePgDatabase<typeof schema>,
  accountId: string,
  groupId: string,
  batch: QuoteResolutionMessage[],
  deadline?: number,
): Promise<{ forwardLinked: number; reverseLinked: number }> {
  const checkBudget = (): void => {
    if (deadline != null && performance.now() >= deadline)
      throw new Error('Quote repair time budget exceeded');
  };
  type QuoteCandidate = {
    messageId: string;
    messageTime: number | null;
    quote: ApiQuote;
    inserted: boolean;
  };
  const candidates = new Map<string, QuoteCandidate>();
  const insertedIds: Set<string> = new Set(
    batch.filter((item) => item.inserted).map((item) => item.messageId),
  );
  const pendingSourceIds = new Set<string>();
  const pendingSourceTexts = new Set<string>();
  const collectQuoteReferences = (value: unknown): void => {
    const root: ApiQuote | null = normalizeApiQuote(value);
    if (!root) return;
    const visit = (node: ApiQuote): void => {
      if (node.messageId) pendingSourceIds.add(node.messageId);
      if (node.quotedContent && !isMediaQuotePlaceholder(node.quotedContent)) {
        pendingSourceTexts.add(node.quotedContent);
      }
      if (node.nested) visit(node.nested);
    };
    visit(root);
  };
  for (const item of batch) collectQuoteReferences(item.quote);
  // A historical quote can be unchanged at the message-row level while its
  // stored quote tree is unresolved or points at a source that was later
  // deleted. Re-crawling that row must validate the stored source tree;
  // restricting this read to changed rows leaves stale arrows permanently.
  const candidateIds: string[] = [
    ...new Set(
      batch
        .filter((item) => item.changed || (item.quote && typeof item.quote === 'object'))
        .map((item) => item.messageId),
    ),
  ];

  const addCandidate = (candidate: QuoteCandidate): void => {
    const existing: ReturnType<typeof candidates.get> = candidates.get(candidate.messageId);
    candidates.set(
      candidate.messageId,
      existing ? { ...candidate, inserted: existing.inserted || candidate.inserted } : candidate,
    );
  };

  // Read the stored quote after upsertMessage has applied its idempotent
  // merge. The incoming parser tree does not include messageIds already
  // persisted by an earlier crawl, but its nested nodes may still need work.
  let candidateRows: QuoteSourceRow[] = [];
  if (candidateIds.length > 0) {
    candidateRows = await loadQuoteSourceRowsByIds(db, accountId, groupId, candidateIds);
    for (const row of candidateRows) {
      const quote: ApiQuote | null = normalizeApiQuote(row.quote);
      if (!quote) continue;
      collectQuoteReferences(row.quote);
      if (quoteNeedsResolution(quote)) {
        addCandidate({
          messageId: row.messageId,
          messageTime: row.messageTime,
          quote,
          inserted: insertedIds.has(row.messageId),
        });
      }
    }
  }

  // A source can arrive in more than one usable state: the first crawl may
  // have only a placeholder/empty body or no profile nickname, and a later
  // crawl can update that same row without inserting it again. Treat every
  // changed source as a reverse-link trigger so an unresolved quote is
  // repaired when its deterministic text or sender becomes available.
  const reverseSources: QuoteResolutionMessage[] = batch.filter((item) => item.inserted || item.changed);
  const reverseMatchTexts: string[] = [
    ...new Set(reverseSources.flatMap((item) => quoteSourceTexts(item.content, item.quote))),
  ];
  if (reverseMatchTexts.length > 0) {
    // A reply predating every changed source cannot quote any of them.
    // Common short reply text otherwise pulls hundreds of older quote trees
    // into source expansion and stalls the next realtime acquisition. Keep
    // NULL-time replies: their chronology is checked by message ID instead.
    const earliestSourceTime: number = reverseSources.reduce(
      (earliest, item) => Math.min(earliest, item.messageTime ?? 0),
      Infinity,
    );
    // Quote depth is bounded by the parser, so enumerate the paths and use
    // one pattern-ops index per path. The exact lookup covers ordinary
    // quotes. The second lookup is restricted to changed source prefixes
    // and values ending in an ellipsis; the path indexes keep that fallback
    // limited to relevant quote rows, and the JS tree matcher performs the
    // authoritative prefix check.
    const quoteTextPaths: SQL<string | null>[] = Array.from({ length: 11 }, (_, depth) =>
      quoteTextPath(depth),
    );
    const reverseTextPrefixes: string[] = [...new Set(reverseMatchTexts.map(quoteIndexPrefix))];
    const reverseMatchConditions: SQL[] = [
      or(
        ...quoteTextPaths.map(
          (path) =>
            and(
              inArray(quoteTextIndexPrefixPath(path), reverseTextPrefixes),
              inArray(path, reverseMatchTexts),
            )!,
        ),
      )!,
    ];
    const truncatedPrefixPatterns: string[] = [
      ...new Set(
        reverseMatchTexts
          .map((text) => quotePrefix(text))
          .filter(Boolean)
          .map((prefix) => `${escapeLikePattern(prefix)}%`),
      ),
    ];
    if (truncatedPrefixPatterns.length > 0) {
      reverseMatchConditions.push(
        or(
          ...quoteTextPaths.flatMap((path) =>
            truncatedPrefixPatterns.map(
              (pattern) => sql`(
            ${quoteTextIndexPrefixPath(path)} LIKE ${pattern} ESCAPE '\\'
            AND ${path} LIKE ${pattern} ESCAPE '\\'
            AND ${path} LIKE '%…'
          )`,
            ),
          ),
        )!,
      );
    }
    const reverseTextSet: Set<string> = new Set(reverseMatchTexts);
    for (const reverseMatch of reverseMatchConditions) {
      checkBudget();
      const rows: { messageId: string; messageTime: number | null; quote: unknown }[] = await db
        .select({
          messageId: messages.messageId,
          messageTime: messages.messageTime,
          quote: messages.quote,
        })
        .from(messages)
        .where(
          and(
            eq(messages.accountId, accountId),
            eq(messages.groupId, groupId),
            eq(messages.isDeleted, 0),
            or(isNull(messages.messageTime), gte(messages.messageTime, earliestSourceTime)),
            sql`${messages.quote} IS NOT NULL AND ${messages.quote} != 'null'::jsonb`,
            reverseMatch,
          ),
        )
        .execute();
      for (const row of rows) {
        const quote: ApiQuote | null = normalizeApiQuote(row.quote);
        if (!quote) continue;
        collectQuoteReferences(row.quote);
        if (!quoteNeedsResolution(quote) || !quoteTreeMatchesTexts(quote, reverseTextSet)) continue;
        addCandidate({
          messageId: row.messageId,
          messageTime: row.messageTime,
          quote,
          inserted: insertedIds.has(row.messageId),
        });
      }
    }
  }

  const sourcesById = new Map<string, QuoteSource>();
  const sourcesByExactText = new Map<string, QuoteSource[]>();
  const sourcesByPrefix = new Map<string, QuoteSource[]>();
  const addSource = (row: QuoteSourceRow): void => {
    const source: QuoteSource = quoteSourceFromRow(row);
    // A source loaded by ID and by text is the same logical row. Collect its
    // parsed quote references even when the ID was already seen, then keep a
    // single object in the lookup maps.
    collectQuoteReferences(source.quote);
    if (sourcesById.has(source.messageId)) return;
    sourcesById.set(source.messageId, source);
    for (const text of quoteSourceTexts(source.content, source.quote)) {
      const exact: QuoteSource[] | undefined = sourcesByExactText.get(text);
      if (exact) exact.push(source);
      else sourcesByExactText.set(text, [source]);
      const codePoints: string[] = Array.from(text);
      for (let length: number = 1; length <= Math.min(2, codePoints.length); length += 1) {
        const key: string = codePoints.slice(0, length).join('\u0000');
        const prefix: QuoteSource[] | undefined = sourcesByPrefix.get(key);
        if (prefix) prefix.push(source);
        else sourcesByPrefix.set(key, [source]);
      }
    }
  };
  for (const row of candidateRows) addSource(row);

  // Load all source rows needed by this batch in expanding sets. The first
  // iteration covers the batch's quote nodes; later iterations cover nested
  // quote references discovered in those source rows. Every iteration is a
  // bounded batch lookup, and quote resolution itself becomes in-memory.
  const loadedSourceIds = new Set<string>();
  const loadedSourceTextKeys = new Set<string>();
  while (true) {
    checkBudget();
    const sourceIds: string[] = [...pendingSourceIds].filter((id) => !loadedSourceIds.has(id));
    for (const id of sourceIds) loadedSourceIds.add(id);
    if (sourceIds.length > 0) {
      const rows: QuoteSourceRow[] = await loadQuoteSourceRowsByIds(db, accountId, groupId, sourceIds);
      for (const row of rows) addSource(row);
    }

    const sourceTexts: string[] = [...pendingSourceTexts].filter((text) => {
      const key: string = text.endsWith('…') ? `prefix:${text.slice(0, -1)}` : `exact:${text}`;
      return !loadedSourceTextKeys.has(key);
    });
    for (const text of sourceTexts) {
      loadedSourceTextKeys.add(text.endsWith('…') ? `prefix:${text.slice(0, -1)}` : `exact:${text}`);
    }
    if (sourceTexts.length > 0) {
      const exactTexts: string[] = sourceTexts.filter((text) => !text.endsWith('…'));
      const prefixes: string[] = sourceTexts
        .filter((text) => text.endsWith('…'))
        .map((text) => text.slice(0, -1))
        .filter(Boolean);
      const rows: QuoteSourceRow[] = await loadQuoteSourceRowsByTexts(
        db,
        accountId,
        groupId,
        exactTexts,
        prefixes,
      );
      for (const row of rows) addSource(row);
    }

    if (sourceIds.length === 0 && sourceTexts.length === 0) break;
  }

  let forwardLinked: number = 0;
  let reverseLinked: number = 0;
  const orderedCandidates: {
    messageId: string;
    messageTime: number | null;
    quote: ApiQuote;
    inserted: boolean;
  }[] = [...candidates.values()].sort((left, right) => {
    const timeDiff: number = (left.messageTime ?? 0) - (right.messageTime ?? 0);
    return timeDiff || compareMessageId(left.messageId, right.messageId);
  });
  for (const candidate of orderedCandidates) {
    checkBudget();
    const resolved: Awaited<ReturnType<typeof resolveQuoteTree>> = await resolveQuoteTree(
      candidate.quote,
      {
        messageId: candidate.messageId,
        messageTime: candidate.messageTime,
      },
      {
        findById: async (messageId) => sourcesById.get(messageId),
        findByContent: async (quotedContent, quotedSender, before) => {
          const sourcePool: QuoteSource[] = quotedContent.endsWith('…')
            ? (sourcesByPrefix.get(quotePrefixKey(quotedContent.slice(0, -1))) ?? [])
            : (sourcesByExactText.get(quotedContent) ?? []);
          const matchingSources: QuoteSource[] = [...new Set(sourcePool)]
            .filter((source) => quoteSourcePrecedes(source, before))
            .filter((source) => quoteSourceMatchesContent(source, quotedContent))
            .sort(compareQuoteSourcesDescending)
            .slice(0, 20);
          if (quotedSender) {
            const senderMatch: QuoteSource | undefined = matchingSources.find(
              (source) => source.senderName === quotedSender,
            );
            if (senderMatch) return senderMatch;
          }
          return matchingSources.length === 1 ? matchingSources[0] : undefined;
        },
      },
    );
    if (!resolved.changed) continue;
    const updated: { messageId: string }[] = await db
      .update(messages)
      .set({
        quote: resolved.quote,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(messages.accountId, accountId),
          eq(messages.groupId, groupId),
          eq(messages.messageId, candidate.messageId),
          sql`${messages.quote} = ${JSON.stringify(candidate.quote)}::jsonb`,
        ),
      )
      .returning({ messageId: messages.messageId })
      .execute();
    if (updated.length === 0) continue;
    if (candidate.inserted) forwardLinked++;
    else reverseLinked++;
  }

  return { forwardLinked, reverseLinked };
}

function quoteTextPath(depth: number): SQL<string | null> {
  let node: SQL<unknown> = sql`${messages.quote}`;
  for (let index: number = 0; index < depth; index += 1) {
    node = sql`${node}->'nested'`;
  }
  return sql`${node}->>'quotedContent'`;
}

function quoteTextIndexPrefixPath(path: SQL<string | null>): SQL<string | null> {
  return sql`left((${path}), ${sql.raw(String(MESSAGE_TEXT_INDEX_PREFIX_LENGTH))})`;
}

function quoteSourceQuery(db: NodePgDatabase<typeof schema>) {
  const sourceSenderName: SQL<string | null> = sql<string | null>`coalesce(
      nullif(${messages.senderName}, ''),
      nullif(${users.screenName}, '')
    )`;
  return db
    .select({
      messageId: messages.messageId,
      messageTime: messages.messageTime,
      senderName: sourceSenderName,
      senderUid: messages.senderUid,
      content: messages.content,
      visibleText: sql<string | null>`${messages.quote}->>'text'`,
      quote: messages.quote,
    })
    .from(messages)
    .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)));
}

async function loadQuoteSourceRowsByIds(
  db: NodePgDatabase<typeof schema>,
  accountId: string,
  groupId: string,
  messageIds: readonly string[],
): Promise<QuoteSourceRow[]> {
  if (messageIds.length === 0) return [];
  return quoteSourceQuery(db)
    .where(
      and(
        eq(messages.accountId, accountId),
        eq(messages.groupId, groupId),
        inArray(messages.messageId, messageIds),
        eq(messages.isDeleted, 0),
      )!,
    )
    .execute();
}

async function loadQuoteSourceRowsByTexts(
  db: NodePgDatabase<typeof schema>,
  accountId: string,
  groupId: string,
  exactTexts: readonly string[],
  prefixes: readonly string[],
): Promise<QuoteSourceRow[]> {
  // Long quote chains can expand into hundreds of distinct source texts.
  // One large OR/IN expression makes PostgreSQL choose broad scans over the
  // legacy regexp index. Bound each lookup while retaining every candidate;
  // the caller still applies the same chronology/ambiguity checks.
  const batchSize = 16 satisfies number;
  const exact: string[] = [...new Set(exactTexts.filter(Boolean))];
  const starts: string[] = [...new Set(prefixes.filter(Boolean))];
  if (exact.length + starts.length > batchSize) {
    const rows = new Map<string, QuoteSourceRow>();
    for (let offset: number = 0; offset < exact.length; offset += batchSize) {
      for (const row of await loadQuoteSourceRowsByTexts(
        db,
        accountId,
        groupId,
        exact.slice(offset, offset + batchSize),
        [],
      ))
        rows.set(row.messageId, row);
    }
    for (let offset: number = 0; offset < starts.length; offset += batchSize) {
      for (const row of await loadQuoteSourceRowsByTexts(
        db,
        accountId,
        groupId,
        [],
        starts.slice(offset, offset + batchSize),
      ))
        rows.set(row.messageId, row);
    }
    return [...rows.values()];
  }
  const exactValues: string[] = [...new Set(exactTexts.filter(Boolean))];
  const sourcePrefixes: string[] = [...new Set(prefixes.filter(Boolean))];
  const prefixPatterns: string[] = sourcePrefixes.map((prefix) => `${escapeLikePattern(prefix)}%`);
  if (exactValues.length === 0 && prefixPatterns.length === 0) return [];
  const exactIndexValues: string[] = [...new Set(exactValues.map(quoteIndexPrefix))];
  const indexedPrefixPatterns: string[] = [
    ...new Set(sourcePrefixes.map((prefix) => `${escapeLikePattern(quoteIndexPrefix(prefix))}%`)),
  ];

  const sourceVisibleText: SQL<unknown> = sql`${messages.quote}->>'text'`;
  const legacyVisibleText: SQL<string> = legacyQuoteVisibleTextSql(messages.content);
  const sourceExpressions: Array<{ expression: SQLWrapper; guard: SQLWrapper }> = [
    { expression: messages.content, guard: sql`${messages.content} IS NOT NULL` },
    {
      expression: sourceVisibleText,
      guard: sql`${messages.quote} IS NOT NULL AND ${sourceVisibleText} IS NOT NULL`,
    },
    { expression: legacyVisibleText, guard: sql`${messages.content} LIKE '「%'` },
  ];
  const rowsByMessageId = new Map<string, QuoteSourceRow>();
  for (const { expression, guard } of sourceExpressions) {
    const indexedMatchParts: SQL[] = [];
    if (exactIndexValues.length > 0) {
      indexedMatchParts.push(
        inArray(
          sql`left((${expression}), ${sql.raw(String(MESSAGE_TEXT_INDEX_PREFIX_LENGTH))})`,
          exactIndexValues,
        ),
      );
    }
    for (const pattern of indexedPrefixPatterns) {
      indexedMatchParts.push(
        sql`left((${expression}), ${sql.raw(String(MESSAGE_TEXT_INDEX_PREFIX_LENGTH))}) LIKE ${pattern} ESCAPE '\\'`,
      );
    }
    const matchParts: SQL[] = [];
    if (exactValues.length > 0) matchParts.push(inArray(expression, exactValues));
    for (const pattern of prefixPatterns) {
      matchParts.push(sql`${expression} LIKE ${pattern} ESCAPE '\\'`);
    }
    const match: SQL<unknown> | undefined = and(or(...indexedMatchParts)!, or(...matchParts)!);
    if (!match) continue;
    const rows: {
      messageId: string;
      messageTime: number | null;
      senderName: string | null;
      senderUid: string | null;
      content: string | null;
      visibleText: string | null;
      quote: unknown;
    }[] = await quoteSourceQuery(db)
      .where(
        and(
          eq(messages.accountId, accountId),
          eq(messages.groupId, groupId),
          eq(messages.isDeleted, 0),
          guard,
          match,
        )!,
      )
      .execute();
    for (const row of rows) rowsByMessageId.set(row.messageId, row);
  }
  return [...rowsByMessageId.values()];
}
