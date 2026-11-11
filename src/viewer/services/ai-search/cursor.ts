import type { MessagePageCursor } from '../../../db/types.js';
import { isRecord } from '../../../utils/helpers.js';
import { PG_INTEGER_MAX, PG_INTEGER_MIN } from '../../../utils/pg-integer.js';
import type { ConversationSearchScope } from './policy.js';

interface SearchChatToolCursor {
  accountId: string;
  groupId: string;
  search: string;
  fromTs: number | null;
  toTs: number | null;
  position: MessagePageCursor;
}

export function encodeSearchChatToolCursor(cursor: SearchChatToolCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeSearchChatToolCursor(
  token: string | undefined,
  scope: ConversationSearchScope,
  search: string,
  relevanceSearch: boolean,
): MessagePageCursor | undefined {
  if (!token) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    throw new Error('cursor is invalid');
  }
  if (
    !isRecord(parsed) ||
    parsed.accountId !== scope.accountId ||
    parsed.groupId !== scope.groupId ||
    parsed.search !== search ||
    parsed.fromTs !== (scope.fromTs ?? null) ||
    parsed.toTs !== (scope.toTs ?? null)
  ) {
    throw new Error('cursor does not match this search');
  }
  const position: unknown = parsed.position;
  const relevance: unknown = isRecord(position) ? position.relevance : undefined;
  const searchMode: unknown = isRecord(position) ? position.searchMode : undefined;
  const embeddingModel: unknown = isRecord(position) ? position.embeddingModel : undefined;
  const hasRelevanceSearch: boolean = relevanceSearch;
  if (
    !isRecord(position) ||
    typeof position.messageTime !== 'number' ||
    !Number.isSafeInteger(position.messageTime) ||
    position.messageTime < PG_INTEGER_MIN ||
    position.messageTime > PG_INTEGER_MAX ||
    typeof position.messageId !== 'string' ||
    !position.messageId ||
    position.accountId !== scope.accountId ||
    position.groupId !== scope.groupId ||
    (hasRelevanceSearch && (typeof relevance !== 'number' || !Number.isFinite(relevance))) ||
    (!hasRelevanceSearch && relevance !== undefined) ||
    (!hasRelevanceSearch && searchMode !== undefined) ||
    (searchMode !== undefined &&
      searchMode !== 'lexical' &&
      searchMode !== 'semantic' &&
      searchMode !== 'hybrid') ||
    (hasRelevanceSearch && searchMode === undefined) ||
    ((searchMode === 'semantic' || searchMode === 'hybrid') &&
      (typeof embeddingModel !== 'string' || !embeddingModel.trim())) ||
    ((searchMode === undefined || searchMode === 'lexical') && embeddingModel !== undefined)
  )
    throw new Error('cursor position is invalid');
  return {
    messageTime: position.messageTime,
    messageId: position.messageId,
    accountId: position.accountId,
    groupId: position.groupId,
    ...(typeof relevance === 'number' ? { relevance } : {}),
    ...(searchMode !== undefined ? { searchMode } : {}),
    ...(typeof embeddingModel === 'string' ? { embeddingModel } : {}),
  };
}

export function chronologicalCursorForRow(
  row: Readonly<Record<string, unknown>>,
  scope: ConversationSearchScope,
): MessagePageCursor {
  const messageId: string = typeof row.messageId === 'string' ? row.messageId : String(row.messageId ?? '');
  if (!messageId) throw new Error('message row cannot produce a pagination cursor');
  const rawMessageTime: unknown = row.messageTime;
  const messageTime: number =
    typeof rawMessageTime === 'number' && Number.isSafeInteger(rawMessageTime) ? rawMessageTime : 0;
  return {
    messageTime,
    messageId,
    accountId: scope.accountId,
    groupId: scope.groupId,
  };
}
