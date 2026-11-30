import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ViewerContext } from '../context.js';
import { createConversationSendTool } from './ai-send-tool.js';
import type { ConversationSearchScope } from './ai-search-tool.js';

const scope: ConversationSearchScope = {
  ownerUserId: 'owner-1',
  accountId: 'account-1',
  groupId: 'group-1',
  timezone: 'Asia/Shanghai',
};

function testContext(accountOwned = true): ViewerContext {
  return {
    db: {
      accounts: {
        getAccount: async (_accountId: string, _ownerUserId?: string) =>
          accountOwned ? { accountId: 'account-1' } : undefined,
      },
    },
  } as unknown as ViewerContext;
}

describe('AI conversation send tool', () => {
  test('exposes a send_chat_message tool with a content parameter', () => {
    const tool: ReturnType<typeof createConversationSendTool> = createConversationSendTool(
      testContext(),
      scope,
      async () => true,
    );
    assert.equal(tool.definition.function.name, 'send_chat_message');
    const parameters = tool.definition.function.parameters as {
      properties: Record<string, unknown>;
      required?: string[];
    };
    assert.ok(parameters.properties.content);
    assert.deepEqual(parameters.required, ['content']);
  });

  test('rejects blank or oversized content before any network call', async () => {
    const tool: ReturnType<typeof createConversationSendTool> = createConversationSendTool(
      testContext(),
      scope,
      async () => true,
    );
    await assert.rejects(tool.execute(JSON.stringify({ content: '   ' })), /non-empty/);
    await assert.rejects(tool.execute(JSON.stringify({ content: 'x'.repeat(5001) })), /limit/);
  });

  test('refuses to send when the account is not owned by the user', async () => {
    const tool: ReturnType<typeof createConversationSendTool> = createConversationSendTool(
      testContext(false),
      scope,
      async () => true,
    );
    await assert.rejects(tool.execute(JSON.stringify({ content: 'hello' })), /not owned/);
  });

  test('declares the send target as server-fixed in its description', () => {
    const tool: ReturnType<typeof createConversationSendTool> = createConversationSendTool(
      testContext(),
      scope,
      async () => true,
    );
    const description: string = tool.definition.function.description ?? '';
    assert.match(description, /账号和群组由服务端固定/);
    // No accountId/groupId in the input schema: the model cannot retarget.
    const parameters = tool.definition.function.parameters as { properties: Record<string, unknown> };
    assert.equal(parameters.properties.accountId, undefined);
    assert.equal(parameters.properties.groupId, undefined);
  });

  test('refuses the external send after the job has lost its write lease', async () => {
    let sends: number = 0;
    const tool: ReturnType<typeof createConversationSendTool> = createConversationSendTool(
      testContext(),
      scope,
      async () => false,
      async (_context, accountId, groupId) => {
        sends++;
        return { type: 'group-updated', accountId, groupId };
      },
    );
    await assert.rejects(tool.execute(JSON.stringify({ content: 'hello' })), /write lease/);
    assert.equal(sends, 0);
  });
});
