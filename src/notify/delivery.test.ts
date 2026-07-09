import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import {
  createPushJobPump,
  deliverPushJob,
  parseAlertPayload,
  type AlertDeliveryAdapter,
  type PushJobRow,
} from './delivery.js';

const GOOD_ALERT = JSON.stringify({
  matchedKeywords: ['apple'],
  senderName: 'Sender',
  content: 'apple pie',
  groupName: 'Group',
  messageTime: 1234,
});

describe('parseAlertPayload', () => {
  test('parses a full payload', () => {
    assert.deepEqual(parseAlertPayload(GOOD_ALERT), {
      matchedKeywords: ['apple'],
      senderName: 'Sender',
      content: 'apple pie',
      groupName: 'Group',
      messageTime: 1234,
    });
  });

  test('defaults missing fields on valid JSON', () => {
    const alert = parseAlertPayload('{}');
    assert.ok(alert);
    assert.deepEqual(alert.matchedKeywords, []);
    assert.equal(alert.senderName, '');
    assert.equal(alert.content, '');
    assert.equal(alert.groupName, '');
    assert.equal(typeof alert.messageTime, 'number');
  });

  test('rejects malformed and non-object payloads', () => {
    assert.equal(parseAlertPayload('{nope'), undefined);
    assert.equal(parseAlertPayload('null'), undefined);
    assert.equal(parseAlertPayload('"str"'), undefined);
  });
});

describe('alert delivery module', () => {
  let db: ChatDatabase;
  let seq = 0;

  before(async () => {
    db = await createTestDatabase();
  });

  after(async () => {
    await db.close();
  });

  // Each fixture uses a unique platform string so claimPushJobs (which filters
  // by platform) fully isolates tests from each other's jobs.
  async function makeJob(platform: string, alertJson: string = GOOD_ALERT): Promise<PushJobRow> {
    seq += 1;
    const suffix = `${platform}-${seq}`;
    await db.accounts.upsertAccount({ accountId: `acc-${suffix}`, profileDir: `/tmp/acc-${suffix}` });
    await db.groups.upsertGroup(`acc-${suffix}`, `grp-${suffix}`, `Group ${suffix}`);
    await db.messages.upsertMessage({
      accountId: `acc-${suffix}`,
      groupId: `grp-${suffix}`,
      messageId: `msg-${suffix}`,
      messageTime: 100,
      senderUid: `sender-${suffix}`,
      senderName: `Sender ${suffix}`,
      content: 'apple pie',
      rawJson: {},
    });
    await db.alerts.insertAlertEvent({
      accountId: `acc-${suffix}`,
      groupId: `grp-${suffix}`,
      messageId: `msg-${suffix}`,
      source: 'delivery-test',
      payloadJson: alertJson,
    });
    const [event] = await db.alerts.claimPendingAlertEvents(1);
    assert.ok(event);
    const target = await db.targets.upsertTarget({
      platform,
      channelConfigId: 1,
      chatId: `-${seq}`,
      displayName: `Target ${suffix}`,
    });
    const rule = await db.rules.createRule({
      platform,
      channelConfigId: 1,
      targetId: target.id,
      keywords: ['apple'],
      matchType: 'contains',
    });
    await db.rules.insertPushJobs([{
      alertEventId: event.id,
      platform,
      channelConfigId: 1,
      ruleId: rule.id,
      targetChat: `-${seq}`,
      ruleHitIds: [],
      alertJson,
    }]);
    const [job] = await db.rules.claimPushJobs(platform, 1);
    assert.ok(job);
    return job;
  }

  async function jobStatus(platform: string, status: string): Promise<Array<{ attempts: number; lastError: string | null }>> {
    const rows = await db.rules.listRecentPushJobs({ platform, channelConfigId: 1, status });
    return rows.map((row) => ({ attempts: Number(row.attempts ?? 0), lastError: (row.lastError ?? null) as string | null }));
  }

  test('successful send marks the job sent and runs onSent', async () => {
    const job = await makeJob('dlv-ok');
    const seen: Array<{ chat: string; content: string }> = [];
    let onSentJobs = 0;
    const adapter: AlertDeliveryAdapter = {
      platform: 'dlv-ok',
      async send(j, alert) {
        seen.push({ chat: j.targetChat, content: alert.content });
        return { ok: true };
      },
      async onSent() {
        onSentJobs += 1;
      },
    };
    await deliverPushJob(db, adapter, job);
    assert.deepEqual(seen, [{ chat: job.targetChat, content: 'apple pie' }]);
    assert.equal(onSentJobs, 1);
    assert.equal((await jobStatus('dlv-ok', 'sent')).length, 1);
  });

  test('retryable failure marks the job failed with attempts incremented', async () => {
    const job = await makeJob('dlv-retry');
    const adapter: AlertDeliveryAdapter = {
      platform: 'dlv-retry',
      async send() {
        return { ok: false, errorCode: 500, description: 'server hiccup' };
      },
    };
    await deliverPushJob(db, adapter, job);
    const failed = await jobStatus('dlv-retry', 'failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].attempts, 1);
    assert.match(failed[0].lastError ?? '', /server hiccup/);
  });

  test('permanent error code dead-letters via the shared state machine', async () => {
    const job = await makeJob('dlv-403');
    const adapter: AlertDeliveryAdapter = {
      platform: 'dlv-403',
      async send() {
        return { ok: false, errorCode: 403, description: 'forbidden' };
      },
    };
    await deliverPushJob(db, adapter, job);
    assert.equal((await jobStatus('dlv-403', 'dead')).length, 1);
  });

  test('adapter can force permanent dead-letter without an error code', async () => {
    const job = await makeJob('dlv-gone');
    const adapter: AlertDeliveryAdapter = {
      platform: 'dlv-gone',
      async send() {
        return { ok: false, permanent: true, description: 'bot not found or disabled' };
      },
    };
    await deliverPushJob(db, adapter, job);
    const dead = await jobStatus('dlv-gone', 'dead');
    assert.equal(dead.length, 1);
    assert.match(dead[0].lastError ?? '', /bot not found/);
  });

  test('adapter throw is a retryable failure', async () => {
    const job = await makeJob('dlv-throw');
    const adapter: AlertDeliveryAdapter = {
      platform: 'dlv-throw',
      async send() {
        throw new Error('socket reset');
      },
    };
    await deliverPushJob(db, adapter, job);
    const failed = await jobStatus('dlv-throw', 'failed');
    assert.equal(failed.length, 1);
    assert.match(failed[0].lastError ?? '', /socket reset/);
  });

  test('malformed payload dead-letters without calling the adapter', async () => {
    const job = await makeJob('dlv-badjson', '{broken');
    let sends = 0;
    const adapter: AlertDeliveryAdapter = {
      platform: 'dlv-badjson',
      async send() {
        sends += 1;
        return { ok: true };
      },
    };
    await deliverPushJob(db, adapter, job);
    assert.equal(sends, 0);
    const dead = await jobStatus('dlv-badjson', 'dead');
    assert.equal(dead.length, 1);
    assert.match(dead[0].lastError ?? '', /malformed alert payload/);
  });

  test('onSent failure is swallowed and the job stays sent', async () => {
    const job = await makeJob('dlv-hook');
    const adapter: AlertDeliveryAdapter = {
      platform: 'dlv-hook',
      async send() {
        return { ok: true };
      },
      async onSent() {
        throw new Error('metadata backfill failed');
      },
    };
    await deliverPushJob(db, adapter, job);
    assert.equal((await jobStatus('dlv-hook', 'sent')).length, 1);
  });

  test('pump drains a batch and reports isRunning correctly', async () => {
    await makeJob('dlv-pump');
    await makeJob('dlv-pump');
    // makeJob claims each inserted job to return the row; release them back to
    // the queue so the pump's own claim can pick them up.
    for (const row of await db.rules.listRecentPushJobs({ platform: 'dlv-pump', channelConfigId: 1, status: 'sending' })) {
      await db.rules.markPushJobFailed(Number(row.id), 'requeue for pump', -1);
    }
    let refreshes = 0;
    let sends = 0;
    const pump = createPushJobPump({
      db,
      adapter: {
        platform: 'dlv-pump',
        async send() {
          sends += 1;
          return { ok: true };
        },
      },
      refresh: async () => {
        refreshes += 1;
      },
    });
    assert.equal(pump.isRunning(), false);
    await pump.run();
    assert.equal(pump.isRunning(), false);
    assert.equal(refreshes, 1);
    assert.equal(sends, 2);
    assert.equal((await jobStatus('dlv-pump', 'sent')).length, 2);
  });

  test('pump respects shutdown unless the run is final', async () => {
    await makeJob('dlv-shut');
    for (const row of await db.rules.listRecentPushJobs({ platform: 'dlv-shut', channelConfigId: 1, status: 'sending' })) {
      await db.rules.markPushJobFailed(Number(row.id), 'requeue for pump', -1);
    }
    let sends = 0;
    const pump = createPushJobPump({
      db,
      adapter: {
        platform: 'dlv-shut',
        async send() {
          sends += 1;
          return { ok: true };
        },
      },
      isShuttingDown: () => true,
    });
    await pump.run();
    assert.equal(sends, 0);
    await pump.run(true);
    assert.equal(sends, 1);
    assert.equal((await jobStatus('dlv-shut', 'sent')).length, 1);
  });
});
