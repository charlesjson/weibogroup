import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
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
  test('rejects group-history mode without a server-approved range', () => {
    assert.throws(
      () => createConversationSearchTool(scope, unusedContext, {
        rangeMode: 'group-history',
      } as unknown as ConversationSearchToolOptions),
      /allowed history range is required/iu,
    );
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
});
