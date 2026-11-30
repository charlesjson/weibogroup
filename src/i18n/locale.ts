export const SUPPORTED_LOCALES = ['zh-CN', 'en'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export function normalizeLocale(value: unknown, fallback: SupportedLocale = 'zh-CN'): SupportedLocale {
  const normalized: string = String(value ?? '')
    .trim()
    .toLowerCase();
  if (normalized === 'en' || normalized.startsWith('en-')) return 'en';
  if (normalized === 'zh-cn' || normalized.startsWith('zh-')) return 'zh-CN';
  return fallback;
}
