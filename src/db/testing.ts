import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DataType, newDb } from 'pg-mem';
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

function createMemoryAdapterDb(): ChatDatabase {
  const memoryDb = newDb();
  memoryDb.public.registerFunction({
    name: 'translate',
    args: [DataType.text, DataType.text, DataType.text],
    returns: DataType.text,
    implementation(value: string, fromChars: string, toChars: string): string {
      const from = [...fromChars];
      const to = [...toChars];
      return [...value].map((char) => {
        const index = from.indexOf(char);
        if (index === -1) return char;
        return to[index] ?? '';
      }).join('');
    },
  });
  memoryDb.public.registerFunction({
    name: 'lpad',
    args: [DataType.text, DataType.integer, DataType.text],
    returns: DataType.text,
    implementation(value: string, targetLength: number, fill: string): string {
      if (value.length >= targetLength) return value;
      const filler = fill || ' ';
      const missing = targetLength - value.length;
      const prefix = filler.repeat(Math.ceil(missing / filler.length)).slice(0, missing);
      return prefix + value;
    },
  });
  for (const statement of loadMigrationStatements()) {
    memoryDb.public.none(statement);
  }
  const adapter = memoryDb.adapters.createPg();
  const pool = new adapter.Pool();
  const originalQuery = pool.query.bind(pool);
  pool.query = ((query: unknown, values?: unknown) => {
    if (query && typeof query === 'object' && 'text' in (query as Record<string, unknown>)) {
      const { types, rowMode, ...rest } = query as Record<string, unknown>;
      void types;
      void rowMode;
      return originalQuery(rest, values).then((result: { rows: unknown[] }) => {
        if ((query as Record<string, unknown>).rowMode !== 'array') return result;
        return {
          ...result,
          rows: result.rows.map((row) => (Array.isArray(row) ? row : Object.values(row as Record<string, unknown>))),
        };
      });
    }
    return originalQuery(query as never, values as never);
  }) as typeof pool.query;
  return new ChatDatabase(pool);
}

function resolveTestDatabaseMode(): 'postgres' | 'memory' {
  return process.env.WEIBO_CHAT_TEST_DB_MODE === 'memory' ? 'memory' : 'postgres';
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

async function createPostgresTestDatabase(): Promise<ChatDatabase> {
  const connectionString = resolveTestDatabaseUrl();
  const schema = createSchemaName();
  const adminPool = new Pool({ connectionString, max: 1 });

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
      await originalClose();
      const cleanupPool = new Pool({ connectionString, max: 1 });
      try {
        await cleanupPool.query(`drop schema if exists "${schema}" cascade`);
      } finally {
        await cleanupPool.end().catch(() => undefined);
      }
    };
    return db;
  } catch (error) {
    await pool.end().catch(() => undefined);
    const cleanupPool = new Pool({ connectionString, max: 1 });
    try {
      await cleanupPool.query(`drop schema if exists "${schema}" cascade`);
    } finally {
      await cleanupPool.end().catch(() => undefined);
    }
    throw error;
  }
}

export async function createTestDatabase(): Promise<ChatDatabase> {
  if (resolveTestDatabaseMode() === 'memory') {
    return createMemoryAdapterDb();
  }
  return createPostgresTestDatabase();
}
