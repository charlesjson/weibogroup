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
import { TelegramRepo } from './repo/telegram.js';
import { UsersRepo } from './repo/users.js';
import type {
  CachedAsset, CrawlSessionRecord, GapRecord, GroupRealtimeState,
  HistoryJobRecord, MessageContextQuery, MessageQuery, MessageWindowQuery,
  StoredAccount, StoredAsset, StoredMessage, StoredUser, StoredUserProfile,
} from './types.js';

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

export class ChatDatabase {
  readonly accounts: AccountsRepo;
  readonly alerts: AlertRepo;
  readonly groups: GroupsRepo;
  readonly keywords: KeywordRepo;
  readonly messages: MessagesRepo;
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

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation: accounts
  // ═══════════════════════════════════════════════════════════════════════════

  async upsertAccount(account: StoredAccount): Promise<void> {
    return this.accounts.upsertAccount(account);
  }

  async updateAccountCookies(accountId: string, cookies: unknown): Promise<void> {
    return this.accounts.updateAccountCookies(accountId, cookies);
  }

  async listAccounts(): Promise<Array<Record<string, unknown>>> {
    return this.accounts.listAccounts();
  }

  async getAccount(accountId: string): Promise<Record<string, unknown> | undefined> {
    return this.accounts.getAccount(accountId);
  }

  async getAccountByConfigId(configId: string): Promise<Record<string, unknown> | undefined> {
    return this.accounts.getAccountByConfigId(configId);
  }

  async renameAccount(oldId: string, newId: string): Promise<void> {
    return this.accounts.renameAccount(oldId, newId);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation: groups
  // ═══════════════════════════════════════════════════════════════════════════

  async upsertGroup(accountId: string, groupId: string, name: string, rawJson?: unknown, tracked?: boolean): Promise<void> {
    return this.groups.upsertGroup(accountId, groupId, name, rawJson, tracked);
  }

  async setGroupTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
    return this.groups.setGroupTracked(accountId, groupId, tracked);
  }

  async listGroups(accountId?: string): Promise<Array<Record<string, unknown>>> {
    return this.groups.listGroups(accountId);
  }

  async listGroupRealtimeStates(accountId?: string): Promise<GroupRealtimeState[]> {
    return this.groups.listGroupRealtimeStates(accountId);
  }

  async trackedGroups(accountId: string): Promise<Array<{ accountId: string; groupId: string; name: string }>> {
    return this.groups.trackedGroups(accountId);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation: sessions
  // ═══════════════════════════════════════════════════════════════════════════

  async latestSession(accountId: string, groupId: string): Promise<CrawlSessionRecord | undefined> {
    return this.groups.latestSession(accountId, groupId);
  }

  async listSessions(accountId: string, groupId: string): Promise<CrawlSessionRecord[]> {
    return this.groups.listSessions(accountId, groupId);
  }

  async createSession(accountId: string, groupId: string, sessionNewest: string, sessionOldest: string): Promise<CrawlSessionRecord> {
    return this.groups.createSession(accountId, groupId, sessionNewest, sessionOldest);
  }

  async updateSessionOldest(sessionId: number, sessionOldest: string): Promise<void> {
    return this.groups.updateSessionOldest(sessionId, sessionOldest);
  }

  async pruneOldSessions(accountId: string, groupId: string, keepCount?: number): Promise<void> {
    return this.groups.pruneOldSessions(accountId, groupId, keepCount);
  }

  async sealGap(sessionId: number): Promise<void> {
    return this.groups.sealGap(sessionId);
  }

  async findGaps(accountId: string, groupId: string): Promise<GapRecord[]> {
    return this.groups.findGaps(accountId, groupId);
  }

  async getState(accountId: string, groupId: string): Promise<{ newestMid?: string; oldestMid?: string; lastPollAt?: number; lastHistoryAt?: number }> {
    return this.groups.getState(accountId, groupId);
  }

  async updateState(accountId: string, groupId: string, patch: { oldestMid?: string; lastHistoryAt?: number; lastPollAt?: number }): Promise<void> {
    return this.groups.updateState(accountId, groupId, patch);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation: history jobs
  // ═══════════════════════════════════════════════════════════════════════════

  async getActiveHistoryJob(accountId: string, groupId: string): Promise<HistoryJobRecord | undefined> {
    return this.groups.getActiveHistoryJob(accountId, groupId);
  }

  async enqueueHistoryJob(accountId: string, groupId: string, requestCount: number, requestedPages?: number): Promise<HistoryJobRecord> {
    return this.groups.enqueueHistoryJob(accountId, groupId, requestCount, requestedPages);
  }

  async enqueueCatchupJob(opts: {
    accountId: string; groupId: string; cursorMid: string; targetMid: string;
    sessionId: number; requestCount: number;
  }): Promise<HistoryJobRecord> {
    return this.groups.enqueueCatchupJob(opts);
  }

  async getActiveCatchupJobForSession(sessionId: number): Promise<HistoryJobRecord | undefined> {
    return this.groups.getActiveCatchupJobForSession(sessionId);
  }

  async claimNextHistoryJob(accountId: string): Promise<HistoryJobRecord | undefined> {
    return this.groups.claimNextHistoryJob(accountId);
  }

  async completeHistoryJob(
    id: number,
    patch: { fetchedCount: number; savedCount: number; exhausted: boolean; cursorMid?: string; error?: string },
  ): Promise<HistoryJobRecord | undefined> {
    return this.groups.completeHistoryJob(id, patch);
  }

  async failHistoryJob(id: number, error: string): Promise<HistoryJobRecord | undefined> {
    return this.groups.failHistoryJob(id, error);
  }

  async getHistoryJob(id: number): Promise<HistoryJobRecord | undefined> {
    return this.groups.getHistoryJob(id);
  }

  async listRecentHistoryJobs(sinceUpdatedAt?: number): Promise<HistoryJobRecord[]> {
    return this.groups.listRecentHistoryJobs(sinceUpdatedAt);
  }

  async updateHistoryJobCursor(id: number, cursorMid: string): Promise<void> {
    return this.groups.updateHistoryJobCursor(id, cursorMid);
  }

  async resetRunningJobs(accountId: string): Promise<void> {
    return this.groups.resetRunningJobs(accountId);
  }

  async listHistoryJobsAdmin(opts: {
    accountId?: string; status?: string; limit?: number; offset?: number;
  }): Promise<{ jobs: Array<HistoryJobRecord & { groupName?: string; accountLabel?: string }>; total: number }> {
    return this.groups.listHistoryJobsAdmin(opts);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation: messages
  // ═══════════════════════════════════════════════════════════════════════════

  async upsertUser(user: StoredUser): Promise<void> {
    return this.messages.upsertUser(user);
  }

  async upsertMessage(message: StoredMessage): Promise<{ changed: boolean; inserted: boolean }> {
    return this.messages.upsertMessage(message);
  }

  async upsertAsset(asset: StoredAsset): Promise<void> {
    return this.messages.upsertAsset(asset);
  }

  async listBrokenFidAssets(): Promise<Array<{ accountId: string; groupId: string; messageId: string; assetKey: string }>> {
    return this.messages.listBrokenFidAssets();
  }

  async getCachedAsset(cacheKey: string): Promise<CachedAsset | undefined> {
    return this.messages.getCachedAsset(cacheKey);
  }

  async setCachedAsset(cacheKey: string, entry: CachedAsset): Promise<void> {
    return this.messages.setCachedAsset(cacheKey, entry);
  }

  async evictExpiredCachedAssets(): Promise<number> {
    return this.messages.evictExpiredCachedAssets();
  }

  async newestMessageId(accountId: string, groupId: string): Promise<string | undefined> {
    return this.messages.newestMessageId(accountId, groupId);
  }

  async oldestMessageId(accountId: string, groupId: string): Promise<string | undefined> {
    return this.messages.oldestMessageId(accountId, groupId);
  }

  async listMessages(query: MessageQuery): Promise<Array<Record<string, unknown>>> {
    return this.messages.listMessages(query);
  }

  async messageContext(query: MessageContextQuery): Promise<Array<Record<string, unknown>>> {
    return this.messages.messageContext(query);
  }

  async messageWindow(query: MessageWindowQuery): Promise<Array<Record<string, unknown>>> {
    return this.messages.messageWindow(query);
  }

  async findFirstMessageInRange(accountId: string, groupId: string, fromTs: number, toTs: number): Promise<string | undefined> {
    return this.messages.findFirstMessageInRange(accountId, groupId, fromTs, toTs);
  }

  async exportMessages(opts: {
    accountId: string; groupId: string; from?: number; to?: number;
  }): Promise<Array<{ messageId: string; messageTime: number | null; senderUid: string | null; senderName: string | null; content: string | null; messageKind: string }>> {
    return this.messages.exportMessages(opts);
  }

  async deleteMessages(accountId: string, groupId?: string): Promise<number> {
    return this.messages.deleteMessages(accountId, groupId);
  }

  async pruneNonGroupConversations(accountId: string): Promise<number> {
    return this.messages.pruneNonGroupConversations(accountId);
  }

  async getAdminStats(): Promise<{ trackedGroups: number; totalMessages: number; scrapedUsers: number; totalMembers: number }> {
    return this.messages.getAdminStats();
  }

  async getMessageTimeSeries(
    period: 'daily' | 'weekly' | 'monthly',
    accountId?: string,
    groupId?: string,
  ): Promise<Array<{ label: string; count: number }>> {
    return this.messages.getMessageTimeSeries(period, accountId, groupId);
  }

  async getUserMessageStats(accountId: string, groupId?: string): Promise<Array<{
    uid: string | null; screenName: string | null; msgCount: number; lastMessageTime: number | null;
  }>> {
    return this.messages.getUserMessageStats(accountId, groupId);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation: users
  // ═══════════════════════════════════════════════════════════════════════════

  async upsertUserProfile(profile: StoredUserProfile): Promise<void> {
    return this.users.upsertUserProfile(profile);
  }

  async getUserProfile(uid: string): Promise<Record<string, unknown> | undefined> {
    return this.users.getUserProfile(uid);
  }

  async countUserProfiles(options?: { groupId?: string; accountId?: string }): Promise<number> {
    return this.users.countUserProfiles(options);
  }

  async listUserProfiles(options?: { groupId?: string; accountId?: string; limit?: number; offset?: number }): Promise<Array<Record<string, unknown>>> {
    return this.users.listUserProfiles(options);
  }

  async upsertGroupMember(accountId: string, groupId: string, uid: string): Promise<void> {
    return this.users.upsertGroupMember(accountId, groupId, uid);
  }

  async getGroupMemberCount(accountId: string, groupId: string): Promise<number> {
    return this.users.getGroupMemberCount(accountId, groupId);
  }

  async listGroupMemberUids(accountId: string, groupId: string): Promise<string[]> {
    return this.users.listGroupMemberUids(accountId, groupId);
  }

  async listUidsNeedingProfileScrape(accountId: string, groupId: string, staleBefore: number): Promise<string[]> {
    return this.users.listUidsNeedingProfileScrape(accountId, groupId, staleBefore);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation: keywords
  // ═══════════════════════════════════════════════════════════════════════════

  async getEnabledKeywords(): Promise<string[]> {
    return this.keywords.getEnabledKeywords();
  }

  async recordKeywordHits(entries: Array<{
    accountId: string; groupId: string; messageId: string; keyword: string;
    messageTime?: number; senderUid?: string; senderName?: string;
  }>): Promise<Map<string, number>> {
    return this.keywords.recordKeywordHits(entries);
  }

  async upsertKeywordHitDelivery(entry: {
    hitId: number; botId: number; botLabel: string; source: string;
    targetCount: number; successCount: number; failureCount: number; lastError?: string;
  }): Promise<void> {
    return this.keywords.upsertKeywordHitDelivery(entry);
  }

  async listKeywordAlerts(): Promise<Array<{
    id: number; keyword: string; enabled: number; createdAt: number; updatedAt: number;
    hitCount: number; lastHitAt: number | null;
  }>> {
    return this.keywords.listKeywordAlerts();
  }

  async addKeywordAlert(keyword: string): Promise<{ id: number; keyword: string }> {
    return this.keywords.addKeywordAlert(keyword);
  }

  async deleteKeywordAlert(id: number): Promise<void> {
    return this.keywords.deleteKeywordAlert(id);
  }

  async setKeywordEnabled(id: number, enabled: boolean): Promise<void> {
    return this.keywords.setKeywordEnabled(id, enabled);
  }

  async getKeywordTimeSeries(
    keyword: string,
    period: 'daily' | 'weekly' | 'monthly',
    accountId?: string,
    groupId?: string,
  ): Promise<Array<{ label: string; count: number }>> {
    return this.keywords.getKeywordTimeSeries(keyword, period, accountId, groupId);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation: telegram
  // ═══════════════════════════════════════════════════════════════════════════

  async listEnabledTelegramBots(): Promise<Array<{
    id: number; label: string; botToken: string; enabled: number;
    proxyType: string; proxyHost: string; proxyPort: number;
    proxyUsername: string; proxyPassword: string;
  }>> {
    return this.telegram.listEnabledTelegramBots();
  }

  async listTelegramBots(): Promise<Array<{
    id: number; label: string; botToken: string; chatId: string; enabled: number;
    proxyType: string; proxyHost: string; proxyPort: number;
    proxyUsername: string; createdAt: number; updatedAt: number;
  }>> {
    return this.telegram.listTelegramBots();
  }

  async upsertTelegramBot(bot: {
    id?: number; label: string; botToken: string; chatId?: string; enabled?: boolean;
    proxyType?: string; proxyHost?: string; proxyPort?: number;
    proxyUsername?: string; proxyPassword?: string;
  }): Promise<{ id: number }> {
    return this.telegram.upsertTelegramBot(bot);
  }

  async getTelegramBotById(id: number): Promise<{
    id: number; label: string; botToken: string; chatId: string; enabled: number;
    proxyType: string; proxyHost: string; proxyPort: number;
    proxyUsername: string; proxyPassword: string;
    createdAt: number; updatedAt: number;
  } | undefined> {
    return this.telegram.getTelegramBotById(id);
  }

  async deleteTelegramBot(id: number): Promise<void> {
    return this.telegram.deleteTelegramBot(id);
  }

  async setTelegramBotEnabled(id: number, enabled: boolean): Promise<void> {
    return this.telegram.setTelegramBotEnabled(id, enabled);
  }

  async listEnabledTelegramRoutes(): Promise<Array<{
    id: number; botId: number; label: string; targetChats: string;
    keywords: string; messageTemplate: string;
    filterAccounts: string; filterGroups: string;
    filterSenderUids: string; filterSenderNames: string; commandManaged: number;
  }>> {
    return this.telegram.listEnabledTelegramRoutes();
  }

  async listTelegramRoutes(): Promise<Array<{
    id: number; botId: number; label: string; targetChats: string;
    keywords: string; messageTemplate: string; enabled: number;
    filterAccounts: string; filterGroups: string;
    filterSenderUids: string; filterSenderNames: string; commandManaged: number;
    createdAt: number; updatedAt: number;
  }>> {
    return this.telegram.listTelegramRoutes();
  }

  async createTelegramRoute(route: {
    botId: number; label: string; targetChats: string; keywords?: string;
    messageTemplate?: string; enabled?: boolean;
    filterAccounts?: string; filterGroups?: string;
    filterSenderUids?: string; filterSenderNames?: string; commandManaged?: boolean;
  }): Promise<{ id: number }> {
    return this.telegram.createTelegramRoute(route);
  }

  async updateTelegramRoute(route: {
    id: number; botId?: number; label?: string; targetChats?: string;
    keywords?: string; messageTemplate?: string; enabled?: boolean;
    filterAccounts?: string; filterGroups?: string;
    filterSenderUids?: string; filterSenderNames?: string; commandManaged?: boolean;
  }): Promise<void> {
    return this.telegram.updateTelegramRoute(route);
  }

  async deleteTelegramRoute(id: number): Promise<void> {
    return this.telegram.deleteTelegramRoute(id);
  }

  async getCommandManagedTelegramRoute(botId: number): Promise<{
    id: number; botId: number; keywords: string;
  } | undefined> {
    return this.telegram.getCommandManagedTelegramRoute(botId);
  }

  async ensureCommandManagedTelegramRoute(botId: number, label?: string): Promise<number> {
    return this.telegram.ensureCommandManagedTelegramRoute(botId, label);
  }

  async insertTelegramJobs(jobs: Array<{
    alertEventId: number; routeId: number; botId: number; targetChat: string;
    keywords: string[]; keywordHitIds: number[]; alertJson: string; template?: string;
  }>): Promise<void> {
    return this.telegram.insertTelegramJobs(jobs);
  }

  async claimTelegramJobs(limit: number): Promise<Array<{
    id: number; routeId: number | null; botId: number; targetChat: string;
    keywords: string[]; keywordHitIds: number[]; alertJson: string;
    template: string | null; attempts: number;
  }>> {
    return this.telegram.claimTelegramJobs(limit);
  }

  async markTelegramJobSent(id: number): Promise<void> {
    return this.telegram.markTelegramJobSent(id);
  }

  async markTelegramJobFailed(id: number, error: string, nextRetryDelaySec: number): Promise<void> {
    return this.telegram.markTelegramJobFailed(id, error, nextRetryDelaySec);
  }

  async markTelegramJobDead(id: number, error: string): Promise<void> {
    return this.telegram.markTelegramJobDead(id, error);
  }

  async cancelBotTelegramJobs(botId: number): Promise<void> {
    return this.telegram.cancelBotTelegramJobs(botId);
  }

  async listRecentTelegramJobs(limit: number): Promise<Array<{
    id: number; routeId: number | null; routeLabel: string | null;
    botId: number; botLabel: string | null; targetChat: string;
    status: string; attempts: number; lastError: string | null;
    createdAt: number; updatedAt: number; sentAt: number | null; alertJson: string;
  }>> {
    return this.telegram.listRecentTelegramJobs(limit);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation: alerts
  // ═══════════════════════════════════════════════════════════════════════════

  async insertAlertEvent(event: {
    accountId: string; groupId: string; messageId: string;
    source: string; payloadJson: string;
  }): Promise<void> {
    return this.alerts.insertAlertEvent(event);
  }

  async backfillAlertEventsFromMessages(limit: number): Promise<number> {
    return this.alerts.backfillAlertEventsFromMessages(limit);
  }

  async claimPendingAlertEvents(limit: number): Promise<Array<{
    id: number; accountId: string; groupId: string; messageId: string;
    source: string; payloadJson: string;
  }>> {
    return this.alerts.claimPendingAlertEvents(limit);
  }

  async markAlertEventDone(id: number): Promise<void> {
    return this.alerts.markAlertEventDone(id);
  }

  async markAlertEventDead(id: number, error: string): Promise<void> {
    return this.alerts.markAlertEventDead(id, error);
  }
}
