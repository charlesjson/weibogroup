import { i18n, translate } from '../i18n';

const formatters = new Map<string, Intl.DateTimeFormat>();
const numberFormatters = new Map<string, Intl.NumberFormat>();

function getDateFormatter(kind: 'datetime' | 'day'): Intl.DateTimeFormat {
  const locale: 'zh-CN' | 'en' = i18n.global.locale.value;
  const key: string = `${locale}:${kind}`;
  const cached: Intl.DateTimeFormat | undefined = formatters.get(key);
  if (cached) return cached;
  const options: Intl.DateTimeFormatOptions =
    kind === 'day'
      ? { year: 'numeric', month: '2-digit', day: '2-digit' }
      : {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        };
  const formatter: Intl.DateTimeFormat = new Intl.DateTimeFormat(locale, options);
  formatters.set(key, formatter);
  return formatter;
}

export function formatTime(seconds: number | undefined | null): string {
  if (!seconds) return translate('common.unknownTime');
  return getDateFormatter('datetime').format(new Date(Number(seconds) * 1000));
}

export function formatDay(seconds: number | undefined | null): string {
  if (!seconds) return '';
  return getDateFormatter('day').format(new Date(Number(seconds) * 1000));
}

export function localDayKey(seconds: number | undefined | null): string {
  if (!seconds) return '';
  const d: Date = new Date(Number(seconds) * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function formatNumber(value: number | bigint): string {
  const locale: 'zh-CN' | 'en' = i18n.global.locale.value;
  let formatter: Intl.NumberFormat | undefined = numberFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale);
    numberFormatters.set(locale, formatter);
  }
  return formatter.format(value);
}

export function formatPercent(value: number | undefined | null): string {
  const locale: 'zh-CN' | 'en' = i18n.global.locale.value;
  let formatter: Intl.NumberFormat | undefined = numberFormatters.get(`${locale}:percent`);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 });
    numberFormatters.set(`${locale}:percent`, formatter);
  }
  return formatter.format(value ?? 0);
}

export function formatCompactNumber(value: number | undefined | null): string {
  if (value == null) return '-';
  const locale: 'zh-CN' | 'en' = i18n.global.locale.value;
  const compact: boolean = value >= 10000;
  const key: string = `${locale}:${compact ? 'compact' : 'standard'}`;
  let formatter: Intl.NumberFormat | undefined = numberFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      notation: compact ? 'compact' : 'standard',
      maximumFractionDigits: 1,
    });
    numberFormatters.set(key, formatter);
  }
  return formatter.format(value);
}

export function formatBytes(bytes: number | undefined | null): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function fallbackAvatar(label: string | undefined | null): string {
  const text: string = encodeURIComponent((label ?? '?').slice(0, 1));
  return `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='84' height='84'%3E%3Crect width='84' height='84' fill='%23dcefe8'/%3E%3Ctext x='42' y='51' text-anchor='middle' font-size='32' fill='%230f6b5c'%3E${text}%3C/text%3E%3C/svg%3E`;
}
