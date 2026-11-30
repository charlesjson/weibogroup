import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase, createTestNotificationChannel } from '../db/testing.js';
import {
  createPushJobPump,
  deliverPushJob,
  parseAlertPayload,
  type AlertDeliveryAdapter,
  type PushJobRow,
} from './delivery.js';

const GOOD_ALERT: string = JSON.stringify({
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
    const alert: ReturnType<typeof parseAlertPayload> = parseAlertPayload('{}');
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
  let seq: number = 0;

  before(async () => {
    db = await createTestDatabase({ poolMax: 2 });
  });

  after(async () => {
    await db.close();
  });

  // Each fixture uses a real channel. The database now rejects notification
  // resources that do not belong to a registered Telegram/Discord channel.
  async function makeJob(scenario: string, alertJson: string = GOOD_ALERT): Promise<PushJobRow> {
    const platform = 'telegram' satisfies string;
    const channelConfigId: number = await createTestNotificationChannel(db, platform, scenario);
    seq += 1;
    const suffix: string = `${scenario}-${seq}`;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: `acc-${suffix}`,
      profileDir: `/tmp/acc-${suffix}`,
    });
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
    const [event]: Awaited<ReturnType<typeof db.alerts.claimPendingAlertEvents>> =
      await db.alerts.claimPendingAlertEvents(1);
    assert.ok(event);
    const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform,
      channelConfigId,
      chatId: `-${seq}`,
      displayName: `Target ${suffix}`,
    });
    const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform,
      channelConfigId,
      targetId: target.id,
      keywords: ['apple'],
      matchType: 'contains',
    });
    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId: event.id,
        platform,
        channelConfigId,
        ruleId: rule.id,
        targetChat: `-${seq}`,
        ruleHitIds: [],
        alertJson,
      },
    ]);
    const jobs: Awaited<ReturnType<typeof db.rules.claimPushJobs>> = await db.rules.claimPushJobs(
      platform,
      100,
    );
    const job: (typeof jobs)[number] | undefined = jobs.find(
      (row) => row.channelConfigId === channelConfigId,
    );

    assert.ok(job);
    return job;
  }

  async function jobStatus(
    job: PushJobRow,
    status: string,
  ): Promise<Array<{ attempts: number; lastError: string | null }>> {
    const rows: Awaited<ReturnType<typeof db.rules.listRecentPushJobs>> = await db.rules.listRecentPushJobs({
      platform: job.platform,
      channelConfigId: job.channelConfigId,
      status,
    });
    return rows.map((row) => ({
      attempts: Number(row.attempts ?? 0),
      lastError: (row.lastError ?? null) as string | null,
    }));
  }

  test('successful send marks the job sent and runs onSent', async () => {
    const job: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-ok');
    const seen: Array<{ chat: string; content: string }> = [];
    let onSentJobs: number = 0;
    const adapter: AlertDeliveryAdapter = {
      platform: 'telegram',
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
    assert.equal((await jobStatus(job, 'sent')).length, 1);
  });

  test('retryable failure marks the job failed with attempts incremented', async () => {
    const job: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-retry');
    const adapter: AlertDeliveryAdapter = {
      platform: 'telegram',
      async send() {
        return { ok: false, errorCode: 500, description: 'server hiccup' };
      },
    };
    await deliverPushJob(db, adapter, job);
    const failed: Awaited<ReturnType<typeof jobStatus>> = await jobStatus(job, 'failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].attempts, 1);
    assert.match(failed[0].lastError ?? '', /server hiccup/);
  });

  test('permanent error code dead-letters via the shared state machine', async () => {
    const job: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-403');
    const adapter: AlertDeliveryAdapter = {
      platform: 'telegram',
      async send() {
        return { ok: false, errorCode: 403, description: 'forbidden' };
      },
    };
    await deliverPushJob(db, adapter, job);
    assert.equal((await jobStatus(job, 'dead')).length, 1);
  });

  test('adapter can force permanent dead-letter without an error code', async () => {
    const job: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-gone');
    const adapter: AlertDeliveryAdapter = {
      platform: 'telegram',
      async send() {
        return { ok: false, permanent: true, description: 'bot not found or disabled' };
      },
    };
    await deliverPushJob(db, adapter, job);
    const dead: Awaited<ReturnType<typeof jobStatus>> = await jobStatus(job, 'dead');
    assert.equal(dead.length, 1);
    assert.match(dead[0].lastError ?? '', /bot not found/);
  });

  test('adapter throw is a retryable failure', async () => {
    const job: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-throw');
    const adapter: AlertDeliveryAdapter = {
      platform: 'telegram',
      async send() {
        throw new Error('socket reset');
      },
    };
    await deliverPushJob(db, adapter, job);
    const failed: Awaited<ReturnType<typeof jobStatus>> = await jobStatus(job, 'failed');
    assert.equal(failed.length, 1);
    assert.match(failed[0].lastError ?? '', /socket reset/);
  });

  test('malformed payload dead-letters without calling the adapter', async () => {
    const job: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-badjson', '{broken');
    let sends: number = 0;
    const adapter: AlertDeliveryAdapter = {
      platform: 'telegram',
      async send() {
        sends += 1;
        return { ok: true };
      },
    };
    await deliverPushJob(db, adapter, job);
    assert.equal(sends, 0);
    const dead: Awaited<ReturnType<typeof jobStatus>> = await jobStatus(job, 'dead');
    assert.equal(dead.length, 1);
    assert.match(dead[0].lastError ?? '', /malformed alert payload/);
  });

  test('an archived channel fences a claimed job before any external send', async () => {
    const job: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-archived-before-send');
    let sends: number = 0;
    assert.equal(await db.telegram.deleteTelegramBot(job.channelConfigId, BOOTSTRAP_OWNER_ID), true);
    await deliverPushJob(
      db,
      {
        platform: 'telegram',
        async send() {
          sends += 1;
          return { ok: true };
        },
      },
      job,
    );
    assert.equal(sends, 0);
    assert.equal((await jobStatus(job, 'cancelled')).length, 1);
    assert.equal(await db.rules.markPushJobSent(job.id, job.claimToken!), false);
    assert.equal((await jobStatus(job, 'sent')).length, 0);
  });

  test('channel deletion does not hold a database lock across an already-started send', async () => {
    const job: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-delete-race');
    let startSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      startSend = resolve;
    });
    let releaseSend!: () => void;
    const sendReleased = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const delivery: Promise<void> = deliverPushJob(
      db,
      {
        platform: 'telegram',
        async send() {
          startSend();
          await sendReleased;
          return { ok: true };
        },
      },
      job,
    );
    await sendStarted;

    const deletion: Promise<boolean> = db.telegram.deleteTelegramBot(job.channelConfigId, BOOTSTRAP_OWNER_ID);
    let deletedBeforeSendFinished: boolean;
    try {
      deletedBeforeSendFinished = await Promise.race([
        deletion,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error('channel deletion waited on external send')), 500);
        }),
      ]);
    } finally {
      releaseSend();
    }
    assert.equal(deletedBeforeSendFinished, true);
    await delivery;
    assert.equal((await jobStatus(job, 'sent')).length, 1);
    assert.equal((await jobStatus(job, 'cancelled')).length, 0);
  });

  test('onSent failure is swallowed and the job stays sent', async () => {
    const job: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-hook');
    const adapter: AlertDeliveryAdapter = {
      platform: 'telegram',
      async send() {
        return { ok: true };
      },
      async onSent() {
        throw new Error('metadata backfill failed');
      },
    };
    await deliverPushJob(db, adapter, job);
    assert.equal((await jobStatus(job, 'sent')).length, 1);
  });

  test('pump drains a batch and reports isRunning correctly', async () => {
    const firstJob: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-pump');
    const secondJob: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-pump');
    await db.rules.markPushJobFailed(firstJob.id, firstJob.claimToken!, 'requeue for pump', -1);
    await db.rules.markPushJobFailed(secondJob.id, secondJob.claimToken!, 'requeue for pump', -1);
    let refreshes: number = 0;
    let sends: number = 0;
    const pump: ReturnType<typeof createPushJobPump> = createPushJobPump({
      db,
      adapter: {
        platform: 'telegram',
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
    assert.equal((await jobStatus(firstJob, 'sent')).length, 1);
    assert.equal((await jobStatus(secondJob, 'sent')).length, 1);
  });

  test('pump respects shutdown unless the run is final', async () => {
    const job: Awaited<ReturnType<typeof makeJob>> = await makeJob('dlv-shut');
    await db.rules.markPushJobFailed(job.id, job.claimToken!, 'requeue for pump', -1);
    let sends: number = 0;
    const pump: ReturnType<typeof createPushJobPump> = createPushJobPump({
      db,
      adapter: {
        platform: 'telegram',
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
    assert.equal((await jobStatus(job, 'sent')).length, 1);
  });
});
