import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import type { RuleInput, MatcherRule } from '../db/repo/rules.js';
import { createTestDatabase, createTestNotificationChannel } from '../db/testing.js';
import { buildAlertEventPayload } from './alert-payload.js';
import { processAlertEvent, type AlertEventRow } from './match-event.js';

describe('processAlertEvent', () => {
  let db: ChatDatabase;
  let seq: number = 0;
  const channelIds = new Map<string, number>();

  before(async () => {
    db = await createTestDatabase();
  });

  after(async () => {
    await db.close();
  });

  async function makeEvent(input: {
    content: string;
    source?: string;
    payloadJson?: string;
  }): Promise<AlertEventRow> {
    seq += 1;
    const suffix: string = `me-${seq}`;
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
      content: input.content,
      rawJson: {},
    });
    await db.alerts.insertAlertEvent({
      accountId: `acc-${suffix}`,
      groupId: `grp-${suffix}`,
      messageId: `msg-${suffix}`,
      source: input.source ?? 'realtime',
      payloadJson:
        input.payloadJson ??
        buildAlertEventPayload({
          content: input.content,
          senderUid: `sender-${suffix}`,
          senderName: `Sender ${suffix}`,
          messageTime: 100,
          groupName: `Group ${suffix}`,
        }),
    });
    const [event]: Awaited<ReturnType<typeof db.alerts.claimPendingAlertEvents>> =
      await db.alerts.claimPendingAlertEvents(1);
    assert.ok(event);
    return event;
  }

  async function channelFor(scenario: string): Promise<number> {
    const existing: number | undefined = channelIds.get(scenario);
    if (existing != null) return existing;
    const created: number = await createTestNotificationChannel(db, 'telegram', scenario);
    channelIds.set(scenario, created);
    return created;
  }

  async function makeRule(scenario: string, overrides: Partial<RuleInput> = {}): Promise<number> {
    const channelConfigId: number = await channelFor(scenario);
    const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: `-${scenario}`,
    });
    const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      keywords: ['apple'],
      matchType: 'contains',
      ...overrides,
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      targetId: target.id,
    });
    return rule.id;
  }

  async function enabledRules(scenario: string) {
    const channelConfigId: number = await channelFor(scenario);
    return (await db.rules.listEnabledRulesForMatcher()).filter(
      (rule) =>
        rule.platform === 'telegram' &&
        rule.destinations.some((destination) => destination.channelConfigId === channelConfigId),
    );
  }

  async function pushJobs(scenario: string) {
    return db.rules.listRecentPushJobs({ platform: 'telegram', channelConfigId: await channelFor(scenario) });
  }

  test('keyword hit records a rule hit and queues a push job', async () => {
    const ruleId: number = await makeRule('me-hit');
    const event: AlertEventRow = await makeEvent({ content: 'fresh apple pie' });
    const result: Awaited<ReturnType<typeof processAlertEvent>> = await processAlertEvent(
      db,
      await enabledRules('me-hit'),
      event,
    );
    assert.equal(result.outcome, 'processed');
    assert.equal(result.hitCount, 1);
    assert.equal(result.pushJobCount, 1);
    const jobs: Awaited<ReturnType<typeof pushJobs>> = await pushJobs('me-hit');
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].ruleId, ruleId);
    const alert = JSON.parse(jobs[0].alertJson) as Record<string, unknown>;
    assert.deepEqual(alert.matchedKeywords, ['apple']);
    assert.equal(alert.routeSource, 'keyword');
  });

  test('ingest-source filter drops events from non-selected sources', async () => {
    await makeRule('me-src', { ingestSources: ['realtime'] });
    const event: AlertEventRow = await makeEvent({ content: 'apple again', source: 'backfill' });
    const result: Awaited<ReturnType<typeof processAlertEvent>> = await processAlertEvent(
      db,
      await enabledRules('me-src'),
      event,
    );
    assert.equal(result.outcome, 'processed');
    assert.equal(result.pushJobCount, 0);
    assert.equal((await pushJobs('me-src')).length, 0);
  });

  test('disabled rules never match', async () => {
    const ruleId: number = await makeRule('me-muted');
    await db.rules.updateRule(ruleId, { enabled: false }, BOOTSTRAP_OWNER_ID);
    const rules: Awaited<ReturnType<typeof db.rules.listRules>> = await db.rules.listRules({
      platform: 'telegram',
      channelConfigId: await channelFor('me-muted'),
    });
    const event: AlertEventRow = await makeEvent({ content: 'apple muted' });
    const result: Awaited<ReturnType<typeof processAlertEvent>> = await processAlertEvent(db, rules, event);
    assert.equal(result.pushJobCount, 0);
  });

  test('sender-only rule matches without keywords', async () => {
    const event: AlertEventRow = await makeEvent({ content: 'no keyword here' });
    await makeRule('me-sender', {
      keywords: [],
      sourceSenderUids: [event.messageId.replace('msg-', 'sender-')],
    });
    const result: Awaited<ReturnType<typeof processAlertEvent>> = await processAlertEvent(
      db,
      await enabledRules('me-sender'),
      event,
    );
    assert.equal(result.pushJobCount, 1);
    const [job]: Awaited<ReturnType<typeof pushJobs>> = await pushJobs('me-sender');
    assert.equal((JSON.parse(job.alertJson) as Record<string, unknown>).routeSource, 'sender');
  });

  test('throttle strategy suppresses the push but still records the hit', async () => {
    const ruleId: number = await makeRule('me-throttle', { pushStrategy: { throttleSec: 3600 } });
    const [storedRule]: Awaited<ReturnType<typeof db.rules.listRules>> = await db.rules.listRules({
      targetId: (
        await db.targets.listTargets({
          platform: 'telegram',
          channelConfigId: await channelFor('me-throttle'),
        })
      )[0].id,
    });
    const first: AlertEventRow = await makeEvent({ content: 'apple one' });
    const firstResult: Awaited<ReturnType<typeof processAlertEvent>> = await processAlertEvent(
      db,
      await enabledRules('me-throttle'),
      first,
    );
    assert.equal(firstResult.pushJobCount, 1);
    const second: AlertEventRow = await makeEvent({ content: 'apple two' });
    const result: Awaited<ReturnType<typeof processAlertEvent>> = await processAlertEvent(
      db,
      await enabledRules('me-throttle'),
      second,
    );
    assert.equal(result.pushJobCount, 0);
    assert.equal(result.hitCount, 1);
    assert.deepEqual(result.suppressed, [
      {
        ruleId,
        destinationId: storedRule.destinations[0].id,
        reason: 'throttle',
      },
    ]);
    assert.equal((await pushJobs('me-throttle')).length, 1);
  });

  test('multi-rule fan-out inserts one job per matching rule', async () => {
    await makeRule('me-fan', { keywords: ['apple'] });
    await makeRule('me-fan', { keywords: ['pie'], name: 'second' });
    const event: AlertEventRow = await makeEvent({ content: 'apple pie' });
    const result: Awaited<ReturnType<typeof processAlertEvent>> = await processAlertEvent(
      db,
      await enabledRules('me-fan'),
      event,
    );
    assert.equal(result.pushJobCount, 2);
    assert.equal((await pushJobs('me-fan')).length, 2);
  });

  test('one rule fans out to targets owned by different bots without duplicating hits', async () => {
    const firstChannelId: number = await channelFor('me-route-a');
    const secondChannelId: number = await channelFor('me-route-b');
    const firstTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId: firstChannelId,
      chatId: '-route-a',
    });
    const secondTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId: secondChannelId,
      chatId: '-route-b',
    });
    const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      targetIds: [firstTarget.id, secondTarget.id],
      keywords: ['apple'],
      matchType: 'contains',
    });
    const event: AlertEventRow = await makeEvent({ content: 'apple reaches both chats' });

    const configuredRules: MatcherRule[] = (await db.rules.listEnabledRulesForMatcher()).filter(
      (entry) => entry.id === rule.id,
    );
    const result: Awaited<ReturnType<typeof processAlertEvent>> = await processAlertEvent(
      db,
      configuredRules,
      event,
    );

    assert.equal(result.hitCount, 1);
    assert.equal(result.pushJobCount, 2);
    const jobs: Awaited<ReturnType<typeof db.rules.listRecentPushJobs>> = (
      await db.rules.listRecentPushJobs({ platform: 'telegram', limit: 20 })
    ).filter((job) => job.ruleId === rule.id);
    assert.deepEqual(
      jobs.map((job) => [job.channelConfigId, job.targetChat]).sort((a, b) => Number(a[0]) - Number(b[0])),
      [
        [firstChannelId, '-route-a'],
        [secondChannelId, '-route-b'],
      ],
    );
  });

  test('invalid payload dead-letters the event', async () => {
    await makeRule('me-dead');
    const event: AlertEventRow = await makeEvent({ content: 'x', payloadJson: '{broken' });
    const result: Awaited<ReturnType<typeof processAlertEvent>> = await processAlertEvent(
      db,
      await enabledRules('me-dead'),
      event,
    );
    assert.equal(result.outcome, 'dead');
    assert.equal((await pushJobs('me-dead')).length, 0);
  });

  test('empty content dead-letters the event', async () => {
    await makeRule('me-empty');
    const event: AlertEventRow = await makeEvent({
      content: 'x',
      payloadJson: buildAlertEventPayload({
        content: '   ',
        senderUid: 'u',
        senderName: 'S',
        groupName: 'G',
      }),
    });
    const result: Awaited<ReturnType<typeof processAlertEvent>> = await processAlertEvent(
      db,
      await enabledRules('me-empty'),
      event,
    );
    assert.equal(result.outcome, 'dead');
  });
});
