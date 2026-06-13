import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { Telegram } from 'telegraf';
import type { Agent } from 'node:https';
import { rootLogger } from '../logger.js';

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

export interface ProxyConfig {
  type: 'http' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatTime(epoch: number): string {
  const d = new Date(epoch * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + '…';
}

function defaultAlertText(alert: TelegramAlert): string {
  const keywords = alert.matchedKeywords.map((k) => `#${k}`).join(' ');
  const sender = escapeHtml(alert.senderName || '未知');
  const group = escapeHtml(alert.groupName || '未知');
  const time = formatTime(alert.messageTime);
  const snippet = escapeHtml(truncate(alert.content, 200));

  return (
    `🔔 <b>${keywords}</b>\n\n` +
    `<b>发送者：</b>${sender}\n` +
    `<b>群组：</b>${group}\n` +
    `<b>时间：</b>${time}\n\n` +
    `${snippet}`
  );
}

export function renderTelegramAlert(template: string | undefined, alert: TelegramAlert): string {
  const raw = template?.trim();
  if (!raw) return defaultAlertText(alert);
  const values: Record<string, string> = {
    keywords: escapeHtml(alert.matchedKeywords.map((k) => `#${k}`).join(' ')),
    sender: escapeHtml(alert.senderName || '未知'),
    group: escapeHtml(alert.groupName || '未知'),
    time: formatTime(alert.messageTime),
    content: escapeHtml(truncate(alert.content, 200)),
  };
  return raw.replace(/\{\{\s*(keywords|sender|group|time|content)\s*\}\}/g, (_, key: string) => values[key] ?? '');
}

function createAgent(proxy: ProxyConfig): Agent {
  const auth = proxy.username && proxy.password
    ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@`
    : proxy.username
      ? `${encodeURIComponent(proxy.username)}@`
      : '';

  if (proxy.type === 'socks5') {
    return new SocksProxyAgent(`socks5://${auth}${proxy.host}:${proxy.port}`);
  }
  return new HttpsProxyAgent(`http://${auth}${proxy.host}:${proxy.port}`);
}

// Cache Telegram instances keyed by botToken to avoid creating new
// HTTP agents per alert (which would leak connections under high volume).
const telegramCache = new Map<string, Telegram>();

function getTelegramClient(botToken: string, proxy?: ProxyConfig): Telegram {
  const agent = proxy ? createAgent(proxy) : undefined;
  const cacheKey = proxy
    ? `${botToken}\0${proxy.type}\0${proxy.host}\0${proxy.port}\0${proxy.username ?? ''}`
    : botToken;
  const cached = telegramCache.get(cacheKey);
  if (cached) return cached;
  const tg = new Telegram(botToken, agent ? { agent: agent as any } : {});
  telegramCache.set(cacheKey, tg);
  return tg;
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
): Promise<TelegramSendResult> {
  const text = renderTelegramAlert(template, alert);

  try {
    const tg = getTelegramClient(botToken, proxy);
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
): Promise<TelegramValidationResult> {
  try {
    const tg = getTelegramClient(botToken, proxy);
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
