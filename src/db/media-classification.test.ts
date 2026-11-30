import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestDatabase } from './testing.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { hasLinkedSharePayload } from '../weibo/payload-shape.js';

test('red-envelope SQL filters agree with shared-payload detection on legacy and malformed data', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'a',
      profileDir: '/tmp/render-audit-test',
    });
    await db.groups.upsertGroup('a', 'g', '测试群');
    const fixtures: { id: string; raw: Record<string, unknown> }[] = [
      { id: 'plain-red', raw: {} },
      { id: 'null-links', raw: { url_objects: null } },
      { id: 'empty-links', raw: { url_objects: [null, {}, 'invalid'] } },
      { id: 'malformed-links', raw: { url_objects: { info: { url_long: 'https://example.com' } } } },
      {
        id: 'profile',
        raw: {
          url_objects: [
            { info: { url_long: 'https://weibo.com/u/123' }, user: { idstr: '123', screen_name: '用户' } },
          ],
        },
      },
      { id: 'sparse-card', raw: { url_objects: [{ object: { object: { object_type: 'webpage' } } }] } },
      { id: 'unknown-share', raw: { url_objects: [{ new_field: true }] } },
      { id: 'status', raw: { url_objects: [{ status: { mid: '123', text: '微博正文' } }] } },
      {
        id: 'explicit-red',
        raw: { red_envelope: {}, url_objects: [{ info: { url_long: 'https://example.com' } }] },
      },
      {
        id: 'object-red',
        raw: {
          url_objects: [
            { object: { object: { object_type: 'redpacket', target_url: 'https://example.com' } } },
          ],
        },
      },
    ];
    for (const fixture of fixtures) {
      await db.messages.upsertMessage({
        accountId: 'a',
        groupId: 'g',
        messageId: fixture.id,
        mediaType: 13,
        content: 'keyword',
        rawJson: fixture.raw,
      });
    }
    const matched: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'a',
      groupId: 'g',
      search: 'msgtype:hongbao',
      limit: 100,
    });
    const expected: string[] = fixtures
      .filter((fixture) => !hasLinkedSharePayload(fixture.raw))
      .map((fixture) => fixture.id)
      .sort();
    assert.deepEqual(matched.map((row) => row.messageId).sort(), expected);
    const excluded: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'a',
      groupId: 'g',
      search: 'NOT msgtype:hongbao',
      limit: 100,
    });
    assert.deepEqual(
      excluded.map((row) => row.messageId).sort(),
      fixtures
        .filter((fixture) => hasLinkedSharePayload(fixture.raw))
        .map((fixture) => fixture.id)
        .sort(),
    );
  } finally {
    await db.close();
  }
});

test('both message hydration and batch asset reads hide old sender-profile attachments and correct shared cards', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'a',
      profileDir: '/tmp/render-audit-test',
    });
    await db.groups.upsertGroup('a', 'g', '测试群');
    const raw: {
      media_type: number;
      url_objects: { info: { url_long: string }; object: { object: { object_type: string } } }[];
    } = {
      media_type: 13,
      url_objects: [
        { info: { url_long: 'https://example.com/share' }, object: { object: { object_type: 'webpage' } } },
      ],
    };
    await db.messages.upsertMessage({
      accountId: 'a',
      groupId: 'g',
      messageId: 'm',
      mediaType: 13,
      rawJson: raw,
    });
    const common: { accountId: string; groupId: string; messageId: string } = {
      accountId: 'a',
      groupId: 'g',
      messageId: 'm',
    };
    await db.messages.upsertAsset({
      ...common,
      assetType: 'url',
      assetKey: 'sender-homepage',
      url: 'https://example.com/personal',
      rawJson: { idstr: '123', screen_name: '发送者', url: 'https://example.com/personal' },
    });
    await db.messages.upsertAsset({
      ...common,
      assetType: 'red_envelope',
      assetKey: 'legacy-red',
      rawJson: raw,
    });
    const assets = (await db.messages.listMessages({ accountId: 'a', groupId: 'g', limit: 1 }))[0]
      .assets as Array<Record<string, unknown>>;
    assert.equal(assets.length, 1);
    assert.deepEqual(assets[0].metadata, { kind: 'card', targetUrl: 'https://example.com/share' });
    assert.equal(assets[0].assetType, 'red_envelope'); // preserve batch resource keys
    const batch: Record<string, unknown>[] = await db.messages.getAssetsByKeys([
      { ...common, assetType: 'url', assetKey: 'sender-homepage' },
      { ...common, assetType: 'red_envelope', assetKey: 'legacy-red' },
    ]);
    assert.deepEqual(batch, assets);
  } finally {
    await db.close();
  }
});
