import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { MessagePageQuery, MessageSearchMode } from '../../db/types.js';
import type { ViewerContext } from '../context.js';
import {
  createConversationMessageCountTool,
  createConversationSearchTool,
  type ConversationSearchScope,
  type ConversationSearchToolOptions,
} from './ai-search-tool.js';

const scope: ConversationSearchScope = {
  ownerUserId: 'owner-1',
  accountId: 'account-1',
  groupId: 'group-1',
  timezone: 'Asia/Shanghai',
  fromTs: Date.parse('2026-07-01T00:00:00+08:00') / 1000,
  toTs: Date.parse('2026-07-01T23:59:59+08:00') / 1000,
};
const unusedContext: ViewerContext = {} as ViewerContext;

function groupHistoryTool() {
  return createConversationSearchTool(scope, unusedContext, {
    rangeMode: 'group-history',
    allowedHistoryRange: { from: '2026-07-02', to: '2026-07-03' },
  });
}

function paginatedMessageFixture(
  prefix: string,
  maxMessages?: number,
  contentCharacters = 0,
): {
  context: ViewerContext;
  callCount: () => number;
} {
  const allMessages: {
    messageId: string;
    messageTime: number;
    accountId: string;
    groupId: string;
    senderName: string;
    content: string;
  }[] = Array.from({ length: 103 }, (_, index) => ({
    messageId: `${prefix}-${String(index + 1).padStart(3, '0')}`,
    messageTime: 100 + index,
    accountId: scope.accountId,
    groupId: scope.groupId,
    senderName: '群友',
    content: contentCharacters > 0 ? `${index + 1}:${'长'.repeat(contentCharacters)}` : `发言 ${index + 1}`,
  }));
  let calls: number = 0;
  const context: ViewerContext = {
    ...(maxMessages === undefined ? {} : { config: { llm: { maxMessages } } }),
    db: {
      messages: {
        listMessagesPage: async (query: MessagePageQuery) => {
          calls += 1;
          const startIndex: number = query.cursor
            ? allMessages.findIndex((message) => message.messageId === query.cursor?.messageId) + 1
            : 0;
          const messages: ReturnType<typeof allMessages.slice> = allMessages.slice(
            startIndex,
            startIndex + query.limit,
          );
          const next: (typeof allMessages)[number] = allMessages[startIndex + query.limit];
          const last: ReturnType<typeof messages.at> = messages.at(-1);
          return {
            messages,
            ...(next && last
              ? {
                  nextCursor: {
                    messageTime: last.messageTime,
                    messageId: last.messageId,
                    accountId: scope.accountId,
                    groupId: scope.groupId,
                  },
                }
              : {}),
          };
        },
      },
    },
  } as unknown as ViewerContext;
  return { context, callCount: (): number => calls };
}

describe('conversation search history policy', () => {
  test('evaluates shared-card highlight branches before dropping raw data from AI results', async () => {
    const context = {
      semanticSearch: {
        searchMessages: async () => ({
          page: {
            messages: [
              {
                accountId: scope.accountId,
                groupId: scope.groupId,
                messageId: 'shared-media',
                content: 'foo bar',
                mediaType: 13,
                rawJson: {
                  private_field: 'private',
                  url_objects: [{ info: { url_long: 'https://example.com/share' } }],
                },
              },
            ],
          },
          execution: null,
        }),
      },
    } as unknown as ViewerContext;
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      context,
    );
    const result: { messages: { search: { highlights: { matchedText: string }[] } }[] } = JSON.parse(
      await tool.execute(JSON.stringify({ query: '(msgtype:hongbao AND foo) OR bar' })),
    );
    assert.deepEqual(
      result.messages[0].search.highlights.map((hit: { matchedText: string }) => hit.matchedText),
      ['bar'],
    );
    assert.equal(JSON.stringify(result).includes('private'), false);
  });
  test('continues archive keyword pages without reintroducing the selected Viewer dates', async () => {
    const queries: MessagePageQuery[] = [];
    const context = {
      semanticSearch: {
        searchMessages: async (query: MessagePageQuery) => {
          queries.push(query);
          return {
            page: {
              messages: [
                {
                  accountId: scope.accountId,
                  groupId: scope.groupId,
                  messageId: queries.length === 1 ? 'archive-1' : 'archive-2',
                  messageTime: 123,
                  content: '历史主题',
                },
              ],
              ...(queries.length === 1
                ? {
                    nextCursor: {
                      accountId: scope.accountId,
                      groupId: scope.groupId,
                      messageId: 'archive-1',
                      messageTime: 123,
                      relevance: 1,
                      searchMode: 'lexical',
                    },
                  }
                : {}),
            },
            execution: {
              requestedMode: 'hybrid',
              appliedMode: 'lexical',
              semanticApplied: false,
              fallbackReason: 'disabled',
              embeddingModel: null,
              candidateLimit: null,
              semanticCandidateCount: 0,
              candidateSetTruncated: false,
            },
          };
        },
      },
    } as unknown as ViewerContext;
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      context,
      {
        rangeMode: 'group-history',
        defaultRange: 'entire-group-history',
      },
    );
    const first: { hasMore: boolean; nextCursor: string; messages: { messageId: string }[] } = JSON.parse(
      await tool.execute(JSON.stringify({ query: '主题', limit: 1 })),
    );
    assert.equal(first.hasMore, true);
    const second: { hasMore: boolean; nextCursor: string; messages: { messageId: string }[] } = JSON.parse(
      await tool.execute(JSON.stringify({ query: '主题', limit: 1, cursor: first.nextCursor })),
    );
    assert.equal(second.hasMore, false);
    assert.equal(second.messages[0].messageId, 'archive-2');
    assert.equal(queries.length, 2);
    assert.ok(queries.every((query) => query.fromTs === undefined && query.toTs === undefined));
  });

  test('counts an approved local-day range inside the server-fixed current group', async () => {
    let countQuery: Record<string, unknown> | undefined;
    const context: ViewerContext = {
      db: {
        messages: {
          countMessages: async (query: Record<string, unknown>) => {
            countQuery = query;
            return 103;
          },
        },
      },
    } as unknown as ViewerContext;
    const tool: ReturnType<typeof createConversationMessageCountTool> = createConversationMessageCountTool(
      scope,
      context,
      {
        rangeMode: 'group-history',
        allowedHistoryRange: { from: '2026-07-02', to: '2026-07-02' },
      },
    );

    assert.equal(tool.definition.function.name, 'count_chat_messages');
    const properties = tool.definition.function.parameters.properties as Record<string, unknown>;
    assert.ok(properties.from);
    assert.ok(properties.to);
    assert.equal(properties.accountId, undefined);
    assert.equal(properties.groupId, undefined);

    const result = JSON.parse(await tool.execute('{"from":"2026-07-02","to":"2026-07-02"}')) as {
      messageCount: number;
      timezone: string;
      effectiveRange: { fromEpochSeconds: number; toEpochSeconds: number };
    };

    assert.deepEqual(countQuery, {
      ownerUserId: scope.ownerUserId,
      accountId: scope.accountId,
      groupId: scope.groupId,
      from: Date.parse('2026-07-02T00:00:00+08:00') / 1000,
      to: Date.parse('2026-07-02T23:59:59+08:00') / 1000,
    });
    assert.deepEqual(result, {
      messageCount: 103,
      timezone: 'Asia/Shanghai',
      rangeMode: 'group-history',
      effectiveRange: {
        fromEpochSeconds: Date.parse('2026-07-02T00:00:00+08:00') / 1000,
        toEpochSeconds: Date.parse('2026-07-02T23:59:59+08:00') / 1000,
      },
      appliedDates: { from: '2026-07-02', to: '2026-07-02' },
    });
    await assert.rejects(
      () => tool.execute('{"groupId":"another-group","from":"2026-07-02","to":"2026-07-02"}'),
      /not allowed in this count scope/iu,
    );
    await assert.rejects(
      () => tool.execute('{"from":"2026-07-01","to":"2026-07-02"}'),
      /outside the allowed history range/iu,
    );
  });

  test('exposes paired dates for model-resolved question history without a pre-approved range', () => {
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      unusedContext,
      {
        rangeMode: 'group-history',
      } as ConversationSearchToolOptions,
    );
    const properties = tool.definition.function.parameters.properties as Record<string, unknown>;

    assert.ok(properties.from);
    assert.ok(properties.to);
    assert.match(tool.definition.function.description, /问题.*日期|question.*date/iu);
  });

  test('defaults an explicit group-topic request to the server-fixed whole group archive', async () => {
    let capturedQuery: MessagePageQuery | undefined;
    const context: ViewerContext = {
      semanticSearch: {
        searchMessages: async (query: MessagePageQuery) => {
          capturedQuery = query;
          return {
            page: {
              messages: [
                {
                  messageId: 'archive-health',
                  messageTime: Date.parse('2026-06-15T09:30:00+08:00') / 1000,
                  accountId: scope.accountId,
                  groupId: scope.groupId,
                  content: '养生讨论',
                },
              ],
            },
            execution: null,
          };
        },
      },
    } as unknown as ViewerContext;
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      context,
      {
        rangeMode: 'group-history',
        defaultRange: 'entire-group-history',
      },
    );

    assert.match(tool.definition.function.description, /当前群的整个归档/u);
    const parameters = tool.definition.function.parameters as {
      required?: string[];
      properties?: Record<string, { description?: string }>;
    };
    assert.deepEqual(parameters.required, ['query']);
    assert.match(parameters.properties?.query?.description ?? '', /hybrid.*不要原样复制/u);
    await assert.rejects(() => tool.execute('{}'), /query is required/iu);
    const result = JSON.parse(await tool.execute('{"query":"养生"}')) as {
      effectiveRange: { fromEpochSeconds: number | null; toEpochSeconds: number | null };
      appliedFilters: Record<string, unknown>;
    };
    assert.equal(capturedQuery?.ownerUserId, scope.ownerUserId);
    assert.equal(capturedQuery?.accountId, scope.accountId);
    assert.equal(capturedQuery?.groupId, scope.groupId);
    assert.equal(capturedQuery?.fromTs, undefined);
    assert.equal(capturedQuery?.toTs, undefined);
    assert.deepEqual(result.effectiveRange, { fromEpochSeconds: null, toEpochSeconds: null });
    assert.deepEqual(result.appliedFilters, {
      sender: null,
      query: '养生',
      from: null,
      to: null,
      selectedRangeDefaulted: false,
    });
  });

  test('rejects a one-sided history range requested by the model', async () => {
    await assert.rejects(
      groupHistoryTool().execute('{"from":"2026-07-02"}'),
      /from and to must be provided together/iu,
    );
  });

  test('rejects a model-requested range outside the server-approved dates', async () => {
    await assert.rejects(
      groupHistoryTool().execute('{"from":"2026-07-01","to":"2026-07-02"}'),
      /outside the allowed history range/iu,
    );
  });

  test('keeps model-resolved history anchored at the selected end date', async () => {
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      unusedContext,
      { rangeMode: 'group-history' },
    );
    await assert.rejects(
      () => tool.execute('{"from":"2026-07-02","to":"2026-08-02"}'),
      /after the selected history end/iu,
    );
  });

  test('round-trips relevance, mode, and embedding model through an AI cursor', async () => {
    let secondQuery: MessagePageQuery | undefined;
    let callCount: number = 0;
    const execution: {
      requestedMode: 'hybrid';
      appliedMode: 'hybrid';
      semanticApplied: boolean;
      fallbackReason: null;
      embeddingModel: string;
      candidateLimit: number;
      semanticCandidateCount: number;
      candidateSetTruncated: boolean;
    } = {
      requestedMode: 'hybrid' as const,
      appliedMode: 'hybrid' as const,
      semanticApplied: true,
      fallbackReason: null,
      embeddingModel: 'embedding-v1',
      candidateLimit: 20,
      semanticCandidateCount: 2,
      candidateSetTruncated: true,
    };
    const context: ViewerContext = {
      semanticSearch: {
        searchMessages: async (query: MessagePageQuery, _mode: MessageSearchMode) => {
          callCount += 1;
          if (callCount > 1) secondQuery = query;
          return {
            page: {
              messages: [
                {
                  messageId: callCount === 1 ? 'search-1' : 'search-2',
                  messageTime: 100 + callCount,
                  accountId: scope.accountId,
                  groupId: scope.groupId,
                  content: `result-${callCount}`,
                },
              ],
              ...(callCount === 1
                ? {
                    nextCursor: {
                      messageTime: 101,
                      messageId: 'search-1',
                      accountId: scope.accountId,
                      groupId: scope.groupId,
                      relevance: 0.8125,
                      searchMode: 'hybrid' as const,
                      embeddingModel: 'embedding-v1',
                    },
                  }
                : {}),
            },
            execution,
          };
        },
      },
    } as unknown as ViewerContext;
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      context,
      { rangeMode: 'selected-range' },
    );

    const first = JSON.parse(await tool.execute('{"query":"故障","limit":1}')) as Record<string, unknown>;
    assert.equal(first.ordering, 'relevance_descending');
    assert.equal(first.resultScope, 'bounded_candidate_discovery');
    assert.equal(first.candidateSetTruncated, true);
    assert.deepEqual(first.search, execution);
    const nextCursor: unknown = first.nextCursor;
    assert.equal(typeof nextCursor, 'string');

    await tool.execute(JSON.stringify({ query: '故障', limit: 1, cursor: nextCursor }));
    assert.equal(secondQuery?.cursor?.relevance, 0.8125);
    assert.equal(secondQuery?.cursor?.searchMode, 'hybrid');
    assert.equal(secondQuery?.cursor?.embeddingModel, 'embedding-v1');

    const forgedEnvelope = JSON.parse(Buffer.from(nextCursor as string, 'base64url').toString('utf8')) as {
      position: Record<string, unknown>;
    };
    delete forgedEnvelope.position.relevance;
    const forgedCursor: string = Buffer.from(JSON.stringify(forgedEnvelope), 'utf8').toString('base64url');
    await assert.rejects(
      () => tool.execute(JSON.stringify({ query: '故障', limit: 1, cursor: forgedCursor })),
      /cursor position is invalid/iu,
    );
  });

  test('keeps sender-only pagination chronological without requiring a relevance cursor', async () => {
    let secondQuery: MessagePageQuery | undefined;
    let callCount: number = 0;
    const context: ViewerContext = {
      db: {
        messages: {
          listMessagesPage: async (query: MessagePageQuery) => {
            callCount += 1;
            if (callCount > 1) secondQuery = query;
            return {
              messages: [
                {
                  messageId: `sender-${callCount}`,
                  messageTime: 100 + callCount,
                  accountId: scope.accountId,
                  groupId: scope.groupId,
                  senderName: '甲',
                  content: 'message',
                },
              ],
              ...(callCount === 1
                ? {
                    nextCursor: {
                      messageTime: 101,
                      messageId: 'sender-1',
                      accountId: scope.accountId,
                      groupId: scope.groupId,
                    },
                  }
                : {}),
            };
          },
        },
      },
    } as unknown as ViewerContext;
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      context,
    );
    const first = JSON.parse(await tool.execute('{"sender":"甲","limit":1}')) as Record<string, unknown>;
    assert.equal(first.ordering, 'chronological_ascending');
    assert.equal(first.resultScope, 'chronological_archive_page');
    assert.equal(typeof first.nextCursor, 'string');
    await tool.execute(JSON.stringify({ sender: '甲', limit: 1, cursor: first.nextCursor }));
    assert.equal(secondQuery?.cursor?.messageId, 'sender-1');
    assert.equal(secondQuery?.cursor?.relevance, undefined);

    const forgedEnvelope = JSON.parse(
      Buffer.from(first.nextCursor as string, 'base64url').toString('utf8'),
    ) as {
      position: Record<string, unknown>;
    };
    forgedEnvelope.position.searchMode = 'lexical';
    const forgedModeCursor: string = Buffer.from(JSON.stringify(forgedEnvelope), 'utf8').toString(
      'base64url',
    );
    await assert.rejects(
      () => tool.execute(JSON.stringify({ sender: '甲', limit: 1, cursor: forgedModeCursor })),
      /cursor position is invalid/iu,
    );
    forgedEnvelope.position.searchMode = undefined;
    forgedEnvelope.position.messageTime = 2147483648;
    const forgedTimeCursor: string = Buffer.from(JSON.stringify(forgedEnvelope), 'utf8').toString(
      'base64url',
    );
    await assert.rejects(
      () => tool.execute(JSON.stringify({ sender: '甲', limit: 1, cursor: forgedTimeCursor })),
      /cursor position is invalid/iu,
    );
  });

  test('preserves structured quote evidence in search results', async () => {
    const quote: {
      sender: string;
      messageId: string;
      quotedContent: string;
      text: string;
      nested: { sender: string; messageId: string; quotedContent: string; text: string; nested: null };
    } = {
      sender: '某翀要修生养息',
      messageId: '5339789886489154',
      quotedContent: '中间回复',
      text: '80%这个比例是怎么得出的？',
      nested: {
        sender: '某翀要修生养息',
        messageId: '5339759262043538',
        quotedContent: '原始发言',
        text: '中间回复',
        nested: null,
      },
    };
    const context: ViewerContext = {
      db: {
        messages: {
          listMessagesPage: async () => ({
            messages: [
              {
                messageId: '5339791756363708',
                messageTime: 1_788_589_026,
                accountId: scope.accountId,
                groupId: scope.groupId,
                senderUid: '8014516591',
                senderName: '陈陈想吃西瓜',
                content: '80%这个比例是怎么得出的？',
                messageKind: 'user_message',
                quote,
              },
            ],
          }),
        },
      },
    } as unknown as ViewerContext;
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      context,
    );

    const result = JSON.parse(await tool.execute('{"sender":"陈陈想吃西瓜","limit":1}')) as {
      messages: Array<{ quote?: typeof quote }>;
    };

    assert.deepEqual(result.messages[0]?.quote, quote);
  });

  test('collects every chronological page for one sender across an approved five-day range', async () => {
    const fixture: ReturnType<typeof paginatedMessageFixture> = paginatedMessageFixture('message');
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      fixture.context,
      {
        rangeMode: 'group-history',
        allowedHistoryRange: { from: '2026-07-28', to: '2026-08-01' },
      },
    );

    const result = JSON.parse(await tool.execute('{"sender":"群友"}')) as {
      messages: Array<{ messageId: string }>;
      hasMore: boolean;
      nextCursor: string | null;
      paginationComplete: boolean;
      resultScope: string;
      appliedFilters: { sender: string; from: string; to: string };
    };

    assert.equal(fixture.callCount(), 3);
    assert.equal(result.messages.length, 103);
    assert.equal(result.messages[0]?.messageId, 'message-001');
    assert.equal(result.messages.at(-1)?.messageId, 'message-103');
    assert.equal(result.hasMore, false);
    assert.equal(result.nextCursor, null);
    assert.equal(result.paginationComplete, true);
    assert.equal(result.resultScope, 'complete_chronological_archive');
    assert.deepEqual(result.appliedFilters, {
      sender: '群友',
      query: null,
      from: '2026-07-28',
      to: '2026-08-01',
      selectedRangeDefaulted: false,
    });
  });

  test('does not confuse the transcript sample cap with the search pagination cap', async () => {
    const fixture: ReturnType<typeof paginatedMessageFixture> = paginatedMessageFixture('capped', 100);
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      fixture.context,
      {
        rangeMode: 'group-history',
        allowedHistoryRange: { from: '2026-07-02', to: '2026-07-02' },
      },
    );

    const result = JSON.parse(await tool.execute('{}')) as {
      messages: Array<{ messageId: string }>;
      hasMore: boolean;
      nextCursor: string | null;
      paginationComplete: boolean;
      autoPaginated: boolean;
      pagesFetched: number;
      paginationTruncated: boolean;
    };

    assert.equal(result.messages.length, 103);
    assert.equal(result.hasMore, false);
    assert.equal(result.nextCursor, null);
    assert.equal(result.paginationComplete, true);
    assert.equal(result.autoPaginated, true);
    assert.equal(result.pagesFetched, 3);
    assert.equal(result.paginationTruncated, false);
  });

  test('bounds automatic page output with an exact resumable cursor', async () => {
    const fixture: ReturnType<typeof paginatedMessageFixture> = paginatedMessageFixture(
      'bounded',
      undefined,
      500,
    );
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      fixture.context,
      {
        rangeMode: 'group-history',
        allowedHistoryRange: { from: '2026-07-02', to: '2026-07-02' },
      },
      { maximumResultCharacters: 5000 },
    );

    const firstSerialized: string = await tool.execute('{"sender":"群友"}');
    const first = JSON.parse(firstSerialized) as {
      messages: Array<{ messageId: string }>;
      nextCursor: string | null;
      paginationComplete: boolean;
    };
    assert.ok(firstSerialized.length <= 5000);
    assert.ok(first.messages.length > 0 && first.messages.length < 103);
    assert.equal(typeof first.nextCursor, 'string');
    assert.equal(first.paginationComplete, false);

    const secondSerialized: string = await tool.execute(
      JSON.stringify({
        sender: '群友',
        cursor: first.nextCursor,
      }),
    );
    const second = JSON.parse(secondSerialized) as { messages: Array<{ messageId: string }> };
    assert.ok(secondSerialized.length <= 5000);
    assert.ok(second.messages.length > 0);
    const expectedSecondId: string = `bounded-${String(first.messages.length + 1).padStart(3, '0')}`;
    assert.equal(second.messages[0]?.messageId, expectedSecondId);
  });

  test('labels a lexical fallback as a relevance page rather than a complete archive', async () => {
    const context: ViewerContext = {
      semanticSearch: {
        searchMessages: async () => ({
          page: {
            messages: [
              {
                messageId: 'fallback-1',
                messageTime: 101,
                accountId: scope.accountId,
                groupId: scope.groupId,
                content: 'fallback',
              },
            ],
          },
          execution: {
            requestedMode: 'hybrid' as const,
            appliedMode: 'lexical' as const,
            semanticApplied: false,
            fallbackReason: 'provider_error' as const,
            embeddingModel: null,
            candidateLimit: null,
            semanticCandidateCount: 0,
            candidateSetTruncated: false,
          },
        }),
      },
    } as unknown as ViewerContext;
    const tool: ReturnType<typeof createConversationSearchTool> = createConversationSearchTool(
      scope,
      context,
    );
    const result = JSON.parse(await tool.execute('{"query":"fallback"}')) as Record<string, unknown>;
    assert.equal(result.resultScope, 'lexical_relevance_page');
  });
});
