import { WebImInboxRepo } from './repo/webim-inbox.js';
import { PostReadsRepo } from './repo/post-reads.js';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool, type PoolClient } from 'pg';
import { rootLogger } from '../logger.js';
import * as schema from './schema.js';
import { AccountsRepo } from './repo/accounts.js';
import { AlertRepo } from './repo/alerts.js';
import { GroupsRepo } from './repo/groups.js';
import { KeywordRepo } from './repo/keywords.js';
import { MessagesRepo } from './repo/messages.js';
import { OnboardingRepo } from './repo/onboarding.js';
import { TelegramRepo } from './repo/telegram.js';
import { DiscordRepo } from './repo/discord.js';
import { UsersRepo } from './repo/users.js';
import { TargetsRepo } from './repo/targets.js';
import { WhitelistRepo } from './repo/whitelist.js';
import { RulesRepo } from './repo/rules.js';
import { ActivityRepo } from './repo/activity.js';
import { HeartbeatsRepo } from './repo/heartbeats.js';
import { CommandsRepo } from './repo/commands.js';
import { ApiTokensRepo } from './repo/api-tokens.js';
import { MessageEmbeddingsRepo } from './repo/message-embeddings.js';
import { AuthRepo } from './repo/auth.js';
import { LlmSettingsRepo } from './repo/llm-settings.js';
import { AiAnalysisJobsRepo } from './repo/ai-analysis-jobs.js';
import { AiSummarySchedulesRepo } from './repo/ai-summary-schedules.js';
import { AiPublicationsRepo } from './repo/ai-publications.js';
import { AiPromptProfilesRepo } from './repo/ai-prompt-profiles.js';
import { WeiboEmojiRepo } from './repo/weibo-emojis.js';
import { QuoteRepairRepo } from './repo/quote-repairs.js';

function createPool(connection: string | Pool): Pool {
  if (connection instanceof Pool) return connection;
  const pool: Pool = new Pool({
    connectionString: connection,
    application_name: `weibogroup-${process.env.SERVICE_NAME || 'app'}`,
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

async function getCurrentSchema(client: PoolClient): Promise<string> {
  const result = await client.query<{ current_schema: string }>('select current_schema()');
  return result.rows[0]?.current_schema || 'public';
}

/**
 * Composition root for the data layer.
 *
 * Owns the pg pool + Drizzle instance and exposes feature repositories as
 * its public surface. Callers depend on the narrow repo they need
 * (`db.messages`, `db.telegram`, …) rather than on one god-facade — there is
 * intentionally no per-method delegation here.
 */
export class ChatDatabase {
  readonly auth: AuthRepo;
  readonly apiTokens: ApiTokensRepo;
  readonly messageEmbeddings: MessageEmbeddingsRepo;
  readonly accounts: AccountsRepo;
  readonly alerts: AlertRepo;
  readonly groups: GroupsRepo;
  readonly keywords: KeywordRepo;
  readonly messages: MessagesRepo;
  readonly webimInbox: WebImInboxRepo;
  readonly onboarding: OnboardingRepo;
  readonly telegram: TelegramRepo;
  readonly discord: DiscordRepo;
  readonly targets: TargetsRepo;
  readonly whitelist: WhitelistRepo;
  readonly rules: RulesRepo;
  readonly activity: ActivityRepo;
  readonly users: UsersRepo;
  readonly heartbeats: HeartbeatsRepo;
  readonly postReads: PostReadsRepo;
  readonly commands: CommandsRepo;
  readonly llmSettings: LlmSettingsRepo;
  readonly aiAnalysisJobs: AiAnalysisJobsRepo;
  readonly aiSummarySchedules: AiSummarySchedulesRepo;
  readonly aiPublications: AiPublicationsRepo;
  readonly aiPromptProfiles: AiPromptProfilesRepo;
  readonly emojis: WeiboEmojiRepo;
  readonly quoteRepairs: QuoteRepairRepo;

  private readonly pool: Pool;

  constructor(connection: string | Pool) {
    this.pool = createPool(connection);
    const db: NodePgDatabase<typeof schema> = createDb(this.pool);

    // Create repos in dependency order
    this.auth = new AuthRepo(db);
    this.apiTokens = new ApiTokensRepo(db);
    this.messageEmbeddings = new MessageEmbeddingsRepo(db);
    this.messages = new MessagesRepo(db);
    this.webimInbox = new WebImInboxRepo(db);
    this.accounts = new AccountsRepo(db);
    this.groups = new GroupsRepo(db);
    this.users = new UsersRepo(db);
    this.keywords = new KeywordRepo(db);
    this.telegram = new TelegramRepo(db);
    this.discord = new DiscordRepo(db);
    this.targets = new TargetsRepo(db);
    this.whitelist = new WhitelistRepo(db);
    this.rules = new RulesRepo(db);
    this.activity = new ActivityRepo(db);
    this.onboarding = new OnboardingRepo(db);
    this.alerts = new AlertRepo(db, this.pool);
    this.heartbeats = new HeartbeatsRepo(db);
    this.postReads = new PostReadsRepo(this.pool);
    this.commands = new CommandsRepo(db);
    this.llmSettings = new LlmSettingsRepo(db);
    this.aiAnalysisJobs = new AiAnalysisJobsRepo(db);
    this.aiSummarySchedules = new AiSummarySchedulesRepo(db);
    this.aiPublications = new AiPublicationsRepo(db);
    this.aiPromptProfiles = new AiPromptProfilesRepo(db);
    this.emojis = new WeiboEmojiRepo(db);
    this.quoteRepairs = new QuoteRepairRepo(db);
  }

  static async open(connection: string | Pool): Promise<ChatDatabase> {
    const db: ChatDatabase = new ChatDatabase(connection);
    try {
      await db.migrate();
      return db;
    } catch (error) {
      // Failure gives the caller no handle to an internally created pool.
      if (typeof connection === 'string') await db.close();
      throw error;
    }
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
    // All four services run migrations on startup and Compose starts them
    // concurrently (F6). Serialize behind a session-level advisory lock held on
    // one dedicated connection: the first process migrates, the rest wait and
    // then no-op. The key is arbitrary but must be stable across services.
    const MIGRATION_LOCK_KEY = 0x7765_6962 satisfies number; // 'weib'
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      const migrationsSchema = await getCurrentSchema(client);
      // Use the connection holding the lock. Requesting another pool slot here
      // deadlocks startup when max=1 (and needlessly consumes two otherwise).
      await migrate(drizzle(client, { schema }), {
        migrationsFolder: './drizzle-pg',
        migrationsSchema,
      });
    } finally {
      // An unconfirmed unlock must not return a possibly locked session to the pool.
      const discard = await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).then(
        () => false,
        () => true,
      );
      client.release(discard);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async ping(): Promise<void> {
    await this.pool.query('select 1');
  }

  async withTransaction<T>(
    fn: (repos: Pick<ChatDatabase, 'messages' | 'groups' | 'alerts' | 'quoteRepairs'>) => Promise<T>,
  ): Promise<T> {
    const db: NodePgDatabase<typeof schema> = createDb(this.pool);
    return db.transaction(async (tx) => {
      const messages: MessagesRepo = new MessagesRepo(tx as NodePgDatabase<typeof schema>);
      const groups: GroupsRepo = new GroupsRepo(tx as NodePgDatabase<typeof schema>);
      const alerts: AlertRepo = new AlertRepo(tx as NodePgDatabase<typeof schema>, this.pool);
      const quoteRepairs: QuoteRepairRepo = new QuoteRepairRepo(tx as NodePgDatabase<typeof schema>);
      return fn({ messages, groups, alerts, quoteRepairs });
    });
  }

  /**
   * Fence a claimed job against channel disable/delete, then release the
   * transaction before any external network request starts.
   */
  async beginPushJobDelivery(job: {
    id: number;
    platform: string;
    channelConfigId: number;
    ownerUserId: string;
    claimToken: string;
  }): Promise<boolean> {
    const db: NodePgDatabase<typeof schema> = createDb(this.pool);
    return db.transaction(async (tx) => {
      const rules: RulesRepo = new RulesRepo(tx as NodePgDatabase<typeof schema>);
      return rules.beginPushJobDelivery(job);
    });
  }

  /** Fence a claimed AI publication before starting Telegram network I/O. */
  async beginAiPublicationDelivery(input: {
    id: number;
    ownerUserId: string;
    channelConfigId: number;
    claimToken: string;
  }): Promise<boolean> {
    const db: NodePgDatabase<typeof schema> = createDb(this.pool);
    return db.transaction(async (tx) => {
      const publications: AiPublicationsRepo = new AiPublicationsRepo(tx as NodePgDatabase<typeof schema>);
      return publications.beginDelivery(input);
    });
  }

  /** Apply one delivery result and its activity row in a short transaction. */
  async withPushJobResult<T>(
    fn: (repos: { rules: RulesRepo; activity: ActivityRepo }) => Promise<T>,
  ): Promise<T> {
    const db: NodePgDatabase<typeof schema> = createDb(this.pool);
    return db.transaction(async (tx) => {
      const rules: RulesRepo = new RulesRepo(tx as NodePgDatabase<typeof schema>);
      const activity: ActivityRepo = new ActivityRepo(tx as NodePgDatabase<typeof schema>);
      return fn({ rules, activity });
    });
  }
}
