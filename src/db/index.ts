import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { rootLogger } from '../logger.js';
import * as schema from './schema.js';
import { AccountsRepo } from './repo/accounts.js';
import { AlertRepo } from './repo/alerts.js';
import { GroupsRepo } from './repo/groups.js';
import { KeywordRepo } from './repo/keywords.js';
import { MessagesRepo } from './repo/messages.js';
import { OnboardingRepo } from './repo/onboarding.js';
import { TelegramRepo } from './repo/telegram.js';
import { UsersRepo } from './repo/users.js';

function createPool(connection: string | Pool): Pool {
  if (connection instanceof Pool) return connection;
  const pool = new Pool({
    connectionString: connection,
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: Number(process.env.PG_POOL_IDLE_TIMEOUT_MS || 30_000),
    connectionTimeoutMillis: Number(process.env.PG_POOL_CONNECT_TIMEOUT_MS || 5_000),
  });
  pool.on('error', (err) => {
    rootLogger.warn({ err }, 'pg-pool idle-client error (pool will replace)');
  });
  return pool;
}

function createDb(pool: Pool): NodePgDatabase<typeof schema> {
  return drizzle(pool, { schema });
}

async function getCurrentSchema(pool: Pool): Promise<string> {
  const result = await pool.query<{ current_schema: string }>('select current_schema()');
  return result.rows[0]?.current_schema || 'public';
}

/**
 * Composition root for the data layer.
 *
 * Owns the pg pool + Drizzle instance and exposes the seven feature repos as
 * its public surface. Callers depend on the narrow repo they need
 * (`db.messages`, `db.telegram`, …) rather than on one god-facade — there is
 * intentionally no per-method delegation here.
 */
export class ChatDatabase {
  readonly accounts: AccountsRepo;
  readonly alerts: AlertRepo;
  readonly groups: GroupsRepo;
  readonly keywords: KeywordRepo;
  readonly messages: MessagesRepo;
  readonly onboarding: OnboardingRepo;
  readonly telegram: TelegramRepo;
  readonly users: UsersRepo;

  private readonly pool: Pool;

  constructor(connection: string | Pool) {
    this.pool = createPool(connection);
    const db = createDb(this.pool);

    // Create repos in dependency order
    this.messages = new MessagesRepo(db);
    this.accounts = new AccountsRepo(db);
    this.groups = new GroupsRepo(db, this.messages);
    this.users = new UsersRepo(db);
    this.keywords = new KeywordRepo(db);
    this.telegram = new TelegramRepo(db);
    this.onboarding = new OnboardingRepo(db);
    this.alerts = new AlertRepo(db, this.pool);
  }

  static async open(connection: string | Pool): Promise<ChatDatabase> {
    const db = new ChatDatabase(connection);
    await db.migrate();
    return db;
  }

  /**
   * Run pending Drizzle migrations from the drizzle-pg folder.
   *
   * Use the current connection schema for the migration journal so the
   * tracking table lives alongside the app tables. Drizzle defaults the
   * journal to a separate `drizzle` schema, which breaks existing databases
   * that already baseline `public.__drizzle_migrations` and also causes
   * per-schema test databases to skip required setup.
   */
  private async migrate(): Promise<void> {
    const migrationsSchema = await getCurrentSchema(this.pool);
    await migrate(createDb(this.pool), {
      migrationsFolder: './drizzle-pg',
      migrationsSchema,
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
