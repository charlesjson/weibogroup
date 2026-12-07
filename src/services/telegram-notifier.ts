import { Telegram } from 'telegraf';
import type { Agent } from 'node:https';
import { isRecord } from '../utils/helpers.js';
import { createAgent, type ProxyConfig } from './telegram/proxy.js';
import type { ChatFromGetChat, UserFromGetMe } from '@telegraf/types';

export type { ProxyConfig } from './telegram/proxy.js';

export interface TelegramValidationResult {
  ok: boolean;
  reason?: 'token' | 'network';
  error?: string;
  botUsername?: string;
  botName?: string;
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
