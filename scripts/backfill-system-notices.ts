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

async function main(): Promise<void> {
  const dryRun: boolean = process.argv.includes('--dry-run');
  const pool: pg.Pool = new pg.Pool({ connectionString: databaseUrl() });
  try {
    const candidates = await pool.query<{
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
      ORDER BY message_time NULLS FIRST, message_id
    `);
    console.log(
      `${dryRun ? '[dry-run] ' : ''}system notice candidates: ${candidates.rowCount ?? candidates.rows.length}`,
    );
    for (const row of candidates.rows.slice(0, 20)) {
      console.log(`${row.account_id}/${row.group_id}/${row.message_id}: ${row.content ?? ''}`);
    }
    if (dryRun || candidates.rows.length === 0) return;

    const updated: QueryResult = await pool.query(`
      UPDATE messages
      SET is_system = 1,
          message_kind = 'system_notice',
          updated_at = EXTRACT(EPOCH FROM now())::int
      WHERE is_deleted = 0
        AND is_system = 0
        AND ${SYSTEM_NOTICE_SQL}
    `);
    console.log(`updated system notices: ${updated.rowCount ?? 0}`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
