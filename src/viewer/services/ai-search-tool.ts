import type { AiAnalysisContext } from '../../ai-analysis/ai-analysis-context.js';
import type { MessagePageCursor, MessagePageQuery, MessageSearchMode } from '../../db/types.js';
import type { ConversationAiTool } from '../../llm/conversation.js';
import { formatZonedMinute } from '../../time.js';
import { isRecord } from '../../utils/helpers.js';
import { normalizeApiQuote } from '../../weibo/quote-tree.js';
import {
  chronologicalCursorForRow,
  decodeSearchChatToolCursor,
  encodeSearchChatToolCursor,
} from './ai-search/cursor.js';
import {
  type ConversationSearchRangePolicy,
  type ConversationSearchScope,
  type ConversationSearchToolOptions,
  countChatMessagesTool,
  createConversationSearchRangePolicy,
  dateRangeForTool,
  type DateRangeToolArguments,
  parseCountChatToolArguments,
  parseSearchChatToolArguments,
  searchChatMessagesTool,
  type SearchChatToolArguments,
  searchQueryForTool,
} from './ai-search/policy.js';
import { compactMessages } from './common.js';
import { presentSearchRows } from './search-presentation.js';
import type { SearchMessagesResult } from '../../semantic-search/service.js';
export type {
  ConversationSearchAllowedHistoryRange,
  ConversationSearchScope,
  ConversationSearchToolOptions,
} from './ai-search/policy.js';

export interface ConversationSearchExecutionOptions {
  maximumResultCharacters?: number;
}

const SEARCH_TOOL_CONTENT_LIMIT: number = 1000;

const MAX_AUTO_PAGINATED_MESSAGES: number = 20_000;

function aiToolMessage(row: Record<string, unknown>, timezone: string): Record<string, unknown> {
  const rawContent: string | null = typeof row.content === 'string' ? row.content : null;
  const messageTime: number | null = typeof row.messageTime === 'number' ? row.messageTime : null;
  const quote: ReturnType<typeof normalizeApiQuote> = normalizeApiQuote(row.quote);
  const contentTruncated: boolean = rawContent !== null && rawContent.length > SEARCH_TOOL_CONTENT_LIMIT;
  const content: string | null =
    rawContent === null
      ? null
      : contentTruncated
        ? `${rawContent.slice(0, SEARCH_TOOL_CONTENT_LIMIT - 1)}…`
        : rawContent;
  return {
    messageId: typeof row.messageId === 'string' ? row.messageId : String(row.messageId ?? ''),
    messageTime,
    messageTimeLocal: messageTime === null ? null : formatZonedMinute(messageTime, timezone),
    senderUid: typeof row.senderUid === 'string' ? row.senderUid : null,
    senderName: typeof row.senderName === 'string' ? row.senderName : null,
    messageKind: typeof row.messageKind === 'string' ? row.messageKind : 'unknown',
    content,
    ...(quote ? { quote } : {}),
    ...(contentTruncated ? { contentTruncated: true } : {}),
    ...(isRecord(row.search) ? { search: row.search } : {}),
  };
}

export function createConversationSearchTool(
  scope: ConversationSearchScope,
  context: Pick<AiAnalysisContext, 'db' | 'semanticSearch'>,
  options: ConversationSearchToolOptions = { rangeMode: 'selected-range' },
  executionOptions: ConversationSearchExecutionOptions = {},
): ConversationAiTool {
  const rangePolicy: ConversationSearchRangePolicy = createConversationSearchRangePolicy(
    options,
    scope.timezone,
  );
  return {
    definition: searchChatMessagesTool(rangePolicy),
    execute: async (argumentsJson: string): Promise<string> => {
      const args: SearchChatToolArguments = parseSearchChatToolArguments(argumentsJson, rangePolicy);
      const search: string = searchQueryForTool(args) ?? '';
      const hasKeyword: boolean = Boolean(args.query && args.query.trim());
      const searchMode: MessageSearchMode = hasKeyword ? 'hybrid' : 'lexical';
      const dateRange: { fromTs?: number; toTs?: number } = dateRangeForTool(args, scope, rangePolicy);
      const cursorScope: ConversationSearchScope = {
        ...scope,
        fromTs: dateRange.fromTs,
        toTs: dateRange.toTs,
      };
      const cursor: MessagePageCursor | undefined = decodeSearchChatToolCursor(
        args.cursor,
        cursorScope,
        search,
        hasKeyword,
      );
      const autoPaginate: boolean = !hasKeyword && args.limit === undefined;
      const query: MessagePageQuery = {
        ownerUserId: scope.ownerUserId,
        accountId: scope.accountId,
        groupId: scope.groupId,
        search: search || undefined,
        fromTs: dateRange.fromTs,
        toTs: dateRange.toTs,
        limit: args.limit ?? 50,
        order: 'asc',
        sort: hasKeyword ? 'relevance' : 'time',
        searchMode,
        cursor,
      };
      let searchResult: SearchMessagesResult;
      let pagesFetched: number = 1;
      let paginationTruncated: boolean = false;
      if (hasKeyword) {
        searchResult = await context.semanticSearch.searchMessages(query, searchMode);
      } else if (!autoPaginate) {
        searchResult = { page: await context.db.messages.listMessagesPage(query), execution: null };
      } else {
        const collectedMessages: Array<Record<string, unknown>> = [];
        const seenCursors: Set<string> = new Set<string>();
        let pageCursor: MessagePageCursor | undefined = cursor;
        let finalCursor: MessagePageCursor | undefined;
        pagesFetched = 0;
        while (collectedMessages.length < MAX_AUTO_PAGINATED_MESSAGES) {
          const remaining: number = MAX_AUTO_PAGINATED_MESSAGES - collectedMessages.length;
          const page: Awaited<ReturnType<typeof context.db.messages.listMessagesPage>> =
            await context.db.messages.listMessagesPage({
              ...query,
              limit: Math.min(query.limit, remaining),
              cursor: pageCursor,
            });
          pagesFetched += 1;
          collectedMessages.push(...page.messages);
          finalCursor = page.nextCursor;
          if (!finalCursor) break;
          if (collectedMessages.length >= MAX_AUTO_PAGINATED_MESSAGES) {
            paginationTruncated = true;
            break;
          }
          const cursorKey: string = JSON.stringify(finalCursor);
          if (seenCursors.has(cursorKey)) throw new Error('message pagination cursor did not advance');
          seenCursors.add(cursorKey);
          pageCursor = finalCursor;
        }
        searchResult = {
          page: {
            messages: collectedMessages,
            ...(finalCursor ? { nextCursor: finalCursor } : {}),
          },
          execution: null,
        };
      }
      const page: { messages: Array<Record<string, unknown>>; nextCursor?: MessagePageCursor } =
        searchResult.page;
      const publicRows: Array<Record<string, unknown>> = compactMessages(
        presentSearchRows(page.messages, search || undefined),
      );
      const messages: Array<Record<string, unknown>> = publicRows.map(
        (row: Record<string, unknown>): Record<string, unknown> => aiToolMessage(row, scope.timezone),
      );
      const encodePageCursor = (position: MessagePageCursor): string =>
        encodeSearchChatToolCursor({
          accountId: scope.accountId,
          groupId: scope.groupId,
          search,
          fromTs: dateRange.fromTs ?? null,
          toTs: dateRange.toTs ?? null,
          position,
        });
      const nextCursor: string | null = page.nextCursor ? encodePageCursor(page.nextCursor) : null;
      const execution: typeof searchResult.execution = searchResult.execution;
      const candidateSetTruncated: boolean = execution?.candidateSetTruncated ?? false;
      const semanticDiscovery: boolean = execution?.semanticApplied === true;
      const serializeResult = (
        resultMessages: Array<Record<string, unknown>>,
        resultNextCursor: string | null,
        resultPaginationTruncated: boolean,
        omittedMessageCount = 0,
      ): string => {
        const resultScope: string = semanticDiscovery
          ? 'bounded_candidate_discovery'
          : hasKeyword
            ? 'lexical_relevance_page'
            : autoPaginate && resultNextCursor === null
              ? 'complete_chronological_archive'
              : 'chronological_archive_page';
        return JSON.stringify({
          messages: resultMessages,
          returnedMessageCount: resultMessages.length,
          hasMore: resultNextCursor !== null,
          nextCursor: resultNextCursor,
          paginationComplete: resultNextCursor === null && !resultPaginationTruncated,
          autoPaginated: autoPaginate,
          pagesFetched,
          paginationTruncated: resultPaginationTruncated,
          ...(omittedMessageCount > 0 ? { omittedMessageCount } : {}),
          timezone: scope.timezone,
          rangeMode: options.rangeMode,
          ordering: hasKeyword ? 'relevance_descending' : 'chronological_ascending',
          resultScope,
          candidateSetTruncated,
          search: execution,
          effectiveRange: {
            fromEpochSeconds: dateRange.fromTs ?? null,
            toEpochSeconds: dateRange.toTs ?? null,
          },
          appliedFilters: {
            sender: args.sender ?? null,
            query: args.query ?? null,
            from: args.from ?? rangePolicy.allowedHistoryRange?.from ?? null,
            to: args.to ?? rangePolicy.allowedHistoryRange?.to ?? null,
            selectedRangeDefaulted:
              args.from === undefined &&
              args.to === undefined &&
              rangePolicy.allowedHistoryRange === undefined &&
              rangePolicy.defaultRange === 'selected-range',
          },
        });
      };
      const serialized: string = serializeResult(messages, nextCursor, paginationTruncated);
      const maximumResultCharacters: number | undefined =
        executionOptions.maximumResultCharacters === undefined
          ? undefined
          : Math.max(5000, Math.floor(executionOptions.maximumResultCharacters));
      if (
        !autoPaginate ||
        maximumResultCharacters === undefined ||
        serialized.length <= maximumResultCharacters
      ) {
        return serialized;
      }

      let lower: number = 1;
      let upper: number = messages.length;
      let boundedResult: string | undefined;
      while (lower <= upper) {
        const count: number = Math.floor((lower + upper) / 2);
        const position: MessagePageCursor = chronologicalCursorForRow(page.messages[count - 1]!, scope);
        const candidate: string = serializeResult(
          messages.slice(0, count),
          encodePageCursor(position),
          true,
          messages.length - count,
        );
        if (candidate.length <= maximumResultCharacters) {
          boundedResult = candidate;
          lower = count + 1;
        } else {
          upper = count - 1;
        }
      }
      if (!boundedResult) throw new Error('message search result budget is too small for one message');
      return boundedResult;
    },
  };
}

export function createConversationMessageCountTool(
  scope: ConversationSearchScope,
  context: Pick<AiAnalysisContext, 'db'>,
  options: ConversationSearchToolOptions = { rangeMode: 'selected-range' },
): ConversationAiTool {
  const rangePolicy: ConversationSearchRangePolicy = createConversationSearchRangePolicy(
    options,
    scope.timezone,
  );
  return {
    definition: countChatMessagesTool(rangePolicy),
    execute: async (argumentsJson: string): Promise<string> => {
      const args: DateRangeToolArguments = parseCountChatToolArguments(argumentsJson, rangePolicy);
      const dateRange: { fromTs?: number; toTs?: number } = dateRangeForTool(args, scope, rangePolicy);
      const messageCount: number = await context.db.messages.countMessages({
        ownerUserId: scope.ownerUserId,
        accountId: scope.accountId,
        groupId: scope.groupId,
        from: dateRange.fromTs,
        to: dateRange.toTs,
      });
      return JSON.stringify({
        messageCount,
        timezone: scope.timezone,
        rangeMode: options.rangeMode,
        effectiveRange: {
          fromEpochSeconds: dateRange.fromTs ?? null,
          toEpochSeconds: dateRange.toTs ?? null,
        },
        appliedDates: {
          from: args.from ?? rangePolicy.allowedHistoryRange?.from ?? null,
          to: args.to ?? rangePolicy.allowedHistoryRange?.to ?? null,
        },
      });
    },
  };
}
