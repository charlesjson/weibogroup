import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { Pool } from 'pg';
import { loadConfig } from './config.js';
import { ChatDatabase } from './db.js';

interface TableSpec {
  name: string;
  columns: string[];
  hasSequence?: boolean;
}

const TABLE_SPECS: TableSpec[] = [
  {
    name: 'accounts',
    columns: ['account_id', 'label', 'profile_dir', 'uid', 'screen_name', 'avatar_url', 'enabled', 'raw_json', 'cookies_json', 'config_id', 'updated_at'],
  },
  {
    name: 'groups',
    columns: ['account_id', 'group_id', 'name', 'tracked', 'raw_json', 'updated_at'],
  },
  {
    name: 'users',
    columns: ['account_id', 'uid', 'screen_name', 'profile_url', 'avatar_url', 'raw_json', 'updated_at'],
  },
  {
    name: 'messages',
    columns: ['account_id', 'group_id', 'message_id', 'message_time', 'sender_uid', 'sender_name', 'content', 'message_type', 'sub_type', 'media_type', 'recall_status', 'is_system', 'is_deleted', 'message_kind', 'raw_json', 'inserted_at', 'updated_at'],
  },
  {
    name: 'message_assets',
    columns: ['id', 'account_id', 'group_id', 'message_id', 'asset_type', 'asset_key', 'url', 'title', 'raw_json', 'updated_at'],
    hasSequence: true,
  },
  {
    name: 'history_jobs',
    columns: ['id', 'account_id', 'group_id', 'status', 'job_kind', 'request_count', 'requested_pages', 'fetched_count', 'saved_count', 'exhausted', 'cursor_mid', 'target_mid', 'session_id', 'error', 'created_at', 'started_at', 'finished_at', 'updated_at'],
    hasSequence: true,
  },
  {
    name: 'crawl_sessions',
    columns: ['id', 'account_id', 'group_id', 'session_newest', 'session_oldest', 'gap_filled_at', 'last_poll_at', 'last_history_at', 'created_at', 'updated_at'],
    hasSequence: true,
  },
  {
    name: 'user_profiles',
    columns: ['uid', 'screen_name', 'gender', 'birthday', 'location', 'education', 'work_experience', 'sunshine_credit', 'registered_at', 'statuses_count', 'friends_count', 'followers_count', 'description', 'profile_url', 'avatar_url', 'avatar_hd_url', 'weibo_level', 'member_level', 'verified', 'verified_type', 'verified_reason', 'raw_json', 'scraped_at', 'updated_at'],
  },
  {
    name: 'group_members',
    columns: ['account_id', 'group_id', 'uid', 'first_seen_at', 'last_seen_at'],
  },
  {
    name: 'proxy_cache',
    columns: ['cache_key', 'content_type', 'data', 'expires_at'],
  },
];

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function parseArgs(argv: string[]): { sqlitePath?: string; databaseUrl?: string; truncate: boolean } {
  const get = (name: string): string | undefined => {
    const eq = argv.find((arg) => arg.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };

  return {
    sqlitePath: get('sqlite'),
    databaseUrl: get('database-url'),
    truncate: !argv.includes('--no-truncate'),
  };
}

async function countRows(pool: Pool, table: string): Promise<number> {
  const result = await pool.query(`SELECT count(*)::int AS count FROM ${quoteIdent(table)}`);
  return Number(result.rows[0]?.count ?? 0);
}

async function resetSequence(pool: Pool, table: string): Promise<void> {
  await pool.query(`
    SELECT setval(
      pg_get_serial_sequence('${table}', 'id'),
      coalesce((SELECT max(id) FROM ${quoteIdent(table)}), 1),
      true
    )
  `);
}

async function importTable(pool: Pool, sqlite: Database.Database, spec: TableSpec): Promise<void> {
  const { name, columns } = spec;
  const quotedColumns = columns.map(quoteIdent).join(', ');
  const sqliteRows = sqlite.prepare(`SELECT ${quotedColumns} FROM ${quoteIdent(name)}`).all() as Array<Record<string, unknown>>;

  const before = await countRows(pool, name);
  if (before !== 0) throw new Error(`PostgreSQL table ${name} is not empty before import (count=${before})`);

  const batchSize = 500;
  for (let start = 0; start < sqliteRows.length; start += batchSize) {
    const batch = sqliteRows.slice(start, start + batchSize);
    if (batch.length === 0) continue;
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    for (let rowIndex = 0; rowIndex < batch.length; rowIndex += 1) {
      const row = batch[rowIndex];
      const placeholders = columns.map((_, colIndex) => `$${rowIndex * columns.length + colIndex + 1}`);
      valuesSql.push(`(${placeholders.join(', ')})`);
      for (const column of columns) params.push(row[column] ?? null);
    }
    await pool.query(
      `INSERT INTO ${quoteIdent(name)} (${quotedColumns}) VALUES ${valuesSql.join(', ')}`,
      params,
    );
  }

  const after = await countRows(pool, name);
  if (after !== sqliteRows.length) {
    throw new Error(`Row count mismatch for ${name}: sqlite=${sqliteRows.length}, postgres=${after}`);
  }

  if (spec.hasSequence && after > 0) await resetSequence(pool, name);
  console.log(`[pg-import] ${name}: ${after} row(s)`);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const args = parseArgs(process.argv.slice(2));
  const sqlitePath = args.sqlitePath || config.sqliteImportPath || config.databasePath;
  const databaseUrl = args.databaseUrl || config.databaseUrl;

  if (!sqlitePath || !existsSync(sqlitePath)) {
    throw new Error(`SQLite source not found: ${sqlitePath ?? '(empty)'}`);
  }

  const migratedDb = await ChatDatabase.open(databaseUrl);
  await migratedDb.close();

  const sqlite = new Database(sqlitePath, { readonly: true });
  const pool = new Pool({ connectionString: databaseUrl });

  try {
    if (args.truncate) {
      const tableNames = TABLE_SPECS.map((spec) => quoteIdent(spec.name)).join(', ');
      await pool.query(`TRUNCATE TABLE ${tableNames} RESTART IDENTITY CASCADE`);
    }

    for (const spec of TABLE_SPECS) {
      await importTable(pool, sqlite, spec);
    }
  } finally {
    sqlite.close();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
