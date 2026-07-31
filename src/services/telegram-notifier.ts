import { Telegram } from 'telegraf';
import type { SupportedLocale } from '../i18n/locale.js';
import { rootLogger } from '../logger.js';
import { renderTelegramAlert } from '../notify/render.js';
import { isRecord } from '../utils/helpers.js';
import { createAgent, type ProxyConfig } from './telegram/proxy.js';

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
const telegramCache = new Map<string, Telegram>();

function getTelegramClient(botToken: string, proxy?: ProxyConfig, apiRoot?: string): Telegram {
  const agent = proxy ? createAgent(proxy) : undefined;
  const cacheKey = proxy
    ? `${botToken}\0${proxy.type}\0${proxy.host}\0${proxy.port}\0${proxy.username ?? ''}\0${apiRoot ?? ''}`
    : `${botToken}\0${apiRoot ?? ''}`;
  const cached = telegramCache.get(cacheKey);
  if (cached) return cached;
  const opts: NonNullable<ConstructorParameters<typeof Telegram>[1]> = {};
  if (agent) opts.agent = agent;
  if (apiRoot?.trim()) opts.apiRoot = apiRoot.trim();
  const tg = new Telegram(botToken, opts);
  telegramCache.set(cacheKey, tg);
  return tg;
}

export function telegramChatMetadataFromChat(value: unknown): TelegramChatMetadata {
  const chat: Record<string, unknown> = isRecord(value) ? value : {};
  const rawType = String(chat.type || '');
  const chatType = rawType === 'private'
    ? 'user'
    : rawType === 'group' || rawType === 'supergroup'
      ? 'group'
      : rawType === 'channel'
        ? 'channel'
        : rawType;
  const username = typeof chat.username === 'string' && chat.username.trim()
    ? '@' + chat.username.trim().replace(/^@/, '')
    : '';
  const names = [chat.first_name, chat.last_name]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  const title = String(chat.title || '').trim();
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
  const tg = getTelegramClient(botToken, proxy, apiRoot);
  const chat = await tg.getChat(chatId);
  return telegramChatMetadataFromChat(chat);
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
  const text = renderTelegramAlert(template, alert, timeZone, locale);

  try {
    const tg = getTelegramClient(botToken, proxy, apiRoot);
    await tg.sendMessage(chatId, text, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
    rootLogger.info({
      botLabel: context?.botLabel,
      target: context?.target ?? chatId,
      messageId: context?.messageId,
      matchedKeywords: alert.matchedKeywords,
      senderName: alert.senderName,
      groupName: alert.groupName,
    }, 'telegram alert sent');
    return { ok: true };
  } catch (err) {
    const detail = err as {
      code?: string;
      response?: { error_code?: number; description?: string };
    };
    const description = detail.response?.description || (err instanceof Error ? err.message : String(err));
    rootLogger.warn({
      err,
      botLabel: context?.botLabel,
      target: context?.target ?? chatId,
      messageId: context?.messageId,
      matchedKeywords: alert.matchedKeywords,
      senderName: alert.senderName,
      groupName: alert.groupName,
      telegramErrorCode: detail.response?.error_code,
      telegramDescription: description,
    }, 'telegram error (ignored)');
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
  try {
    const tg = getTelegramClient(botToken, proxy, apiRoot);
    const me = await tg.getMe();
    return {
      ok: true,
      botUsername: me.username,
      botName: me.first_name,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const detail = err as {
      code?: string;
      response?: { error_code?: number; description?: string };
    };
    const errorCode = detail.response?.error_code;
    const description = detail.response?.description || message;
    const lower = `${message} ${description}`.toLowerCase();
    const isTokenError = errorCode === 401
      || lower.includes('unauthorized')
      || lower.includes('invalid token')
      || lower.includes('bot token');
    return {
      ok: false,
      reason: isTokenError ? 'token' : 'network',
      error: description,
    };
  }
}
