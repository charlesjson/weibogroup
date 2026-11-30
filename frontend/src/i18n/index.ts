import { createI18n, type I18n } from 'vue-i18n';
import zhCN from './locales/zh-CN';
import en from './locales/en';

export type AppLocale = 'zh-CN' | 'en';

const STORAGE_KEY = 'weibogroup-locale' satisfies string;

const messages = {
  'zh-CN': zhCN,
  en,
} as const;

function initialLocale(): AppLocale {
  // Import-safe outside the browser (e.g. helpers unit-tested under Node).
  if (typeof localStorage === 'undefined' || typeof navigator === 'undefined') return 'zh-CN';
  const saved: string | null = localStorage.getItem(STORAGE_KEY);
  if (saved === 'zh-CN' || saved === 'en') return saved;
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

export const i18n: I18n<typeof messages, {}, {}, AppLocale, false> = createI18n({
  legacy: false,
  locale: initialLocale(),
  fallbackLocale: 'zh-CN',
  messages,
});

export function setLocale(locale: AppLocale): void {
  i18n.global.locale.value = locale;
  if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, locale);
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
}

export function translate(key: string, params?: Record<string, unknown>): string {
  return i18n.global.t(key, params ?? {});
}

setLocale(i18n.global.locale.value as AppLocale);
