import type { MessagePageCursor, MessagePageQuery, MessageSearchMode } from '../../db/types.js';
import type { AccountListCursor } from '../../db/repo/accounts.js';
import type { GroupListCursor } from '../../db/repo/groups.js';
import { isRecord } from '../../utils/helpers.js';
import { PG_INTEGER_MAX, PG_INTEGER_MIN } from '../../utils/pg-integer.js';

/**
 * The route-facing message cursor scope. It carries the filters that affect
 * ordering/candidate selection and both the current and legacy range forms;
 * envelope/filter-key details remain private to this module.
 */
export interface MessageCursorScope {
  accountId?: string;
  groupId?: string;
  senderUid?: string;
  search?: string;
  order?: 'asc' | 'desc';
  sort: 'time' | 'relevance';
  searchMode?: MessageSearchMode;
  currentFrom: string | number | null;
  currentTo: string | number | null;
  legacyFrom: string | number | null;
  legacyTo: string | number | null;
}

/**
 * Create the route-facing scope while keeping the wire filter-key details
 * private. The current range is the request's day-key representation; the
 * legacy range is the epoch representation accepted by version-1 envelopes.
 */
export function createMessageCursorScope(
  query: Pick<
    MessagePageQuery,
    'accountId' | 'groupId' | 'senderUid' | 'search' | 'order' | 'sort' | 'searchMode'
  >,
  currentFrom: string | number | null,
  currentTo: string | number | null,
  legacyFrom: string | number | null,
  legacyTo: string | number | null,
): MessageCursorScope {
  return {
    accountId: query.accountId,
    groupId: query.groupId,
    senderUid: query.senderUid,
    search: query.search,
    order: query.order,
    sort: query.sort ?? 'time',
    searchMode: query.searchMode,
    currentFrom,
    currentTo,
    legacyFrom,
    legacyTo,
  };
}

/** Resources that have versioned keyset cursors. */
type ResourceCursorResource = 'accounts' | 'groups';

/** Build the stable message filter key used by the cursor envelope. */
function messageCursorFilterKey(
  query: Pick<
    MessagePageQuery,
    'accountId' | 'groupId' | 'senderUid' | 'search' | 'order' | 'sort' | 'searchMode'
  >,
  from: string | number | null,
  to: string | number | null,
): string {
  const key: unknown[] = [
    query.accountId ?? null,
    query.groupId ?? null,
    query.senderUid ?? null,
    query.search ?? null,
    from,
    to,
    query.order ?? 'desc',
  ];
  // Preserve compatibility with existing chronological cursors. Relevance is
  // a distinct ordering and therefore gets a distinct filter key.
  if (query.sort === 'relevance') key.push('relevance');
  // Preserve existing lexical relevance cursors while separating semantic and
  // hybrid rankings, which use a different candidate set and score scale.
  if (query.sort === 'relevance' && query.searchMode && query.searchMode !== 'lexical') {
    key.push(query.searchMode);
  }
  return JSON.stringify(key);
}

function filterKeyForScope(
  scope: MessageCursorScope,
  from: string | number | null,
  to: string | number | null,
): string {
  return messageCursorFilterKey(scope, from, to);
}

function encodeEnvelope(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decodeEnvelope(rawCursor: string): unknown {
  // Deliberately retain Buffer/JSON's existing failure behavior. Callers map
  // any thrown error to the route's INVALID_CURSOR response.
  return JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8'));
}

/** Encode the opaque message cursor envelope used by `/api/v1/messages`. */
export function encodeMessageCursor(
  cursor: MessagePageCursor | undefined,
  scope: MessageCursorScope,
): string | null {
  if (!cursor) return null;
  return encodeEnvelope({
    version: 2,
    position: cursor,
    filterKey: filterKeyForScope(scope, scope.currentFrom, scope.currentTo),
  });
}

/** Decode and validate a message cursor, including legacy version 1 bindings. */
export function decodeMessageCursor(
  cursor: string | undefined,
  scope: MessageCursorScope,
): MessagePageCursor | undefined {
  if (!cursor) return undefined;
  const decoded: unknown = decodeEnvelope(cursor);
  if (!isRecord(decoded)) throw new Error('invalid cursor');
  const position: unknown = decoded.position;
  const filterMatches: boolean =
    decoded.version === 2
      ? decoded.filterKey === filterKeyForScope(scope, scope.currentFrom, scope.currentTo)
      : decoded.version === 1 &&
        decoded.filterKey === filterKeyForScope(scope, scope.legacyFrom, scope.legacyTo);
  if (!filterMatches || !isRecord(position)) throw new Error('invalid cursor');

  const messageTime: unknown = position.messageTime;
  const messageId: string = typeof position.messageId === 'string' ? position.messageId : '';
  const accountId: string = typeof position.accountId === 'string' ? position.accountId : '';
  const groupId: string = typeof position.groupId === 'string' ? position.groupId : '';
  const relevance: unknown = position.relevance;
  const searchMode: unknown = position.searchMode;
  const embeddingModel: unknown = position.embeddingModel;
  if (
    typeof messageTime !== 'number' ||
    !Number.isInteger(messageTime) ||
    messageTime < PG_INTEGER_MIN ||
    messageTime > PG_INTEGER_MAX ||
    !messageId ||
    !accountId ||
    !groupId ||
    (scope.sort === 'relevance' && (typeof relevance !== 'number' || !Number.isFinite(relevance))) ||
    (scope.sort === 'time' && relevance !== undefined) ||
    (searchMode !== undefined &&
      searchMode !== 'lexical' &&
      searchMode !== 'semantic' &&
      searchMode !== 'hybrid') ||
    (scope.sort === 'time' && (searchMode !== undefined || embeddingModel !== undefined)) ||
    ((searchMode === 'semantic' || searchMode === 'hybrid') &&
      (typeof embeddingModel !== 'string' || !embeddingModel)) ||
    ((searchMode === undefined || searchMode === 'lexical') && embeddingModel !== undefined)
  ) {
    throw new Error('invalid cursor');
  }
  return {
    messageTime,
    messageId,
    accountId,
    groupId,
    ...(scope.sort === 'relevance' ? { relevance: relevance as number } : {}),
    ...(searchMode !== undefined ? { searchMode } : {}),
    ...(typeof embeddingModel === 'string' ? { embeddingModel } : {}),
  };
}

/** Encode a versioned resource cursor. */
function encodeResourceCursor(
  resource: ResourceCursorResource,
  filterKey: string,
  position: object | undefined,
): string | null {
  if (!position) return null;
  return encodeEnvelope({ version: 1, resource, filterKey, position });
}

/** Decode a resource cursor after checking its resource and filter binding. */
function decodeResourceCursor(
  rawCursor: string | undefined,
  resource: ResourceCursorResource,
  filterKey: string,
): Record<string, unknown> | undefined {
  if (!rawCursor) return undefined;
  const decoded: unknown = decodeEnvelope(rawCursor);
  if (
    !isRecord(decoded) ||
    decoded.version !== 1 ||
    decoded.resource !== resource ||
    decoded.filterKey !== filterKey ||
    !isRecord(decoded.position)
  )
    throw new Error('invalid cursor');
  return decoded.position;
}

/** Encode an account list cursor with its fixed `all` filter binding. */
export function encodeAccountCursor(cursor: AccountListCursor | undefined): string | null {
  return encodeResourceCursor('accounts', 'all', cursor);
}

/** Decode and validate an account list cursor. */
export function decodeAccountCursor(rawCursor: string | undefined): AccountListCursor | undefined {
  const position: Record<string, unknown> | undefined = decodeResourceCursor(rawCursor, 'accounts', 'all');
  if (!position) return undefined;
  const displayOrder: unknown = position.displayOrder;
  if (
    (displayOrder !== null &&
      (typeof displayOrder !== 'number' ||
        !Number.isInteger(displayOrder) ||
        displayOrder < PG_INTEGER_MIN ||
        displayOrder > PG_INTEGER_MAX)) ||
    typeof position.accountId !== 'string' ||
    !position.accountId
  )
    throw new Error('invalid cursor');
  return { displayOrder: displayOrder as number | null, accountId: position.accountId };
}

/** Build the stable group filter key (the account scope, or null). */
export function groupCursorFilterKey(accountId?: string, q?: string): string {
  return JSON.stringify(q === undefined ? [accountId ?? null] : [accountId ?? null, q.trim().toLowerCase()]);
}

/** Encode a group list cursor bound to one account filter. */
export function encodeGroupCursor(
  cursor: GroupListCursor | undefined,
  accountId?: string,
  q?: string,
): string | null {
  return encodeResourceCursor('groups', groupCursorFilterKey(accountId, q), cursor);
}

/** Decode and validate a group list cursor and its account filter binding. */
export function decodeGroupCursor(
  rawCursor: string | undefined,
  accountId?: string,
  q?: string,
): GroupListCursor | undefined {
  const position: Record<string, unknown> | undefined = decodeResourceCursor(
    rawCursor,
    'groups',
    groupCursorFilterKey(accountId, q),
  );
  if (!position) return undefined;
  const displayOrder: unknown = position.displayOrder;
  if (
    typeof position.accountId !== 'string' ||
    !position.accountId ||
    typeof position.groupId !== 'string' ||
    !position.groupId ||
    typeof position.name !== 'string' ||
    (displayOrder !== null &&
      (typeof displayOrder !== 'number' ||
        !Number.isInteger(displayOrder) ||
        displayOrder < PG_INTEGER_MIN ||
        displayOrder > PG_INTEGER_MAX))
  )
    throw new Error('invalid cursor');
  return {
    accountId: position.accountId,
    groupId: position.groupId,
    name: position.name,
    displayOrder: displayOrder as number | null,
  };
}
