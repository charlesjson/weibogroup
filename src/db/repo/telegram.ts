import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  telegramBots,
  telegramJobs,
  telegramRoutes,
} from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';

export class TelegramRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  // ── Bots ──────────────────────────────────────────────────────────────────

  async listEnabledTelegramBots(): Promise<Array<{
    id: number; label: string; botToken: string; chatId: string; adminChatIds: string; enabled: number;
    proxyType: string; proxyHost: string; proxyPort: number;
    proxyUsername: string; proxyPassword: string;
    apiRoot: string; defaultTarget: string; remarks: string;
  }>> {
    return this.db
      .select({
        id: telegramBots.id, label: telegramBots.label,
        botToken: telegramBots.botToken, chatId: telegramBots.chatId,
        adminChatIds: telegramBots.adminChatIds, enabled: telegramBots.enabled,
        proxyType: telegramBots.proxyType, proxyHost: telegramBots.proxyHost,
        proxyPort: telegramBots.proxyPort,
        proxyUsername: telegramBots.proxyUsername, proxyPassword: telegramBots.proxyPassword,
        apiRoot: telegramBots.apiRoot, defaultTarget: telegramBots.defaultTarget,
        remarks: telegramBots.remarks,
      })
      .from(telegramBots)
      .where(eq(telegramBots.enabled, 1))
      .execute();
  }

  /** Routes belonging to one bot (all states), for Telegram /routes /mute commands. */
  async listTelegramRoutesForBot(botId: number): Promise<Array<{
    id: number; label: string; enabled: number; keywords: string; targetChats: string;
    messageTemplate: string; filterAccounts: string; filterGroups: string;
    filterSenderUids: string; filterSenderNames: string; commandManaged: number;
  }>> {
    return this.db
      .select({
        id: telegramRoutes.id, label: telegramRoutes.label, enabled: telegramRoutes.enabled,
        keywords: telegramRoutes.keywords, targetChats: telegramRoutes.targetChats,
        messageTemplate: telegramRoutes.messageTemplate,
        filterAccounts: telegramRoutes.filterAccounts,
        filterGroups: telegramRoutes.filterGroups,
        filterSenderUids: telegramRoutes.filterSenderUids,
        filterSenderNames: telegramRoutes.filterSenderNames,
        commandManaged: telegramRoutes.commandManaged,
      })
      .from(telegramRoutes)
      .where(eq(telegramRoutes.botId, botId))
      .orderBy(asc(telegramRoutes.createdAt))
      .execute();
  }

  /** Enable/disable a single route (Telegram /mute /unmute); marks it command-managed. */
  async setTelegramRouteEnabled(id: number, enabled: boolean): Promise<void> {
    await this.db
      .update(telegramRoutes)
      .set({ enabled: enabled ? 1 : 0, commandManaged: 1, updatedAt: nowEpochSql })
      .where(eq(telegramRoutes.id, id))
      .execute();
  }

  async listTelegramBots(): Promise<Array<{
    id: number; label: string; botToken: string; chatId: string; adminChatIds: string; enabled: number;
    proxyType: string; proxyHost: string; proxyPort: number;
    proxyUsername: string; apiRoot: string; defaultTarget: string; remarks: string;
    createdAt: number; updatedAt: number;
  }>> {
    return this.db
      .select({
        id: telegramBots.id, label: telegramBots.label,
        botToken: telegramBots.botToken, chatId: telegramBots.chatId,
        adminChatIds: telegramBots.adminChatIds, enabled: telegramBots.enabled,
        proxyType: telegramBots.proxyType, proxyHost: telegramBots.proxyHost,
        proxyPort: telegramBots.proxyPort, proxyUsername: telegramBots.proxyUsername,
        apiRoot: telegramBots.apiRoot, defaultTarget: telegramBots.defaultTarget,
        remarks: telegramBots.remarks,
        createdAt: telegramBots.createdAt, updatedAt: telegramBots.updatedAt,
      })
      .from(telegramBots)
      .orderBy(asc(telegramBots.createdAt))
      .execute();
  }

  async upsertTelegramBot(bot: {
    id?: number; label: string; botToken: string; chatId?: string; adminChatIds?: string; enabled?: boolean;
    proxyType?: string; proxyHost?: string; proxyPort?: number;
    proxyUsername?: string; proxyPassword?: string;
    apiRoot?: string; defaultTarget?: string; remarks?: string;
  }): Promise<{ id: number }> {
    const now = nowEpochSql;
    if (bot.id != null) {
      const update: Record<string, unknown> = { label: bot.label, updatedAt: now };
      if (bot.botToken) update.botToken = bot.botToken;
      if (bot.chatId !== undefined) update.chatId = bot.chatId;
      if (bot.adminChatIds !== undefined) update.adminChatIds = bot.adminChatIds;
      if (bot.enabled !== undefined) update.enabled = bot.enabled ? 1 : 0;
      if (bot.proxyType !== undefined) update.proxyType = bot.proxyType;
      if (bot.proxyHost !== undefined) update.proxyHost = bot.proxyHost;
      if (bot.proxyPort !== undefined) update.proxyPort = bot.proxyPort;
      if (bot.proxyUsername !== undefined) update.proxyUsername = bot.proxyUsername;
      if (bot.proxyPassword !== undefined) update.proxyPassword = bot.proxyPassword;
      if (bot.apiRoot !== undefined) update.apiRoot = bot.apiRoot;
      if (bot.defaultTarget !== undefined) update.defaultTarget = bot.defaultTarget;
      if (bot.remarks !== undefined) update.remarks = bot.remarks;
      await this.db.update(telegramBots).set(update).where(eq(telegramBots.id, bot.id)).execute();
      return { id: bot.id };
    }
    const result = await this.db
      .insert(telegramBots)
      .values({
        label: bot.label, botToken: bot.botToken,
        chatId: bot.chatId || '', adminChatIds: bot.adminChatIds || '',
        enabled: bot.enabled === false ? 0 : 1,
        proxyType: bot.proxyType || '', proxyHost: bot.proxyHost || '',
        proxyPort: bot.proxyPort || 0,
        proxyUsername: bot.proxyUsername || '', proxyPassword: bot.proxyPassword || '',
        apiRoot: bot.apiRoot || '', defaultTarget: bot.defaultTarget || '',
        remarks: bot.remarks || '',
        targetChats: '', keywords: '', messageTemplate: '',
        filterAccounts: '', filterGroups: '',
        createdAt: now, updatedAt: now,
      })
      .returning({ id: telegramBots.id })
      .execute();
    return result[0];
  }

  async getTelegramBotById(id: number): Promise<{
    id: number; label: string; botToken: string; chatId: string; enabled: number;
    proxyType: string; proxyHost: string; proxyPort: number;
    proxyUsername: string; proxyPassword: string;
    apiRoot: string; defaultTarget: string; remarks: string;
    createdAt: number; updatedAt: number;
  } | undefined> {
    const rows = await this.db
      .select({
        id: telegramBots.id, label: telegramBots.label,
        botToken: telegramBots.botToken, chatId: telegramBots.chatId,
        enabled: telegramBots.enabled,
        proxyType: telegramBots.proxyType, proxyHost: telegramBots.proxyHost,
        proxyPort: telegramBots.proxyPort, proxyUsername: telegramBots.proxyUsername,
        proxyPassword: telegramBots.proxyPassword,
        apiRoot: telegramBots.apiRoot, defaultTarget: telegramBots.defaultTarget,
        remarks: telegramBots.remarks,
        createdAt: telegramBots.createdAt, updatedAt: telegramBots.updatedAt,
      })
      .from(telegramBots)
      .where(eq(telegramBots.id, id))
      .execute();
    return rows[0];
  }

  async deleteTelegramBot(id: number): Promise<void> {
    await this.db.delete(telegramBots).where(eq(telegramBots.id, id)).execute();
  }

  async setTelegramBotEnabled(id: number, enabled: boolean): Promise<void> {
    await this.db
      .update(telegramBots)
      .set({ enabled: enabled ? 1 : 0, updatedAt: nowEpochSql })
      .where(eq(telegramBots.id, id))
      .execute();
  }

  // ── Routes ────────────────────────────────────────────────────────────────

  async listEnabledTelegramRoutes(): Promise<Array<{
    id: number; botId: number; label: string; targetChats: string;
    keywords: string; messageTemplate: string;
    filterAccounts: string; filterGroups: string;
    filterSenderUids: string; filterSenderNames: string; commandManaged: number;
  }>> {
    return this.db
      .select({
        id: telegramRoutes.id, botId: telegramRoutes.botId, label: telegramRoutes.label,
        targetChats: telegramRoutes.targetChats, keywords: telegramRoutes.keywords,
        messageTemplate: telegramRoutes.messageTemplate,
        filterAccounts: telegramRoutes.filterAccounts, filterGroups: telegramRoutes.filterGroups,
        filterSenderUids: telegramRoutes.filterSenderUids,
        filterSenderNames: telegramRoutes.filterSenderNames,
        commandManaged: telegramRoutes.commandManaged,
      })
      .from(telegramRoutes)
      .innerJoin(telegramBots, eq(telegramBots.id, telegramRoutes.botId))
      .where(and(eq(telegramRoutes.enabled, 1), eq(telegramBots.enabled, 1)))
      .orderBy(asc(telegramRoutes.createdAt))
      .execute();
  }

  async listTelegramRoutes(): Promise<Array<{
    id: number; botId: number; label: string; targetChats: string;
    keywords: string; messageTemplate: string; enabled: number;
    filterAccounts: string; filterGroups: string;
    filterSenderUids: string; filterSenderNames: string; commandManaged: number;
    createdAt: number; updatedAt: number;
  }>> {
    return this.db
      .select({
        id: telegramRoutes.id, botId: telegramRoutes.botId, label: telegramRoutes.label,
        targetChats: telegramRoutes.targetChats, keywords: telegramRoutes.keywords,
        messageTemplate: telegramRoutes.messageTemplate, enabled: telegramRoutes.enabled,
        filterAccounts: telegramRoutes.filterAccounts, filterGroups: telegramRoutes.filterGroups,
        filterSenderUids: telegramRoutes.filterSenderUids,
        filterSenderNames: telegramRoutes.filterSenderNames,
        commandManaged: telegramRoutes.commandManaged,
        createdAt: telegramRoutes.createdAt, updatedAt: telegramRoutes.updatedAt,
      })
      .from(telegramRoutes)
      .orderBy(asc(telegramRoutes.createdAt))
      .execute();
  }

  async createTelegramRoute(route: {
    botId: number; label: string; targetChats: string; keywords?: string;
    messageTemplate?: string; enabled?: boolean;
    filterAccounts?: string; filterGroups?: string;
    filterSenderUids?: string; filterSenderNames?: string; commandManaged?: boolean;
  }): Promise<{ id: number }> {
    const result = await this.db
      .insert(telegramRoutes)
      .values({
        botId: route.botId, label: route.label, targetChats: route.targetChats,
        keywords: route.keywords || '', messageTemplate: route.messageTemplate || '',
        enabled: route.enabled === false ? 0 : 1,
        filterAccounts: route.filterAccounts || '', filterGroups: route.filterGroups || '',
        filterSenderUids: route.filterSenderUids || '', filterSenderNames: route.filterSenderNames || '',
        commandManaged: route.commandManaged ? 1 : 0,
        createdAt: nowEpochSql, updatedAt: nowEpochSql,
      })
      .returning({ id: telegramRoutes.id })
      .execute();
    return result[0];
  }

  async updateTelegramRoute(route: {
    id: number; botId?: number; label?: string; targetChats?: string;
    keywords?: string; messageTemplate?: string; enabled?: boolean;
    filterAccounts?: string; filterGroups?: string;
    filterSenderUids?: string; filterSenderNames?: string; commandManaged?: boolean;
  }): Promise<void> {
    const update: Record<string, unknown> = { updatedAt: nowEpochSql };
    if (route.botId !== undefined) update.botId = route.botId;
    if (route.label !== undefined) update.label = route.label;
    if (route.targetChats !== undefined) update.targetChats = route.targetChats;
    if (route.keywords !== undefined) update.keywords = route.keywords;
    if (route.messageTemplate !== undefined) update.messageTemplate = route.messageTemplate;
    if (route.enabled !== undefined) update.enabled = route.enabled ? 1 : 0;
    if (route.filterAccounts !== undefined) update.filterAccounts = route.filterAccounts;
    if (route.filterGroups !== undefined) update.filterGroups = route.filterGroups;
    if (route.filterSenderUids !== undefined) update.filterSenderUids = route.filterSenderUids;
    if (route.filterSenderNames !== undefined) update.filterSenderNames = route.filterSenderNames;
    if (route.commandManaged !== undefined) update.commandManaged = route.commandManaged ? 1 : 0;
    await this.db.update(telegramRoutes).set(update).where(eq(telegramRoutes.id, route.id)).execute();
  }

  async deleteTelegramRoute(id: number): Promise<void> {
    await this.db.delete(telegramRoutes).where(eq(telegramRoutes.id, id)).execute();
  }

  async getCommandManagedTelegramRoute(botId: number): Promise<{
    id: number; botId: number; keywords: string;
  } | undefined> {
    const rows = await this.db
      .select({
        id: telegramRoutes.id, botId: telegramRoutes.botId,
        keywords: telegramRoutes.keywords,
      })
      .from(telegramRoutes)
      .where(and(eq(telegramRoutes.botId, botId), eq(telegramRoutes.commandManaged, 1)))
      .orderBy(asc(telegramRoutes.createdAt))
      .limit(1)
      .execute();
    return rows[0];
  }

  async ensureCommandManagedTelegramRoute(botId: number, label = '默认规则'): Promise<number> {
    const existing = await this.getCommandManagedTelegramRoute(botId);
    if (existing) return existing.id;
    const result = await this.createTelegramRoute({
      botId, label, targetChats: '', commandManaged: true,
    });
    return result.id;
  }

  // ── Telegram Jobs ─────────────────────────────────────────────────────────

  async insertTelegramJobs(jobs: Array<{
    alertEventId: number; routeId: number; botId: number; targetChat: string;
    keywords: string[]; keywordHitIds: number[]; alertJson: string; template?: string;
  }>): Promise<void> {
    if (jobs.length === 0) return;
    const now = nowEpochSql;
    await this.db
      .insert(telegramJobs)
      .values(
        jobs.map((j) => ({
          alertEventId: j.alertEventId, routeId: j.routeId, botId: j.botId,
          targetChat: j.targetChat, keywords: j.keywords,
          keywordHitIds: j.keywordHitIds, alertJson: j.alertJson,
          template: j.template,
          status: 'queued', attempts: 0,
          createdAt: now, updatedAt: now,
        })),
      )
      .onConflictDoNothing({
        target: [telegramJobs.alertEventId, telegramJobs.routeId, telegramJobs.targetChat],
      })
      .execute();
  }

  async claimTelegramJobs(limit: number): Promise<Array<{
    id: number; routeId: number | null; botId: number; targetChat: string;
    keywords: string[]; keywordHitIds: number[]; alertJson: string;
    template: string | null; attempts: number;
  }>> {
    const staleEpoch = sql`${nowEpochSql} - 900`;
    const claimed = await this.db
      .update(telegramJobs)
      .set({ status: 'sending', claimedAt: nowEpochSql })
      .where(
        sql`id IN (
          SELECT id FROM ${telegramJobs}
          WHERE (
              status IN ('queued', 'failed')
              AND (next_retry_at IS NULL OR next_retry_at <= ${nowEpochSql})
            )
             OR (
              status = 'sending'
              AND claimed_at IS NOT NULL
              AND claimed_at <= ${staleEpoch}
            )
          ORDER BY created_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )`,
      )
      .returning({
        id: telegramJobs.id, routeId: telegramJobs.routeId, botId: telegramJobs.botId,
        targetChat: telegramJobs.targetChat, keywords: telegramJobs.keywords,
        keywordHitIds: telegramJobs.keywordHitIds, alertJson: telegramJobs.alertJson,
        template: telegramJobs.template, attempts: telegramJobs.attempts,
      })
      .execute();
    return claimed;
  }

  async markTelegramJobSent(id: number): Promise<void> {
    await this.db
      .update(telegramJobs)
      .set({ status: 'sent', sentAt: nowEpochSql, nextRetryAt: null, lastError: null, updatedAt: nowEpochSql })
      .where(eq(telegramJobs.id, id))
      .execute();
  }

  async markTelegramJobFailed(id: number, error: string, nextRetryDelaySec: number): Promise<void> {
    const now = nowEpochSql;
    await this.db
      .update(telegramJobs)
      .set({
        status: 'failed',
        attempts: sql`${telegramJobs.attempts} + 1`,
        nextRetryAt: sql`${now} + ${nextRetryDelaySec}`,
        lastError: error,
        updatedAt: now,
      })
      .where(eq(telegramJobs.id, id))
      .execute();
  }

  async markTelegramJobDead(id: number, error: string): Promise<void> {
    await this.db
      .update(telegramJobs)
      .set({ status: 'dead', lastError: error, updatedAt: nowEpochSql })
      .where(eq(telegramJobs.id, id))
      .execute();
  }

  async cancelBotTelegramJobs(botId: number): Promise<void> {
    await this.db
      .update(telegramJobs)
      .set({ status: 'cancelled', updatedAt: nowEpochSql })
      .where(and(eq(telegramJobs.botId, botId), sql`status IN ('queued', 'failed')`))
      .execute();
  }

  async listRecentTelegramJobs(limit: number): Promise<Array<{
    id: number; routeId: number | null; routeLabel: string | null;
    botId: number; botLabel: string | null; targetChat: string;
    status: string; attempts: number; lastError: string | null;
    createdAt: number; updatedAt: number; sentAt: number | null; alertJson: string;
  }>> {
    return this.db
      .select({
        id: telegramJobs.id, routeId: telegramJobs.routeId,
        routeLabel: telegramRoutes.label, botId: telegramJobs.botId,
        botLabel: telegramBots.label, targetChat: telegramJobs.targetChat,
        status: telegramJobs.status, attempts: telegramJobs.attempts,
        lastError: telegramJobs.lastError,
        createdAt: telegramJobs.createdAt, updatedAt: telegramJobs.updatedAt,
        sentAt: telegramJobs.sentAt, alertJson: telegramJobs.alertJson,
      })
      .from(telegramJobs)
      .leftJoin(telegramRoutes, eq(telegramRoutes.id, telegramJobs.routeId))
      .leftJoin(telegramBots, eq(telegramBots.id, telegramJobs.botId))
      .orderBy(desc(telegramJobs.createdAt), desc(telegramJobs.id))
      .limit(limit)
      .execute();
  }
}
