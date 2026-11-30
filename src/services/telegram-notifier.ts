import { Telegram } from 'telegraf';
import type { Agent } from 'node:https';
import type { SupportedLocale } from '../i18n/locale.js';
import { rootLogger } from '../logger.js';
import { renderTelegramAlert } from '../notify/render.js';
import { isRecord } from '../utils/helpers.js';
import { createAgent, type ProxyConfig } from './telegram/proxy.js';
import type { ChatFromGetChat, UserFromGetMe } from '@telegraf/types';

export type { ProxyConfig } from './telegram/proxy.js';

export interface TelegramAlert {
  matchedKeywords: string[];
  senderName: string;
  content: string;
  groupName: string;
  messageTime: number;
}

export interface TelegramDeliveryContext {
  botLabel?: string;
  target: string;
  messageId?: string;
}

export interface TelegramValidationResult {
  ok: boolean;
  reason?: 'token' | 'network';
  error?: string;
  botUsername?: string;
  botName?: string;
}

export interface TelegramSendResult {
  ok: boolean;
  errorCode?: number;
  description?: string;
}

export interface TelegramChatMetadata {
  chatType: string;
  displayName: string;
  username: string;
}

// Cache Telegram instances keyed by botToken to avoid creating new
// HTTP agents per alert (which would leak connections under high volume).
interface CachedTelegramClient {
  client: Telegram;
  agent?: Agent;
}

const telegramCache = new Map<string, CachedTelegramClient>();
const TELEGRAM_CLIENT_CACHE_LIMIT = 64 satisfies number;
const TELEGRAM_REQUEST_TIMEOUT_MS = 30_000 satisfies number;

function getTelegramClient(botToken: string, proxy?: ProxyConfig, apiRoot?: string): Telegram {
  const cacheKey: string = JSON.stringify({
    botToken,
    apiRoot: apiRoot?.trim() || '',
    proxy: proxy
      ? {
          type: proxy.type,
          host: proxy.host,
          port: proxy.port,
          username: proxy.username ?? '',
          password: proxy.password ?? '',
        }
      : null,
  });
  const cached: CachedTelegramClient | undefined = telegramCache.get(cacheKey);
  if (cached) {
    telegramCache.delete(cacheKey);
    telegramCache.set(cacheKey, cached);
    return cached.client;
  }
  const agent: Agent | undefined = proxy ? createAgent(proxy) : undefined;
  const opts: NonNullable<ConstructorParameters<typeof Telegram>[1]> = {};
  if (agent) opts.agent = agent;
  if (apiRoot?.trim()) opts.apiRoot = apiRoot.trim();
  const tg: Telegram = new Telegram(botToken, opts);
  telegramCache.set(cacheKey, { client: tg, agent });
  while (telegramCache.size > TELEGRAM_CLIENT_CACHE_LIMIT) {
    const oldestKey = telegramCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldest: CachedTelegramClient | undefined = telegramCache.get(oldestKey);
    telegramCache.delete(oldestKey);
    // Let any request already using this client reach its own 30-second
    // deadline before closing pooled proxy sockets.
    if (oldest?.agent) {
      const retireTimer: ReturnType<typeof setTimeout> = setTimeout(
        () => oldest.agent?.destroy(),
        TELEGRAM_REQUEST_TIMEOUT_MS + 1000,
      );
      retireTimer.unref?.();
    }
  }
  return tg;
}

export async function sendTelegramHtml(
  botToken: string,
  chatId: string,
  html: string,
  options: {
    proxy?: ProxyConfig;
    apiRoot?: string;
    replyToMessageId?: string;
    timeoutMs?: number;
  } = {},
): Promise<TelegramSendResult> {
  const controller: AbortController = new AbortController();
  const timer: ReturnType<typeof setTimeout> = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? TELEGRAM_REQUEST_TIMEOUT_MS,
  );
  try {
    const tg: Telegram = getTelegramClient(botToken, options.proxy, options.apiRoot);
    await tg.callApi(
      'sendMessage',
      {
        chat_id: chatId,
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(options.replyToMessageId
          ? {
              reply_parameters: {
                message_id: Number(options.replyToMessageId),
                allow_sending_without_reply: true,
              },
            }
          : {}),
      },
      { signal: controller.signal as never },
    );
    return { ok: true };
  } catch (error: unknown) {
    const detail = error as { response?: { error_code?: number; description?: string } };
    return {
      ok: false,
      errorCode: detail.response?.error_code,
      description: controller.signal.aborted
        ? 'Telegram request timed out'
        : detail.response?.description || (error instanceof Error ? error.message : String(error)),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function telegramChatMetadataFromChat(value: unknown): TelegramChatMetadata {
  const chat: Record<string, unknown> = isRecord(value) ? value : {};
  const rawType: string = String(chat.type || '');
  const chatType: string =
    rawType === 'private'
      ? 'user'
      : rawType === 'group' || rawType === 'supergroup'
        ? 'group'
        : rawType === 'channel'
          ? 'channel'
          : rawType;
  const username: string =
    typeof chat.username === 'string' && chat.username.trim()
      ? '@' + chat.username.trim().replace(/^@/, '')
      : '';
  const names: string[] = [chat.first_name, chat.last_name]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  const title: string = String(chat.title || '').trim();
  return {
    chatType,
    displayName: title || names.join(' ') || username,
    username,
  };
}

export async function fetchTelegramChatMetadata(
  botToken: string,
  chatId: string,
  proxy?: ProxyConfig,
  apiRoot?: string,
): Promise<TelegramChatMetadata> {
  const tg: Telegram = getTelegramClient(botToken, proxy, apiRoot);
  const controller: AbortController = new AbortController();
  const timer: ReturnType<typeof setTimeout> = setTimeout(() => controller.abort(), 10_000);
  try {
    const chat: ChatFromGetChat = await tg.callApi(
      'getChat',
      { chat_id: chatId },
      { signal: controller.signal as never },
    );
    return telegramChatMetadataFromChat(chat);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send a keyword-match alert via Telegram Bot API using telegraf.
 * Errors are caught and logged — this function never throws.
 */
export async function sendTelegramAlert(
  botToken: string,
  chatId: string,
  alert: TelegramAlert,
  proxy?: ProxyConfig,
  template?: string,
  context?: TelegramDeliveryContext,
  apiRoot?: string,
  timeZone?: string,
  locale: SupportedLocale = 'zh-CN',
): Promise<TelegramSendResult> {
  const text: string = renderTelegramAlert(template, alert, timeZone, locale);

  try {
    const result: TelegramSendResult = await sendTelegramHtml(botToken, chatId, text, { proxy, apiRoot });
    if (!result.ok) {
      const error = new Error(result.description || 'Telegram send failed') as Error & {
        response?: { error_code?: number; description?: string };
      };
      error.response = { error_code: result.errorCode, description: result.description };
      throw error;
    }
    rootLogger.info(
      {
        botLabel: context?.botLabel,
        target: context?.target ?? chatId,
        messageId: context?.messageId,
        matchedKeywords: alert.matchedKeywords,
        senderName: alert.senderName,
        groupName: alert.groupName,
      },
      'telegram alert sent',
    );
    return { ok: true };
  } catch (err: unknown) {
    const detail = err as {
      code?: string;
      response?: { error_code?: number; description?: string };
    };
    const description: string =
      detail.response?.description || (err instanceof Error ? err.message : String(err));
    rootLogger.warn(
      {
        err,
        botLabel: context?.botLabel,
        target: context?.target ?? chatId,
        messageId: context?.messageId,
        matchedKeywords: alert.matchedKeywords,
        senderName: alert.senderName,
        groupName: alert.groupName,
        telegramErrorCode: detail.response?.error_code,
        telegramDescription: description,
      },
      'telegram error (ignored)',
    );
    return {
      ok: false,
      errorCode: detail.response?.error_code,
      description,
    };
  }
}

export async function validateTelegramBotToken(
  botToken: string,
  proxy?: ProxyConfig,
  apiRoot?: string,
): Promise<TelegramValidationResult> {
  const controller: AbortController = new AbortController();
  const timer: ReturnType<typeof setTimeout> = setTimeout(
    () => controller.abort(),
    TELEGRAM_REQUEST_TIMEOUT_MS,
  );
  try {
    const tg: Telegram = getTelegramClient(botToken, proxy, apiRoot);
    const me: UserFromGetMe = await tg.callApi('getMe', {}, { signal: controller.signal as never });
    return {
      ok: true,
      botUsername: me.username,
      botName: me.first_name,
    };
  } catch (err: unknown) {
    const message: string = err instanceof Error ? err.message : String(err);
    const detail = err as {
      code?: string;
      response?: { error_code?: number; description?: string };
    };
    const errorCode: number | undefined = detail.response?.error_code;
    const description: string = controller.signal.aborted
      ? 'Telegram request timed out'
      : detail.response?.description || message;
    const lower: string = `${message} ${description}`.toLowerCase();
    const isTokenError: boolean =
      errorCode === 401 ||
      lower.includes('unauthorized') ||
      lower.includes('invalid token') ||
      lower.includes('bot token');
    return {
      ok: false,
      reason: isTokenError ? 'token' : 'network',
      error: description,
    };
  } finally {
    clearTimeout(timer);
  }
}
