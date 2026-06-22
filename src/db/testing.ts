import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { ChatDatabase } from './index.js';

function resolveTestDatabaseUrl(): string {
  return process.env.WEIBO_CHAT_TEST_DATABASE_URL
    || process.env.TEST_DATABASE_URL
    || process.env.WEIBO_CHAT_DB_URL
    || 'postgres://postgres:postgres@localhost:5432/weibogroup';
}

function createSchemaName(): string {
  return `test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function withSearchPath(connectionString: string, schema: string): string {
  const url = new URL(connectionString);
  // Include public so extensions installed there (e.g. pg_trgm) remain reachable.
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return url.toString();
}

async function getCurrentSchema(pool: Pool): Promise<string> {
  const result = await pool.query<{ current_schema: string }>('select current_schema()');
  return result.rows[0]?.current_schema || 'public';
}

export async function createTestDatabase(): Promise<ChatDatabase> {
  const connectionString = resolveTestDatabaseUrl();
  const schema = createSchemaName();
  const adminPool = new Pool({ connectionString, max: 1 });
  adminPool.on('error', () => { /* short-lived pool — errors are benign */ });

  try {
    await adminPool.query(`create schema "${schema}"`);
  } finally {
    await adminPool.end().catch(() => undefined);
  }

  const scopedUrl = withSearchPath(connectionString, schema);
  const pool = new Pool({ connectionString: scopedUrl, min: 1, max: 1 });

  try {
    await pool.query(`set search_path to "${schema}", public`);
    // Keep the migration journal inside the same schema as the test tables so
    // each isolated test database is migrated independently.
    await migrate(drizzle(pool), {
      migrationsFolder: './drizzle-pg',
      migrationsSchema: await getCurrentSchema(pool),
    });
    const db = new ChatDatabase(pool);
    const originalClose = db.close.bind(db);
    db.close = async (): Promise<void> => {
      try {
        await originalClose();
      } finally {
        const cleanupPool = new Pool({ connectionString, max: 1 });
        cleanupPool.on('error', () => { /* short-lived pool — errors are benign */ });
        try {
          await cleanupPool.query(`drop schema if exists "${schema}" cascade`);
        } finally {
          await cleanupPool.end().catch(() => undefined);
        }
      }
    };
    return db;
  } catch (error) {
    await pool.end().catch(() => undefined);
    const cleanupPool = new Pool({ connectionString, max: 1 });
    cleanupPool.on('error', () => { /* short-lived pool — errors are benign */ });
    try {
      await cleanupPool.query(`drop schema if exists "${schema}" cascade`);
    } finally {
      await cleanupPool.end().catch(() => undefined);
    }
    throw error;
  }
}
