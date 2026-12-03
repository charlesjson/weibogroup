import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { ChatDatabase } from './index.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';

export function resolveTestDatabaseUrl(): string {
  return (
    process.env.WEIBO_CHAT_TEST_DATABASE_URL ||
    process.env.TEST_DATABASE_URL ||
    process.env.WEIBO_CHAT_DB_URL ||
    'postgres://postgres:postgres@localhost:5432/weibogroup'
  );
}

function createSchemaName(): string {
  return `test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function withSearchPath(connectionString: string, schema: string): string {
  const url: URL = new URL(connectionString);
  // Include public so extensions installed there (e.g. pg_trgm) remain reachable.
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return url.toString();
}

async function getCurrentSchema(pool: Pool): Promise<string> {
  const result = await pool.query<{ current_schema: string }>('select current_schema()');
  return result.rows[0]?.current_schema || 'public';
}

export async function createTestDatabase(
  options: { poolMax?: number; migrationsFolder?: string } = {},
): Promise<ChatDatabase> {
  const connectionString: string = resolveTestDatabaseUrl();
  const schema: string = createSchemaName();
  const poolMax: number = Math.max(1, Math.floor(options.poolMax ?? 1));
  const adminPool: Pool = new Pool({ connectionString, max: 1 });
  adminPool.on('error', () => {
    /* short-lived pool — errors are benign */
  });

  try {
    // Extensions are database-wide. Creating one in the first temporary
    // schema makes it invisible to other concurrent schemas (and cleanup
    // would drop it). Serialize initialization and keep shared types in public.
    const client: PoolClient = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(20261001)');
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
      await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
      await client.query(`create schema "${schema}"`);
      await client.query('COMMIT');
    } catch (error: unknown) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await adminPool.end().catch(() => undefined);
  }

  const scopedUrl: string = withSearchPath(connectionString, schema);
  const pool: Pool = new Pool({ connectionString: scopedUrl, min: 1, max: poolMax });

  try {
    await pool.query(`set search_path to "${schema}", public`);
    // Keep the migration journal inside the same schema as the test tables so
    // each isolated test database is migrated independently.
    await migrate(drizzle(pool), {
      migrationsFolder: options.migrationsFolder ?? './drizzle-pg',
      migrationsSchema: await getCurrentSchema(pool),
    });
    const db: ChatDatabase = new ChatDatabase(pool);
    const originalClose: () => Promise<void> = db.close.bind(db);
    db.close = async (): Promise<void> => {
      try {
        await originalClose();
      } finally {
        const cleanupPool: Pool = new Pool({ connectionString, max: 1 });
        cleanupPool.on('error', () => {
          /* short-lived pool — errors are benign */
        });
        try {
          await cleanupPool.query(`drop schema if exists "${schema}" cascade`);
        } finally {
          await cleanupPool.end().catch(() => undefined);
        }
      }
    };
    return db;
  } catch (error: unknown) {
    await pool.end().catch(() => undefined);
    const cleanupPool: Pool = new Pool({ connectionString, max: 1 });
    cleanupPool.on('error', () => {
      /* short-lived pool — errors are benign */
    });
    try {
      await cleanupPool.query(`drop schema if exists "${schema}" cascade`);
    } finally {
      await cleanupPool.end().catch(() => undefined);
    }
    throw error;
  }
}

type MigrationRevision = 'current' | 'c0fd9d9' | 'd48c91e' | 'df7b40a';

/** Build an actual older schema to exercise its forward migration with data. */
async function withTestMigrationHistory<T>(
  lastMigration: number,
  revision: MigrationRevision,
  run: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'collector-migrations-'));
  try {
    const journal = JSON.parse(readFileSync('drizzle-pg/meta/_journal.json', 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    journal.entries = journal.entries.filter((entry) => entry.idx <= lastMigration);
    mkdirSync(join(dir, 'meta'));
    writeFileSync(join(dir, 'meta/_journal.json'), JSON.stringify(journal));
    for (const entry of journal.entries) {
      if (revision === 'df7b40a' && (entry.idx === 86 || entry.idx === 87)) {
        const file = entry.tag + '.sql';
        writeFileSync(
          join(dir, file),
          execFileSync('git', ['show', 'df7b40adcae32206d4c4a0af1edc95a380776cfb:drizzle-pg/' + file]),
        );
        continue;
      }
      const frozen =
        (revision === 'c0fd9d9' && entry.idx === 85) ||
        (revision === 'd48c91e' && (entry.idx === 85 || entry.idx === 86));
      const source = frozen
        ? resolve('src/testing/fixtures', entry.tag + '_' + revision + '.sql')
        : resolve('drizzle-pg', entry.tag + '.sql');
      symlinkSync(source, join(dir, entry.tag + '.sql'));
    }
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function createTestDatabaseThrough(
  lastMigration: number,
  revision: MigrationRevision = 'current',
): Promise<ChatDatabase> {
  return withTestMigrationHistory(lastMigration, revision, (dir) =>
    createTestDatabase({ poolMax: 3, migrationsFolder: dir }),
  );
}
export async function migrateTestDatabaseThrough(
  pool: Pool,
  lastMigration: number,
  revision: MigrationRevision = 'current',
): Promise<void> {
  await withTestMigrationHistory(lastMigration, revision, async (dir) => {
    await migrate(drizzle(pool), { migrationsFolder: dir, migrationsSchema: await getCurrentSchema(pool) });
  });
}

export async function createTestNotificationChannel(
  db: ChatDatabase,
  platform: 'telegram' | 'discord',
  suffix: string,
  ownerUserId = BOOTSTRAP_OWNER_ID,
): Promise<number> {
  if (platform === 'telegram') {
    return (
      await db.telegram.upsertTelegramBot({
        ownerUserId,
        label: `Telegram ${suffix}`,
        botToken: `telegram-${suffix}-${randomUUID()}`,
      })
    ).id;
  }
  return (
    await db.discord.upsertDiscordConfig({
      ownerUserId,
      label: `Discord ${suffix}`,
      botToken: `discord-${suffix}-${randomUUID()}`,
    })
  ).id;
}
