import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { ChatDatabase } from './index.js';

function loadMigrationStatements(): string[] {
  const folder = join(process.cwd(), 'drizzle-pg');
  const journal = JSON.parse(readFileSync(join(folder, 'meta', '_journal.json'), 'utf8')) as {
    entries?: Array<{ tag?: string }>;
  };

  return (journal.entries ?? [])
    .flatMap((entry) => {
      if (!entry.tag) return [];
      const sql = readFileSync(join(folder, `${entry.tag}.sql`), 'utf8');
      return sql.split('--> statement-breakpoint').map((part) => part.trim()).filter(Boolean);
    });
}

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
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.toString();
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

  const pool = new Pool({
    connectionString: withSearchPath(connectionString, schema),
    min: 1,
    max: 1,
  });

  try {
    await pool.query(`set search_path to "${schema}"`);
    for (const statement of loadMigrationStatements()) {
      await pool.query(statement);
    }
    const db = new ChatDatabase(pool);
    const originalClose = db.close.bind(db);
    db.close = async (): Promise<void> => {
      // Always clean up the test schema, even if close() throws.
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
