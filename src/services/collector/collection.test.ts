import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { createPublisherStub, rawWeiboMessage, ScriptedWeiboGateway } from '../../testing/fake-weibo.js';
import { runOneShotCollectionPass } from './collection.js';

const log: pino.Logger<never, boolean> = pino({ level: 'silent' });
const fidQueue: { enqueue(): void; drain(): Promise<void> } = { enqueue() {}, async drain() {} };
const config = {
  historyScrollPages: 1,
  queryCount: 20,
} as const;

describe('collector --once regression', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'acc-once',
      profileDir: '/tmp/acc-once',
    });
    await db.groups.upsertGroup('acc-once', 'group-once', 'Once Group');
  });

  afterEach(async () => {
    await db.close();
  });

  test('one-shot collection queues deferred startup work and performs one latest poll', async () => {
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000), rawWeiboMessage('250', 2500)] },
    ]);
    const latestGateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('350', 3500), rawWeiboMessage('300', 3000)] },
    ]);
    const publisher: ReturnType<typeof createPublisherStub> = createPublisherStub();

    await runOneShotCollectionPass(
      {
        db,
        gateway,
        config: config as never,
        publisher,
        groups: [{ accountId: 'acc-once', id: 'group-once', name: 'Once Group' }],
        fidQueue: fidQueue as never,
        log: log.child({ test: 'once' }) as never,
      },
      latestGateway,
    );

    assert.deepEqual(
      latestGateway.requests.map((request) => request.maxMid),
      ['0'],
    );
    assert.deepEqual(
      gateway.requests.map((request) => request.maxMid),
      ['0'],
    );
    const state: Awaited<ReturnType<typeof db.groups.getState>> = await db.groups.getState(
      'acc-once',
      'group-once',
    );
    assert.equal(state.oldestMid, '250');
    assert.ok(state.lastPollAt);
    assert.equal(await db.messages.newestMessageId('acc-once', 'group-once'), '350');
    const initial: Awaited<ReturnType<typeof db.groups.getActiveHistoryJobForKind>> =
      await db.groups.getActiveHistoryJobForKind('acc-once', 'group-once', 'initial-backfill');
    assert.equal(initial?.requestedPages, 1);
    assert.equal(initial?.cursorMid, '250');
    const profile: Awaited<ReturnType<typeof db.groups.getActiveHistoryJobForKind>> =
      await db.groups.getActiveHistoryJobForKind('acc-once', 'group-once', 'profile-sync');
    assert.equal(profile?.status, 'queued');
    assert.equal(profile?.intervalSeconds, 24 * 60 * 60);
  });
});
