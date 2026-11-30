import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { createTestDatabase } from './testing.js';
import type { ChatDatabase } from './index.js';

interface QueryPool {
  query(
    text: string | { text: string },
    values?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

interface PlanNode {
  [key: string]: unknown;
  Plans?: PlanNode[];
}

function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

function rawPool(db: ChatDatabase): QueryPool {
  return (db as unknown as { pool: QueryPool }).pool;
}

test('two sender OR search fetches a bounded page without scanning the outer message table', async (t) => {
  const db: ChatDatabase = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'or-account',
      profileDir: '/tmp/or-account',
    });
    await db.groups.upsertGroup('or-account', 'or-group', 'OR group');
    const pool: QueryPool = rawPool(db);
    await pool.query(`INSERT INTO users (account_id, uid, screen_name, raw_json, updated_at)
      SELECT 'or-account', 'user-' || value,
        CASE WHEN value=2 THEN 'tombkeeper' WHEN value=3 THEN '阿尼亚是安妮亞' ELSE 'User ' || value END,
        '{}'::jsonb, 1 FROM generate_series(1,1000) AS value`);
    await pool.query('ALTER TABLE messages DISABLE TRIGGER USER');
    await pool.query(`INSERT INTO messages (account_id,group_id,message_id,message_time,
      sender_uid,sender_name,content,raw_json,inserted_at,updated_at)
      SELECT 'or-account','or-group',value::text,value,'user-' || ((value%1000)+1),
        'Old name','ordinary archived message',jsonb_build_object('payload',repeat('archive ',300)),1,1
      FROM generate_series(1,50000) AS value`);
    await pool.query('ALTER TABLE messages ENABLE TRIGGER USER');
    await pool.query('ANALYZE messages');
    await pool.query('ANALYZE users');
    await pool.query("SET statement_timeout='1500ms'");
    let captured: { text: string; values?: unknown[] } | undefined;
    const originalQuery: (
      text: string | { text: string },
      values?: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }> = pool.query.bind(pool);
    pool.query = async (query, values) => {
      const text: string = typeof query === 'string' ? query : query.text;
      if (text.startsWith('select') && text.includes('from "messages"')) captured = { text, values };
      return originalQuery(query, values);
    };
    const start: number = performance.now();
    const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> = await db.messages.listMessagesPage(
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'or-account',
        groupId: 'or-group',
        search: 'from:tombkeeper OR from:阿尼亚是安妮亞',
        limit: 120,
      },
    );
    t.diagnostic(`Sender OR search: ${Math.round(performance.now() - start)} ms`);
    assert.equal(page.messages.length, 100);
    assert.ok(
      page.messages.every((message) => message.senderUid === 'user-2' || message.senderUid === 'user-3'),
    );
    assert.ok(captured);
    const result: Awaited<ReturnType<typeof originalQuery>> = await originalQuery(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${captured.text}`,
      captured.values,
    );
    const root: PlanNode = (result.rows[0]!['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0]!.Plan;
    const outerScans: PlanNode[] = planNodes(root).filter(
      (node) =>
        node['Relation Name'] === 'messages' &&
        !String(node['Alias']).startsWith('search_candidate_messages'),
    );
    const inspected: number = outerScans.reduce(
      (total, node) =>
        total +
        (Number(node['Actual Rows']) + Number(node['Rows Removed by Filter'] ?? 0)) *
          Number(node['Actual Loops']),
      0,
    );
    assert.ok(
      inspected <= 484,
      `Two-sender page inspected ${inspected} outer rows instead of bounded candidate keys`,
    );
  } finally {
    await db.close();
  }
});

test('a missing lexical term stays bounded on a large group', async () => {
  const db: ChatDatabase = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'large-account',
      profileDir: '/tmp/large-account',
    });
    await db.groups.upsertGroup('large-account', 'large-group', 'Large group');

    const pool: QueryPool = rawPool(db);
    await pool.query(`
      INSERT INTO users (account_id, uid, screen_name, raw_json, updated_at)
      SELECT
        'large-account',
        'user-' || value,
        'User ' || value,
        '{}'::jsonb,
        1
      FROM generate_series(1, 1000) AS value
    `);
    await pool.query(`
      INSERT INTO messages (
        account_id, group_id, message_id, message_time,
        sender_uid, sender_name, content, raw_json, inserted_at, updated_at
      )
      SELECT
        'large-account',
        'large-group',
        value::text,
        value,
        'user-' || ((value % 1000) + 1),
        'User ' || ((value % 1000) + 1),
        'ordinary archived message ' || value,
        '{}'::jsonb,
        1,
        1
      FROM generate_series(1, 50000) AS value
    `);
    await pool.query('ANALYZE messages');
    await pool.query('ANALYZE users');
    await pool.query("SET statement_timeout = '1500ms'");

    const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> = await db.messages.listMessagesPage(
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'large-account',
        groupId: 'large-group',
        search: '辅酶',
        order: 'desc',
        limit: 1,
      },
    );

    assert.deepEqual(page.messages, []);
    assert.equal(page.nextCursor, undefined);
  } finally {
    await db.close();
  }
});

test('searching a sender nickname stays bounded for a full Viewer result page', async (t) => {
  const db: ChatDatabase = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'sender-search-account',
      profileDir: '/tmp/sender-search-account',
    });
    await db.groups.upsertGroup('sender-search-account', 'sender-search-group', 'Sender search group');
    const pool: QueryPool = rawPool(db);
    await pool.query(`
      INSERT INTO users (account_id, uid, screen_name, raw_json, updated_at)
      SELECT 'sender-search-account', 'user-' || value,
        CASE WHEN value = 2 THEN '阿尼亚是安妮亞' ELSE 'User ' || value END,
        '{}'::jsonb, 1
      FROM generate_series(1, 1000) AS value
    `);
    // This fixture exercises reads; per-row ingestion/statistics triggers are
    // unrelated to search latency and make bulk setup needlessly expensive.
    await pool.query('ALTER TABLE messages DISABLE TRIGGER USER');
    await pool.query(`
      INSERT INTO messages (account_id, group_id, message_id, message_time,
        sender_uid, sender_name, content, raw_json, inserted_at, updated_at)
      SELECT 'sender-search-account', 'sender-search-group', value::text, value,
        'user-' || ((value % 1000) + 1), 'User ' || ((value % 1000) + 1),
        CASE WHEN value % 5 = 0 THEN '阿尼亚是安妮亞' ELSE 'ordinary archived message ' || value END,
        jsonb_build_object('payload', repeat('archived data ', 300)), 1, 1
      FROM generate_series(1, 50000) AS value
    `);
    await pool.query('ALTER TABLE messages ENABLE TRIGGER USER');
    await pool.query('ALTER TABLE message_assets DISABLE TRIGGER USER');
    await pool.query(`
      INSERT INTO message_assets (account_id, group_id, message_id, asset_type, asset_key, raw_json, updated_at)
      SELECT 'sender-search-account', 'sender-search-group', value::text, 'image',
        'image-' || value, '{}'::jsonb, 1
      FROM generate_series(1, 50000) AS value WHERE value % 5 = 0 AND value > 49000
    `);
    await pool.query('ALTER TABLE message_assets ENABLE TRIGGER USER');
    await pool.query('ANALYZE messages');
    await pool.query('ANALYZE users');
    await pool.query('ANALYZE message_assets');
    await pool.query("SET statement_timeout = '1500ms'");
    const captured: Array<{ text: string; values?: unknown[] }> = [];
    const originalQuery: (
      text: string | { text: string },
      values?: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }> = pool.query.bind(pool);
    pool.query = async (query, values) => {
      const text: string = typeof query === 'string' ? query : query.text;
      if (text.startsWith('select')) captured.push({ text, values });
      return originalQuery(query, values);
    };
    const start: number = performance.now();
    const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> = await db.messages.listMessagesPage(
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'sender-search-account',
        groupId: 'sender-search-group',
        search: '阿尼亚是安妮亞',
        limit: 120,
      },
    );
    t.diagnostic(`Viewer nickname search: ${Math.round(performance.now() - start)} ms`);
    assert.equal(page.messages.length, 120);
    assert.equal(page.messages[0]?.messageId, '50000');
    assert.ok(
      page.messages.every(
        (message) => message.content === '阿尼亚是安妮亞' || message.senderUid === 'user-2',
      ),
    );
    assert.ok(page.messages.every((message) => (message.assets as unknown[]).length === 1));

    const messageStatement: { text: string; values?: unknown[] } = captured.find((query) =>
      query.text.includes('from "messages"'),
    )!;
    const messagePlan: Awaited<ReturnType<typeof originalQuery>> = await originalQuery(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${messageStatement.text}`,
      messageStatement.values,
    );
    const messageRoot: PlanNode = (messagePlan.rows[0]!['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0]!.Plan;
    const enrichmentJoins: PlanNode[] = planNodes(messageRoot).filter(
      (node) =>
        /Join|Nested Loop/u.test(String(node['Node Type'])) &&
        node.Plans?.some((child) => {
          const descendants: PlanNode[] = planNodes(child);
          return (
            descendants.some((descendant) => ['groups', 'users'].includes(String(descendant['Alias']))) &&
            !descendants.some((descendant) => descendant['Relation Name'] === 'messages')
          );
        }),
    );
    assert.ok(enrichmentJoins.length > 0);
    assert.ok(
      enrichmentJoins.every((node) => Number(node['Actual Rows']) <= 121),
      `Message enrichment must follow pagination; joined ${Math.max(...enrichmentJoins.map((node) => Number(node['Actual Rows'])))} rows for a 120-row page`,
    );
    const keyLookups: PlanNode[] = planNodes(messageRoot).filter(
      (node) =>
        node['Relation Name'] === 'messages' &&
        String(node['Index Name']).includes('messages_account_id_group_id_message_id_pk'),
    );
    assert.ok(
      keyLookups.every((node) => Number(node['Actual Loops']) <= 363),
      'A single-term page must bound direct, short-UID and long-UID branches before fetching message keys',
    );
    const candidateUnions: PlanNode[] = planNodes(messageRoot).filter(
      (node) =>
        node['Node Type'] === 'Append' &&
        node.Plans?.every((child) =>
          planNodes(child).some((descendant) => descendant['Node Type'] === 'Limit'),
        ),
    );
    assert.ok(candidateUnions.length > 0);
    assert.ok(
      candidateUnions.every((node) => Number(node['Actual Rows']) * Number(node['Actual Loops']) <= 363),
      'A single-term page must combine at most one page from each matching branch',
    );

    const assetStatement: { text: string; values?: unknown[] } = captured.find((query) =>
      query.text.includes('from "message_assets"'),
    )!;
    const assetPlan: Awaited<ReturnType<typeof originalQuery>> = await originalQuery(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${assetStatement.text}`,
      assetStatement.values,
    );
    const assetRoot: PlanNode = (assetPlan.rows[0]!['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0]!.Plan;
    const assetIndexScans: PlanNode[] = planNodes(assetRoot).filter(
      (node) => node['Node Type'] === 'Bitmap Index Scan',
    );
    assert.ok(
      assetIndexScans.length <= 1,
      `One group page should not expand into ${assetIndexScans.length} separate bitmap index scans`,
    );
  } finally {
    await db.close();
  }
});

test('selective text and sender searches do not scan every nickname and UID', async () => {
  const db: ChatDatabase = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'selective',
      profileDir: '/tmp/selective-search',
    });
    await db.groups.upsertGroup('selective', 'g', 'Selective search');
    const pool: QueryPool = rawPool(db);
    await pool.query('ALTER TABLE messages DISABLE TRIGGER USER');
    await pool.query(`INSERT INTO messages (account_id, group_id, message_id, message_time,
      sender_uid, sender_name, content, raw_json, inserted_at, updated_at)
      SELECT 'selective', 'g', i::text, i, 'user-' || i,
        CASE WHEN i % 2000 = 0 THEN 'needle-token' ELSE 'ordinary sender' END,
        CASE WHEN i % 1000 = 0 THEN 'needle-token' ELSE 'ordinary message' END,
        '{}'::jsonb, 1, 1 FROM generate_series(1, 20000) i`);
    await pool.query('ALTER TABLE messages ENABLE TRIGGER USER');
    await pool.query('VACUUM ANALYZE messages');
    const original: (
      text: string | { text: string },
      values?: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }> = pool.query.bind(pool);
    let captured: { text: string; values?: unknown[] } | undefined;
    pool.query = async (query, values) => {
      const text: string = typeof query === 'string' ? query : query.text;
      if (text.startsWith('select') && text.includes('from "messages"')) captured = { text, values };
      return original(query, values);
    };
    for (const search of ['needle-token', 'from:needle-token']) {
      for (const sort of ['time', 'relevance'] as const) {
        const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
          await db.messages.listMessagesPage({
            ownerUserId: BOOTSTRAP_OWNER_ID,
            accountId: 'selective',
            groupId: 'g',
            search,
            sort,
            limit: 30,
          });
        assert.equal(page.messages.length, search.startsWith('from:') ? 10 : 20);
        assert.ok(captured);
        const result: Awaited<ReturnType<typeof original>> = await original(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${captured.text}`,
          captured.values,
        );
        const root: PlanNode = (result.rows[0]['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0].Plan;
        const inspected: number = planNodes(root)
          .filter((n) => n['Relation Name'] === 'messages')
          .reduce(
            (sum, n) =>
              sum +
              (Number(n['Actual Rows']) + Number(n['Rows Removed by Filter'] ?? 0)) *
                Number(n['Actual Loops']),
            0,
          );
        assert.ok(inspected < 1000, `${search}/${sort} inspected ${inspected} rows for at most 20 matches`);
      }
    }
  } finally {
    await db.close();
  }
});
