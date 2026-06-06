const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function formatTime(seconds: number | undefined | null): string {
  if (!seconds) return '未知时间';
  return dateFormatter.format(new Date(Number(seconds) * 1000));
}

export function fallbackAvatar(label: string | undefined | null): string {
  const text = encodeURIComponent(((label ?? '?').slice(0, 1)));
  return `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='84' height='84'%3E%3Crect width='84' height='84' fill='%23dcefe8'/%3E%3Ctext x='42' y='51' text-anchor='middle' font-size='32' fill='%230f6b5c'%3E${text}%3C/text%3E%3C/svg%3E`;
}
