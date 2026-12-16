/**
 * Classify persisted lifecycle/policy notices that were stored as ordinary
 * user messages by older collectors.
 *
 * Usage:
 *   npm run db:backfill-system-notices -- --dry-run
 *   npm run db:backfill-system-notices
 */
import pg from 'pg';
import type { QueryResult } from 'pg';

const SYSTEM_NOTICE_SQL = `(
  content ~ '^.{1,160} 加入了群$'
  OR content ~ '^.{1,160} (退出|离开|移出)了群$'
  OR content ~ '^.{1,160} 被管理员禁言[0-9]+(分钟|小时)$'
  OR content ~ '^群主 .+(开启|关闭)了全员禁言$'
  OR content LIKE '%群聊是网络公共空间%'
)` satisfies string;

function databaseUrl(): string {
  return (
    process.env.WEIBO_CHAT_DB_URL ||
    process.env.WEIBO_GROUP_DB_URL ||
    process.env.DATABASE_URL ||
    'postgres://postgres:postgres@localhost:5432/weibogroup'
  );
}

const BATCH_SIZE = 1000;

async function main(): Promise<void> {
  const dryRun: boolean = process.argv.includes('--dry-run');
  const pool: pg.Pool = new pg.Pool({ connectionString: databaseUrl() });
  try {
    if (dryRun) {
      const totalRes = await pool.query<{ total: number }>(`
        SELECT COUNT(*)::int AS total
        FROM messages
        WHERE is_deleted = 0
          AND is_system = 0
          AND ${SYSTEM_NOTICE_SQL}
      `);
      const totalCandidates = totalRes.rows[0]?.total ?? 0;
      const sample = await pool.query<{
        account_id: string;
        group_id: string;
        message_id: string;
        content: string | null;
      }>(`
        SELECT account_id, group_id, message_id, content
        FROM messages
        WHERE is_deleted = 0
          AND is_system = 0
          AND ${SYSTEM_NOTICE_SQL}
        ORDER BY COALESCE(message_time, 0) ASC, message_id ASC
        LIMIT 20
      `);
      console.log(`[dry-run] system notice candidates: ${totalCandidates}`);
      for (const row of sample.rows) {
        console.log(`${row.account_id}/${row.group_id}/${row.message_id}: ${row.content ?? ''}`);
      }
      return;
    }

    let totalUpdated = 0;
    for (;;) {
      const updated: QueryResult = await pool.query(
        `
        WITH batch AS (
          SELECT ctid
          FROM messages
          WHERE is_deleted = 0
            AND is_system = 0
            AND ${SYSTEM_NOTICE_SQL}
          LIMIT $1
          FOR UPDATE SKIP LOCKED
        )
        UPDATE messages AS m
        SET is_system = 1,
            message_kind = 'system_notice',
            message_types = CASE
              WHEN m.message_types @> ARRAY['system']::text[] THEN m.message_types
              ELSE array_append(array_remove(m.message_types, 'text'), 'system')
            END,
            updated_at = EXTRACT(EPOCH FROM now())::int
        FROM batch
        WHERE m.ctid = batch.ctid
        `,
        [BATCH_SIZE],
      );
      const count = updated.rowCount ?? 0;
      totalUpdated += count;
      if (count === 0) break;
    }
    console.log(`updated system notices: ${totalUpdated}`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
