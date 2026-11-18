import { i18n, translate } from '../i18n';

const formatters = new Map<string, Intl.DateTimeFormat>();
const numberFormatters = new Map<string, Intl.NumberFormat>();

function dateFormatter(): Intl.DateTimeFormat {
  const locale = i18n.global.locale.value;
  const cached = formatters.get(locale);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  formatters.set(locale, formatter);
  return formatter;
}

export function formatTime(seconds: number | undefined | null): string {
  if (!seconds) return translate('common.unknownTime');
  return dateFormatter().format(new Date(Number(seconds) * 1000));
}

export function formatNumber(value: number | bigint): string {
  const locale = i18n.global.locale.value;
  let formatter = numberFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale);
    numberFormatters.set(locale, formatter);
  }
  return formatter.format(value);
}

export function formatPercent(value: number | undefined | null): string {
  const locale = i18n.global.locale.value;
  let formatter = numberFormatters.get(`${locale}:percent`);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 });
    numberFormatters.set(`${locale}:percent`, formatter);
  }
  return formatter.format(value ?? 0);
}

export function fallbackAvatar(label: string | undefined | null): string {
  const text = encodeURIComponent((label ?? '?').slice(0, 1));
  return `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='84' height='84'%3E%3Crect width='84' height='84' fill='%23dcefe8'/%3E%3Ctext x='42' y='51' text-anchor='middle' font-size='32' fill='%230f6b5c'%3E${text}%3C/text%3E%3C/svg%3E`;
}
