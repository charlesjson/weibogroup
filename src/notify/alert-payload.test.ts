import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { buildAlertEventPayload, parseAlertEventPayload } from './alert-payload.js';

describe('alert event payload — pure', () => {
  test('build → parse round-trips', () => {
    const json: string = buildAlertEventPayload({
      content: 'hello',
      senderUid: 'u1',
      senderName: 'Sender',
      messageTime: 1234,
      groupName: 'Group',
    });
    assert.deepEqual(parseAlertEventPayload(json), {
      content: 'hello',
      senderUid: 'u1',
      senderName: 'Sender',
      messageTime: 1234,
      groupName: 'Group',
    });
  });

  test('parse defaults missing/null fields (SQL emits null, TS omits)', () => {
    const parsed: ReturnType<typeof parseAlertEventPayload> = parseAlertEventPayload(
      '{"content":"x","senderName":null,"messageTime":null}',
    );
    assert.ok(parsed);
    assert.equal(parsed.content, 'x');
    assert.equal(parsed.senderName, '');
    assert.equal(parsed.messageTime, undefined);
    assert.equal(parsed.groupName, '');
  });

  test('parse rejects malformed and non-object payloads', () => {
    assert.equal(parseAlertEventPayload('{oops'), undefined);
    assert.equal(parseAlertEventPayload('null'), undefined);
  });
});

describe('alert event payload — SQL mirror', () => {
  let db: ChatDatabase;

  before(async () => {
    db = await createTestDatabase();
  });

  after(async () => {
    await db.close();
  });

  test('backfillAlertEventsFromMessages builds the identical payload shape', async () => {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'ap-acc',
      profileDir: '/tmp/ap-acc',
    });
    await db.groups.upsertGroup('ap-acc', 'ap-grp', 'AP Group');
    await db.messages.upsertMessage({
      accountId: 'ap-acc',
      groupId: 'ap-grp',
      messageId: 'ap-msg',
      messageTime: 100,
      senderUid: 'u1',
      senderName: 'Sender',
      content: 'hello world',
      rawJson: {},
      source: 'realtime',
      alertEligible: true,
    });

    const inserted: number = await db.alerts.backfillAlertEventsFromMessages(10);
    assert.equal(inserted, 1);
    const [event]: Awaited<ReturnType<typeof db.alerts.listRecentAlertEvents>> =
      await db.alerts.listRecentAlertEvents(1);
    assert.ok(event);
    assert.equal(event.messageId, 'ap-msg');

    const sqlPayload = JSON.parse(event.payloadJson) as Record<string, unknown>;
    const tsPayload = JSON.parse(
      buildAlertEventPayload({
        content: 'hello world',
        senderUid: 'u1',
        senderName: 'Sender',
        messageTime: 100,
        groupName: 'AP Group',
      }),
    ) as Record<string, unknown>;

    // Same keys, same values — if this fails, one of the two builders changed
    // without its mirror (alert-payload.ts vs alerts.ts json_build_object).
    assert.deepEqual(Object.keys(sqlPayload).sort(), Object.keys(tsPayload).sort());
    assert.deepEqual(sqlPayload, tsPayload);

    // And both sides parse to the same struct through the one parser.
    assert.deepEqual(
      parseAlertEventPayload(event.payloadJson),
      parseAlertEventPayload(JSON.stringify(tsPayload)),
    );
  });

  test('non-eligible rows are never backfilled', async () => {
    await db.messages.upsertMessage({
      accountId: 'ap-acc',
      groupId: 'ap-grp',
      messageId: 'ap-msg-cli',
      messageTime: 101,
      senderUid: 'u1',
      senderName: 'Sender',
      content: 'bulk crawl row',
      rawJson: {},
      source: 'backfill',
      alertEligible: false,
    });
    const inserted: number = await db.alerts.backfillAlertEventsFromMessages(10);
    assert.equal(inserted, 0);
  });
});
