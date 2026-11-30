import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { createTestDatabase } from './testing.js';
import type { MessagePageCursor } from './types.js';
import { WEIBO_AUDIO_FID_MARKER, WEIBO_MEDIA_TYPES } from '../types.js';

test('audio candidates preserve encoded/attachment overlap, scope, null times and Boolean pagination', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'audio',
      profileDir: '/tmp/audio',
    });
    await db.groups.upsertGroup('audio', 'group', 'Audio');
    await db.groups.upsertGroup('audio', 'outside', 'Outside');
    await db.messages.upsertUser({ accountId: 'audio', uid: 'alice', screenName: 'Alice', rawJson: {} });
    for (let id: number = 1; id <= 10; id++) {
      await db.messages.upsertMessage({
        accountId: 'audio',
        groupId: 'group',
        messageId: String(id),
        messageTime: id === 4 ? undefined : id,
        senderUid: id % 2 ? 'alice' : 'bob',
        senderName: 'Legacy',
        content: id % 3 === 0 ? 'beta' : 'alpha',
        mediaType: id === 1 || id === 4 ? WEIBO_MEDIA_TYPES.AUDIO : undefined,
        rawJson: {},
      });
    }
    for (const [id, type, title, key] of [
      [2, 'fid', WEIBO_AUDIO_FID_MARKER, 'voice'],
      [3, 'audio', 'Voice', 'voice'],
      [4, 'audio', 'Voice', 'voice'],
      [4, 'audio', 'Second voice', 'voice-2'],
      [4, 'fid', WEIBO_AUDIO_FID_MARKER, 'fid'],
      [5, 'fid', 'Ordinary file', 'file'],
      [7, 'audio', 'Deleted voice', 'voice'],
    ] as const) {
      await db.messages.upsertAsset({
        accountId: 'audio',
        groupId: 'group',
        messageId: String(id),
        assetType: type,
        assetKey: key,
        title,
        rawJson: {},
      });
    }
    await db.messages.upsertMessage({
      accountId: 'audio',
      groupId: 'outside',
      messageId: '6',
      messageTime: 6,
      rawJson: {},
    });
    await db.messages.upsertAsset({
      accountId: 'audio',
      groupId: 'outside',
      messageId: '6',
      assetType: 'audio',
      assetKey: 'outside-voice',
      rawJson: {},
    });
    const pool: { query(text: string): Promise<unknown> } = (
      db as unknown as { pool: { query(text: string): Promise<unknown> } }
    ).pool;
    await pool.query(
      "UPDATE messages SET is_deleted=1 WHERE account_id='audio' AND group_id='group' AND message_id='7'",
    );
    const audio = (id: number): boolean => id <= 4;
    const alice = (id: number): boolean => id % 2 === 1;
    const cases: { query: string; matches: (id: number) => boolean }[] = [
      { query: 'msgtype:audio', matches: audio },
      { query: 'msgtype:voice', matches: audio },
      { query: 'msgtype:audio OR from:Alice', matches: (id: number) => audio(id) || alice(id) },
      { query: 'msgtype:audio AND alpha', matches: (id: number) => audio(id) && id % 3 !== 0 },
      { query: 'from:Alice AND NOT msgtype:audio', matches: (id: number) => alice(id) && !audio(id) },
      {
        query: '(from:Alice OR msgtype:audio) AND NOT beta',
        matches: (id: number) => (alice(id) || audio(id)) && id % 3 !== 0,
      },
      { query: 'NOT (msgtype:audio OR missing)', matches: (id: number) => !audio(id) },
    ];
    for (const fromTs of [undefined, 2])
      for (const order of ['asc', 'desc'] as const)
        for (const example of cases) {
          const expected: string[] = Array.from({ length: 10 }, (_, i) => i + 1)
            .filter(
              (id) => id !== 7 && example.matches(id) && (fromTs === undefined || (id !== 4 && id >= fromTs)),
            )
            .sort((a, b) => ((a === 4 ? 0 : a) - (b === 4 ? 0 : b)) * (order === 'asc' ? 1 : -1))
            .map(String);
          const actual: string[] = [];
          let cursor: MessagePageCursor | undefined;
          for (let pageIndex: number = 0; pageIndex < 6; pageIndex++) {
            const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
              await db.messages.listMessagesPage({
                ownerUserId: BOOTSTRAP_OWNER_ID,
                accountId: 'audio',
                groupId: 'group',
                search: example.query,
                limit: 2,
                order,
                fromTs,
                cursor,
              });
            actual.push(...page.messages.map((row) => String(row.messageId)));
            cursor = page.nextCursor;
            if (!cursor) break;
          }
          assert.equal(cursor, undefined, `${example.query}: pagination terminates`);
          assert.deepEqual(actual, expected, `${example.query}, ${order}, from=${fromTs}`);
        }
  } finally {
    await db.close();
  }
});
