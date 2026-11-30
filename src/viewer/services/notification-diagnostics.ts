import type { ChatDatabase } from '../../db/index.js';
import { isRecord } from '../../utils/helpers.js';
import { buildOverview } from '../../notify/stats.js';
import { apiPage } from './api-pagination.js';
import { ApiRequestError } from './api-errors.js';
import { isWorkerHeartbeatOnline } from './crawler-health.js';
import type { NotificationQuery } from '../contracts/notification-diagnostics.js';
import type { ChatStatsRow, KeywordStatsRow, RuleStatsRow } from '../../db/repo/rules.js';
import type { WorkerHeartbeatRecord } from '../../db/types.js';

type PushJob = Awaited<ReturnType<ChatDatabase['rules']['listRecentPushJobs']>>[number];
/** Only fixed categories leave the server; provider exception strings stay private. */
function failureCategory(message: string | null): string | null {
  if (!message) return null;
  if (/429|too many|rate.?limit|retry.?after/iu.test(message)) return 'rate_limited';
  if (/401|unauthori[sz]ed|invalid.{0,12}token/iu.test(message)) return 'authentication';
  if (/403|forbidden|permission|not enough rights/iu.test(message)) return 'permission';
  if (
    /chat not found|channel not found|unknown channel|bot.{0,15}blocked|user.{0,15}deactivated/iu.test(
      message,
    )
  )
    return 'target_unavailable';
  if (/uncertain|unknown.{0,10}delivery/iu.test(message)) return 'delivery_uncertain';
  if (/timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|network|fetch failed/iu.test(message)) return 'network';
  return 'provider_error';
}
export function presentPushOutcome(job: PushJob) {
  return {
    id: job.id,
    ruleId: job.ruleId,
    destinationId: job.destinationId,
    platform: job.platform,
    channelConfigId: job.channelConfigId,
    targetChat: job.targetChat,
    status: job.status,
    attempts: job.attempts,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    sentAt: job.sentAt,
    failureCategory: failureCategory(job.lastError),
  };
}

export class NotificationDiagnostics {
  constructor(private readonly db: ChatDatabase) {}

  private async filters(ownerUserId: string, query: NotificationQuery) {
    if (query.channelId !== undefined && !query.platform)
      throw new ApiRequestError('PLATFORM_REQUIRED', 'platform is required with channelId');
    if (query.channelId !== undefined) {
      const owned: Awaited<
        | ReturnType<typeof this.db.telegram.getTelegramBotById>
        | ReturnType<typeof this.db.discord.getDiscordConfigById>
      > =
        query.platform === 'telegram'
          ? await this.db.telegram.getTelegramBotById(query.channelId, ownerUserId)
          : await this.db.discord.getDiscordConfigById(query.channelId, ownerUserId);
      if (!owned)
        throw new ApiRequestError('NOTIFICATION_CHANNEL_NOT_FOUND', 'Notification channel not found', 404);
    }
    const to: number = query.to ?? (await this.db.groups.currentEpoch());
    const from: number = query.from ?? Math.max(0, to - 86400);
    if (from > to || to - from > 31 * 86400)
      throw new ApiRequestError(
        'INVALID_RANGE',
        'from/to must be ordered epoch seconds spanning at most 31 days',
      );
    return { ownerUserId, platform: query.platform, channelConfigId: query.channelId, from, to };
  }

  async channels(ownerUserId: string, query: NotificationQuery) {
    const now: number = await this.db.groups.currentEpoch();
    const [telegram, discord, beats]: [
      Awaited<ReturnType<typeof this.db.telegram.listTelegramBots>>,
      Awaited<ReturnType<typeof this.db.discord.listDiscordConfigs>>,
      Awaited<ReturnType<typeof this.db.heartbeats.listHeartbeats>>,
    ] = await Promise.all([
      query.platform === 'discord' ? [] : this.db.telegram.listTelegramBots(ownerUserId),
      query.platform === 'telegram' ? [] : this.db.discord.listDiscordConfigs(ownerUserId),
      this.db.heartbeats.listHeartbeats(),
    ]);
    const rows: {
      id: number;
      platform: string;
      label: string;
      enabled: boolean;
      credentialConfigured: boolean;
      proxyConfigured: boolean;
      pollerState: string;
      lastBeatAt: number | null;
      lastPollOkAt: number | null;
      consecutiveFailures: number;
      nextRetryAt: number | null;
    }[] = [
      ...telegram.map((bot) => {
        const heartbeat: WorkerHeartbeatRecord | undefined = beats.find(
          (beat) => beat.workerKey === `telegram-bot:${bot.id}` && beat.owner === ownerUserId,
        );
        const counters: Record<string, unknown> = isRecord(heartbeat?.countersJson)
          ? heartbeat.countersJson
          : {};
        return {
          id: bot.id,
          platform: 'telegram',
          label: bot.label,
          enabled: bot.enabled === 1,
          credentialConfigured: Boolean(bot.botToken),
          proxyConfigured: Boolean(bot.proxyType && bot.proxyHost),
          pollerState: !bot.enabled
            ? 'disabled'
            : !heartbeat
              ? 'unknown'
              : !isWorkerHeartbeatOnline(heartbeat.lastBeatAt, now)
                ? 'offline'
                : heartbeat.sessionStatus === 'degraded'
                  ? 'degraded'
                  : heartbeat.sessionStatus === 'active'
                    ? 'active'
                    : 'unknown',
          lastBeatAt: heartbeat?.lastBeatAt ?? null,
          lastPollOkAt: heartbeat?.lastPollOkAt ?? null,
          consecutiveFailures:
            typeof counters.consecutiveFailures === 'number' &&
            Number.isSafeInteger(counters.consecutiveFailures) &&
            counters.consecutiveFailures >= 0
              ? counters.consecutiveFailures
              : 0,
          nextRetryAt:
            typeof counters.nextRetryAt === 'number' && Number.isSafeInteger(counters.nextRetryAt)
              ? Math.floor(counters.nextRetryAt / 1000)
              : null,
        };
      }),
      ...discord.map((config) => ({
        id: config.id,
        platform: 'discord',
        label: config.label,
        enabled: config.enabled === 1,
        credentialConfigured: Boolean(config.botToken),
        proxyConfigured: Boolean(config.proxyType && config.proxyHost),
        pollerState: config.enabled ? 'unknown' : 'disabled',
        lastBeatAt: null,
        lastPollOkAt: null,
        consecutiveFailures: 0,
        nextRetryAt: null,
      })),
    ].sort((a, b) => a.platform.localeCompare(b.platform) || a.id - b.id);
    const offset: number = query.offset ?? 0;
    return { now, ...apiPage('channels', rows.slice(offset, offset + (query.limit ?? 20) + 1), query) };
  }

  async stats(ownerUserId: string, query: NotificationQuery) {
    const filters: Awaited<ReturnType<typeof this.filters>> = await this.filters(ownerUserId, query);
    const [chats, rules, keywords]: [ChatStatsRow[], RuleStatsRow[], KeywordStatsRow[]] = await Promise.all([
      this.db.rules.listChatStats(filters),
      this.db.rules.listRuleStats(filters),
      this.db.rules.listKeywordStats(filters),
    ]);
    const overview: ReturnType<typeof buildOverview> = buildOverview({ chats, rules, keywords });
    return {
      from: filters.from,
      to: filters.to,
      totals: {
        ...overview.totals,
        successRate: overview.totals.pushCount ? overview.totals.successRate : null,
      },
      channels: overview.channels
        .slice(0, 100)
        .map((row) => ({ ...row, successRate: row.pushCount ? row.successRate : null })),
      channelsTruncated: overview.channels.length > 100,
    };
  }

  async jobs(ownerUserId: string, query: NotificationQuery) {
    const filters: Awaited<ReturnType<typeof this.filters>> = await this.filters(ownerUserId, query);
    const rows: Awaited<ReturnType<typeof this.db.rules.listRecentPushJobs>> =
      await this.db.rules.listRecentPushJobs({
        ...filters,
        status: query.status,
        limit: (query.limit ?? 20) + 1,
        offset: query.offset ?? 0,
      });
    return { from: filters.from, to: filters.to, ...apiPage('jobs', rows.map(presentPushOutcome), query) };
  }
}
