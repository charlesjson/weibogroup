import { normalizeLocale, type SupportedLocale } from '../i18n/locale.js';
import { serverText, type ServerTextKey } from '../i18n/server.js';

export type BotLocale = SupportedLocale;
export type BotTextKey = Extract<
  ServerTextKey,
  | `common.${string}`
  | `command.${string}`
  | `telegram.${string}`
  | `discord.${string}`
  | `notification.${string}`
  | `bot.${string}`
>;

export function botLocale(languageCode?: string): BotLocale {
  return normalizeLocale(languageCode);
}

export function botText(
  locale: BotLocale | string | undefined,
  key: BotTextKey,
  params: Record<string, unknown> = {},
): string {
  return serverText(locale, key, params);
}
