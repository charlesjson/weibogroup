import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { createDeferred } from '../../testing/fake-weibo.js';
import { createFidWorkQueue, enqueueMissingFidRepairs } from './fid-queue.js';

const log: pino.Logger<never, boolean> = pino({ level: 'silent' });

describe('FidWorkQueue characterization', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'acc-fid',
      profileDir: '/tmp/acc-fid',
    });
    await db.groups.upsertGroup('acc-fid', 'group-fid', 'Fid Group');
    for (const messageId of ['msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5', 'msg-6']) {
      await db.messages.upsertMessage({
        accountId: 'acc-fid',
        groupId: 'group-fid',
        messageId,
        messageTime: Number(messageId.replace('msg-', '')) * 100,
        senderUid: 'sender-1',
        senderName: 'Sender 1',
        content: `message ${messageId}`,
        rawJson: {},
      });
    }
  });

  afterEach(async () => {
    delete process.env.FID_QUEUE_MAX_PENDING;
    await db.close();
  });

  function createMetaPage(handler: (fid: string) => Promise<unknown>) {
    return {
      evaluate: async (_fn: unknown, args: { requestUrl: string }) => {
        const fid: string = new URL(args.requestUrl).searchParams.get('fid') || '';
        return handler(fid);
      },
    } as never;
  }

  function assetsOf(message: Record<string, unknown> | undefined): Array<Record<string, unknown>> {
    return Array.isArray(message?.assets) ? (message.assets as Array<Record<string, unknown>>) : [];
  }

  test('merges duplicate pending work for the same fid', async () => {
    const gateOne = createDeferred<unknown>();
    const gateTwo = createDeferred<unknown>();
    const page: ReturnType<typeof createMetaPage> = createMetaPage(async (fid) => {
      if (fid === 'fid-active-1') return gateOne.promise;
      if (fid === 'fid-active-2') return gateTwo.promise;
      return { filename: `name-${fid}` };
    });
    const queue: ReturnType<typeof createFidWorkQueue> = createFidWorkQueue(db, page, log);

    queue.enqueue('acc-fid', 'group-fid', 'fid-active-1', new Set(['msg-1']));
    queue.enqueue('acc-fid', 'group-fid', 'fid-active-2', new Set(['msg-2']));
    queue.enqueue('acc-fid', 'group-fid', 'fid-shared', new Set(['msg-2']));
    queue.enqueue('acc-fid', 'group-fid', 'fid-shared', new Set(['msg-3']));
    gateOne.resolve({ filename: 'active-1' });
    gateTwo.resolve({ filename: 'active-2' });
    await queue.drain(1_000);

    const messages: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc-fid',
      groupId: 'group-fid',
      limit: 10,
    });
    const msg2: Record<string, unknown> | undefined = messages.find(
      (message) => message.messageId === 'msg-2',
    );
    const msg3: Record<string, unknown> | undefined = messages.find(
      (message) => message.messageId === 'msg-3',
    );
    assert.equal(
      assetsOf(msg2).some((asset) => asset.assetKey === 'fid-shared'),
      true,
    );
    assert.equal(
      assetsOf(msg3).some((asset) => asset.assetKey === 'fid-shared'),
      true,
    );
  });

  test('drops the oldest pending entries when the queue exceeds its cap', async () => {
    process.env.FID_QUEUE_MAX_PENDING = '2';
    const gateOne = createDeferred<unknown>();
    const gateTwo = createDeferred<unknown>();
    const page: ReturnType<typeof createMetaPage> = createMetaPage(async (fid) => {
      if (fid === 'fid-active-1') return gateOne.promise;
      if (fid === 'fid-active-2') return gateTwo.promise;
      return { filename: `name-${fid}` };
    });
    const queue: ReturnType<typeof createFidWorkQueue> = createFidWorkQueue(db, page, log);

    queue.enqueue('acc-fid', 'group-fid', 'fid-active-1', new Set(['msg-1']));
    queue.enqueue('acc-fid', 'group-fid', 'fid-active-2', new Set(['msg-2']));
    queue.enqueue('acc-fid', 'group-fid', 'fid-drop', new Set(['msg-3']));
    queue.enqueue('acc-fid', 'group-fid', 'fid-keep-1', new Set(['msg-3']));
    queue.enqueue('acc-fid', 'group-fid', 'fid-keep-2', new Set(['msg-4']));
    gateOne.resolve({ filename: 'active-1' });
    gateTwo.resolve({ filename: 'active-2' });
    await assert.rejects(queue.drain(1_000), /enrichment incomplete/);

    const messages: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc-fid',
      groupId: 'group-fid',
      limit: 10,
    });
    const msg3: Record<string, unknown> | undefined = messages.find(
      (message) => message.messageId === 'msg-3',
    );
    const msg4: Record<string, unknown> | undefined = messages.find(
      (message) => message.messageId === 'msg-4',
    );
    assert.equal(
      assetsOf(msg3).some((asset) => asset.assetKey === 'fid-drop'),
      false,
    );
    assert.equal(
      assetsOf(msg3).some((asset) => asset.assetKey === 'fid-keep-1'),
      true,
    );
    assert.equal(
      assetsOf(msg4).some((asset) => asset.assetKey === 'fid-keep-2'),
      true,
    );
  });

  test('unresolved FID metadata fails the drain and is repaired from durable message assets on restart', async () => {
    const key = {
      accountId: 'acc-fid',
      groupId: 'group-fid',
      messageId: 'msg-1',
      assetKey: 'p-1',
      assetType: 'fid',
    };
    await db.messages.upsertAsset({ ...key, rawJson: { fid: 'p-1' } });
    const broken = createFidWorkQueue(
      db,
      createMetaPage(async () => ({})),
      log,
    );
    assert.equal(await enqueueMissingFidRepairs(db, 'acc-fid', broken), 1);
    await assert.rejects(broken.drain(), /enrichment incomplete/);
    const retry = createFidWorkQueue(
      db,
      createMetaPage(async () => ({ filename: 'recovered.png' })),
      log,
    );
    assert.equal(await enqueueMissingFidRepairs(db, 'acc-fid', retry), 1);
    await retry.drain();
    assert.equal((await db.messages.listBrokenFidAssets({ accountId: 'acc-fid' })).length, 0);
  });

  test('drain stops at its deadline and discards leftover pending work', async () => {
    const activeOne = createDeferred<unknown>();
    const activeTwo = createDeferred<unknown>();
    const page: ReturnType<typeof createMetaPage> = createMetaPage(async (fid) => {
      if (fid === 'fid-active-1') return activeOne.promise;
      if (fid === 'fid-active-2') return activeTwo.promise;
      return { filename: `name-${fid}` };
    });
    const queue: ReturnType<typeof createFidWorkQueue> = createFidWorkQueue(db, page, log);

    queue.enqueue('acc-fid', 'group-fid', 'fid-active-1', new Set(['msg-1']));
    queue.enqueue('acc-fid', 'group-fid', 'fid-active-2', new Set(['msg-2']));
    queue.enqueue('acc-fid', 'group-fid', 'fid-pending', new Set(['msg-3']));
    await assert.rejects(queue.drain(0), /deadline/);
    activeOne.resolve({ filename: 'active-1' });
    activeTwo.resolve({ filename: 'active-2' });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const messages: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc-fid',
      groupId: 'group-fid',
      limit: 10,
    });
    const msg1: Record<string, unknown> | undefined = messages.find(
      (message) => message.messageId === 'msg-1',
    );
    const msg2: Record<string, unknown> | undefined = messages.find(
      (message) => message.messageId === 'msg-2',
    );
    const msg3: Record<string, unknown> | undefined = messages.find(
      (message) => message.messageId === 'msg-3',
    );
    assert.equal(
      assetsOf(msg1).some((asset) => asset.assetKey === 'fid-active-1'),
      true,
    );
    assert.equal(
      assetsOf(msg2).some((asset) => asset.assetKey === 'fid-active-2'),
      true,
    );
    assert.equal(assetsOf(msg3).length, 0);
  });
});
