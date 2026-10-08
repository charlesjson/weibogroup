import { messageIdOrderExpr } from './message-order.js';
export { messageIdOrderExpr } from './message-order.js';
import { and, asc, desc, eq, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { alias } from 'drizzle-orm/pg-core';
import {
  groups,
  messageAssets,
  messages,
  users,
} from './schema.js';
import type * as schema from './schema.js';
import { WEIBO_MEDIA_TYPES, WEIBO_MESSAGE_TYPES } from '../weibo/message-types.js';
import { messageReadScopeConditions, type MessageReadScope } from './message-read-scope.js';
import type { ParsedSearchQuery, SearchAtom, SearchExpression } from './types.js';
import { presentAsset } from '../weibo/asset-presentation.js';
import { WEIBO_AUDIO_FID_MARKER } from '../types.js';
import { isIdentityAsset, RED_ENVELOPE_FIELDS, RED_ENVELOPE_OBJECT_TYPES } from '../weibo/payload-shape.js';

// Backward-compatible name for callers that import the lexical-search scope
// from this module. New code should use MessageReadScope from message-read-scope.
export type MessageSearchScope = MessageReadScope;

// ── Pure utilities (no db dependency) ───────────────────────────────────────

export class SearchQuerySyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SearchQuerySyntaxError';
  }
}

type SearchToken =
  | { kind: 'atom'; value: string; quoted: boolean }
  | { kind: 'and' | 'or' | 'not' | 'leftParen' | 'rightParen' };

const MSGTYPE_ALIASES: Record<string, string> = {
  img: 'image', image: 'image',
  video: 'video',
  file: 'file',
  audio: 'audio', voice: 'audio',
  link: 'link', url: 'link',
  emoticon: 'emoticon', emoji: 'emoticon',
  red_envelope: 'red_envelope', redenvelope: 'red_envelope', hongbao: 'red_envelope',
  system: 'system', system_notice: 'system',
  text: 'text',
  recall: 'recall',
};

function isTokenDelimiter(character: string | undefined): boolean {
  return character === undefined || /\s/u.test(character)
    || character === '(' || character === ')' || character === '&' || character === '|' || character === '!';
}

function tokenizeSearchQuery(raw: string): SearchToken[] {
  const tokens: SearchToken[] = [];
  let index = 0;
  while (index < raw.length) {
    const current = raw[index]!;
    if (/\s/u.test(current)) {
      index += 1;
      continue;
    }
    if (current === '(') {
      tokens.push({ kind: 'leftParen' });
      index += 1;
      continue;
    }
    if (current === ')') {
      tokens.push({ kind: 'rightParen' });
      index += 1;
      continue;
    }
    if (current === '&' || current === '|') {
      const expected = current;
      if (raw[index + 1] !== expected) {
        throw new SearchQuerySyntaxError(`expected ${expected}${expected}`);
      }
      tokens.push({ kind: current === '&' ? 'and' : 'or' });
      index += 2;
      continue;
    }
    if (current === '!') {
      tokens.push({ kind: 'not' });
      index += 1;
      continue;
    }

    const quotedToken = current === '"';
    let value = '';
    let consumedQuoted = false;
    while (index < raw.length) {
      const character = raw[index]!;
      if (isTokenDelimiter(character)) {
        break;
      }
      if (character === '"') {
        // A quote may begin a phrase, or complete a quoted from:/msgtype:
        // filter. Other bare/quoted adjacency is ambiguous and rejected.
        const lowerValue = value.toLowerCase();
        if (consumedQuoted || (value && lowerValue !== 'from:' && lowerValue !== 'msgtype:')) {
          throw new SearchQuerySyntaxError('quoted phrases must be separated from adjacent terms');
        }
        consumedQuoted = true;
        index += 1;
        let closed = false;
        while (index < raw.length) {
          const quoted = raw[index]!;
          if (quoted === '"') {
            index += 1;
            closed = true;
            break;
          }
          if (quoted === '\\' && raw[index + 1] === '"') {
            value += '"';
            index += 2;
            continue;
          }
          if (quoted === '\\') {
            throw new SearchQuerySyntaxError('only \\\" is a supported quoted escape');
          }
          value += quoted;
          index += 1;
        }
        if (!closed) throw new SearchQuerySyntaxError('unterminated quoted phrase');
        if (!isTokenDelimiter(raw[index])) {
          throw new SearchQuerySyntaxError('quoted phrases must be separated from adjacent terms');
        }
        continue;
      }
      if (character === '\\' && raw[index + 1] === '"') {
        if (!consumedQuoted) {
          throw new SearchQuerySyntaxError('escaped quotes must be inside a quoted phrase');
        }
        value += '"';
        index += 2;
        continue;
      }
      value += character;
      index += 1;
    }
    if (!value && !consumedQuoted) throw new SearchQuerySyntaxError('empty search term');
    if (!value.trim()) throw new SearchQuerySyntaxError('empty search term');
    const normalized = value.trim();
    const operator = normalized.toUpperCase();
    if (!consumedQuoted && operator === 'AND') tokens.push({ kind: 'and' });
    else if (!consumedQuoted && operator === 'OR') tokens.push({ kind: 'or' });
    else if (!consumedQuoted && operator === 'NOT') tokens.push({ kind: 'not' });
    else tokens.push({ kind: 'atom', value: normalized, quoted: quotedToken });
  }
  return tokens;
}

function startsUnary(token: SearchToken | undefined): boolean {
  return token?.kind === 'atom' || token?.kind === 'not' || token?.kind === 'leftParen';
}

function parseSearchAtom(value: string, quoted: boolean): SearchAtom {
  if (quoted) return { kind: 'text', term: value };
  const lower = value.toLowerCase();
  if (lower.startsWith('from:')) {
    const term = value.slice(5).trim();
    if (!term) throw new SearchQuerySyntaxError('from: requires a sender value');
    return { kind: 'sender', term };
  }
  if (lower.startsWith('msgtype:')) {
    const filter = value.slice(8).trim().toLowerCase();
    if (!filter) throw new SearchQuerySyntaxError('msgtype: requires a media type');
    if (!Object.hasOwn(MSGTYPE_ALIASES, filter)) {
      throw new SearchQuerySyntaxError(`unknown msgtype filter: ${filter}`);
    }
    return { kind: 'mediaType', filter };
  }
  return { kind: 'text', term: value };
}

function parseExpressionTokens(tokens: SearchToken[]): SearchExpression {
  let cursor = 0;
  const peek = (): SearchToken | undefined => tokens[cursor];
  const consume = (): SearchToken => {
    const token = tokens[cursor];
    if (!token) throw new SearchQuerySyntaxError('expected a search expression');
    cursor += 1;
    return token;
  };

  const parsePrimary = (): SearchExpression => {
    const token = consume();
    if (token.kind === 'atom') return { type: 'atom', atom: parseSearchAtom(token.value, token.quoted) };
    if (token.kind !== 'leftParen') throw new SearchQuerySyntaxError('expected a search term');
    const expression = parseOr();
    if (consume().kind !== 'rightParen') throw new SearchQuerySyntaxError('missing closing parenthesis');
    return expression;
  };

  const parseUnary = (): SearchExpression => {
    if (peek()?.kind === 'not') {
      consume();
      return { type: 'not', expression: parseUnary() };
    }
    return parsePrimary();
  };

  const parseAnd = (): SearchExpression => {
    let expression = parseUnary();
    while (true) {
      const token = peek();
      if (token?.kind === 'and') {
        consume();
        expression = { type: 'and', left: expression, right: parseUnary() };
        continue;
      }
      // Whitespace between operands has always meant AND. The tokenizer has
      // already separated them, so this also handles `foo NOT bar`.
      if (startsUnary(token)) {
        expression = { type: 'and', left: expression, right: parseUnary() };
        continue;
      }
      break;
    }
    return expression;
  };

  function parseOr(): SearchExpression {
    let expression = parseAnd();
    while (peek()?.kind === 'or') {
      consume();
      expression = { type: 'or', left: expression, right: parseAnd() };
    }
    return expression;
  }

  if (!tokens.length) throw new SearchQuerySyntaxError('search query is empty');
  const expression = parseOr();
  if (cursor < tokens.length) {
    if (peek()?.kind === 'rightParen') throw new SearchQuerySyntaxError('unexpected closing parenthesis');
    throw new SearchQuerySyntaxError('missing operator between search terms');
  }
  return expression;
}

function collectSearchAtoms(
  expression: SearchExpression,
  negated: boolean,
  all: SearchAtom[],
  positive: SearchAtom[],
): void {
  if (expression.type === 'atom') {
    all.push(expression.atom);
    if (!negated) positive.push(expression.atom);
    return;
  }
  if (expression.type === 'not') {
    collectSearchAtoms(expression.expression, !negated, all, positive);
    return;
  }
  collectSearchAtoms(expression.left, negated, all, positive);
  collectSearchAtoms(expression.right, negated, all, positive);
}

export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const tokens: SearchToken[] = tokenizeSearchQuery(raw);
  const expression: SearchExpression = parseExpressionTokens(tokens);
  const all: SearchAtom[] = [];
  const positive: SearchAtom[] = [];
  collectSearchAtoms(expression, false, all, positive);
  const terms = (atoms: SearchAtom[], kind: SearchAtom['kind']): string[] => atoms
    .filter((atom) => atom.kind === kind)
    .map((atom) => atom.kind === 'mediaType' ? atom.filter : atom.term);
  return {
    expression,
    hasExplicitOperators: tokens.some((token: SearchToken): boolean => (
      token.kind === 'and' || token.kind === 'or' || token.kind === 'not'
      || token.kind === 'leftParen' || token.kind === 'rightParen'
    )),
    senderTerms: terms(all, 'sender'),
    textTerms: terms(all, 'text'),
    mediaTypeFilters: terms(all, 'mediaType'),
    positiveSenderTerms: terms(positive, 'sender'),
    positiveTextTerms: terms(positive, 'text'),
    positiveMediaTypeFilters: terms(positive, 'mediaType'),
  };
}

function mediaTypeCondition(filter: string): SQL<unknown> {
  const category = MSGTYPE_ALIASES[filter];
  switch (category) {
    case 'image': return sql`${messages.mediaType} = ${WEIBO_MEDIA_TYPES.IMAGE}`;
    case 'video': return sql`${messages.mediaType} = ${WEIBO_MEDIA_TYPES.VIDEO}`;
    case 'file': return sql`${messages.mediaType} = ${WEIBO_MEDIA_TYPES.FILE}`;
    case 'link': return sql`${messages.mediaType} = ${WEIBO_MEDIA_TYPES.LINK}`;
    case 'emoticon': return sql`${messages.mediaType} IN (${WEIBO_MEDIA_TYPES.EMOTICON_CARD}, ${WEIBO_MEDIA_TYPES.ANIMATED_EMOJI})`;
    case 'red_envelope': {
      // Keep this in sync with hasLinkedSharePayload: code 13 alone includes
      // profiles, webpages and other shares. Explicit packet payloads win.
      const shareItems = sql`jsonb_array_elements(CASE WHEN jsonb_typeof(${messages.rawJson}->'url_objects') = 'array'
        THEN ${messages.rawJson}->'url_objects' ELSE '[]'::jsonb END) AS linked_share(obj)`;
      const linkedPacket = sql`EXISTS (SELECT 1 FROM ${shareItems} WHERE ${or(
        ...Array.from({ length: 4 }, (_, depth) => sql`linked_share.obj #>> ${`{${[...Array<string>(depth).fill('object'), 'object_type'].join(',')}}`} IN (${sql.join(RED_ENVELOPE_OBJECT_TYPES.map(type => sql`${type}`), sql`, `)})`),
      )})`;
      const explicitPacket = or(
        ...RED_ENVELOPE_FIELDS.map(key => sql`jsonb_typeof(${messages.rawJson}->${key}) = 'object'`),
        linkedPacket,
      );
      return sql`${messages.mediaType} = ${WEIBO_MEDIA_TYPES.RED_ENVELOPE} AND (
        COALESCE((${explicitPacket}), FALSE) OR NOT EXISTS (SELECT 1 FROM ${shareItems} WHERE jsonb_typeof(linked_share.obj) = 'object' AND linked_share.obj <> '{}'::jsonb)
      )`;
    }
    case 'system': return sql`${messages.isSystem} = 1`;
    case 'recall': return sql`${messages.messageType} = ${WEIBO_MESSAGE_TYPES.RECALL}`;
    case 'text': return sql`COALESCE(${messages.mediaType}, ${WEIBO_MEDIA_TYPES.TEXT}) = ${WEIBO_MEDIA_TYPES.TEXT}`;
    case 'audio': return sql`(${messages.mediaType} = ${WEIBO_MEDIA_TYPES.AUDIO} OR EXISTS (SELECT 1 FROM ${messageAssets} WHERE ${messageAssets.accountId} = ${messages.accountId} AND ${messageAssets.groupId} = ${messages.groupId} AND ${messageAssets.messageId} = ${messages.messageId} AND (${messageAssets.assetType} = 'audio' OR (${messageAssets.assetType} = 'fid' AND ${messageAssets.title} = ${WEIBO_AUDIO_FID_MARKER}))))`;
    default: return sql`FALSE`;
  }
}

function searchAtomCondition(
  db: DrizzleDB,
  atom: SearchAtom,
  scope: MessageReadScope,
): SQL<unknown> {
  if (atom.kind === 'mediaType') return mediaTypeCondition(atom.filter);
  const pattern = `%${escapeLikePattern(atom.term)}%`;
  const candidateMessages = alias(messages, 'search_candidate_messages');
  const canonicalUsers = alias(users, 'canonical_search_users');

  const directMatch = atom.kind === 'text'
    ? or(
      sql`${candidateMessages.content} LIKE ${pattern} ESCAPE '\\'`,
      sql`${candidateMessages.senderName} LIKE ${pattern} ESCAPE '\\'`,
      sql`${candidateMessages.senderUid} LIKE ${pattern} ESCAPE '\\'`,
    )!
    : or(
      sql`${candidateMessages.senderName} LIKE ${pattern} ESCAPE '\\'`,
      sql`${candidateMessages.senderUid} LIKE ${pattern} ESCAPE '\\'`,
    )!;
  const directCandidates = db
    .select({
      accountId: candidateMessages.accountId,
      groupId: candidateMessages.groupId,
      messageId: candidateMessages.messageId,
    })
    .from(candidateMessages)
    .where(and(...messageReadScopeConditions(db, candidateMessages, scope), directMatch));

  // Canonical profile names live in users rather than messages. Resolve that
  // branch once as a set of message keys. Keeping it uncorrelated prevents the
  // old plan from scanning users again for every candidate message row.
  const canonicalCandidates = db
    .select({
      accountId: candidateMessages.accountId,
      groupId: candidateMessages.groupId,
      messageId: candidateMessages.messageId,
    })
    .from(candidateMessages)
    .innerJoin(canonicalUsers, and(
      eq(canonicalUsers.accountId, candidateMessages.accountId),
      eq(canonicalUsers.uid, candidateMessages.senderUid),
    ))
    .where(and(
      ...messageReadScopeConditions(db, candidateMessages, scope),
      sql`${canonicalUsers.screenName} LIKE ${pattern} ESCAPE '\\'`,
    ));
  // The outer tuple-IN predicate is duplicate-insensitive. UNION ALL avoids a
  // potentially large and otherwise pointless sort/hash step for broad terms.
  const candidates = directCandidates.unionAll(canonicalCandidates);

  return sql`(
    ${messages.accountId}, ${messages.groupId}, ${messages.messageId}
  ) IN (${candidates})`;
}

/** Compile a parsed expression into a row-local, parameterized SQL predicate. */
export function searchExpressionCondition(
  db: DrizzleDB,
  expression: SearchExpression,
  scope: MessageReadScope = {},
): SQL<unknown> {
  if (expression.type === 'atom') return searchAtomCondition(db, expression.atom, scope);
  if (expression.type === 'not') {
    return sql`NOT COALESCE((${searchExpressionCondition(db, expression.expression, scope)}), FALSE)`;
  }
  const left = searchExpressionCondition(db, expression.left, scope);
  const right = searchExpressionCondition(db, expression.right, scope);
  return expression.type === 'and' ? sql`(${left}) AND (${right})` : sql`(${left}) OR (${right})`;
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

export function messageKey(row: Record<string, unknown>): string {
  return `${row.accountId}\0${row.groupId}\0${row.messageId}`;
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
        rawJson: messageAssets.rawJson,
      })
      .from(messageAssets)
      .where(sql`(${messageAssets.accountId}, ${messageAssets.groupId}, ${messageAssets.messageId}) IN (${tuples})`)
      .orderBy(asc(messageAssets.assetType), asc(messageAssets.id))
      .execute() as unknown as Array<Record<string, unknown>>;
    for (const row of assets) {
      if (isIdentityAsset(row)) continue;
      const asset = presentAsset(row);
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
