import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { rawWeiboMessage, ScriptedWeiboGateway } from '../../testing/fake-weibo.js';
import type { RuntimeAccount } from './types.js';
import { runCommandQuantum } from './commands.js';

const log: pino.Logger<never, boolean> = pino({ level: 'silent' });
const fidQueue: { enqueue(): void; drain(): Promise<void> } = { enqueue() {}, async drain() {} };
const account: RuntimeAccount = {
  ownerUserId: BOOTSTRAP_OWNER_ID,
  id: 'acc-command',
  configId: 'cfg-command',
  label: 'Command Account',
  profileDir: '/tmp/command-account',
  enabled: true,
};

describe('runCommandQuantum', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: account.id,
      configId: account.configId,
      profileDir: account.profileDir,
    });
    await db.groups.upsertGroup(account.id, 'group-command', 'Command Group');
  });

  afterEach(async () => {
    await db.close();
  });

  test('executes sync-latest commands and stores a result', async () => {
    const command: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: account.id,
      groupId: 'group-command',
      kind: 'sync-latest',
    });
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000)] },
    ]);

    const result: Awaited<ReturnType<typeof runCommandQuantum>> = await runCommandQuantum({
      db,
      gateway,
      account,
      fidQueue,
      owner: 'worker#command',
      log,
      defaultCount: 20,
    });

    assert.equal(result, 'processed');
    const updated: Awaited<ReturnType<typeof db.commands.getCommand>> = await db.commands.getCommand(
      command.id,
    );
    assert.equal(updated?.status, 'succeeded');
    assert.deepEqual(updated?.resultJson, { newestMessageId: '300', lastMessageTime: 3000 });
    assert.equal(await db.messages.newestMessageId(account.id, 'group-command'), '300');
  });

  test('clamps legacy command payload counts to the upstream limit', async () => {
    await db.commands.enqueueCommand({
      accountId: account.id,
      groupId: 'group-command',
      kind: 'sync-latest',
      payloadJson: { count: 100 },
    });
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([{ messages: [] }]);

    await runCommandQuantum({
      db,
      gateway,
      account,
      fidQueue,
      owner: 'worker#command',
      log,
      defaultCount: 20,
    });

    assert.equal(gateway.requests[0]?.count, 50);
  });

  test('executes fetch-older commands and advances the oldest cursor', async () => {
    await db.messages.upsertMessage({
      accountId: account.id,
      groupId: 'group-command',
      messageId: '100',
      messageTime: 1000,
      senderUid: 'sender-1',
      senderName: 'Sender 1',
      content: 'existing',
      rawJson: {},
    });
    await db.groups.updateState(account.id, 'group-command', { oldestMid: '100' });
    const command: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: account.id,
      groupId: 'group-command',
      kind: 'fetch-older',
      payloadJson: { count: 20 },
    });
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('050', 500)] },
    ]);

    await runCommandQuantum({
      db,
      gateway,
      account,
      fidQueue,
      owner: 'worker#command',
      log,
      defaultCount: 20,
    });

    const updated: Awaited<ReturnType<typeof db.commands.getCommand>> = await db.commands.getCommand(
      command.id,
    );
    assert.equal(updated?.status, 'succeeded');
    assert.deepEqual(updated?.resultJson, { fetched: 1, oldestMid: '050', exhausted: false });
    assert.equal((await db.groups.getState(account.id, 'group-command')).oldestMid, '050');
    assert.deepEqual(
      gateway.requests.map((request) => request.maxMid),
      ['100'],
    );
  });

  test('repair-fids commands hand missing metadata work to the governed collector queue', async () => {
    await db.messages.upsertMessage({
      accountId: account.id,
      groupId: 'group-command',
      messageId: 'fid-message',
      rawJson: {},
    });
    await db.messages.upsertAsset({
      accountId: account.id,
      groupId: 'group-command',
      messageId: 'fid-message',
      assetType: 'fid',
      assetKey: 'fid-broken',
    });
    const command: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: account.id,
      groupId: 'group-command',
      kind: 'repair-fids',
    });
    const queued: Array<{ fid: string; messageIds: string[] }> = [];

    await runCommandQuantum({
      db,
      gateway: new ScriptedWeiboGateway([]),
      account,
      fidQueue: {
        enqueue(_accountId, _groupId, fid, messageIds) {
          queued.push({ fid, messageIds: [...messageIds] });
        },
        async drain() {},
      },
      owner: 'worker#command',
      log,
      defaultCount: 20,
    });

    assert.deepEqual(queued, [{ fid: 'fid-broken', messageIds: ['fid-message'] }]);
    assert.deepEqual((await db.commands.getCommand(command.id))?.resultJson, { queued: 1 });
  });
});
