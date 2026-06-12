import type { ChatDatabase } from '../db/index.js';
import type { Logger } from '../logger.js';
import type { WeiboMessage } from '../weibo/api.js';
import { sendTelegramAlert, type ProxyConfig } from './telegram-notifier.js';

export interface TelegramAlertGroup {
  accountId: string;
  id: string;
  name: string;
}

interface CachedBot {
  id: number;
  label: string;
  botToken: string;
  chatId: string;
  targetChats: string;
  keywords: string;
  messageTemplate: string;
  proxy?: ProxyConfig;
  filterAccounts: string;
  filterGroups: string;
}

interface PreparedDelivery {
  bot: CachedBot;
  keywords: string[];
  source: string;
  targets: string[];
}

function parseDelimitedList(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function matchKeywords(content: string, keywords: Iterable<string>): string[] {
  const matched: string[] = [];
  const lowerContent = content.toLowerCase();
  for (const keyword of keywords) {
    if (lowerContent.includes(keyword.toLowerCase())) matched.push(keyword);
  }
  return matched;
}

function sourceForMatch(globalMatched: boolean, botMatched: boolean): string {
  if (globalMatched && botMatched) return 'global+bot';
  if (globalMatched) return 'global';
  return 'bot';
}

export class TelegramAlertService {
  private keywordCache: Set<string> = new Set();
  private keywordCacheRefreshedAt = 0;
  private tgBots: CachedBot[] = [];
  private tgConfigRefreshedAt = 0;

  constructor(private readonly log: Logger) {}

  async handlePersistedMessages(
    db: ChatDatabase,
    group: TelegramAlertGroup,
    messages: WeiboMessage[],
    changedCount: number,
    insertedMessageIds: Set<string>,
  ): Promise<void> {
    if (changedCount <= 0) return;

    await Promise.all([this.refreshTelegramConfig(db), this.refreshKeywordCache(db)]);
    if (this.tgBots.length === 0 || insertedMessageIds.size === 0) return;

    for (const msg of messages) {
      const messageId = String(msg.mid ?? msg.id ?? '');
      if (!messageId || !insertedMessageIds.has(messageId)) continue;

      const content = String(msg.content || '');
      if (!content) continue;

      const fromUser = msg.from_user as Record<string, unknown> | undefined;
      const senderUid = String(msg.from_uid ?? fromUser?.idstr ?? fromUser?.id ?? '');
      const senderName = String(fromUser?.screen_name ?? fromUser?.name ?? msg.from_uid ?? '');
      const messageTime = typeof msg.time === 'number' ? msg.time : undefined;
      const prepared = this.prepareDeliveries(group, content);
      const hitKeywords = [...new Set(prepared.flatMap((item) => item.keywords))];
      if (hitKeywords.length === 0) continue;

      const hitIds = await db.recordKeywordHits(hitKeywords.map((keyword) => ({
        accountId: group.accountId,
        groupId: group.id,
        messageId,
        keyword,
        messageTime,
        senderUid: senderUid || undefined,
        senderName: senderName || undefined,
      })));

      let attempted = 0;
      let succeeded = 0;
      let failed = 0;

      for (const delivery of prepared) {
        this.log.info({
          messageId,
          botLabel: delivery.bot.label,
          matchedKeywords: delivery.keywords,
          source: delivery.source,
          targetCount: delivery.targets.length,
          senderName,
          groupName: group.name,
        }, 'telegram alert matched');

        const results = await Promise.all(delivery.targets.map((target) =>
          sendTelegramAlert(delivery.bot.botToken, target, {
            matchedKeywords: delivery.keywords,
            senderName,
            content,
            groupName: group.name,
            messageTime: messageTime ?? Math.floor(Date.now() / 1000),
          }, delivery.bot.proxy, delivery.bot.messageTemplate, {
            botLabel: delivery.bot.label,
            target,
            messageId,
          }),
        ));

        attempted += results.length;
        const successCount = results.filter((result) => result.ok).length;
        const failureCount = results.length - successCount;
        const lastError = results.findLast((result) => !result.ok)?.description;
        succeeded += successCount;
        failed += failureCount;

        for (const keyword of delivery.keywords) {
          const hitId = hitIds.get(`${messageId}\0${keyword}`);
          if (!hitId) continue;
          await db.upsertKeywordHitDelivery({
            hitId,
            botId: delivery.bot.id,
            botLabel: delivery.bot.label,
            source: delivery.source,
            targetCount: results.length,
            successCount,
            failureCount,
            lastError,
          });
        }
      }

      this.log.info({
        messageId,
        groupName: group.name,
        senderName,
        attempted,
        succeeded,
        failed,
      }, 'telegram alert batch finished');
    }
  }

  private prepareDeliveries(group: TelegramAlertGroup, content: string): PreparedDelivery[] {
    const prepared: PreparedDelivery[] = [];

    for (const bot of this.tgBots) {
      if (bot.filterAccounts) {
        const allowed = bot.filterAccounts.split(',').map((s) => s.trim()).filter(Boolean);
        if (allowed.length > 0 && !allowed.includes(group.accountId)) continue;
      }
      if (bot.filterGroups) {
        const allowed = bot.filterGroups.split(',').map((s) => s.trim()).filter(Boolean);
        if (allowed.length > 0 && !allowed.includes(group.name)) continue;
      }

      const botKeywords = parseDelimitedList(bot.keywords);
      const matchedGlobalKeywords = matchKeywords(content, this.keywordCache);
      const matchedBotKeywords = matchKeywords(content, botKeywords);
      const matchedKeywords = [...new Set([...matchedGlobalKeywords, ...matchedBotKeywords])];
      if (matchedKeywords.length === 0) continue;

      const targets = parseDelimitedList(bot.targetChats || bot.chatId);
      if (targets.length === 0) continue;

      prepared.push({
        bot,
        keywords: matchedKeywords,
        source: sourceForMatch(matchedGlobalKeywords.length > 0, matchedBotKeywords.length > 0),
        targets,
      });
    }

    return prepared;
  }

  private async refreshKeywordCache(db: ChatDatabase): Promise<void> {
    const now = Date.now();
    if (now - this.keywordCacheRefreshedAt < 60_000) return;
    try {
      const keywords = await db.getEnabledKeywords();
      this.keywordCache = new Set(keywords);
      this.keywordCacheRefreshedAt = now;
    } catch (error) {
      this.log.warn({ err: error instanceof Error ? error.message : String(error) }, 'keyword cache refresh failed');
    }
  }

  private async refreshTelegramConfig(db: ChatDatabase): Promise<void> {
    const now = Date.now();
    if (now - this.tgConfigRefreshedAt < 60_000) return;
    try {
      const bots = await db.listEnabledTelegramBots();
      this.tgBots = bots.map((b) => {
        const proxy: ProxyConfig | undefined =
          (b.proxyType === 'http' || b.proxyType === 'socks5') && b.proxyHost && b.proxyPort
            ? {
                type: b.proxyType,
                host: b.proxyHost,
                port: b.proxyPort,
                username: b.proxyUsername || undefined,
                password: b.proxyPassword || undefined,
              }
            : undefined;
        return {
          id: b.id,
          label: b.label,
          botToken: b.botToken,
          chatId: b.chatId,
          targetChats: b.targetChats,
          keywords: b.keywords,
          messageTemplate: b.messageTemplate,
          proxy,
          filterAccounts: b.filterAccounts,
          filterGroups: b.filterGroups,
        };
      });
      this.tgConfigRefreshedAt = now;
    } catch (error) {
      this.log.warn({ err: error instanceof Error ? error.message : String(error) }, 'telegram config refresh failed');
    }
  }
}
