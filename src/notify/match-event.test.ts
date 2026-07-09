import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import type { RuleInput } from '../db/repo/rules.js';
import { createTestDatabase } from '../db/testing.js';
import { buildAlertEventPayload } from './alert-payload.js';
import { processAlertEvent, type AlertEventRow } from './match-event.js';

describe('processAlertEvent', () => {
  let db: ChatDatabase;
  let seq = 0;

  before(async () => {
    db = await createTestDatabase();
  });

  after(async () => {
    await db.close();
  });

  async function makeEvent(input: { content: string; source?: string; payloadJson?: string }): Promise<AlertEventRow> {
    seq += 1;
    const suffix = `me-${seq}`;
    await db.accounts.upsertAccount({ accountId: `acc-${suffix}`, profileDir: `/tmp/acc-${suffix}` });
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
      payloadJson: input.payloadJson ?? buildAlertEventPayload({
        content: input.content,
        senderUid: `sender-${suffix}`,
        senderName: `Sender ${suffix}`,
        messageTime: 100,
        groupName: `Group ${suffix}`,
      }),
    });
    const [event] = await db.alerts.claimPendingAlertEvents(1);
    assert.ok(event);
    return event;
  }

  async function makeRule(platform: string, overrides: Partial<RuleInput> = {}): Promise<number> {
    const target = await db.targets.upsertTarget({ platform, channelConfigId: 1, chatId: `-${platform}` });
    const rule = await db.rules.createRule({
      platform,
      channelConfigId: 1,
      targetId: target.id,
      keywords: ['apple'],
      matchType: 'contains',
      ...overrides,
    });
    return rule.id;
  }

  async function enabledRules(platform: string) {
    return (await db.rules.listEnabledRulesForMatcher()).filter((rule) => rule.platform === platform);
  }

  async function pushJobs(platform: string) {
    return db.rules.listRecentPushJobs({ platform, channelConfigId: 1 });
  }

  test('keyword hit records a rule hit and queues a push job', async () => {
    const ruleId = await makeRule('me-hit');
    const event = await makeEvent({ content: 'fresh apple pie' });
    const result = await processAlertEvent(db, await enabledRules('me-hit'), event);
    assert.equal(result.outcome, 'processed');
    assert.equal(result.hitCount, 1);
    assert.equal(result.pushJobCount, 1);
    const jobs = await pushJobs('me-hit');
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].ruleId, ruleId);
    const alert = JSON.parse(jobs[0].alertJson) as Record<string, unknown>;
    assert.deepEqual(alert.matchedKeywords, ['apple']);
    assert.equal(alert.routeSource, 'keyword');
  });

  test('ingest-source filter drops events from non-selected sources', async () => {
    await makeRule('me-src', { ingestSources: ['realtime'] });
    const event = await makeEvent({ content: 'apple again', source: 'backfill' });
    const result = await processAlertEvent(db, await enabledRules('me-src'), event);
    assert.equal(result.outcome, 'processed');
    assert.equal(result.pushJobCount, 0);
    assert.equal((await pushJobs('me-src')).length, 0);
  });

  test('disabled rules never match', async () => {
    const ruleId = await makeRule('me-muted');
    await db.rules.updateRule(ruleId, { enabled: false });
    const rules = await db.rules.listRules({ platform: 'me-muted', channelConfigId: 1 });
    const event = await makeEvent({ content: 'apple muted' });
    const result = await processAlertEvent(db, rules, event);
    assert.equal(result.pushJobCount, 0);
  });

  test('sender-only rule matches without keywords', async () => {
    const event = await makeEvent({ content: 'no keyword here' });
    await makeRule('me-sender', { keywords: [], sourceSenderUids: [event.messageId.replace('msg-', 'sender-')] });
    const result = await processAlertEvent(db, await enabledRules('me-sender'), event);
    assert.equal(result.pushJobCount, 1);
    const [job] = await pushJobs('me-sender');
    assert.equal((JSON.parse(job.alertJson) as Record<string, unknown>).routeSource, 'sender');
  });

  test('throttle strategy suppresses the push but still records the hit', async () => {
    const ruleId = await makeRule('me-throttle', { pushStrategy: { throttleSec: 3600 } });
    const first = await makeEvent({ content: 'apple one' });
    const firstResult = await processAlertEvent(db, await enabledRules('me-throttle'), first);
    assert.equal(firstResult.pushJobCount, 1);
    const second = await makeEvent({ content: 'apple two' });
    const result = await processAlertEvent(db, await enabledRules('me-throttle'), second);
    assert.equal(result.pushJobCount, 0);
    assert.equal(result.hitCount, 1);
    assert.deepEqual(result.suppressed, [{ ruleId, reason: 'throttle' }]);
    assert.equal((await pushJobs('me-throttle')).length, 1);
  });

  test('multi-rule fan-out inserts one job per matching rule', async () => {
    await makeRule('me-fan', { keywords: ['apple'] });
    await makeRule('me-fan', { keywords: ['pie'], name: 'second' });
    const event = await makeEvent({ content: 'apple pie' });
    const result = await processAlertEvent(db, await enabledRules('me-fan'), event);
    assert.equal(result.pushJobCount, 2);
    assert.equal((await pushJobs('me-fan')).length, 2);
  });

  test('invalid payload dead-letters the event', async () => {
    await makeRule('me-dead');
    const event = await makeEvent({ content: 'x', payloadJson: '{broken' });
    const result = await processAlertEvent(db, await enabledRules('me-dead'), event);
    assert.equal(result.outcome, 'dead');
    assert.equal((await pushJobs('me-dead')).length, 0);
  });

  test('empty content dead-letters the event', async () => {
    await makeRule('me-empty');
    const event = await makeEvent({
      content: 'x',
      payloadJson: buildAlertEventPayload({ content: '   ', senderUid: 'u', senderName: 'S', groupName: 'G' }),
    });
    const result = await processAlertEvent(db, await enabledRules('me-empty'), event);
    assert.equal(result.outcome, 'dead');
  });
});
