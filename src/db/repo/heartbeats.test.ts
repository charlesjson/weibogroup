import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';

describe('crawler session status and worker heartbeats', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'acc-heartbeat',
      profileDir: '/tmp/acc-heartbeat',
    });
  });

  afterEach(async () => {
    await db.close();
  });

  test('persists account session status explicitly', async () => {
    assert.equal(await db.accounts.getSessionStatus('acc-heartbeat'), 'unknown');

    await db.accounts.updateSessionStatus('acc-heartbeat', 'needs-login', 1_700_000_000);

    assert.equal(await db.accounts.getSessionStatus('acc-heartbeat'), 'needs-login');
  });

  test('upserts worker heartbeat rows on cadence', async () => {
    await db.heartbeats.upsertHeartbeat({
      workerKey: 'cfg-heartbeat',
      owner: 'host#1',
      sessionStatus: 'active',
      breakerState: 'closed',
      lastBeatAt: 1_700_000_000,
      lastRealtimeAt: 1_699_999_998,
      lastPollOkAt: 1_699_999_999,
      requestsLastMin: 2,
      countersJson: { job: { ok: 1 }, latest: { ok: 1 }, command: {} },
    });
    await db.heartbeats.upsertHeartbeat({
      workerKey: 'cfg-heartbeat',
      owner: 'host#1',
      sessionStatus: 'degraded',
      breakerState: 'half-open',
      lastBeatAt: 1_700_000_030,
      requestsLastMin: 3,
      countersJson: { job: { auth: 1 }, latest: { ok: 2 }, command: {} },
    });

    const row: Awaited<ReturnType<typeof db.heartbeats.getHeartbeat>> =
      await db.heartbeats.getHeartbeat('cfg-heartbeat');
    assert.equal(row?.sessionStatus, 'degraded');
    assert.equal(row?.breakerState, 'half-open');
    assert.equal(row?.lastBeatAt, 1_700_000_030);
    assert.equal(row?.lastRealtimeAt, 1_699_999_998);
    assert.equal(row?.lastPollOkAt, 1_699_999_999);
    assert.equal(row?.requestsLastMin, 3);
    assert.equal(row?.externalRequestsPending, 0);
    assert.deepEqual(row?.countersJson, { job: { auth: 1 }, latest: { ok: 2 }, command: {} });
  });

  test('touchLastRealtimeAt writes realtime timestamp from database time', async () => {
    const before: number = await db.groups.currentEpoch();
    await db.heartbeats.upsertHeartbeat({
      workerKey: 'cfg-realtime-touch',
      owner: 'host#1',
      sessionStatus: 'active',
      breakerState: 'closed',
      lastBeatAt: 1_700_000_000,
      lastRealtimeAt: 9_999_999_999,
      touchLastRealtimeAt: true,
    });
    const after: number = await db.groups.currentEpoch();

    const row: Awaited<ReturnType<typeof db.heartbeats.getHeartbeat>> =
      await db.heartbeats.getHeartbeat('cfg-realtime-touch');
    assert.ok(row?.lastRealtimeAt);
    assert.ok(row.lastRealtimeAt >= before);
    assert.ok(row.lastRealtimeAt <= after);
  });

  test('touchLastPollOkAt writes poll health timestamp from database time', async () => {
    const before: number = await db.groups.currentEpoch();
    await db.heartbeats.upsertHeartbeat({
      workerKey: 'cfg-poll-touch',
      owner: 'host#1',
      sessionStatus: 'active',
      breakerState: 'closed',
      lastBeatAt: 1_700_000_000,
      lastPollOkAt: 9_999_999_999,
      touchLastPollOkAt: true,
    });
    const after: number = await db.groups.currentEpoch();

    const row: Awaited<ReturnType<typeof db.heartbeats.getHeartbeat>> =
      await db.heartbeats.getHeartbeat('cfg-poll-touch');
    assert.ok(row?.lastPollOkAt);
    assert.ok(row.lastPollOkAt >= before);
    assert.ok(row.lastPollOkAt <= after);
  });

  test('records and consumes external viewer request accounting', async () => {
    await db.heartbeats.recordExternalRequest('cfg-heartbeat', 1_700_000_000);
    await db.heartbeats.recordExternalRequest('cfg-heartbeat', 1_700_000_001);

    let row: Awaited<ReturnType<typeof db.heartbeats.getHeartbeat>> =
      await db.heartbeats.getHeartbeat('cfg-heartbeat');
    assert.equal(row?.externalRequestsPending, 2);
    assert.equal(row?.lastBeatAt, 0);

    assert.equal(await db.heartbeats.consumeExternalRequests('cfg-heartbeat', 1_700_000_030), 2);
    assert.equal(await db.heartbeats.consumeExternalRequests('cfg-heartbeat', 1_700_000_031), 0);
    row = await db.heartbeats.getHeartbeat('cfg-heartbeat');
    assert.equal(row?.externalRequestsPending, 0);
  });
});
