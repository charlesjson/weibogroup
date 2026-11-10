import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, notExists, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { compareMessageId } from '../../utils/message-id.js';
import { legacyQuoteVisibleTextSql } from '../quote-index.js';
import { presentAsset } from '../../weibo/asset-presentation.js';
import { isIdentityAsset } from '../../weibo/payload-shape.js';
import {
  groupMembers,
  groupMessageCounts,
  groups,
  messageAssets,
  messages,
  MESSAGE_TEXT_INDEX_PREFIX_LENGTH,
  proxyCache,
  userProfiles,
  userMessageStats,
  users,
} from '../schema.js';
import type * as schema from '../schema.js';
import { messageTimeBucket, type TimeBucketPeriod } from '../time-bucket.js';
import { ownedAccountCondition } from '../account-ownership.js';
import { messageReadScopeConditions, type MessageReadScope } from '../message-read-scope.js';
import { nowEpochSql } from '../shared.js';
import type {
  CachedAsset,
  MessageContextQuery,
  MessagePage,
  MessagePageQuery,
  MessageQuery,
  MessageWindowQuery,
  StoredAsset,
  StoredMessage,
  StoredUser,
} from '../types.js';
import type { ApiQuote } from '../../types.js';
import {
  escapeLikePattern,
  hydrateMessageRows,
  messageKey,
  messageIdOrderExpr,
  messageTimeOrderExpr,
  parseSearchQuery,
  searchExpressionCondition,
  queryMessages,
  type SearchPageBounds,
  expressionCandidateKeys,
  rankedMessageSource,
} from '../utils.js';
import { classifyMessage } from '../../weibo/classifier.js';
import { WEIBO_MESSAGE_TYPES, WEIBO_SUB_TYPES } from '../../weibo/message-types.js';
import { isMediaQuotePlaceholder, parseQuoteContent } from '../../weibo/quote-parser.js';
import {
  quoteNeedsResolution,
  normalizeApiQuote,
  quoteSourceTexts,
  quoteSourceMatchesContent,
  quoteTreeMatchesTexts,
  quoteSourcePrecedes,
  resolveQuoteTree,
  type QuoteSource,
} from '../../weibo/quote-tree.js';

const RECALL_PLACEHOLDER_PATTERN = '%撤回了一条消息%';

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
  const quote = normalizeApiQuote(row.quote)
    ?? (row.content ? parseQuoteContent(row.content) : null);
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
  const timeDiff = (right.messageTime ?? 0) - (left.messageTime ?? 0);
  if (timeDiff) return timeDiff;
  return compareMessageId(right.messageId, left.messageId)
    || right.messageId.localeCompare(left.messageId);
}

// Hard ceiling on rows materialized by exportMessages. Protects against OOM when a wide
// date range is requested on a high-traffic group (word cloud / export downloads).
const EXPORT_MAX_ROWS = 100_000;

function normalizeExportRowLimit(limit: number | undefined): number {
  if (limit === undefined) return EXPORT_MAX_ROWS;
  if (!Number.isFinite(limit)) return 1;
  return Math.min(Math.max(1, Math.floor(limit)), EXPORT_MAX_ROWS);
}

export function parseExportKeywords(raw: string | undefined): string[] {
  return raw?.split(/[,\n，、;；]/u).map((keyword) => keyword.trim()).filter(Boolean) ?? [];
}

export interface ExportMessagesOptions {
  ownerUserId?: string;
  accountId: string;
  groupId: string;
  from?: number;
  to?: number;
  /** Restrict to a single sender (word cloud / export "by user"). */
  senderUid?: string;
  /** Restrict to messages whose content contains any supplied keyword. */
  keyword?: string;
  /** Cap the number of rows loaded into memory. */
  limit?: number;
  /** 'asc' (chronological, default) for exports; 'desc' to sample recent rows. */
  order?: 'asc' | 'desc';
}

export type SampleMessagesOptions = Omit<ExportMessagesOptions, 'accountId' | 'groupId'> & {
  accountId?: string;
  groupId?: string;
};

type ExportMessageScopeInput = Pick<
  SampleMessagesOptions,
  'ownerUserId' | 'accountId' | 'groupId' | 'senderUid' | 'from' | 'to'
>;

function exportMessageReadScope(options: ExportMessageScopeInput): MessageReadScope {
  return {
    ownerUserId: options.ownerUserId,
    accountId: options.accountId,
    groupId: options.groupId,
    senderUid: options.senderUid,
    fromTs: options.from,
    toTs: options.to,
  };
}

export interface ExportMessageRow {
  messageId: string;
  messageTime: number | null;
  senderUid: string | null;
  senderName: string | null;
  content: string | null;
  messageKind: string;
  /** Structured quote evidence. Older rows are parsed from their envelope text when needed. */
  quote?: ApiQuote | null;
}

/**
 * Export callers need quote evidence even while a historical backfill is still
 * pending. New rows already have a structured JSON value; old rows can still
 * expose the parser's sender/text/nesting from the persisted envelope. Keep
 * malformed values out of the public row shape rather than leaking arbitrary
 * JSON into prompts and exports.
 */
function exportQuote(value: unknown, content: string | null): ApiQuote | null {
  const normalized = normalizeApiQuote(value);
  if (normalized) return normalized;
  if (!content) return null;
  return parseQuoteContent(content);
}

export interface MessageResourceKey {
  accountId: string;
  groupId: string;
  messageId: string;
}

export interface AssetResourceKey extends MessageResourceKey {
  assetType: string;
  assetKey: string;
}

export interface MessageTrashPage {
  messages: Array<Record<string, unknown>>;
  total: number;
}

export interface MessageTrashTarget {
  accountId?: string;
  groupId?: string;
  keys?: MessageResourceKey[];
}

export interface LexicalMessageCandidate {
  accountId: string;
  groupId: string;
  messageId: string;
  messageTime: number;
  lexicalScore: number;
}

function isRecallPlaceholderMessage(message: Pick<StoredMessage, 'messageType' | 'subType' | 'recallStatus' | 'content'>): boolean {
  return message.messageType === WEIBO_MESSAGE_TYPES.RECALL
    && message.subType === WEIBO_SUB_TYPES.RECALL_PLACEHOLDER
    && (message.recallStatus ?? 0) === 0
    && (message.content ?? '').includes('撤回了一条消息');
}

// True when the incoming (excluded) row is a Weibo recall placeholder.
const incomingIsRecallPlaceholder: SQL = sql`
  excluded.message_type = ${WEIBO_MESSAGE_TYPES.RECALL}
  AND excluded.sub_type = ${WEIBO_SUB_TYPES.RECALL_PLACEHOLDER}
  AND coalesce(excluded.recall_status, 0) = 0
  AND coalesce(excluded.content, '') LIKE ${RECALL_PLACEHOLDER_PATTERN}
`;

// True when the stored row has real user content worth preserving (non-empty, not already
// a recall placeholder).  Used together with incomingIsRecallPlaceholder to guard fields
// that should survive a recall event.
const existingContentIsPreservable: SQL = sql`
  coalesce(${messages.content}, '') <> ''
  AND coalesce(${messages.content}, '') NOT LIKE ${RECALL_PLACEHOLDER_PATTERN}
`;

const incomingPreservesExistingContent: SQL = sql`
  ${incomingIsRecallPlaceholder} AND ${existingContentIsPreservable}
`;

// The raw payload is the only copy of some media/metadata details that are not
// projected into relational columns. A recall envelope is a state change for
// the existing message, not a replacement payload, so keep the prior raw
// document whenever one already exists.
const incomingPreservesExistingRaw: SQL = sql`
  ${incomingIsRecallPlaceholder} AND ${messages.rawJson} IS NOT NULL
`;

// Classification columns a recall envelope must not clobber when it lands on an
// existing real user message (the row keeps its user classification).
const resolvedIncomingIsSystem: SQL = sql`
  CASE
    WHEN ${incomingPreservesExistingContent}
    THEN ${messages.isSystem}
    ELSE excluded.is_system
  END
`;
const resolvedIncomingMessageKind: SQL = sql`
  CASE
    WHEN ${incomingPreservesExistingContent}
    THEN ${messages.messageKind}
    ELSE excluded.message_kind
  END
`;

const incomingAvatarIsMeaningfullyDifferent: SQL = sql`
  excluded.avatar_url IS NOT NULL
  AND (
    users.avatar_url IS NULL
    OR split_part(users.avatar_url, '?', 1) <> split_part(excluded.avatar_url, '?', 1)
  )
`;

const incomingUserRawIsMeaningfullyDifferent: SQL = sql`
  (users.raw_json - ARRAY['profile_image_url', 'avatar_large', 'avatar_hd']::text[])
  IS DISTINCT FROM
  (excluded.raw_json - ARRAY['profile_image_url', 'avatar_large', 'avatar_hd']::text[])
`;

export class MessagesRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async upsertUser(user: StoredUser): Promise<void> {
    await this.db
      .insert(users)
      .values({
        accountId: user.accountId,
        uid: user.uid,
        screenName: user.screenName ?? null,
        profileUrl: user.profileUrl ?? null,
        avatarUrl: user.avatarUrl ?? null,
        rawJson: user.rawJson,
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [users.accountId, users.uid],
        set: {
          screenName: sql`coalesce(excluded.screen_name, users.screen_name)`,
          profileUrl: sql`coalesce(excluded.profile_url, users.profile_url)`,
          // Signed Sina image URLs rotate query parameters frequently. Preserve
          // the existing URL when the stable origin/path is unchanged so a page
          // re-poll does not rewrite the same user for every message.
          avatarUrl: sql`
            CASE
              WHEN excluded.avatar_url IS NULL THEN users.avatar_url
              WHEN ${incomingAvatarIsMeaningfullyDifferent} THEN excluded.avatar_url
              ELSE users.avatar_url
            END
          `,
          rawJson: sql`
            CASE
              WHEN ${incomingAvatarIsMeaningfullyDifferent}
                OR ${incomingUserRawIsMeaningfullyDifferent}
              THEN excluded.raw_json
              ELSE users.raw_json
            END
          `,
          updatedAt: nowEpochSql,
        },
        setWhere: sql`
          (excluded.screen_name IS NOT NULL AND users.screen_name IS DISTINCT FROM excluded.screen_name)
          OR (excluded.profile_url IS NOT NULL AND users.profile_url IS DISTINCT FROM excluded.profile_url)
          OR ${incomingAvatarIsMeaningfullyDifferent}
          OR ${incomingUserRawIsMeaningfullyDifferent}
        `,
      })
      .execute();
  }

  async getUserAvatarUrls(accountId: string, uids: string[]): Promise<Array<{ uid: string; avatarUrl: string | null }>> {
    if (uids.length === 0) return [];
    return this.db
      .select({ uid: users.uid, avatarUrl: users.avatarUrl })
      .from(users)
      .where(and(eq(users.accountId, accountId), inArray(users.uid, uids)))
      .execute();
  }

  async upsertMessage(message: StoredMessage): Promise<{ changed: boolean; inserted: boolean }> {
    const classification = classifyMessage(message);
    const isSystem = message.isSystem ?? classification.isSystem;
    const messageKind = message.messageKind ?? classification.messageKind;
    const isRecalled = message.isRecalled ?? isRecallPlaceholderMessage(message);
    const effectiveIncomingQuote = sql`CASE
      WHEN ${messages.quote}->>'messageId' IS NOT NULL
        AND ${messages.quote}->>'quotedContent' IS NOT DISTINCT FROM excluded.quote->>'quotedContent'
        AND excluded.quote->>'quotedContent' NOT IN ('图片', '文件', '视频', '链接', '微博', '表情', '动画表情')
      THEN excluded.quote
        || jsonb_build_object('messageId', ${messages.quote}->'messageId')
        || CASE
          WHEN excluded.quote->>'sender' IS NULL AND ${messages.quote}->>'sender' IS NOT NULL
          THEN jsonb_build_object('sender', ${messages.quote}->'sender')
          ELSE '{}'::jsonb
        END
        || CASE
          WHEN excluded.quote->>'senderUid' IS NULL AND ${messages.quote}->>'senderUid' IS NOT NULL
          THEN jsonb_build_object('senderUid', ${messages.quote}->'senderUid')
          ELSE '{}'::jsonb
        END
        || CASE
          WHEN ${messages.quote}->'nested' IS NOT NULL
            AND excluded.quote->'nested' IS NOT NULL
            AND ${messages.quote}->'nested'->>'text' IS NOT DISTINCT FROM excluded.quote->'nested'->>'text'
            AND (
              ${messages.quote}->'nested'->>'messageId' IS NOT NULL
              OR ${messages.quote}->'nested'->>'sender' IS NOT NULL
              OR ${messages.quote}->'nested'->>'senderUid' IS NOT NULL
              OR ${messages.quote}->'nested'->'nested' IS NOT NULL
            )
          THEN jsonb_build_object('nested', ${messages.quote}->'nested')
          ELSE '{}'::jsonb
        END
      ELSE excluded.quote
    END`;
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
        isRecalled: isRecalled ? 1 : 0,
        isSystem: isSystem ? 1 : 0,
        messageKind,
        source: message.source ?? 'unknown',
        alertEligible: message.alertEligible ? 1 : 0,
        rawJson: message.rawJson,
        quote: message.quote ?? null,
        insertedAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [messages.accountId, messages.groupId, messages.messageId],
        set: {
          messageTime: sql`excluded.message_time`,
          senderUid: sql`excluded.sender_uid`,
          senderName: sql`excluded.sender_name`,
          content: sql`
            CASE
              WHEN ${incomingPreservesExistingContent}
              THEN ${messages.content}
              ELSE excluded.content
            END
          `,
          messageType: sql`
            CASE
              WHEN ${incomingPreservesExistingContent}
              THEN ${messages.messageType}
              ELSE excluded.message_type
            END
          `,
          subType: sql`
            CASE
              WHEN ${incomingPreservesExistingContent}
              THEN ${messages.subType}
              ELSE excluded.sub_type
            END
          `,
          mediaType: sql`
            CASE
              WHEN ${incomingPreservesExistingContent}
              THEN ${messages.mediaType}
              ELSE excluded.media_type
            END
          `,
          recallStatus: sql`excluded.recall_status`,
          isRecalled: sql`
            CASE
              WHEN ${incomingIsRecallPlaceholder}
              THEN 1
              ELSE ${messages.isRecalled}
            END
          `,
          // A recall envelope over an existing real message keeps the original
          // user classification too — the row still is that user message.
          isSystem: sql`${resolvedIncomingIsSystem}`,
          messageKind: sql`${resolvedIncomingMessageKind}`,
          // Provenance keeps the first writer; eligibility only upgrades (a later
          // realtime sighting may enable alerts, a re-crawl must never disable them).
          alertEligible: sql`GREATEST(${messages.alertEligible}, excluded.alert_eligible)`,
          rawJson: sql`
            CASE
              WHEN ${incomingPreservesExistingRaw}
              THEN ${messages.rawJson}
              ELSE excluded.raw_json
            END
          `,
          quote: effectiveIncomingQuote,
          embeddingRevision: sql`
            CASE
              WHEN NOT (${incomingPreservesExistingContent})
                AND coalesce(${messages.content}::text, '__null__') <> coalesce(excluded.content::text, '__null__')
              THEN ${messages.embeddingRevision} + 1
              ELSE ${messages.embeddingRevision}
            END
          `,
          updatedAt: nowEpochSql,
        },
        setWhere: sql`
          coalesce(${messages.messageTime}::text, '__null__') <> coalesce(excluded.message_time::text, '__null__')
          OR coalesce(${messages.senderUid}::text, '__null__') <> coalesce(excluded.sender_uid::text, '__null__')
          OR coalesce(${messages.senderName}::text, '__null__') <> coalesce(excluded.sender_name::text, '__null__')
          OR (
            NOT (${incomingPreservesExistingContent})
            AND coalesce(${messages.content}::text, '__null__') <> coalesce(excluded.content::text, '__null__')
          )
          OR (
            NOT (${incomingPreservesExistingContent})
            AND coalesce(${messages.messageType}::text, '__null__') <> coalesce(excluded.message_type::text, '__null__')
          )
          OR (
            NOT (${incomingPreservesExistingContent})
            AND coalesce(${messages.subType}::text, '__null__') <> coalesce(excluded.sub_type::text, '__null__')
          )
          OR (
            NOT (${incomingPreservesExistingContent})
            AND coalesce(${messages.mediaType}::text, '__null__') <> coalesce(excluded.media_type::text, '__null__')
          )
          OR coalesce(${messages.recallStatus}::text, '__null__') <> coalesce(excluded.recall_status::text, '__null__')
          OR coalesce((${resolvedIncomingIsSystem})::text, '__null__') <> coalesce(${messages.isSystem}::text, '__null__')
          OR coalesce((${resolvedIncomingMessageKind})::text, '__null__') <> coalesce(${messages.messageKind}::text, '__null__')
          OR coalesce(${messages.quote}::text, '__null__') <> coalesce((${effectiveIncomingQuote})::text, '__null__')
          -- raw_json contains volatile sender/profile metadata. It is refreshed
          -- whenever a stable message field changes, but raw-only differences do
          -- not make an otherwise identical API page a database update.
          OR (${incomingIsRecallPlaceholder} AND ${messages.isRecalled} = 0)
          OR excluded.alert_eligible > ${messages.alertEligible}
        `,
      })
      .returning({ inserted: sql<boolean>`xmax = 0` })
      .execute();

    const row = result[0];
    return { changed: Boolean(row), inserted: Boolean(row?.inserted) };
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
  async resolveQuotesForBatch(
    accountId: string,
    groupId: string,
    batch: Array<{
      messageId: string;
      content: string | null;
      messageTime: number | null;
      inserted: boolean;
      changed: boolean;
      quote: unknown;
    }>,
    deadline?: number,
  ): Promise<{ forwardLinked: number; reverseLinked: number }> {
    const checkBudget = (): void => {
      if (deadline != null && performance.now() >= deadline) throw new Error('Quote repair time budget exceeded');
    };
    type QuoteCandidate = {
      messageId: string;
      messageTime: number | null;
      quote: ApiQuote;
      inserted: boolean;
    };
    const candidates = new Map<string, QuoteCandidate>();
    const insertedIds = new Set(batch.filter((item) => item.inserted).map((item) => item.messageId));
    const pendingSourceIds = new Set<string>();
    const pendingSourceTexts = new Set<string>();
    const collectQuoteReferences = (value: unknown): void => {
      const root = normalizeApiQuote(value);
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
    const candidateIds = [...new Set(batch
      .filter((item) => item.changed || (
        item.quote && typeof item.quote === 'object'
      ))
      .map((item) => item.messageId))];

    const addCandidate = (candidate: QuoteCandidate): void => {
      const existing = candidates.get(candidate.messageId);
      candidates.set(candidate.messageId, existing
        ? { ...candidate, inserted: existing.inserted || candidate.inserted }
        : candidate);
    };

    // Read the stored quote after upsertMessage has applied its idempotent
    // merge. The incoming parser tree does not include messageIds already
    // persisted by an earlier crawl, but its nested nodes may still need work.
    let candidateRows: QuoteSourceRow[] = [];
    if (candidateIds.length > 0) {
      candidateRows = await this.loadQuoteSourceRowsByIds(accountId, groupId, candidateIds);
      for (const row of candidateRows) {
        const quote = normalizeApiQuote(row.quote);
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
    const reverseSources = batch.filter((item) => item.inserted || item.changed);
    const reverseMatchTexts = [...new Set(reverseSources
      .flatMap((item) => quoteSourceTexts(item.content, item.quote)))];
    if (reverseMatchTexts.length > 0) {
      // A reply predating every changed source cannot quote any of them.
      // Common short reply text otherwise pulls hundreds of older quote trees
      // into source expansion and stalls the next realtime acquisition. Keep
      // NULL-time replies: their chronology is checked by message ID instead.
      const earliestSourceTime = reverseSources.reduce(
        (earliest, item) => Math.min(earliest, item.messageTime ?? 0),
        Infinity,
      );
      // Quote depth is bounded by the parser, so enumerate the paths and use
      // one pattern-ops index per path. The exact lookup covers ordinary
      // quotes. The second lookup is restricted to changed source prefixes
      // and values ending in an ellipsis; the path indexes keep that fallback
      // limited to relevant quote rows, and the JS tree matcher performs the
      // authoritative prefix check.
      const quoteTextPaths = Array.from({ length: 11 }, (_, depth) => this.quoteTextPath(depth));
      const reverseTextPrefixes = [...new Set(reverseMatchTexts.map(quoteIndexPrefix))];
      const reverseMatchConditions: SQL[] = [
        or(...quoteTextPaths.map((path) => and(
          inArray(this.quoteTextIndexPrefixPath(path), reverseTextPrefixes),
          inArray(path, reverseMatchTexts),
        )!))!,
      ];
      const truncatedPrefixPatterns = [...new Set(reverseMatchTexts
        .map((text) => quotePrefix(text))
        .filter(Boolean)
        .map((prefix) => `${escapeLikePattern(prefix)}%`))];
      if (truncatedPrefixPatterns.length > 0) {
        reverseMatchConditions.push(or(...quoteTextPaths.flatMap((path) => (
          truncatedPrefixPatterns.map((pattern) => sql`(
            ${this.quoteTextIndexPrefixPath(path)} LIKE ${pattern} ESCAPE '\\'
            AND ${path} LIKE ${pattern} ESCAPE '\\'
            AND ${path} LIKE '%…'
          )`)
        )))!);
      }
      const reverseTextSet = new Set(reverseMatchTexts);
      for (const reverseMatch of reverseMatchConditions) {
        checkBudget();
        const rows = await this.db.select({
          messageId: messages.messageId,
          messageTime: messages.messageTime,
          quote: messages.quote,
        }).from(messages).where(and(
          eq(messages.accountId, accountId),
          eq(messages.groupId, groupId),
          eq(messages.isDeleted, 0),
          or(isNull(messages.messageTime), gte(messages.messageTime, earliestSourceTime)),
          sql`${messages.quote} IS NOT NULL AND ${messages.quote} != 'null'::jsonb`,
          reverseMatch,
        )).execute();
        for (const row of rows) {
          const quote = normalizeApiQuote(row.quote);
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
      const source = quoteSourceFromRow(row);
      // A source loaded by ID and by text is the same logical row. Collect its
      // parsed quote references even when the ID was already seen, then keep a
      // single object in the lookup maps.
      collectQuoteReferences(source.quote);
      if (sourcesById.has(source.messageId)) return;
      sourcesById.set(source.messageId, source);
      for (const text of quoteSourceTexts(source.content, source.quote)) {
        const exact = sourcesByExactText.get(text);
        if (exact) exact.push(source);
        else sourcesByExactText.set(text, [source]);
        const codePoints = Array.from(text);
        for (let length = 1; length <= Math.min(2, codePoints.length); length += 1) {
          const key = codePoints.slice(0, length).join('\u0000');
          const prefix = sourcesByPrefix.get(key);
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
      const sourceIds = [...pendingSourceIds].filter((id) => !loadedSourceIds.has(id));
      for (const id of sourceIds) loadedSourceIds.add(id);
      if (sourceIds.length > 0) {
        const rows = await this.loadQuoteSourceRowsByIds(accountId, groupId, sourceIds);
        for (const row of rows) addSource(row);
      }

      const sourceTexts = [...pendingSourceTexts].filter((text) => {
        const key = text.endsWith('…') ? `prefix:${text.slice(0, -1)}` : `exact:${text}`;
        return !loadedSourceTextKeys.has(key);
      });
      for (const text of sourceTexts) {
        loadedSourceTextKeys.add(text.endsWith('…')
          ? `prefix:${text.slice(0, -1)}`
          : `exact:${text}`);
      }
      if (sourceTexts.length > 0) {
        const exactTexts = sourceTexts.filter((text) => !text.endsWith('…'));
        const prefixes = sourceTexts
          .filter((text) => text.endsWith('…'))
          .map((text) => text.slice(0, -1))
          .filter(Boolean);
        const rows = await this.loadQuoteSourceRowsByTexts(accountId, groupId, exactTexts, prefixes);
        for (const row of rows) addSource(row);
      }

      if (sourceIds.length === 0 && sourceTexts.length === 0) break;
    }

    let forwardLinked = 0;
    let reverseLinked = 0;
    const orderedCandidates = [...candidates.values()].sort((left, right) => {
      const timeDiff = (left.messageTime ?? 0) - (right.messageTime ?? 0);
      return timeDiff || compareMessageId(left.messageId, right.messageId);
    });
    for (const candidate of orderedCandidates) {
      checkBudget();
      const resolved = await resolveQuoteTree(candidate.quote, {
        messageId: candidate.messageId,
        messageTime: candidate.messageTime,
      }, {
        findById: async (messageId) => sourcesById.get(messageId),
        findByContent: async (quotedContent, quotedSender, before) => {
          const sourcePool = quotedContent.endsWith('…')
            ? sourcesByPrefix.get(quotePrefixKey(quotedContent.slice(0, -1))) ?? []
            : sourcesByExactText.get(quotedContent) ?? [];
          const matchingSources = [...new Set(sourcePool)]
            .filter((source) => quoteSourcePrecedes(source, before))
            .filter((source) => quoteSourceMatchesContent(source, quotedContent))
            .sort(compareQuoteSourcesDescending)
            .slice(0, 20);
          if (quotedSender) {
            const senderMatch = matchingSources.find((source) => source.senderName === quotedSender);
            if (senderMatch) return senderMatch;
          }
          return matchingSources.length === 1 ? matchingSources[0] : undefined;
        },
      });
      if (!resolved.changed) continue;
      const updated = await this.db.update(messages)
        .set({
          quote: resolved.quote,
          updatedAt: nowEpochSql,
        })
        .where(and(
          eq(messages.accountId, accountId),
          eq(messages.groupId, groupId),
          eq(messages.messageId, candidate.messageId),
          sql`${messages.quote} = ${JSON.stringify(candidate.quote)}::jsonb`,
        ))
        .returning({ messageId: messages.messageId })
        .execute();
      if (updated.length === 0) continue;
      if (candidate.inserted) forwardLinked++;
      else reverseLinked++;
    }

    return { forwardLinked, reverseLinked };
  }

  private quoteTextPath(depth: number): SQL<string | null> {
    let node: SQL<unknown> = sql`${messages.quote}`;
    for (let index = 0; index < depth; index += 1) {
      node = sql`${node}->'nested'`;
    }
    return sql`${node}->>'quotedContent'`;
  }

  private quoteTextIndexPrefixPath(path: SQL<string | null>): SQL<string | null> {
    return sql`left((${path}), ${sql.raw(String(MESSAGE_TEXT_INDEX_PREFIX_LENGTH))})`;
  }

  private quoteSourceQuery() {
    const sourceSenderName = sql<string | null>`coalesce(
      nullif(${messages.senderName}, ''),
      nullif(${users.screenName}, '')
    )`;
    return this.db.select({
      messageId: messages.messageId,
      messageTime: messages.messageTime,
      senderName: sourceSenderName,
      senderUid: messages.senderUid,
      content: messages.content,
      visibleText: sql<string | null>`${messages.quote}->>'text'`,
      quote: messages.quote,
    }).from(messages)
      .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)));
  }

  private async loadQuoteSourceRowsByIds(
    accountId: string,
    groupId: string,
    messageIds: readonly string[],
  ): Promise<QuoteSourceRow[]> {
    if (messageIds.length === 0) return [];
    return this.quoteSourceQuery().where(and(
      eq(messages.accountId, accountId),
      eq(messages.groupId, groupId),
      inArray(messages.messageId, messageIds),
      eq(messages.isDeleted, 0),
    )!).execute();
  }

  private async loadQuoteSourceRowsByTexts(
    accountId: string,
    groupId: string,
    exactTexts: readonly string[],
    prefixes: readonly string[],
  ): Promise<QuoteSourceRow[]> {
    // Long quote chains can expand into hundreds of distinct source texts.
    // One large OR/IN expression makes PostgreSQL choose broad scans over the
    // legacy regexp index. Bound each lookup while retaining every candidate;
    // the caller still applies the same chronology/ambiguity checks.
    const batchSize = 16;
    const exact = [...new Set(exactTexts.filter(Boolean))];
    const starts = [...new Set(prefixes.filter(Boolean))];
    if (exact.length + starts.length > batchSize) {
      const rows = new Map<string, QuoteSourceRow>();
      for (let offset = 0; offset < exact.length; offset += batchSize) {
        for (const row of await this.loadQuoteSourceRowsByTexts(accountId, groupId, exact.slice(offset, offset + batchSize), [])) rows.set(row.messageId, row);
      }
      for (let offset = 0; offset < starts.length; offset += batchSize) {
        for (const row of await this.loadQuoteSourceRowsByTexts(accountId, groupId, [], starts.slice(offset, offset + batchSize))) rows.set(row.messageId, row);
      }
      return [...rows.values()];
    }
    const exactValues = [...new Set(exactTexts.filter(Boolean))];
    const sourcePrefixes = [...new Set(prefixes.filter(Boolean))];
    const prefixPatterns = sourcePrefixes.map((prefix) => `${escapeLikePattern(prefix)}%`);
    if (exactValues.length === 0 && prefixPatterns.length === 0) return [];
    const exactIndexValues = [...new Set(exactValues.map(quoteIndexPrefix))];
    const indexedPrefixPatterns = [...new Set(sourcePrefixes.map((prefix) => (
      `${escapeLikePattern(quoteIndexPrefix(prefix))}%`
    )))];

    const sourceVisibleText = sql`${messages.quote}->>'text'`;
    const legacyVisibleText = legacyQuoteVisibleTextSql(messages.content);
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
        indexedMatchParts.push(inArray(
          sql`left((${expression}), ${sql.raw(String(MESSAGE_TEXT_INDEX_PREFIX_LENGTH))})`,
          exactIndexValues,
        ));
      }
      for (const pattern of indexedPrefixPatterns) {
        indexedMatchParts.push(sql`left((${expression}), ${sql.raw(String(MESSAGE_TEXT_INDEX_PREFIX_LENGTH))}) LIKE ${pattern} ESCAPE '\\'`);
      }
      const matchParts: SQL[] = [];
      if (exactValues.length > 0) matchParts.push(inArray(expression, exactValues));
      for (const pattern of prefixPatterns) {
        matchParts.push(sql`${expression} LIKE ${pattern} ESCAPE '\\'`);
      }
      const match = and(or(...indexedMatchParts)!, or(...matchParts)!);
      if (!match) continue;
      const rows = await this.quoteSourceQuery().where(and(
        eq(messages.accountId, accountId),
        eq(messages.groupId, groupId),
        eq(messages.isDeleted, 0),
        guard,
        match,
      )!).execute();
      for (const row of rows) rowsByMessageId.set(row.messageId, row);
    }
    return [...rowsByMessageId.values()];
  }

  // ── Assets ────────────────────────────────────────────────────────────────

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
        rawJson: asset.rawJson ?? null,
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
          ${messageAssets.url} IS DISTINCT FROM coalesce(excluded.url, ${messageAssets.url})
          OR ${messageAssets.title} IS DISTINCT FROM coalesce(excluded.title, ${messageAssets.title})
          OR ${messageAssets.rawJson} IS DISTINCT FROM coalesce(excluded.raw_json, ${messageAssets.rawJson})
        `,
      })
      .execute();
  }

  async listBrokenFidAssets(filters: {
    accountId?: string;
    groupId?: string;
    ownerUserId?: string;
  } = {}): Promise<Array<{ accountId: string; groupId: string; messageId: string; assetKey: string }>> {
    const conditions: SQL<unknown>[] = [
      eq(messageAssets.assetType, 'fid'),
      or(isNull(messageAssets.url), eq(messageAssets.url, ''))!,
    ];
    if (filters.accountId) conditions.push(eq(messageAssets.accountId, filters.accountId));
    if (filters.groupId) conditions.push(eq(messageAssets.groupId, filters.groupId));
    const ownerCondition = ownedAccountCondition(this.db, messageAssets.accountId, filters.ownerUserId);
    if (ownerCondition) conditions.push(ownerCondition);
    return this.db
      .select({
        accountId: messageAssets.accountId,
        groupId: messageAssets.groupId,
        messageId: messageAssets.messageId,
        assetKey: messageAssets.assetKey,
      })
      .from(messageAssets)
      .where(and(...conditions))
      .orderBy(desc(messageAssets.messageId))
      .execute();
  }

  // ── Proxy cache ───────────────────────────────────────────────────────────

  async getCachedAsset(cacheKey: string): Promise<CachedAsset | undefined> {
    const now = Math.floor(Date.now() / 1000);
    const rows = await this.db
      .select({ contentType: proxyCache.contentType, data: proxyCache.data, expiresAt: proxyCache.expiresAt })
      .from(proxyCache)
      .where(and(eq(proxyCache.cacheKey, cacheKey), or(isNull(proxyCache.expiresAt), gt(proxyCache.expiresAt, now))))
      .limit(1);
    const row = rows[0];
    if (!row) return undefined;
    return {
      contentType: row.contentType,
      data: row.data as Buffer,
      expiresAt: row.expiresAt === null ? null : row.expiresAt * 1000,
    };
  }

  async setCachedAsset(cacheKey: string, entry: CachedAsset): Promise<void> {
    await this.db
      .insert(proxyCache)
      .values({
        cacheKey,
        contentType: entry.contentType,
        data: entry.data,
        expiresAt: entry.expiresAt === null ? null : Math.floor(entry.expiresAt / 1000),
      })
      .onConflictDoUpdate({
        target: proxyCache.cacheKey,
        set: {
          contentType: sql`excluded.content_type`,
          data: sql`excluded.data`,
          // Once an avatar has been made permanent, an ordinary media request
          // for the same URL must not downgrade its lifetime.
          expiresAt: sql`CASE WHEN ${proxyCache.expiresAt} IS NULL THEN NULL ELSE excluded.expires_at END`,
        },
      })
      .execute();
  }

  async evictExpiredCachedAssets(): Promise<number> {
    const now = Math.floor(Date.now() / 1000);
    const result = await this.db.delete(proxyCache).where(lte(proxyCache.expiresAt, now)).execute();
    return Number(result.rowCount || 0);
  }

  // ── Message queries ───────────────────────────────────────────────────────

  private buildMessageConditions(query: Omit<MessageQuery, 'limit'>, pageBounds?: SearchPageBounds): Array<SQL<unknown> | undefined> {
    const conditions: SQL[] = messageReadScopeConditions(this.db, messages, query);
    if (query.search?.trim()) {
      const parsed = parseSearchQuery(query.search);
      conditions.push(searchExpressionCondition(this.db, parsed.expression, query, pageBounds));
    }
    return conditions;
  }

  /**
   * Deterministic lexical relevance score. Exact substring matches dominate,
   * while pg_trgm similarity provides useful ordering for longer phrases and
   * spelling variants. The exact filters above remain authoritative: ranking
   * never broadens the result set or changes filter semantics.
   */
  private messageSearchScore(rawSearch: string): SQL<number> {
    const parsed = parseSearchQuery(rawSearch);
    const parts: SQL[] = [];
    const userScreenName = sql<string>`coalesce(${users.screenName}, '')`;
    for (const term of parsed.positiveTextTerms) {
      const pattern = `%${escapeLikePattern(term)}%`;
      parts.push(sql`(
        CASE WHEN coalesce(${messages.content}, '') LIKE ${pattern} ESCAPE '\\' THEN 3.0 ELSE 0.0 END
        + CASE WHEN coalesce(${messages.senderName}, '') LIKE ${pattern} ESCAPE '\\' THEN 1.5 ELSE 0.0 END
        + CASE WHEN coalesce(${messages.senderUid}, '') LIKE ${pattern} ESCAPE '\\' THEN 1.0 ELSE 0.0 END
        + CASE WHEN ${userScreenName} LIKE ${pattern} ESCAPE '\\' THEN 1.5 ELSE 0.0 END
        + greatest(
            similarity(coalesce(${messages.content}, ''), ${term}),
            similarity(coalesce(${messages.senderName}, ''), ${term}),
            similarity(coalesce(${messages.senderUid}, ''), ${term}),
            similarity(${userScreenName}, ${term})
          )
      )`);
    }
    for (const term of parsed.positiveSenderTerms) {
      const pattern = `%${escapeLikePattern(term)}%`;
      parts.push(sql`(
        CASE WHEN coalesce(${messages.senderName}, '') LIKE ${pattern} ESCAPE '\\' THEN 2.0 ELSE 0.0 END
        + CASE WHEN coalesce(${messages.senderUid}, '') LIKE ${pattern} ESCAPE '\\' THEN 1.5 ELSE 0.0 END
        + CASE WHEN ${userScreenName} LIKE ${pattern} ESCAPE '\\' THEN 2.0 ELSE 0.0 END
        + greatest(
            similarity(coalesce(${messages.senderName}, ''), ${term}),
            similarity(coalesce(${messages.senderUid}, ''), ${term}),
            similarity(${userScreenName}, ${term})
          )
      )`);
    }
    if (parts.length === 0) return sql<number>`0::double precision`;
    return sql<number>`round((${sql.join(parts, sql` + `)})::numeric, 6)::double precision`;
  }

  async newestMessageId(accountId: string, groupId: string): Promise<string | undefined> {
    const rows = await this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0)))
      // Order by message-id only: this value seeds Weibo's mid-based pagination
      // cursor and is compared via compareMessageId, so it must be the true
      // monotonic max — not the max-by-(nullable, second-granularity) time.
      .orderBy(sql`${messageIdOrderExpr(messages.messageId)} DESC`, desc(messages.messageId))
      .limit(1);
    return rows[0]?.messageId;
  }

  async oldestMessageId(accountId: string, groupId: string): Promise<string | undefined> {
    const rows = await this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0)))
      // Order by message-id only (the monotonic pagination cursor) — see
      // newestMessageId. Min-by-time can differ from min-by-id when times are
      // null or non-monotonic, which would corrupt the resume cursor.
      .orderBy(sql`${messageIdOrderExpr(messages.messageId)} ASC`, asc(messages.messageId))
      .limit(1);
    return rows[0]?.messageId;
  }

  async listMessages(query: MessageQuery): Promise<Array<Record<string, unknown>>> {
    const conditions = this.buildMessageConditions(query);
    const rows = await queryMessages(this.db, and(...conditions)!, true, query.limit);
    return hydrateMessageRows(this.db, rows.reverse());
  }

  /** Bounded lexical candidates for reciprocal-rank fusion with vector search. */
  async listLexicalSearchCandidates(query: MessageQuery, limit: number): Promise<LexicalMessageCandidate[]> {
    if (!query.search?.trim()) return [];
    const searchScore = this.messageSearchScore(query.search);
    const parsed = parseSearchQuery(query.search);
    const constantScore = !parsed.positiveTextTerms.length && !parsed.positiveSenderTerms.length;
    const keys = expressionCandidateKeys(this.db, parsed.expression, query,
      constantScore ? { limit: Math.max(1, limit), orderDesc: true } : undefined);
    const rows = await this.db
      .select({
        accountId: sql<string>`${messages.accountId}`,
        groupId: sql<string>`${messages.groupId}`,
        messageId: sql<string>`${messages.messageId}`,
        messageTime: messageTimeOrderExpr,
        lexicalScore: searchScore,
      })
      .from(rankedMessageSource(this.db, keys))
      .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)))
      .orderBy(
        sql`${searchScore} DESC`,
        desc(messageTimeOrderExpr),
        sql`${messageIdOrderExpr(messages.messageId)} DESC`,
        desc(messages.messageId),
        desc(messages.accountId),
        desc(messages.groupId),
      )
      .limit(Math.max(1, limit));
    return rows.map((row) => ({ ...row, lexicalScore: Number(row.lexicalScore) }));
  }

  async listMessagesPage(query: MessagePageQuery): Promise<MessagePage> {
    const limit = Math.max(1, query.limit);
    const order = query.order === 'asc' ? 'asc' : 'desc';
    const sort = query.sort === 'relevance' ? 'relevance' : 'time';
    const conditions = this.buildMessageConditions(query, sort === 'time'
      ? { limit: limit + 1, orderDesc: order === 'desc', cursor: query.cursor } : undefined);
    const rankCandidateWhere = and(...conditions)!;
    let rankCursorWhere: SQL<unknown> | undefined;
    const parsedRank = sort === 'relevance' && query.search?.trim() ? parseSearchQuery(query.search) : undefined;
    const constantRank = parsedRank && !parsedRank.positiveTextTerms.length && !parsedRank.positiveSenderTerms.length;
    const rankCandidateKeys = parsedRank ? expressionCandidateKeys(this.db, parsedRank.expression, query,
      constantRank && (!query.cursor || query.cursor.relevance === 0)
        ? { limit: limit + 1, orderDesc: true, cursor: query.cursor } : undefined) : undefined;
    const searchScore = query.search?.trim() ? this.messageSearchScore(query.search) : undefined;
    if (query.cursor) {
      const t = query.cursor.messageTime;
      const mid = query.cursor.messageId;
      const accountId = query.cursor.accountId;
      const groupId = query.cursor.groupId;
      // Compare on the same coalesced key queryMessages orders by, so null-time
      // rows (collapsed to 0) page consistently instead of being skipped.
      const rowKey = sql`(
        ${messageTimeOrderExpr}, ${messageIdOrderExpr(messages.messageId)}, ${messages.messageId},
        ${messages.accountId}, ${messages.groupId}
      )`;
      const cursorKey = sql`(
        ${t}, ${messageIdOrderExpr(mid)}, ${mid}, ${accountId}, ${groupId}
      )`;
      if (sort === 'relevance') {
        if (searchScore === undefined || query.cursor.relevance === undefined) {
          throw new Error('relevance cursor requires a search score');
        }
        const relevanceRowKey = sql`(
          ${searchScore}, ${messageTimeOrderExpr}, ${messageIdOrderExpr(messages.messageId)}, ${messages.messageId},
          ${messages.accountId}, ${messages.groupId}
        )`;
        const relevanceCursorKey = sql`(
          ${query.cursor.relevance}, ${t}, ${messageIdOrderExpr(mid)}, ${mid}, ${accountId}, ${groupId}
        )`;
        rankCursorWhere = sql`${relevanceRowKey} < ${relevanceCursorKey}`;
        conditions.push(rankCursorWhere);
      } else {
        conditions.push(order === 'desc' ? sql`${rowKey} < ${cursorKey}` : sql`${rowKey} > ${cursorKey}`);
      }
    }

    const relevanceOrder: SQL[] | undefined = sort === 'relevance' && searchScore
      ? [
        sql`${searchScore} DESC`,
        desc(messageTimeOrderExpr),
        sql`${messageIdOrderExpr(messages.messageId)} DESC`,
        desc(messages.messageId),
        desc(messages.accountId),
        desc(messages.groupId),
      ]
      : undefined;
    const rows = await queryMessages(this.db, and(...conditions)!, order === 'desc', limit + 1, {
      searchScore,
      rankCandidateWhere,
      rankCandidateKeys,
      rankCursorWhere,
      orderBy: relevanceOrder,
    });
    const pageRows = rows.slice(0, limit);
    const nextRow = rows.length > limit ? pageRows.at(-1) : undefined;
    return {
      messages: await hydrateMessageRows(this.db, pageRows),
      nextCursor: nextRow
        ? {
          messageTime: Number(nextRow.messageTime ?? 0),
          messageId: String(nextRow.messageId),
          accountId: String(nextRow.accountId),
          groupId: String(nextRow.groupId),
          ...(sort === 'relevance' ? { relevance: Number(nextRow._searchScore ?? 0) } : {}),
        }
        : undefined,
    };
  }

  /** Read a bounded set of messages in the caller's order without N+1 queries. */
  async getMessagesByKeys(keys: MessageResourceKey[], ownerUserId?: string): Promise<Array<Record<string, unknown>>> {
    if (keys.length > 500) {
      const result: Array<Record<string, unknown>> = [];
      for (let start = 0; start < keys.length; start += 500) {
        result.push(...await this.getMessagesByKeys(keys.slice(start, start + 500), ownerUserId));
      }
      return result;
    }
    if (keys.length === 0) return [];
    const tuples = sql.join(
      keys.map((key) => sql`(${key.accountId}, ${key.groupId}, ${key.messageId})`),
      sql`, `,
    );
    const rows = await queryMessages(
      this.db,
      and(
        ...messageReadScopeConditions(this.db, messages, { ownerUserId }),
        sql`(${messages.accountId}, ${messages.groupId}, ${messages.messageId}) IN (${tuples})`,
      )!,
      true,
      keys.length,
    );
    const hydrated = await hydrateMessageRows(this.db, rows);
    const byKey = new Map(hydrated.map((row) => [messageKey(row), row]));
    return keys.flatMap((key) => {
      const row = byKey.get(`${key.accountId}\0${key.groupId}\0${key.messageId}`);
      return row ? [row] : [];
    });
  }

  /** Lightweight quote metadata; never hydrate text, raw payloads or attachments. */
  async getMessageSendersByKeys(keys: MessageResourceKey[], ownerUserId: string): Promise<Array<{
    messageId: string; senderUid: string | null; senderName: string | null;
  }>> {
    const result: Array<{ messageId: string; senderUid: string | null; senderName: string | null }> = [];
    for (let start = 0; start < keys.length; start += 500) {
      const tuples = sql.join(keys.slice(start, start + 500).map((key) =>
        sql`(${key.accountId}, ${key.groupId}, ${key.messageId})`), sql`, `);
      result.push(...await this.db.select({
        messageId: messages.messageId, senderUid: messages.senderUid,
        senderName: sql<string | null>`coalesce(nullif(${messages.senderName}, ''), nullif(${users.screenName}, ''))`,
      }).from(messages).leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)))
        .where(and(...messageReadScopeConditions(this.db, messages, { ownerUserId }),
          sql`(${messages.accountId}, ${messages.groupId}, ${messages.messageId}) IN (${tuples})`)));
    }
    return result;
  }

  /** Read a bounded set of assets in one query, preserving the caller's order. */
  async getAssetsByKeys(keys: AssetResourceKey[], ownerUserId?: string): Promise<Array<Record<string, unknown>>> {
    if (keys.length === 0) return [];
    const tuples = sql.join(
      keys.map((key) => sql`(
        ${key.accountId}, ${key.groupId}, ${key.messageId}, ${key.assetType}, ${key.assetKey}
      )`),
      sql`, `,
    );
    const rows = await this.db
      .select({
        accountId: messageAssets.accountId,
        groupId: messageAssets.groupId,
        messageId: messageAssets.messageId,
        assetType: messageAssets.assetType,
        assetKey: messageAssets.assetKey,
        url: messageAssets.url,
        title: messageAssets.title,
        rawJson: messageAssets.rawJson,
      })
      .from(messageAssets)
      .where(and(
        sql`(
          ${messageAssets.accountId}, ${messageAssets.groupId}, ${messageAssets.messageId},
          ${messageAssets.assetType}, ${messageAssets.assetKey}
        ) IN (${tuples})`,
        ownedAccountCondition(this.db, messageAssets.accountId, ownerUserId),
      ))
      .execute();
    const byKey = new Map(rows.filter(row => !isIdentityAsset(row)).map((row) => [
      `${row.accountId}\0${row.groupId}\0${row.messageId}\0${row.assetType}\0${row.assetKey}`,
      presentAsset(row),
    ]));
    return keys.flatMap((key) => {
      const row = byKey.get(`${key.accountId}\0${key.groupId}\0${key.messageId}\0${key.assetType}\0${key.assetKey}`);
      return row ? [row] : [];
    });
  }

  async messageContext(query: MessageContextQuery): Promise<Array<Record<string, unknown>>> {
    const before = Math.max(0, query.before ?? 30);
    const after = Math.max(0, query.after ?? 30);
    const scope: MessageReadScope = {
      ownerUserId: query.ownerUserId,
      accountId: query.accountId,
      groupId: query.groupId,
    };
    const scopeConditions = messageReadScopeConditions(this.db, messages, scope);
    const rows = await this.db
      .select({
        accountId: messages.accountId,
        groupId: messages.groupId,
        messageId: messages.messageId,
        messageTime: messages.messageTime,
      })
      .from(messages)
      .where(and(
        ...scopeConditions,
        eq(messages.messageId, query.messageId),
      ))
      .limit(1);
    const target = rows[0];
    if (!target) return [];

    const t = target.messageTime ?? 0;
    const mid = query.messageId;
    const base = and(...scopeConditions)!;

    const older = (await queryMessages(
      this.db,
      and(base, sql`(
        ${messageTimeOrderExpr}, ${messageIdOrderExpr(messages.messageId)}, ${messages.messageId}
      ) <= (${t}, ${messageIdOrderExpr(mid)}, ${mid})`)!,
      true, before + 1,
    )).reverse();

    const newer = await queryMessages(
      this.db,
      and(base, sql`(
        ${messageTimeOrderExpr}, ${messageIdOrderExpr(messages.messageId)}, ${messages.messageId}
      ) > (${t}, ${messageIdOrderExpr(mid)}, ${mid})`)!,
      false, after,
    );

    const deduped = new Map<string, Record<string, unknown>>();
    const mk = (row: Record<string, unknown>) => `${row.accountId}\0${row.groupId}\0${row.messageId}`;
    for (const row of [...older, ...newer]) deduped.set(mk(row), row);
    return hydrateMessageRows(this.db, [...deduped.values()].sort((a, b) => {
      const timeA = Number(a.messageTime || 0);
      const timeB = Number(b.messageTime || 0);
      if (timeA !== timeB) return timeA - timeB;
      return compareMessageId(String(a.messageId), String(b.messageId));
    }));
  }

  async messageWindow(query: MessageWindowQuery): Promise<Array<Record<string, unknown>>> {
    const limit = Math.max(1, query.limit);
    const scope: MessageReadScope = {
      ownerUserId: query.ownerUserId,
      accountId: query.accountId,
      groupId: query.groupId,
      senderUid: query.senderUid,
    };
    const scopeConditions = messageReadScopeConditions(this.db, messages, scope);
    const base = and(...scopeConditions)!;

    const cursorWhere = and(
      ...scopeConditions,
      eq(messages.messageId, query.beforeMessageId || query.afterMessageId || ''),
    );

    if (query.beforeMessageId) {
      const rows = await this.db
        .select({ messageTime: messages.messageTime })
        .from(messages)
        .where(cursorWhere)
        .limit(1);
      const cursor = rows[0];
      if (!cursor) return [];
      const t = cursor.messageTime ?? 0;
      return hydrateMessageRows(this.db, (await queryMessages(
        this.db,
        and(base, sql`(
          ${messageTimeOrderExpr}, ${messageIdOrderExpr(messages.messageId)}, ${messages.messageId}
        ) < (${t}, ${messageIdOrderExpr(query.beforeMessageId)}, ${query.beforeMessageId})`)!,
        true, limit,
      )).reverse());
    }

    if (query.afterMessageId) {
      const rows = await this.db
        .select({ messageTime: messages.messageTime })
        .from(messages)
        .where(cursorWhere)
        .limit(1);
      const cursor = rows[0];
      if (!cursor) return [];
      const t = cursor.messageTime ?? 0;
      return hydrateMessageRows(this.db, await queryMessages(
        this.db,
        and(base, sql`(
          ${messageTimeOrderExpr}, ${messageIdOrderExpr(messages.messageId)}, ${messages.messageId}
        ) > (${t}, ${messageIdOrderExpr(query.afterMessageId)}, ${query.afterMessageId})`)!,
        false, limit,
      ));
    }

    return hydrateMessageRows(this.db, (await queryMessages(this.db, base, true, limit)).reverse());
  }

  async findFirstMessageInRange(
    accountId: string,
    groupId: string,
    fromTs: number,
    toTs: number,
    ownerUserId?: string,
  ): Promise<string | undefined> {
    const rows = await this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(
        ...messageReadScopeConditions(this.db, messages, {
          ownerUserId,
          accountId,
          groupId,
          fromTs,
          toTs,
        }),
      ))
      .orderBy(asc(messages.messageTime), sql`${messageIdOrderExpr(messages.messageId)} ASC`, asc(messages.messageId))
      .limit(1);
    return rows[0]?.messageId;
  }

  private exportMessageConditions(opts: SampleMessagesOptions): Array<SQL<unknown> | undefined> {
    const conditions: (SQL<unknown> | undefined)[] = messageReadScopeConditions(
      this.db, messages, exportMessageReadScope(opts),
    );
    const keywords = parseExportKeywords(opts.keyword);
    if (keywords.length === 1) {
      const pattern = `%${escapeLikePattern(keywords[0]!)}%`;
      conditions.push(sql`${messages.content} LIKE ${pattern} ESCAPE '\\'`);
    } else if (keywords.length > 1) {
      conditions.push(or(...keywords.map((keyword) => {
        const pattern = `%${escapeLikePattern(keyword)}%`;
        return sql`${messages.content} LIKE ${pattern} ESCAPE '\\'`;
      }))!);
    }
    return conditions;
  }

  private async selectExportMessages(opts: SampleMessagesOptions, limit: number): Promise<ExportMessageRow[]> {
    const conditions: Array<SQL<unknown> | undefined> = this.exportMessageConditions(opts);
    const timeOrder = opts.order === 'desc' ? desc(messageTimeOrderExpr) : asc(messageTimeOrderExpr);
    const idOrder = opts.order === 'desc'
      ? sql`${messageIdOrderExpr(messages.messageId)} DESC`
      : sql`${messageIdOrderExpr(messages.messageId)} ASC`;
    const rows = await this.db
      .select({
        messageId: messages.messageId,
        messageTime: messages.messageTime,
        senderUid: messages.senderUid,
        senderName: sql<string | null>`coalesce(nullif(${messages.senderName}, ''), nullif(${users.screenName}, ''))`,
        content: messages.content,
        messageKind: messages.messageKind,
        quote: messages.quote,
      })
      .from(messages)
      .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)))
      .where(and(...conditions))
      .orderBy(
        timeOrder,
        idOrder,
        opts.order === 'desc' ? desc(messages.messageId) : asc(messages.messageId),
        opts.order === 'desc' ? desc(messages.accountId) : asc(messages.accountId),
        opts.order === 'desc' ? desc(messages.groupId) : asc(messages.groupId),
      )
      .limit(limit)
      .execute();
    return rows.map((row) => ({
      messageId: String(row.messageId),
      messageTime: row.messageTime != null ? Number(row.messageTime) : null,
      senderUid: row.senderUid != null ? String(row.senderUid) : null,
      senderName: row.senderName != null ? String(row.senderName) : null,
      content: row.content != null ? String(row.content) : null,
      messageKind: String(row.messageKind),
      quote: exportQuote(row.quote, row.content != null ? String(row.content) : null),
    }));
  }

  async exportMessages(opts: ExportMessagesOptions): Promise<ExportMessageRow[]> {
    // Always bound the result set. A missing/oversized limit falls back to a hard ceiling
    // so a wide date range on a busy group can never load unbounded rows into memory.
    const rowLimit = normalizeExportRowLimit(opts.limit);
    return this.selectExportMessages(opts, rowLimit);
  }

  async sampleMessages(opts: SampleMessagesOptions): Promise<ExportMessageRow[]> {
    const rowLimit = normalizeExportRowLimit(opts.limit);
    return this.selectExportMessages(opts, rowLimit);
  }

  /** Sample skinny text rows, then fold duplicates before transport/segmentation. */
  async wordCloudContentSample(opts: SampleMessagesOptions): Promise<{
    contents: Array<{ content: string | null; count: number }>;
    sampleSize: number;
    truncated: boolean;
  }> {
    const rowLimit = normalizeExportRowLimit(opts.limit);
    const direction = opts.order === 'desc' ? desc : asc;
    const order = [
      messageTimeOrderExpr, messageIdOrderExpr(messages.messageId), messages.messageId,
      messages.accountId, messages.groupId,
    ].map(value => direction(value));
    const sample = this.db.select({
      content: messages.content,
      position: sql<number>`row_number() OVER (ORDER BY ${sql.join(order, sql`, `)})`.as('sample_position'),
    }).from(messages)
      .where(and(...this.exportMessageConditions(opts)))
      .orderBy(...order)
      .limit(rowLimit + 1)
      .as('wordcloud_sample');
    const rows = await this.db.select({
      content: sample.content,
      count: sql<number>`count(*) FILTER (WHERE ${sample.position} <= ${rowLimit})::int`,
      probedCount: sql<number>`count(*)::int`,
    }).from(sample)
      .groupBy(sample.content)
      // Preserve original first-occurrence order, including tied word counts.
      .orderBy(sql`min(${sample.position}) ASC`);
    return {
      contents: rows.filter(row => Number(row.count) > 0)
        .map(row => ({ content: row.content, count: Number(row.count) })),
      sampleSize: rows.reduce((total, row) => total + Number(row.count), 0),
      truncated: rows.reduce((total, row) => total + Number(row.probedCount), 0) > rowLimit,
    };
  }

  /**
   * Return a chronological head/tail sample for a bounded analysis context.
   * The caller supplies the already-counted total so large ranges do not lose
   * their newest messages merely because the first page filled the limit.
   */
  async sampleMessagesAcrossRange(
    opts: SampleMessagesOptions,
    totalMessageCount: number,
  ): Promise<ExportMessageRow[]> {
    const rowLimit: number = normalizeExportRowLimit(opts.limit);
    if (totalMessageCount <= rowLimit) return this.selectExportMessages({ ...opts, order: 'asc' }, rowLimit);

    const headLimit: number = Math.ceil(rowLimit / 2);
    const tailLimit: number = rowLimit - headLimit;
    const headOptions: SampleMessagesOptions = { ...opts, order: 'asc' };
    const tailOptions: SampleMessagesOptions = { ...opts, order: 'desc' };
    const headPromise: Promise<ExportMessageRow[]> = this.selectExportMessages(headOptions, headLimit);
    const tailPromise: Promise<ExportMessageRow[]> = tailLimit > 0
      ? this.selectExportMessages(tailOptions, tailLimit)
      : Promise.resolve([]);
    const [head, descendingTail]: [ExportMessageRow[], ExportMessageRow[]] = await Promise.all([
      headPromise,
      tailPromise,
    ]);
    const rows: ExportMessageRow[] = [];
    const seenMessageIds: Set<string> = new Set<string>();
    const append = (message: ExportMessageRow): void => {
      if (seenMessageIds.has(message.messageId)) return;
      seenMessageIds.add(message.messageId);
      rows.push(message);
    };
    head.forEach((message: ExportMessageRow): void => append(message));
    [...descendingTail].reverse().forEach((message: ExportMessageRow): void => append(message));
    return rows;
  }

  async countMessages(opts: Omit<SampleMessagesOptions, 'limit' | 'order'>): Promise<number> {
    const conditions: Array<SQL<unknown> | undefined> = this.exportMessageConditions(opts);
    const rows: Array<{ count: number }> = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(and(...conditions))
      .execute();
    return Number(rows[0]?.count ?? 0);
  }

  async exportMessagesResult(opts: ExportMessagesOptions): Promise<{
    rows: ExportMessageRow[];
    rowLimit: number;
    truncated: boolean;
  }> {
    const rowLimit = normalizeExportRowLimit(opts.limit);
    const probed = await this.selectExportMessages(opts, rowLimit + 1);
    return {
      rows: probed.slice(0, rowLimit),
      rowLimit,
      truncated: probed.length > rowLimit,
    };
  }

  /**
   * Load one sender's messages (chronological, asset-hydrated) for the
   * per-user export. Uses the full message selection so the export service can
   * render media attachments, quotes and system notices, and keeps the same
   * ownership + row-limit guarantees as the tabular export.
   */
  async listUserMessagesForExport(opts: {
    ownerUserId?: string;
    accountId: string;
    groupId: string;
    senderUid: string;
    from?: number;
    to?: number;
    limit?: number;
  }): Promise<{ rows: Array<Record<string, unknown>>; rowLimit: number; truncated: boolean }> {
    const rowLimit = normalizeExportRowLimit(opts.limit);
    const base = and(
      ...messageReadScopeConditions(this.db, messages, exportMessageReadScope(opts)),
      eq(messages.isSystem, 0),
      sql`NOT (
        ${messages.content} ~ '^.{1,160} 加入了群$'
        OR ${messages.content} ~ '^.{1,160} (退出|离开|移出)了群$'
        OR ${messages.content} ~ '^.{1,160} 被管理员禁言[0-9]+(分钟|小时)$'
        OR ${messages.content} ~ '^群主 .+(开启|关闭)了全员禁言$'
        OR ${messages.content} LIKE '%群聊是网络公共空间%'
      )`,
    )!;
    const rows = await queryMessages(this.db, base, false, rowLimit + 1);
    const pageRows = rows.slice(0, rowLimit);
    return {
      rows: await hydrateMessageRows(this.db, pageRows),
      rowLimit,
      truncated: rows.length > rowLimit,
    };
  }

  async deleteMessages(accountId: string, groupId?: string, ownerUserId?: string): Promise<number> {
    const messageWhere = groupId
      ? and(
        eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0),
        ownedAccountCondition(this.db, messages.accountId, ownerUserId),
      )
      : and(
        eq(messages.accountId, accountId), eq(messages.isDeleted, 0),
        ownedAccountCondition(this.db, messages.accountId, ownerUserId),
      );
    const result = await this.db
      .update(messages)
      .set({ isDeleted: 1, deletedAt: sql<number>`coalesce(${messages.deletedAt}, ${nowEpochSql})`, updatedAt: nowEpochSql })
      .where(messageWhere)
      .execute();
    return Number(result.rowCount ?? 0);
  }

  private trashConditions(target: MessageTrashTarget, ownerUserId?: string): SQL[] {
    const conditions: SQL[] = [eq(messages.isDeleted, 1)];
    const ownerCondition = ownedAccountCondition(this.db, messages.accountId, ownerUserId);
    if (ownerCondition) conditions.push(ownerCondition);
    if (target.keys && target.keys.length > 0) {
      const tuples = sql.join(
        target.keys.map((key) => sql`(${key.accountId}, ${key.groupId}, ${key.messageId})`),
        sql`, `,
      );
      conditions.push(sql`(${messages.accountId}, ${messages.groupId}, ${messages.messageId}) IN (${tuples})`);
      return conditions;
    }
    if (target.accountId) conditions.push(eq(messages.accountId, target.accountId));
    if (target.groupId) conditions.push(eq(messages.groupId, target.groupId));
    return conditions;
  }

  async listDeletedMessages(options: {
    accountId?: string;
    groupId?: string;
    limit?: number;
    offset?: number;
    ownerUserId?: string;
  } = {}): Promise<MessageTrashPage> {
    const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 50), 200));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const conditions = this.trashConditions(
      { accountId: options.accountId, groupId: options.groupId }, options.ownerUserId,
    );
    const trashOrder: SQL[] = [
      sql`${messages.deletedAt} DESC NULLS LAST`,
      desc(messageTimeOrderExpr),
      sql`${messageIdOrderExpr(messages.messageId)} DESC`,
      desc(messages.messageId),
      desc(messages.accountId),
      desc(messages.groupId),
    ];
    const [countRows, rows] = await Promise.all([
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(messages)
        .where(and(...conditions)),
      queryMessages(this.db, and(...conditions)!, true, limit, {
        includeDeletedAt: true,
        orderBy: trashOrder,
        offset,
      }),
    ]);
    return { messages: await hydrateMessageRows(this.db, rows), total: Number(countRows[0]?.count ?? 0) };
  }

  async restoreDeletedMessages(target: MessageTrashTarget, ownerUserId?: string): Promise<number> {
    const result = await this.db
      .update(messages)
      .set({ isDeleted: 0, deletedAt: null, updatedAt: nowEpochSql })
      .where(and(...this.trashConditions(target, ownerUserId)))
      .execute();
    return Number(result.rowCount ?? 0);
  }

  async purgeDeletedMessages(
    target: MessageTrashTarget,
    ownerUserId?: string,
  ): Promise<{ messages: number; assets: number }> {
    const conditions = this.trashConditions(target, ownerUserId);
    return this.db.transaction(async (tx) => {
      const targetRows = await tx
        .select({ accountId: messages.accountId, groupId: messages.groupId, messageId: messages.messageId })
        .from(messages)
        .where(and(...conditions));
      if (targetRows.length === 0) return { messages: 0, assets: 0 };
      let deletedAssets = 0;
      for (let start = 0; start < targetRows.length; start += 500) {
        const chunk = targetRows.slice(start, start + 500);
        const tuples = sql.join(
          chunk.map((row) => sql`(${row.accountId}, ${row.groupId}, ${row.messageId})`),
          sql`, `,
        );
        const assetResult = await tx
          .delete(messageAssets)
          .where(sql`(${messageAssets.accountId}, ${messageAssets.groupId}, ${messageAssets.messageId}) IN (${tuples})`)
          .execute();
        deletedAssets += Number(assetResult.rowCount ?? 0);
      }
      const messageResult = await tx
        .delete(messages)
        .where(and(...conditions))
        .execute();
      return {
        messages: Number(messageResult.rowCount ?? 0),
        assets: deletedAssets,
      };
    });
  }

  async pruneNonGroupConversations(accountId: string): Promise<number> {
    const untracked = await this.db
      .select({ accountId: groups.accountId, groupId: groups.groupId, rawJson: groups.rawJson })
      .from(groups)
      .where(and(
        eq(groups.accountId, accountId),
        eq(groups.tracked, 0),
        notExists(
          this.db.select({ one: sql<number>`1` })
            .from(messages)
            .where(and(eq(messages.accountId, groups.accountId), eq(messages.groupId, groups.groupId), eq(messages.isDeleted, 0))),
        ),
      ))
      .execute();

    const toDelete: Array<{ accountId: string; groupId: string }> = [];
    for (const row of untracked) {
      const raw = row.rawJson ?? undefined;
      const type = typeof raw === 'object' && raw !== null && 'type' in raw ? Number((raw as { type?: unknown }).type) : undefined;
      if (type === 2) continue;
      toDelete.push(row);
    }
    if (toDelete.length === 0) return 0;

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

  // ── Stats ─────────────────────────────────────────────────────────────────

  async getAdminStats(ownerUserId?: string): Promise<{ trackedGroups: number; totalMessages: number; scrapedUsers: number; totalMembers: number }> {
    const cnt = sql<number>`count(*)::int`;
    const trackedGroups = await this.db.select({ cnt }).from(groups).where(and(
      eq(groups.tracked, 1), ownedAccountCondition(this.db, groups.accountId, ownerUserId),
    )).limit(1);
    const totalMessages = await this.db
      .select({ cnt: sql<number>`coalesce(sum(${groupMessageCounts.messageCount}), 0)::int` })
      .from(groupMessageCounts)
      .where(ownedAccountCondition(this.db, groupMessageCounts.accountId, ownerUserId));
    const visibleProfiles = this.db.selectDistinct({ uid: groupMembers.uid }).from(groupMembers)
      .where(ownedAccountCondition(this.db, groupMembers.accountId, ownerUserId))
      .as('visible_profiles');
    const scrapedUsers = ownerUserId
      ? await this.db.select({ cnt }).from(visibleProfiles)
        .innerJoin(userProfiles, eq(userProfiles.uid, visibleProfiles.uid)).limit(1)
      : await this.db.select({ cnt }).from(userProfiles).limit(1);
    const totalMembers = await this.db.select({ cnt }).from(groupMembers).where(
      ownedAccountCondition(this.db, groupMembers.accountId, ownerUserId),
    ).limit(1);
    return {
      trackedGroups: Number(trackedGroups[0]?.cnt ?? 0),
      totalMessages: Number(totalMessages[0]?.cnt ?? 0),
      scrapedUsers: Number(scrapedUsers[0]?.cnt ?? 0),
      totalMembers: Number(totalMembers[0]?.cnt ?? 0),
    };
  }

  async getMessageTimeSeries(
    period: TimeBucketPeriod,
    accountId?: string,
    groupId?: string,
    opts: {
      senderUid?: string;
      search?: string;
      fromTs?: number;
      toTs?: number;
      timezone?: string;
      ownerUserId?: string;
    } = {},
  ): Promise<Array<{ label: string; count: number }>> {
    const timezone = opts.timezone ?? 'UTC';
    const bucket = messageTimeBucket(period, timezone);
    const cnt = sql<number>`count(*)::int`;
    const conditions = this.buildMessageConditions({
      accountId, groupId, senderUid: opts.senderUid, search: opts.search, fromTs: opts.fromTs, toTs: opts.toTs,
      ownerUserId: opts.ownerUserId,
    });
    const rows = await this.db
      .select({ label: bucket, count: cnt })
      .from(messages)
      .where(and(...conditions))
      // Use the selected column ordinal so a parameterized timezone is bound once.
      // Re-rendering the expression gives PostgreSQL distinct $n placeholders and it
      // no longer recognizes the SELECT and GROUP BY expressions as identical.
      .groupBy(sql`1`)
      .orderBy(sql`1 ASC`)
      .execute();
    return rows
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
  }

  async getUserMessageStats(
    accountId: string,
    groupId?: string,
    page: { limit?: number; offset?: number; ownerUserId?: string; fromTs?: number; toTs?: number } = {},
  ): Promise<Array<{
    uid: string | null; screenName: string | null; msgCount: number; lastMessageTime: number | null;
  }>> {
    if (page.fromTs !== undefined || page.toTs !== undefined) {
      // Aggregate the narrow time range first, then enrich only the requested
      // ranked page. Joining profiles before aggregation repeats that work for
      // every message and previously forced clients into one query per sender.
      const count = sql<number>`count(*)::int`;
      const aggregate = this.db.select({
        uid: messages.senderUid,
        msgCount: count.as('message_count'),
        lastMessageTime: sql<number | null>`max(${messages.messageTime})`.as('last_message_time'),
        storedName: sql<string | null>`max(nullif(${messages.senderName}, ''))`.as('stored_name'),
      }).from(messages)
        .where(and(sql`nullif(${messages.senderUid}, '') IS NOT NULL`, ...messageReadScopeConditions(this.db, messages, {
          accountId, groupId, ownerUserId: page.ownerUserId, fromTs: page.fromTs, toTs: page.toTs,
        })))
        .groupBy(messages.senderUid)
        .orderBy(desc(count), asc(messages.senderUid));
      const ranked = (page.limit === undefined ? aggregate : aggregate
        .limit(Math.max(1, page.limit)).offset(Math.max(0, page.offset ?? 0)))
        .as('sender_range_page');
      const rows = await this.db.select({
        uid: ranked.uid,
        screenName: sql<string | null>`coalesce(nullif(${users.screenName}, ''), ${ranked.storedName})`,
        msgCount: ranked.msgCount,
        lastMessageTime: ranked.lastMessageTime,
      }).from(ranked)
        .leftJoin(users, and(eq(users.accountId, accountId), eq(users.uid, ranked.uid)))
        .orderBy(desc(ranked.msgCount), asc(ranked.uid));
      return rows.map(row => ({ ...row, msgCount: Number(row.msgCount) }));
    }
    const ownerCondition = ownedAccountCondition(this.db, userMessageStats.accountId, page.ownerUserId);
    const base = and(
      eq(userMessageStats.accountId, accountId),
      ownerCondition,
      ...(groupId ? [eq(userMessageStats.groupId, groupId)] : []),
    );
    const senderProjection = {
      uid: userMessageStats.senderUid,
      screenName: sql<string | null>`nullif(${users.screenName}, '')`,
    };
    const userJoin = and(
      eq(users.accountId, userMessageStats.accountId),
      eq(users.uid, userMessageStats.senderUid),
    );
    const query = groupId
      ? this.db
        .select({
          ...senderProjection,
          msgCount: userMessageStats.messageCount,
          lastMessageTime: userMessageStats.lastMessageTime,
        })
        .from(userMessageStats)
        .leftJoin(users, userJoin)
        .where(base)
        .orderBy(desc(userMessageStats.messageCount), asc(userMessageStats.senderUid))
      : (() => {
        const messageCount = sql<number>`sum(${userMessageStats.messageCount})::int`;
        const lastMessageTime = sql<number | null>`max(${userMessageStats.lastMessageTime})`;
        return this.db
          .select({
            ...senderProjection,
            msgCount: messageCount,
            lastMessageTime,
          })
          .from(userMessageStats)
          .leftJoin(users, userJoin)
            .where(base)
          .groupBy(userMessageStats.senderUid, users.screenName)
          .orderBy(desc(messageCount), asc(userMessageStats.senderUid));
      })();
    const rows = await (page.limit === undefined ? query : query
      .limit(Math.max(1, page.limit)).offset(Math.max(0, page.offset ?? 0))).execute();
    const missing = rows.filter((row) => !row.screenName && row.uid !== null).map((row) => row.uid!);
    for (let start = 0; start < missing.length; start += 500) {
      const names = await this.db.select({ uid: messages.senderUid,
        name: sql<string | null>`max(nullif(${messages.senderName}, ''))`,
      }).from(messages).where(and(
        ...messageReadScopeConditions(this.db, messages, { ownerUserId: page.ownerUserId }),
        eq(messages.accountId, accountId), groupId ? eq(messages.groupId, groupId) : undefined,
        eq(messages.isSystem, 0), inArray(messages.senderUid, missing.slice(start, start + 500)),
      )).groupBy(messages.senderUid);
      const byUid = new Map(names.map((row) => [row.uid, row.name]));
      for (const row of rows) if (!row.screenName) row.screenName = byUid.get(row.uid) ?? null;
    }
    return rows;
  }
}
