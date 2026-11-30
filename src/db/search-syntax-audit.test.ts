import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { createTestDatabase } from './testing.js';
import type { MessagePageCursor } from './types.js';

interface Sample {
  id: number;
  time: number | null;
  content: string | null;
  uid: string | null;
  name: string | null;
  profile: string | null;
  image: boolean;
}
interface Case {
  query: string;
  matches: (row: Sample) => boolean;
}

test('search grammar matches an independent truth table across scopes and both page directions', async (t) => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    const samples: Sample[] = Array.from({ length: 32 }, (_, index) => {
      const id: number = index + 1;
      return {
        id,
        time: id % 7 === 0 ? null : id % 9,
        content:
          id % 11 === 0
            ? null
            : [
                id % 2 === 0 ? 'alpha' : '',
                id % 3 === 0 ? 'beta' : '',
                id % 5 === 0 ? 'gamma' : '',
                id % 4 === 0 ? '100%_\\ "quoted"' : '',
              ].join(' '),
        uid: id % 4 === 0 ? null : `u${id % 3}`,
        name: id % 6 === 0 ? null : 'Legacy name',
        profile: id % 4 === 0 ? null : ['Alice Smith', '阿尼亚是安妮亞', 'Other'][id % 3]!,
        image: id % 5 === 0,
      };
    });
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'syntax',
      profileDir: '/tmp/syntax',
    });
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'outside',
      profileDir: '/tmp/outside',
    });
    for (const [accountId, groupId] of [
      ['syntax', 'group'],
      ['syntax', 'outside'],
      ['outside', 'group'],
    ] as const) {
      await db.groups.upsertGroup(accountId, groupId, 'Grammar fixture');
      for (const [uid, screenName] of [
        ['u0', 'Alice Smith'],
        ['u1', '阿尼亚是安妮亞'],
        ['u2', 'Other'],
      ] as const) {
        await db.messages.upsertUser({ accountId, uid, screenName, rawJson: {} });
      }
      for (const row of samples)
        await db.messages.upsertMessage({
          accountId,
          groupId,
          messageId: String(row.id),
          messageTime: row.time ?? undefined,
          senderUid: row.uid ?? undefined,
          senderName: row.name ?? undefined,
          content: row.content ?? undefined,
          mediaType: row.image ? 1 : undefined,
          rawJson: {},
        });
    }
    await db.messages.upsertMessage({
      accountId: 'syntax',
      groupId: 'group',
      messageId: 'deleted',
      messageTime: 4,
      senderUid: 'u0',
      content: 'alpha beta gamma',
      mediaType: 1,
      rawJson: {},
    });
    const pool: { query(text: string): Promise<unknown> } = (
      db as unknown as { pool: { query(text: string): Promise<unknown> } }
    ).pool;
    await pool.query("UPDATE messages SET is_deleted=1 WHERE message_id='deleted'");
    const text =
      (term: string): ((row: Sample) => boolean) =>
      (row: Sample) =>
        [row.content, row.uid, row.name, row.profile].some((value) => value?.includes(term));
    const sender =
      (term: string): ((row: Sample) => boolean) =>
      (row: Sample) =>
        [row.uid, row.name, row.profile].some((value) => value?.includes(term));
    const atoms: Case[] = [
      { query: 'alpha', matches: text('alpha') },
      { query: 'beta', matches: text('beta') },
      { query: 'from:"Alice Smith"', matches: sender('Alice Smith') },
      { query: 'from:阿尼亚是安妮亞', matches: sender('阿尼亚是安妮亞') },
      { query: 'from:u2', matches: sender('u2') },
      { query: 'msgtype:img', matches: (row) => row.image },
      { query: 'msgtype:text', matches: (row) => !row.image },
      { query: 'missing', matches: () => false },
      { query: '"100%_"', matches: text('100%_') },
      { query: '100%_\\', matches: text('100%_\\') },
      { query: '"\\"quoted\\""', matches: text('"quoted"') },
    ];
    const cases: Case[] = [...atoms];
    for (const a of atoms) {
      cases.push({ query: `NOT (${a.query})`, matches: (row) => !a.matches(row) });
      cases.push({ query: `!!(${a.query})`, matches: a.matches });
      for (const b of atoms.slice(0, 8)) {
        cases.push({
          query: `(${a.query}) AND (${b.query})`,
          matches: (row) => a.matches(row) && b.matches(row),
        });
        cases.push({
          query: `(${a.query}) || (${b.query})`,
          matches: (row) => a.matches(row) || b.matches(row),
        });
        cases.push({
          query: `(${a.query}) && !(${b.query})`,
          matches: (row) => a.matches(row) && !b.matches(row),
        });
      }
    }
    const compoundCases: Case[] = [
      { query: 'alpha beta', matches: (row) => text('alpha')(row) && text('beta')(row) },
      {
        query: 'alpha OR beta AND NOT gamma',
        matches: (row) => text('alpha')(row) || (text('beta')(row) && !text('gamma')(row)),
      },
      {
        query: '!(alpha || beta) && !msgtype:img',
        matches: (row) => !text('alpha')(row) && !text('beta')(row) && !row.image,
      },
      {
        query: '(from:"Alice Smith" OR msgtype:img) AND (beta OR NOT gamma)',
        matches: (row) =>
          (sender('Alice Smith')(row) || row.image) && (text('beta')(row) || !text('gamma')(row)),
      },
      {
        query: 'NOT (NOT from:"Alice Smith" OR beta)',
        matches: (row) => sender('Alice Smith')(row) && !text('beta')(row),
      },
      { query: 'NOT (alpha OR NOT beta)', matches: (row) => !text('alpha')(row) && text('beta')(row) },
      { query: 'NOT (NOT alpha AND NOT beta)', matches: (row) => text('alpha')(row) || text('beta')(row) },
      { query: 'NOT (NOT alpha OR NOT beta)', matches: (row) => text('alpha')(row) && text('beta')(row) },
      { query: 'from:u1 阿尼', matches: (row) => sender('u1')(row) && text('阿尼')(row) },
      { query: '"%_" from:Legacy', matches: (row) => text('%_')(row) && sender('Legacy')(row) },
      { query: 'u2', matches: text('u2') },
    ];
    cases.push(...compoundCases);
    const scopes: ({ fromTs?: undefined; toTs?: undefined } | { fromTs: number; toTs: number })[] = [
      {},
      { fromTs: 2, toTs: 6 },
    ];
    for (const scope of scopes)
      for (const order of ['asc', 'desc'] as const)
        for (const example of cases) {
          const expected: string[] = samples
            .filter(
              (row) =>
                example.matches(row) &&
                (scope.fromTs === undefined || (row.time !== null && row.time >= scope.fromTs)) &&
                (scope.toTs === undefined || (row.time !== null && row.time <= scope.toTs)),
            )
            .sort((a, b) => ((a.time ?? 0) - (b.time ?? 0) || a.id - b.id) * (order === 'asc' ? 1 : -1))
            .map((row) => String(row.id));
          const actual: string[] = [];
          let cursor: MessagePageCursor | undefined;
          for (let pageIndex: number = 0; pageIndex < 8; pageIndex++) {
            const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
              await db.messages.listMessagesPage({
                ownerUserId: BOOTSTRAP_OWNER_ID,
                accountId: 'syntax',
                groupId: 'group',
                search: example.query,
                limit: 5,
                order,
                cursor,
                ...scope,
              });
            actual.push(...page.messages.map((row) => String(row.messageId)));
            cursor = page.nextCursor;
            if (!cursor) break;
          }
          assert.equal(cursor, undefined, `${example.query}: pagination terminates (${order})`);
          assert.deepEqual(
            actual,
            expected,
            `${example.query}: exact membership and order (${order}, ${JSON.stringify(scope)})`,
          );
        }
    t.diagnostic(
      `${cases.length} expressions × ${scopes.length} scopes × 2 directions matched independent expectations`,
    );
    for (const scope of scopes)
      for (const example of [...atoms, ...compoundCases]) {
        const expected: string[] = samples
          .filter(
            (row) =>
              example.matches(row) &&
              (scope.fromTs === undefined || (row.time !== null && row.time >= scope.fromTs)) &&
              (scope.toTs === undefined || (row.time !== null && row.time <= scope.toTs)),
          )
          .map((row) => String(row.id))
          .sort();
        const actual: string[] = [];
        let cursor: MessagePageCursor | undefined;
        for (let pageIndex: number = 0; pageIndex < 8; pageIndex++) {
          const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
            await db.messages.listMessagesPage({
              ownerUserId: BOOTSTRAP_OWNER_ID,
              accountId: 'syntax',
              groupId: 'group',
              search: example.query,
              sort: 'relevance',
              limit: 5,
              cursor,
              ...scope,
            });
          actual.push(...page.messages.map((row) => String(row.messageId)));
          cursor = page.nextCursor;
          if (!cursor) break;
        }
        assert.equal(cursor, undefined, `${example.query}: relevance pagination terminates`);
        assert.deepEqual(
          actual.sort(),
          expected,
          `${example.query}: relevance pages keep every match exactly once`,
        );
      }
    t.diagnostic(
      `${(atoms.length + compoundCases.length) * scopes.length} relevance-pagination scenarios also matched, including null fields and deleted-message exclusion`,
    );
    const forbidden: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
      await db.messages.listMessagesPage({
        ownerUserId: 'unowned',
        accountId: 'syntax',
        groupId: 'group',
        search: 'NOT missing OR msgtype:img',
        limit: 100,
      });
    assert.deepEqual(forbidden.messages, []);
  } finally {
    await db.close();
  }
});
