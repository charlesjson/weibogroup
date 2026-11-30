import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { createTestDatabase } from './testing.js';
import { WEIBO_AUDIO_FID_MARKER, WEIBO_MEDIA_TYPES } from '../types.js';

interface Plan {
  [key: string]: unknown;
  Plans?: Plan[];
}
function nodes(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

test('selective mixed Boolean searches do not scan the full outer archive', async (t) => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'boolean',
      profileDir: '/tmp/boolean',
    });
    await db.groups.upsertGroup('boolean', 'group', 'Boolean performance');
    const pool: {
      query(
        query: string | { text: string },
        values?: unknown[],
      ): Promise<{ rows: Array<Record<string, unknown>> }>;
    } = (
      db as unknown as {
        pool: {
          query(
            query: string | { text: string },
            values?: unknown[],
          ): Promise<{ rows: Array<Record<string, unknown>> }>;
        };
      }
    ).pool;
    await pool.query(`INSERT INTO users (account_id,uid,screen_name,raw_json,updated_at)
      SELECT 'boolean','u'||i,CASE WHEN i=1 THEN 'Alice' WHEN i=2 THEN 'tombkeeper' ELSE 'User '||i END,'{}',1
      FROM generate_series(1,1000) i`);
    await pool.query('ALTER TABLE messages DISABLE TRIGGER USER');
    await pool.query(`INSERT INTO messages (account_id,group_id,message_id,message_time,sender_uid,sender_name,
      content,media_type,raw_json,inserted_at,updated_at)
      SELECT 'boolean','group',i::text,i,'u'||((i%1000)+1),
        CASE WHEN i%10=1 AND i<>1001 THEN 'tombkeeper' ELSE 'Old name' END,
        (CASE WHEN i%1000=1 THEN 'alpha gamma' WHEN i%50=0 THEN 'alpha' ELSE 'ordinary beta' END)
          || CASE WHEN i IN (1,11,21,1001,2002) THEN ' 夏天' ELSE '' END,
        CASE WHEN i%1000=2 THEN 1 WHEN i%1000=3 THEN ${WEIBO_MEDIA_TYPES.AUDIO} ELSE 0 END,
        jsonb_build_object('payload',repeat('archive ',300)),1,1
      FROM generate_series(1,50000) i`);
    await pool.query('ALTER TABLE messages ENABLE TRIGGER USER');
    await pool.query(`INSERT INTO message_assets (account_id,group_id,message_id,asset_type,asset_key,title,raw_json,updated_at)
      SELECT 'boolean','group',i::text,'fid','voice-fid','${WEIBO_AUDIO_FID_MARKER}','{}',1
      FROM generate_series(1,50000) i WHERE i%1000 IN (4,5)`);
    await pool.query(`INSERT INTO message_assets (account_id,group_id,message_id,asset_type,asset_key,raw_json,updated_at)
      SELECT 'boolean','group',i::text,'audio','voice','{}',1
      FROM generate_series(1,50000) i WHERE i%1000=5`);
    await pool.query('ANALYZE messages');
    await pool.query('ANALYZE users');
    await pool.query('ANALYZE message_assets');
    const original: (
      query: string | { text: string },
      values?: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }> = pool.query.bind(pool);
    let captured: { text: string; values?: unknown[] } | undefined;
    pool.query = async (query, values) => {
      const text: string = typeof query === 'string' ? query : query.text;
      if (text.startsWith('select') && text.includes('from "messages"')) captured = { text, values };
      return original(query, values);
    };
    for (const search of [
      'from:tombkeeper 夏天',
      'from:Alice AND alpha',
      'from:Alice AND NOT beta',
      'alpha AND NOT beta',
      'from:Alice OR msgtype:img',
      'from:Alice OR (alpha AND gamma)',
      '(from:Alice OR msgtype:img) AND NOT beta',
      'NOT (from:Alice OR gamma)',
      'msgtype:img',
      'msgtype:audio',
      'from:Alice OR msgtype:audio',
      'NOT (NOT from:Alice OR beta)',
      'NOT (NOT alpha OR beta)',
    ]) {
      await t.test(search, async () => {
        const start: number = performance.now();
        const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
          await db.messages.listMessagesPage({
            ownerUserId: BOOTSTRAP_OWNER_ID,
            accountId: 'boolean',
            groupId: 'group',
            search,
            limit: 120,
          });
        assert.ok(captured);
        const result: Awaited<ReturnType<typeof original>> = await original(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${captured.text}`,
          captured.values,
        );
        const plan: Plan = (result.rows[0]!['QUERY PLAN'] as Array<{ Plan: Plan }>)[0]!.Plan;
        const allNodes: Plan[] = nodes(plan);
        const shortKeyword: boolean = search === 'from:tombkeeper 夏天';
        const scans: Plan[] = allNodes.filter(
          (node) =>
            node['Relation Name'] === 'messages' &&
            (shortKeyword || !String(node.Alias).startsWith('search_candidate_messages')),
        );
        const inspected: number = scans.reduce(
          (sum, node) =>
            sum +
            (Number(node['Actual Rows']) + Number(node['Rows Removed by Filter'] ?? 0)) *
              Number(node['Actual Loops']),
          0,
        );
        if (shortKeyword) {
          assert.deepEqual(
            page.messages.map((row) => row.messageId),
            ['1001', '21', '11', '1'],
          );
          assert.ok(allNodes.some((node) => node['Index Name'] === 'idx_messages_content_bigrams'));
          assert.ok(allNodes.some((node) => node['Index Name'] === 'idx_messages_sender_bigrams'));
          assert.ok(inspected < 100, `short keyword read ${inspected} message rows`);
        }
        t.diagnostic(
          `${search}: ${page.messages.length} rows, ${Math.round(performance.now() - start)} ms with plan replay; outer inspected ${inspected}`,
        );
        assert.ok(inspected <= 1500, `${search}: inspected ${inspected} outer rows for a selective page`);
        if (search === 'alpha AND NOT beta' || search === 'NOT (NOT alpha OR beta)') {
          const residualRows: number = scans
            .filter((node) => node.Alias === 'search_boolean_messages')
            .reduce(
              (sum, node) =>
                sum +
                (Number(node['Actual Rows']) + Number(node['Rows Removed by Filter'] ?? 0)) *
                  Number(node['Actual Loops']),
              0,
            );
          assert.ok(
            residualRows <= 121,
            `residual filtering read ${residualRows} rows before returning 121 matches`,
          );
        }
      });
    }
    await t.test('relevance scoring does not repeat correlated user lookups', async () => {
      const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
        await db.messages.listMessagesPage({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          accountId: 'boolean',
          groupId: 'group',
          search: 'alpha OR beta OR gamma',
          sort: 'relevance',
          limit: 120,
        });
      assert.equal(page.messages.length, 120);
      assert.ok(
        page.messages.slice(0, 50).every((row) => Number(row.messageId) % 1000 === 1),
        'two matching text terms rank above single-term matches',
      );
      assert.ok(captured);
      const result: Awaited<ReturnType<typeof original>> = await original(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${captured.text}`,
        captured.values,
      );
      const plan: Plan = (result.rows[0]!['QUERY PLAN'] as Array<{ Plan: Plan }>)[0]!.Plan;
      const profileScans: Plan[] = nodes(plan).filter(
        (node) => node['Relation Name'] === 'users' && node.Alias === 'users',
      );
      const inspected: number = profileScans.reduce(
        (sum, node) =>
          sum +
          (Number(node['Actual Rows']) + Number(node['Rows Removed by Filter'] ?? 0)) *
            Number(node['Actual Loops']),
        0,
      );
      assert.ok(inspected <= 52000, `scoring repeated ${inspected} profile row checks for 50000 candidates`);
      assert.ok(
        profileScans.every((node) => !node['Subplan Name']),
        'score profiles are joined, not queried by each scoring term',
      );
      t.diagnostic(`Three-term relevance scoring: ${inspected} profile row checks`);
    });
  } finally {
    await db.close();
  }
});
