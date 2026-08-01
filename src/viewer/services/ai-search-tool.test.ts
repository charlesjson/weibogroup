import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { MessagePageQuery, MessageSearchMode } from '../../db/types.js';
import type { ViewerContext } from '../context.js';
import {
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

describe('conversation search history policy', () => {
  test('exposes paired dates for model-resolved question history without a pre-approved range', () => {
    const tool = createConversationSearchTool(scope, unusedContext, {
      rangeMode: 'group-history',
    } as ConversationSearchToolOptions);
    const properties = tool.definition.function.parameters.properties as Record<string, unknown>;

    assert.ok(properties.from);
    assert.ok(properties.to);
    assert.match(tool.definition.function.description, /问题.*日期|question.*date/iu);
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

  test('round-trips relevance, mode, and embedding model through an AI cursor', async () => {
    let secondQuery: MessagePageQuery | undefined;
    let callCount = 0;
    const execution = {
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
              messages: [{
                messageId: callCount === 1 ? 'search-1' : 'search-2',
                messageTime: 100 + callCount,
                accountId: scope.accountId,
                groupId: scope.groupId,
                content: `result-${callCount}`,
              }],
              ...(callCount === 1 ? {
                nextCursor: {
                  messageTime: 101,
                  messageId: 'search-1',
                  accountId: scope.accountId,
                  groupId: scope.groupId,
                  relevance: 0.8125,
                  searchMode: 'hybrid' as const,
                  embeddingModel: 'embedding-v1',
                },
              } : {}),
            },
            execution,
          };
        },
      },
    } as unknown as ViewerContext;
    const tool = createConversationSearchTool(scope, context, { rangeMode: 'selected-range' });

    const first = JSON.parse(await tool.execute('{"query":"故障","limit":1}')) as Record<string, unknown>;
    assert.equal(first.ordering, 'relevance_descending');
    assert.equal(first.resultScope, 'bounded_candidate_discovery');
    assert.equal(first.candidateSetTruncated, true);
    assert.deepEqual(first.search, execution);
    const nextCursor = first.nextCursor;
    assert.equal(typeof nextCursor, 'string');

    await tool.execute(JSON.stringify({ query: '故障', limit: 1, cursor: nextCursor }));
    assert.equal(secondQuery?.cursor?.relevance, 0.8125);
    assert.equal(secondQuery?.cursor?.searchMode, 'hybrid');
    assert.equal(secondQuery?.cursor?.embeddingModel, 'embedding-v1');

    const forgedEnvelope = JSON.parse(Buffer.from(nextCursor as string, 'base64url').toString('utf8')) as {
      position: Record<string, unknown>;
    };
    delete forgedEnvelope.position.relevance;
    const forgedCursor = Buffer.from(JSON.stringify(forgedEnvelope), 'utf8').toString('base64url');
    await assert.rejects(
      () => tool.execute(JSON.stringify({ query: '故障', limit: 1, cursor: forgedCursor })),
      /cursor position is invalid/iu,
    );
  });

  test('keeps sender-only pagination chronological without requiring a relevance cursor', async () => {
    let secondQuery: MessagePageQuery | undefined;
    let callCount = 0;
    const context: ViewerContext = {
      db: {
        messages: {
          listMessagesPage: async (query: MessagePageQuery) => {
            callCount += 1;
            if (callCount > 1) secondQuery = query;
            return {
              messages: [{
                messageId: `sender-${callCount}`,
                messageTime: 100 + callCount,
                accountId: scope.accountId,
                groupId: scope.groupId,
                senderName: '甲',
                content: 'message',
              }],
              ...(callCount === 1 ? {
                nextCursor: {
                  messageTime: 101,
                  messageId: 'sender-1',
                  accountId: scope.accountId,
                  groupId: scope.groupId,
                },
              } : {}),
            };
          },
        },
      },
    } as unknown as ViewerContext;
    const tool = createConversationSearchTool(scope, context);
    const first = JSON.parse(await tool.execute('{"sender":"甲","limit":1}')) as Record<string, unknown>;
    assert.equal(first.ordering, 'chronological_ascending');
    assert.equal(first.resultScope, 'chronological_archive_page');
    assert.equal(typeof first.nextCursor, 'string');
    await tool.execute(JSON.stringify({ sender: '甲', limit: 1, cursor: first.nextCursor }));
    assert.equal(secondQuery?.cursor?.messageId, 'sender-1');
    assert.equal(secondQuery?.cursor?.relevance, undefined);

    const forgedEnvelope = JSON.parse(Buffer.from(first.nextCursor as string, 'base64url').toString('utf8')) as {
      position: Record<string, unknown>;
    };
    forgedEnvelope.position.searchMode = 'lexical';
    const forgedModeCursor = Buffer.from(JSON.stringify(forgedEnvelope), 'utf8').toString('base64url');
    await assert.rejects(
      () => tool.execute(JSON.stringify({ sender: '甲', limit: 1, cursor: forgedModeCursor })),
      /cursor position is invalid/iu,
    );
    forgedEnvelope.position.searchMode = undefined;
    forgedEnvelope.position.messageTime = 2147483648;
    const forgedTimeCursor = Buffer.from(JSON.stringify(forgedEnvelope), 'utf8').toString('base64url');
    await assert.rejects(
      () => tool.execute(JSON.stringify({ sender: '甲', limit: 1, cursor: forgedTimeCursor })),
      /cursor position is invalid/iu,
    );
  });

  test('labels a lexical fallback as a relevance page rather than a complete archive', async () => {
    const context: ViewerContext = {
      semanticSearch: {
        searchMessages: async () => ({
          page: {
            messages: [{
              messageId: 'fallback-1',
              messageTime: 101,
              accountId: scope.accountId,
              groupId: scope.groupId,
              content: 'fallback',
            }],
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
    const tool = createConversationSearchTool(scope, context);
    const result = JSON.parse(await tool.execute('{"query":"fallback"}')) as Record<string, unknown>;
    assert.equal(result.resultScope, 'lexical_relevance_page');
  });
});
