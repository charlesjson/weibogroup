import { messageIdOrderExpr } from './message-order.js';
import { literalContentCondition, literalSenderCondition, senderBigrams } from './text-search.js';
export { messageIdOrderExpr } from './message-order.js';
import { and, asc, desc, eq, inArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { alias, type AnyPgColumn, type SelectedFields } from 'drizzle-orm/pg-core';
import { groups, messageAssets, messages, users } from './schema.js';
import type * as schema from './schema.js';
import { WEIBO_MEDIA_TYPES, WEIBO_MESSAGE_TYPES } from '../weibo/message-types.js';
import { messageReadScopeConditions, type MessageReadScope } from './message-read-scope.js';
import type { MessagePageCursor, ParsedSearchQuery, SearchAtom, SearchExpression } from './types.js';
import { linkedShareMetadata, presentAsset } from '../weibo/asset-presentation.js';
import { WEIBO_AUDIO_FID_MARKER, type ApiAssetMetadata } from '../types.js';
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

export const MSGTYPE_ALIASES: Record<string, string> = {
  img: 'image',
  image: 'image',
  video: 'video',
  file: 'file',
  audio: 'audio',
  voice: 'audio',
  link: 'link',
  url: 'link',
  emoticon: 'emoticon',
  emoji: 'emoticon',
  red_envelope: 'red_envelope',
  redenvelope: 'red_envelope',
  hongbao: 'red_envelope',
  system: 'system',
  system_notice: 'system',
  text: 'text',
  recall: 'recall',
};

function isTokenDelimiter(character: string | undefined): boolean {
  return (
    character === undefined ||
    /\s/u.test(character) ||
    character === '(' ||
    character === ')' ||
    character === '&' ||
    character === '|' ||
    character === '!'
  );
}

function tokenizeSearchQuery(raw: string): SearchToken[] {
  const tokens: SearchToken[] = [];
  let index: number = 0;
  while (index < raw.length) {
    const current: string = raw[index]!;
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
      const expected: '&' | '|' = current;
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

    const quotedToken: boolean = current === '"';
    let value: string = '';
    let consumedQuoted: boolean = false;
    while (index < raw.length) {
      const character: string = raw[index]!;
      if (isTokenDelimiter(character)) {
        break;
      }
      if (character === '"') {
        // A quote may begin a phrase, or complete a quoted from:/msgtype:
        // filter. Other bare/quoted adjacency is ambiguous and rejected.
        const lowerValue: string = value.toLowerCase();
        if (consumedQuoted || (value && lowerValue !== 'from:' && lowerValue !== 'msgtype:')) {
          throw new SearchQuerySyntaxError('quoted phrases must be separated from adjacent terms');
        }
        consumedQuoted = true;
        index += 1;
        let closed: boolean = false;
        while (index < raw.length) {
          const quoted: string = raw[index]!;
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
    const normalized: string = value.trim();
    const operator: string = normalized.toUpperCase();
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
  const lower: string = value.toLowerCase();
  if (lower.startsWith('from:')) {
    const term: string = value.slice(5).trim();
    if (!term) throw new SearchQuerySyntaxError('from: requires a sender value');
    return { kind: 'sender', term };
  }
  if (lower.startsWith('msgtype:')) {
    const filter: string = value.slice(8).trim().toLowerCase();
    if (!filter) throw new SearchQuerySyntaxError('msgtype: requires a media type');
    if (!Object.hasOwn(MSGTYPE_ALIASES, filter)) {
      throw new SearchQuerySyntaxError(`unknown msgtype filter: ${filter}`);
    }
    return { kind: 'mediaType', filter };
  }
  return { kind: 'text', term: value };
}

function parseExpressionTokens(tokens: SearchToken[]): SearchExpression {
  let cursor: number = 0;
  const peek = (): SearchToken | undefined => tokens[cursor];
  const consume = (): SearchToken => {
    const token: SearchToken = tokens[cursor];
    if (!token) throw new SearchQuerySyntaxError('expected a search expression');
    cursor += 1;
    return token;
  };

  const parsePrimary = (): SearchExpression => {
    const token: SearchToken = consume();
    if (token.kind === 'atom') return { type: 'atom', atom: parseSearchAtom(token.value, token.quoted) };
    if (token.kind !== 'leftParen') throw new SearchQuerySyntaxError('expected a search term');
    const expression: SearchExpression = parseOr();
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
    let expression: SearchExpression = parseUnary();
    while (true) {
      const token: SearchToken | undefined = peek();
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
    let expression: SearchExpression = parseAnd();
    while (peek()?.kind === 'or') {
      consume();
      expression = { type: 'or', left: expression, right: parseAnd() };
    }
    return expression;
  }

  if (!tokens.length) throw new SearchQuerySyntaxError('search query is empty');
  const expression: SearchExpression = parseOr();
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
  const terms = (atoms: SearchAtom[], kind: SearchAtom['kind']): string[] =>
    atoms
      .filter((atom) => atom.kind === kind)
      .map((atom) => (atom.kind === 'mediaType' ? atom.filter : atom.term));
  return {
    expression,
    hasExplicitOperators: tokens.some(
      (token: SearchToken): boolean =>
        token.kind === 'and' ||
        token.kind === 'or' ||
        token.kind === 'not' ||
        token.kind === 'leftParen' ||
        token.kind === 'rightParen',
    ),
    senderTerms: terms(all, 'sender'),
    textTerms: terms(all, 'text'),
    mediaTypeFilters: terms(all, 'mediaType'),
    positiveSenderTerms: terms(positive, 'sender'),
    positiveTextTerms: terms(positive, 'text'),
    positiveMediaTypeFilters: terms(positive, 'mediaType'),
  };
}

type MessageSearchColumns = {
  [Key in
    | 'accountId'
    | 'groupId'
    | 'messageId'
    | 'messageTime'
    | 'isDeleted'
    | 'senderUid'
    | 'senderName'
    | 'content'
    | 'mediaType'
    | 'isSystem'
    | 'messageType'
    | 'rawJson']: AnyPgColumn;
};

export function mediaTypeCondition(filter: string, columns: MessageSearchColumns = messages): SQL<unknown> {
  const category: string = MSGTYPE_ALIASES[filter];
  switch (category) {
    case 'image':
      return sql`${columns.mediaType} = ${WEIBO_MEDIA_TYPES.IMAGE}`;
    case 'video':
      return sql`${columns.mediaType} = ${WEIBO_MEDIA_TYPES.VIDEO}`;
    case 'file':
      return sql`${columns.mediaType} = ${WEIBO_MEDIA_TYPES.FILE}`;
    case 'link':
      return sql`${columns.mediaType} = ${WEIBO_MEDIA_TYPES.LINK}`;
    case 'emoticon':
      return sql`${columns.mediaType} IN (${WEIBO_MEDIA_TYPES.EMOTICON_CARD}, ${WEIBO_MEDIA_TYPES.ANIMATED_EMOJI})`;
    case 'red_envelope': {
      // Keep this in sync with hasLinkedSharePayload: code 13 alone includes
      // profiles, webpages and other shares. Explicit packet payloads win.
      const shareItems: SQL<unknown> = sql`jsonb_array_elements(CASE WHEN jsonb_typeof(${columns.rawJson}->'url_objects') = 'array'
        THEN ${columns.rawJson}->'url_objects' ELSE '[]'::jsonb END) AS linked_share(obj)`;
      const linkedPacket: SQL<unknown> = sql`EXISTS (SELECT 1 FROM ${shareItems} WHERE ${or(
        ...Array.from(
          { length: 4 },
          (_, depth) =>
            sql`linked_share.obj #>> ${`{${[...Array<string>(depth).fill('object'), 'object_type'].join(',')}}`} IN (${sql.join(
              RED_ENVELOPE_OBJECT_TYPES.map((type) => sql`${type}`),
              sql`, `,
            )})`,
        ),
      )})`;
      const explicitPacket: SQL<unknown> | undefined = or(
        ...RED_ENVELOPE_FIELDS.map((key) => sql`jsonb_typeof(${columns.rawJson}->${key}) = 'object'`),
        linkedPacket,
      );
      return sql`${columns.mediaType} = ${WEIBO_MEDIA_TYPES.RED_ENVELOPE} AND (
        COALESCE((${explicitPacket}), FALSE) OR NOT EXISTS (SELECT 1 FROM ${shareItems} WHERE jsonb_typeof(linked_share.obj) = 'object' AND linked_share.obj <> '{}'::jsonb)
      )`;
    }
    case 'system':
      return sql`${columns.isSystem} = 1`;
    case 'recall':
      return sql`${columns.messageType} = ${WEIBO_MESSAGE_TYPES.RECALL}`;
    case 'text':
      return sql`COALESCE(${columns.mediaType}, ${WEIBO_MEDIA_TYPES.TEXT}) = ${WEIBO_MEDIA_TYPES.TEXT}`;
    case 'audio':
      return sql`(${columns.mediaType} = ${WEIBO_MEDIA_TYPES.AUDIO} OR EXISTS (SELECT 1 FROM ${messageAssets} WHERE ${messageAssets.accountId} = ${columns.accountId} AND ${messageAssets.groupId} = ${columns.groupId} AND ${messageAssets.messageId} = ${columns.messageId} AND (${messageAssets.assetType} = 'audio' OR (${messageAssets.assetType} = 'fid' AND ${messageAssets.title} = ${WEIBO_AUDIO_FID_MARKER}))))`;
    default:
      return sql`FALSE`;
  }
}

export interface SearchPageBounds {
  limit: number;
  orderDesc: boolean;
  cursor?: MessagePageCursor;
}

type TextSearchAtom = Exclude<SearchAtom, { kind: 'mediaType' }>;

function scopedBigramCandidateKeys(
  db: DrizzleDB,
  scope: MessageReadScope,
  accountId: string,
  keyword: string,
  bounds?: SearchPageBounds,
  sender?: string,
): SQL {
  const candidate = alias(messages, 'short_text_messages') satisfies SQLWrapper;
  // Within one account a UID uniquely identifies a profile. ARRAY lets
  // PostgreSQL combine the UID index with the literal indexes in a BitmapOr.
  const senderMatch = (term: string): SQL => {
    const profileUids = db
      .select({ uid: users.uid })
      .from(users)
      .where(
        and(eq(users.accountId, accountId), literalSenderCondition(users.screenName, term)),
      ) satisfies SQLWrapper;
    const historical: SQL<unknown> | undefined =
      Array.from(term).length === 2
        ? sql`${senderBigrams(candidate.senderName, candidate.senderUid)} @> ARRAY[${term}]::text[]`
        : or(
            literalSenderCondition(candidate.senderName, term),
            literalSenderCondition(candidate.senderUid, term),
          );
    return or(historical, sql`${candidate.senderUid} = ANY(ARRAY(${profileUids}))`)!;
  };
  const keys = db
    .select({
      accountId: candidate.accountId,
      groupId: candidate.groupId,
      messageId: candidate.messageId,
      ...(bounds ? { messageTime: candidate.messageTime } : {}),
    })
    .from(candidate)
    .where(
      and(
        ...messageReadScopeConditions(db, candidate, scope),
        searchCursorCondition(candidate, bounds),
        or(literalContentCondition(candidate.content, keyword), senderMatch(keyword)),
        sender === undefined ? undefined : senderMatch(sender),
      ),
    ) satisfies SQLWrapper;
  if (!bounds) return keys.getSQL();
  // A small LIMIT otherwise makes PostgreSQL walk the timeline for a rare
  // or absent bigram. Complete the index lookup before choosing the page.
  const matched = alias(messages, 'short_text_matches') satisfies SQLWrapper;
  return sql`WITH short_text_matches AS MATERIALIZED (${keys})
    SELECT account_id, group_id, message_id FROM short_text_matches
    ORDER BY ${sql.join(searchPageOrder(matched, bounds), sql`, `)} LIMIT ${bounds.limit}`;
}

function searchAtomCandidateKeys(
  db: DrizzleDB,
  atom: TextSearchAtom,
  scope: MessageReadScope,
  pageBounds?: SearchPageBounds,
  { includeTime = false, requiredText }: { includeTime?: boolean; requiredText?: string } = {},
): SQL<unknown> {
  const keyword: string | undefined = atom.kind === 'text' ? atom.term : requiredText;
  if (!includeTime && scope.accountId && keyword && Array.from(keyword).length === 2) {
    const sender: string | undefined = atom.kind === 'sender' ? atom.term : undefined;
    return scopedBigramCandidateKeys(db, scope, scope.accountId, keyword, pageBounds, sender);
  }
  const pattern: string = `%${escapeLikePattern(atom.term)}%`;
  const candidateMessages = alias(messages, 'search_candidate_messages') satisfies SQLWrapper;
  const canonicalUsers = alias(users, 'canonical_search_users') satisfies SQLWrapper;
  const scopeConditions: SQL<unknown>[] = messageReadScopeConditions(db, candidateMessages, scope);
  if (requiredText !== undefined) {
    // Check the keyword while reading the sender's messages, before sorting or
    // limiting any branch. Include profile-only hits by account and UID.
    const keywordProfiles = db
      .select({ accountId: users.accountId, uid: users.uid })
      .from(users)
      .where(
        and(
          scope.accountId ? eq(users.accountId, scope.accountId) : undefined,
          literalSenderCondition(users.screenName, requiredText),
        ),
      ) satisfies SQLWrapper;
    scopeConditions.push(
      or(
        sql`strpos(${candidateMessages.content}, ${requiredText}) > 0`,
        literalSenderCondition(candidateMessages.senderName, requiredText),
        literalSenderCondition(candidateMessages.senderUid, requiredText),
        sql`(${candidateMessages.accountId}, ${candidateMessages.senderUid}) IN (${keywordProfiles})`,
      )!,
    );
  }
  const candidateTime: SQL<unknown> = sql`coalesce(${candidateMessages.messageTime}, 0)`;
  const candidateId: SQL<unknown> = messageIdOrderExpr(candidateMessages.messageId);
  if (pageBounds?.cursor) {
    const cursor: MessagePageCursor = pageBounds.cursor;
    const comparison: SQL<unknown> = pageBounds.orderDesc ? sql`<` : sql`>`;
    scopeConditions.push(sql`(
      ${candidateTime}, ${candidateId}, ${candidateMessages.messageId},
      ${candidateMessages.accountId}, ${candidateMessages.groupId}
    ) ${comparison} (
      ${cursor.messageTime}, ${messageIdOrderExpr(cursor.messageId)}, ${cursor.messageId},
      ${cursor.accountId}, ${cursor.groupId}
    )`);
  }
  const direction: typeof asc = pageBounds?.orderDesc ? desc : asc;
  const candidateOrder: SQL<unknown>[] = [
    candidateTime,
    candidateId,
    candidateMessages.messageId,
    candidateMessages.accountId,
    candidateMessages.groupId,
  ].map((value) => direction(value));

  const projection = (
    withTime: boolean,
  ): Pick<typeof candidateMessages, 'accountId' | 'groupId' | 'messageId'> & {
    candidateTime?: ReturnType<typeof candidateTime.as>;
  } => ({
    accountId: candidateMessages.accountId,
    groupId: candidateMessages.groupId,
    messageId: candidateMessages.messageId,
    ...(withTime ? { candidateTime: candidateTime.as('candidate_time') } : {}),
  });
  const directKeys = (withTime: boolean): SQL => {
    const nameMatch: SQL<unknown> = literalSenderCondition(candidateMessages.senderName, atom.term);
    const uidMatch: SQL<unknown> = literalSenderCondition(candidateMessages.senderUid, atom.term);
    const condition = (extra: SQL): SQL<unknown> | undefined => and(...scopeConditions, extra);
    const select = (extra: SQL): SQLWrapper =>
      db.select(projection(withTime)).from(candidateMessages).where(condition(extra));
    const parts: SQL[] = [
      select(and(sql`char_length(${candidateMessages.senderName}) <= 128`, nameMatch)!).getSQL(),
      select(and(sql`char_length(${candidateMessages.senderName}) > 128`, nameMatch)!).getSQL(),
      select(and(sql`char_length(${candidateMessages.senderUid}) <= 128`, uidMatch)!).getSQL(),
      select(and(sql`char_length(${candidateMessages.senderUid}) > 128`, uidMatch)!).getSQL(),
    ];
    if (atom.kind === 'text')
      parts.push(select(literalContentCondition(candidateMessages.content, atom.term)).getSQL());
    // A message may match several fields; remove overlap before any LIMIT.
    return sql.join(
      parts.map((part) => sql`(${part})`),
      sql` UNION `,
    );
  };
  const directCandidates: SQL<unknown> = directKeys(includeTime);

  // Canonical profile names live in users rather than messages. Resolve that
  // branch once as a set of message keys. Keeping it uncorrelated prevents the
  // old plan from scanning users again for every candidate message row.
  const canonicalKeys = (withTime: boolean, bounded?: SearchPageBounds): SQL => {
    const parts: SQL<unknown>[] = [
      sql`char_length(${candidateMessages.senderUid}) <= 128`,
      sql`char_length(${candidateMessages.senderUid}) > 128`,
    ].map((lengthCondition) => {
      const query = db
        .select(projection(withTime))
        .from(candidateMessages)
        .innerJoin(
          canonicalUsers,
          and(
            eq(canonicalUsers.accountId, candidateMessages.accountId),
            eq(canonicalUsers.uid, candidateMessages.senderUid),
          ),
        )
        .where(
          and(
            ...scopeConditions,
            lengthCondition,
            sql`${canonicalUsers.screenName} LIKE ${pattern} ESCAPE '\\'`,
          ),
        ) satisfies SQLWrapper;
      return bounded
        ? query
            .orderBy(...candidateOrder)
            .limit(bounded.limit)
            .getSQL()
        : query.getSQL();
    });
    return sql.join(
      parts.map((part) => sql`(${part})`),
      sql` UNION ALL `,
    );
  };
  // The outer tuple-IN predicate is duplicate-insensitive. UNION ALL avoids a
  // potentially large and otherwise pointless sort/hash step for broad terms.
  // The top N of a union is contained in the top N of each branch. Apply the
  // same complete ordering/cursor before combining keys to avoid returning
  // every historical match just to fetch one chronological page.
  let candidates: SQL;
  if (pageBounds) {
    const directMatches: SQL<unknown> = directKeys(true);
    const orderDirection: SQL<unknown> = pageBounds.orderDesc ? sql`DESC` : sql`ASC`;
    // LIMIT on the raw LIKE query can make PostgreSQL prefer the timeline
    // index and scan unrelated recent messages. Materialize only matching
    // skinny keys first so the substring indexes remain effective.
    const directPage: SQL<unknown> = sql`WITH direct_search_matches AS MATERIALIZED (${directMatches})
      SELECT account_id, group_id, message_id FROM direct_search_matches
      ORDER BY candidate_time ${orderDirection},
        ${messageIdOrderExpr(sql`message_id`)} ${orderDirection},
        message_id ${orderDirection}, account_id ${orderDirection}, group_id ${orderDirection}
      LIMIT ${pageBounds.limit}`;
    const canonicalPage: SQL<unknown> = canonicalKeys(false, pageBounds);
    candidates = sql`(${directPage}) UNION ALL (${canonicalPage})`;
  } else {
    candidates = sql`(${directCandidates}) UNION ALL (${canonicalKeys(includeTime)})`;
  }

  return candidates;
}

function messageCandidateCondition(candidates: SQL): SQL<unknown> {
  return sql`(
    ${messages.accountId}, ${messages.groupId}, ${messages.messageId}
  ) IN (${candidates})`;
}

function searchCursorCondition(columns: MessageSearchColumns, bounds?: SearchPageBounds): SQL | undefined {
  const cursor = bounds?.cursor satisfies MessagePageCursor | undefined;
  if (!cursor) return undefined;
  return sql`(coalesce(${columns.messageTime}, 0), ${messageIdOrderExpr(columns.messageId)},
    ${columns.messageId}, ${columns.accountId}, ${columns.groupId}) ${bounds.orderDesc ? sql`<` : sql`>`}
    (${cursor.messageTime}, ${messageIdOrderExpr(cursor.messageId)}, ${cursor.messageId}, ${cursor.accountId}, ${cursor.groupId})`;
}

function searchPageOrder(columns: MessageSearchColumns, bounds: SearchPageBounds): SQL[] {
  const direction: typeof asc = bounds.orderDesc ? desc : asc;
  return [
    sql`coalesce(${columns.messageTime}, 0)`,
    messageIdOrderExpr(columns.messageId),
    columns.messageId,
    columns.accountId,
    columns.groupId,
  ].map((value) => direction(value));
}

/** Evaluate the exact expression on candidate rows, with one profile join. */
function rowSearchCondition(
  expression: SearchExpression,
  columns: MessageSearchColumns,
  profileName: SQLWrapper,
): SQL {
  if (expression.type === 'atom') {
    const atom: SearchAtom = expression.atom;
    if (atom.kind === 'mediaType') return sql`coalesce((${mediaTypeCondition(atom.filter, columns)}), FALSE)`;
    const pattern: string = `%${escapeLikePattern(atom.term)}%`;
    const terms: SQLWrapper[] =
      atom.kind === 'text'
        ? [columns.content, columns.senderName, columns.senderUid, profileName]
        : [columns.senderName, columns.senderUid, profileName];
    // Each operand is non-nullable, so PostgreSQL can push the local parts of
    // a negated term before the profile join instead of evaluating every join.
    return or(...terms.map((value) => sql`coalesce(${value} LIKE ${pattern} ESCAPE '\\', FALSE)`))!;
  }
  if (expression.type === 'not')
    return sql`NOT (${rowSearchCondition(expression.expression, columns, profileName)})`;
  const left: SQL<unknown> = rowSearchCondition(expression.left, columns, profileName);
  const right: SQL<unknown> = rowSearchCondition(expression.right, columns, profileName);
  return expression.type === 'and' ? sql`((${left}) AND (${right}))` : sql`((${left}) OR (${right}))`;
}

function mediaCandidateKeys(
  db: DrizzleDB,
  filter: string,
  scope: MessageReadScope,
  bounds?: SearchPageBounds,
  includeTime = false,
): SQL {
  const candidate = alias(messages, 'search_media_messages') satisfies SQLWrapper;
  const scopeConditions: (SQL<unknown> | undefined)[] = [
    ...messageReadScopeConditions(db, candidate, scope),
    searchCursorCondition(candidate, bounds),
  ];
  const keys = {
    accountId: candidate.accountId,
    groupId: candidate.groupId,
    messageId: candidate.messageId,
    ...(includeTime
      ? { candidateTime: sql`coalesce(${candidate.messageTime}, 0)`.as('candidate_time') }
      : {}),
  } satisfies Record<string, SQLWrapper>;
  const page = (condition: SQL): SQL => {
    const query = db
      .select(keys)
      .from(candidate)
      .where(and(...scopeConditions, condition)) satisfies SQLWrapper;
    return bounds
      ? query
          .orderBy(...searchPageOrder(candidate, bounds))
          .limit(bounds.limit)
          .getSQL()
      : query.getSQL();
  };
  if (MSGTYPE_ALIASES[filter] !== 'audio') return page(mediaTypeCondition(filter, candidate));
  // Audio is sparse. Resolve its two sources as keys instead of testing every
  // historical message against its attachments. Tuple-IN also deduplicates
  // messages with multiple audio attachments before applying LIMIT.
  const audioAssets = alias(messageAssets, 'search_audio_assets') satisfies SQLWrapper;
  const assetConditions: (SQL<unknown> | undefined)[] = [
    or(
      eq(audioAssets.assetType, 'audio'),
      and(eq(audioAssets.assetType, 'fid'), eq(audioAssets.title, WEIBO_AUDIO_FID_MARKER)),
    ),
  ];
  if (scope.accountId) assetConditions.push(eq(audioAssets.accountId, scope.accountId));
  if (scope.groupId) assetConditions.push(eq(audioAssets.groupId, scope.groupId));
  const assetKeys = db
    .select({
      accountId: audioAssets.accountId,
      groupId: audioAssets.groupId,
      messageId: audioAssets.messageId,
    })
    .from(audioAssets)
    .where(and(...assetConditions)) satisfies SQLWrapper;
  const attachments: SQL<unknown> = page(
    sql`(${candidate.accountId}, ${candidate.groupId}, ${candidate.messageId}) IN (${assetKeys})`,
  );
  const encoded: SQL<unknown> = page(eq(candidate.mediaType, WEIBO_MEDIA_TYPES.AUDIO));
  return sql`(${encoded}) UNION ALL (${attachments})`;
}

interface SearchAnchor {
  keys: SQL;
  cost: number;
}

/** A necessary positive superset; never truncate it before evaluating AND. */
function searchAnchor(
  db: DrizzleDB,
  expression: SearchExpression,
  scope: MessageReadScope,
  negated = false,
): SearchAnchor | undefined {
  if (expression.type === 'atom') {
    if (negated) return undefined;
    const atom: SearchAtom = expression.atom;
    if (atom.kind === 'mediaType')
      return { keys: mediaCandidateKeys(db, atom.filter, scope, undefined, true), cost: 30 };
    return {
      keys: searchAtomCandidateKeys(db, atom, scope, undefined, { includeTime: true }),
      cost: atom.kind === 'sender' ? 10 : Array.from(atom.term).length >= 3 ? 20 : 100,
    };
  }
  if (expression.type === 'not') {
    return searchAnchor(db, expression.expression, scope, !negated);
  }
  const left: SearchAnchor | undefined = searchAnchor(db, expression.left, scope, negated),
    right: SearchAnchor | undefined = searchAnchor(db, expression.right, scope, negated);
  // De Morgan's law exposes required positive terms under nested NOT as well.
  if ((expression.type === 'and') !== negated) {
    // Prefer sender/indexable text over short substring operands. All other
    // conditions are still checked on these keys, without limiting the seed.
    return !left ? right : !right ? left : left.cost <= right.cost ? left : right;
  }
  // An OR branch without a positive seed can match outside the other branch.
  if (!left || !right) return undefined;
  return { keys: sql`(${left.keys}) UNION ALL (${right.keys})`, cost: Math.max(left.cost, right.cost) + 1 };
}

export function expressionCandidateKeys(
  db: DrizzleDB,
  expression: SearchExpression,
  scope: MessageReadScope,
  bounds?: SearchPageBounds,
): SQL {
  if (expression.type === 'and' && expression.left.type === 'atom' && expression.right.type === 'atom') {
    const left: SearchAtom = expression.left.atom;
    const right: SearchAtom = expression.right.atom;
    const [sender, keyword]:
      | [{ kind: 'sender'; term: string }, SearchAtom]
      | [SearchAtom, { kind: 'text'; term: string } | { kind: 'mediaType'; filter: string }] =
      left.kind === 'sender' ? [left, right] : [right, left];
    if (sender.kind === 'sender' && keyword.kind === 'text')
      return searchAtomCandidateKeys(db, sender, scope, bounds, { requiredText: keyword.term });
  }
  if (expression.type === 'atom')
    return expression.atom.kind === 'mediaType'
      ? mediaCandidateKeys(db, expression.atom.filter, scope, bounds)
      : searchAtomCandidateKeys(db, expression.atom, scope, bounds);
  if (expression.type === 'or') {
    // A complete branch may be bounded independently, including an AND/NOT
    // subtree, only after that branch's full predicate has been applied.
    return sql`(${expressionCandidateKeys(db, expression.left, scope, bounds)}) UNION ALL
      (${expressionCandidateKeys(db, expression.right, scope, bounds)})`;
  }
  const candidate = alias(messages, 'search_boolean_messages') satisfies SQLWrapper;
  const profile = alias(users, 'search_boolean_users') satisfies SQLWrapper;
  const anchor: SearchAnchor | undefined = searchAnchor(db, expression, scope);
  const conditions: (SQL<unknown> | undefined)[] = [
    ...messageReadScopeConditions(db, candidate, scope),
    searchCursorCondition(candidate, bounds),
    rowSearchCondition(expression, candidate, profile.screenName),
  ];
  const selection = {
    accountId: candidate.accountId,
    groupId: candidate.groupId,
    messageId: candidate.messageId,
  } satisfies Record<string, SQLWrapper>;
  if (anchor && bounds) {
    // Sort only the skinny positive keys. A lateral OFFSET 0 fence keeps exact
    // row/profile evaluation after that sort, and the ordered nested loop can
    // stop once enough matches pass. No seed LIMIT can discard older matches.
    const ordered = 'ordered_search_keys' satisfies string;
    const matched = db
      .select(selection)
      .from(candidate)
      .leftJoin(
        profile,
        and(eq(profile.accountId, candidate.accountId), eq(profile.uid, candidate.senderUid)),
      )
      .where(
        and(
          ...conditions,
          eq(candidate.accountId, sql.raw(`${ordered}.account_id`)),
          eq(candidate.groupId, sql.raw(`${ordered}.group_id`)),
          eq(candidate.messageId, sql.raw(`${ordered}.message_id`)),
        ),
      ) satisfies SQLWrapper;
    const direction: SQL<unknown> = bounds.orderDesc ? sql`DESC` : sql`ASC`;
    const keyOrder = (name: string): SQL => sql`${sql.raw(`${name}.candidate_time`)} ${direction},
      ${sql.raw(`${name}.candidate_id_order`)} ${direction},
      ${sql.raw(`${name}.message_id`)} ${direction}, ${sql.raw(`${name}.account_id`)} ${direction},
      ${sql.raw(`${name}.group_id`)} ${direction}`;
    const cursor: MessagePageCursor | undefined = bounds.cursor;
    const afterCursor: SQL<unknown> = cursor
      ? sql`WHERE (distinct_search_keys.candidate_time,
      distinct_search_keys.candidate_id_order, distinct_search_keys.message_id,
      distinct_search_keys.account_id, distinct_search_keys.group_id) ${bounds.orderDesc ? sql`<` : sql`>`}
      (${cursor.messageTime}, ${messageIdOrderExpr(cursor.messageId)}, ${cursor.messageId},
        ${cursor.accountId}, ${cursor.groupId})`
      : sql``;
    return sql`WITH boolean_search_candidates AS MATERIALIZED (${anchor.keys})
      SELECT matched_search_keys.account_id, matched_search_keys.group_id, matched_search_keys.message_id
      FROM (SELECT * FROM (SELECT DISTINCT account_id, group_id, message_id, candidate_time,
        ${messageIdOrderExpr(sql`message_id`)} AS candidate_id_order
        FROM boolean_search_candidates) distinct_search_keys ${afterCursor}
        ORDER BY ${keyOrder('distinct_search_keys')}) ordered_search_keys
      CROSS JOIN LATERAL (${matched} OFFSET 0) matched_search_keys
      ORDER BY ${keyOrder(ordered)} LIMIT ${bounds.limit}`;
  }
  if (anchor)
    conditions.push(sql`(${candidate.accountId}, ${candidate.groupId}, ${candidate.messageId})
    IN (SELECT account_id, group_id, message_id FROM boolean_search_candidates)`);
  const query = db
    .select(selection)
    .from(candidate)
    .leftJoin(profile, and(eq(profile.accountId, candidate.accountId), eq(profile.uid, candidate.senderUid)))
    .where(and(...conditions)) satisfies SQLWrapper;
  const selected: SQL<unknown> = bounds
    ? query
        .orderBy(...searchPageOrder(candidate, bounds))
        .limit(bounds.limit)
        .getSQL()
    : query.getSQL();
  return anchor ? sql`WITH boolean_search_candidates AS MATERIALIZED (${anchor.keys}) ${selected}` : selected;
}

/** Compile a parsed expression into a row-local, parameterized SQL predicate. */
export function searchExpressionCondition(
  db: DrizzleDB,
  expression: SearchExpression,
  scope: MessageReadScope = {},
  pageBounds?: SearchPageBounds,
): SQL<unknown> {
  if (pageBounds || expression.type !== 'not' || searchAnchor(db, expression, scope)) {
    return messageCandidateCondition(expressionCandidateKeys(db, expression, scope, pageBounds));
  }
  // An unbounded complement can use a hashed matching-key set rather than
  // joining profiles for every nonmatching row. The caller supplies scope.
  return sql`NOT COALESCE((${searchExpressionCondition(db, expression.expression, scope)}), FALSE)`;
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

/** Read only fully scoped matching keys before profile scoring, even when the
 * planner overestimates Unicode substring matches. OFFSET 0 prevents a broad
 * archive scan from being moved in front of the primary-key lookups. */
export function rankedMessageSource(db: DrizzleDB, keys: SQL): SQL {
  const lookup = db
    .select({
      accountId: messages.accountId,
      groupId: messages.groupId,
      messageId: messages.messageId,
      messageTime: messages.messageTime,
      senderUid: messages.senderUid,
      senderName: messages.senderName,
      content: messages.content,
    })
    .from(messages)
    .where(
      and(
        eq(messages.accountId, sql`ranked_message_keys.account_id`),
        eq(messages.groupId, sql`ranked_message_keys.group_id`),
        eq(messages.messageId, sql`ranked_message_keys.message_id`),
      ),
    ) satisfies SQLWrapper;
  return sql`(SELECT ranked_message_rows.* FROM (SELECT DISTINCT account_id, group_id, message_id
    FROM (${keys}) ranked_key_sources) ranked_message_keys
    CROSS JOIN LATERAL (${lookup} OFFSET 0) ranked_message_rows) AS messages`;
}

export async function first<T>(query: { execute(): Promise<T[]> }): Promise<T | undefined> {
  const rows: T[] = await query.execute();
  return rows[0];
}

export async function assetsForRows(
  db: DrizzleDB,
  rows: Array<Record<string, unknown>>,
): Promise<Map<string, Array<Record<string, unknown>>>> {
  const grouped = new Map<string, Array<Record<string, unknown>>>();
  const linksByMessage: Map<string, ApiAssetMetadata[]> = new Map(
    rows.map((row) => [messageKey(row), linkedShareMetadata(row.rawJson)]),
  );
  const chunkSize = 500 satisfies number;
  for (let start: number = 0; start < rows.length; start += chunkSize) {
    const chunk: Record<string, unknown>[] = rows.slice(start, start + chunkSize);
    const scopes = new Map<string, { accountId: string; groupId: string; messageIds: string[] }>();
    for (const row of chunk) {
      const accountId: string = String(row.accountId),
        groupId: string = String(row.groupId);
      const key: string = JSON.stringify([accountId, groupId]);
      const scope: { accountId: string; groupId: string; messageIds: string[] } = scopes.get(key) ?? {
        accountId,
        groupId,
        messageIds: [],
      };
      scope.messageIds.push(String(row.messageId));
      scopes.set(key, scope);
    }
    // A tuple-IN list expands to one bitmap scan per message in PostgreSQL.
    // Factor the account/group prefix so each scope uses a single ID lookup.
    const condition: SQL<unknown> = or(
      ...[...scopes.values()].map((scope) =>
        and(
          eq(messageAssets.accountId, scope.accountId),
          eq(messageAssets.groupId, scope.groupId),
          inArray(messageAssets.messageId, scope.messageIds),
        ),
      ),
    )!;
    const assets = (await db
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
      .where(condition)
      .orderBy(asc(messageAssets.assetType), asc(messageAssets.id))
      .execute()) as unknown as Array<Record<string, unknown>>;
    for (const row of assets) {
      if (isIdentityAsset(row)) continue;
      const asset: Record<string, unknown> = presentAsset(row, linksByMessage.get(messageKey(row)));
      const key: string = messageKey(asset);
      const bucket: Record<string, unknown>[] = grouped.get(key) ?? [];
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
    /** Relevance candidates are filtered before the single profile join. */
    rankCandidateWhere?: SQL<unknown>;
    rankCandidateKeys?: SQL<unknown>;
    rankCursorWhere?: SQL<unknown>;
    /** Fully specified ordering, used by relevance-ranked queries. */
    orderBy?: SQL[];
    /** Select recycle-bin metadata for admin-only trash queries. */
    includeDeletedAt?: boolean;
    /** Admin-only bounded offset; public message pages use keyset cursors. */
    offset?: number;
  } = {},
): Promise<Array<Record<string, unknown>>> {
  const order: SQL[] =
    options.orderBy ??
    (orderDesc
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
  // Select the bounded page before joining profile/group data or reading wide
  // JSON fields. Otherwise a common search term enriches every match before
  // sorting and discarding all but `limit` rows, amplifying cold reads.
  const rankBeforePagination: boolean = !!(options.searchScore && options.orderBy);
  const scoreCandidates = db
    .select({
      accountId: messages.accountId,
      groupId: messages.groupId,
      messageId: messages.messageId,
      messageTime: messages.messageTime,
      senderUid: messages.senderUid,
      senderName: messages.senderName,
      content: messages.content,
    })
    .from(messages)
    .where(options.rankCandidateWhere ?? where) satisfies SQLWrapper;
  const page = db
    .select({
      accountId: sql<string>`${messages.accountId}`.as('account_id'),
      groupId: sql<string>`${messages.groupId}`.as('group_id'),
      messageId: sql<string>`${messages.messageId}`.as('message_id'),
      ...(rankBeforePagination && options.searchScore
        ? { searchScore: options.searchScore.as('page_search_score') }
        : {}),
    })
    .from(
      rankBeforePagination
        ? options.rankCandidateKeys
          ? rankedMessageSource(db, options.rankCandidateKeys)
          : sql`(${scoreCandidates} OFFSET 0) AS messages`
        : messages,
    )
    // Scoring uses this one profile join instead of correlated lookups for
    // every term and candidate. With no score the FALSE join is eliminated.
    .leftJoin(
      users,
      rankBeforePagination
        ? and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid))
        : sql`FALSE`,
    )
    .where(rankBeforePagination ? options.rankCursorWhere : where)
    .orderBy(...order)
    .limit(limit)
    .offset(options.offset ?? 0)
    .as('message_page') satisfies SQLWrapper;
  const pageScore: SQL<number> | undefined = rankBeforePagination ? page.searchScore : options.searchScore;
  const selection: SelectedFields = {
    accountId: messages.accountId,
    groupId: messages.groupId,
    groupName: groups.name,
    messageId: messages.messageId,
    messageTime: messages.messageTime,
    senderUid: messages.senderUid,
    senderName: sql<
      string | null
    >`coalesce(nullif(${messages.senderName}, ''), nullif(${users.screenName}, ''))`,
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
  };
  if (pageScore) selection._searchScore = pageScore;
  if (options.includeDeletedAt) selection.deletedAt = messages.deletedAt;
  return db
    .select(selection)
    .from(page)
    .innerJoin(
      messages,
      and(
        eq(messages.accountId, sql`"message_page"."account_id"`),
        eq(messages.groupId, sql`"message_page"."group_id"`),
        eq(messages.messageId, sql`"message_page"."message_id"`),
      ),
    )
    .leftJoin(groups, and(eq(groups.accountId, messages.accountId), eq(groups.groupId, messages.groupId)))
    .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)))
    .orderBy(...order)
    .execute() as Promise<Array<Record<string, unknown>>>;
}

export async function hydrateMessageRows(
  db: DrizzleDB,
  rows: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  if (!rows.length) return [];
  const assetsByMessage: Map<string, Record<string, unknown>[]> = await assetsForRows(db, rows);
  return rows.map((row) => {
    return {
      ...row,
      assets: assetsByMessage.get(messageKey(row)) || [],
    };
  });
}
