export function readUrlState(): {
  accountId: string | null;
  groupId: string | null;
  messageId: string | null;
} {
  const params: URLSearchParams = new URLSearchParams(window.location.search);
  return {
    accountId: params.get('accountId'),
    groupId: params.get('groupId'),
    messageId: params.get('messageId'),
  };
}

export function syncUrlToState(
  accountId: string | null,
  groupId: string | null,
  messageId: string | null,
): void {
  const url: URL = new URL(window.location.href);
  if (accountId) url.searchParams.set('accountId', accountId);
  else url.searchParams.delete('accountId');
  if (groupId) url.searchParams.set('groupId', groupId);
  else url.searchParams.delete('groupId');
  if (messageId) url.searchParams.set('messageId', messageId);
  else url.searchParams.delete('messageId');
  window.history.replaceState({}, '', url);
}

export function buildMessageUrl(accountId: string, groupId: string, messageId: string): string {
  // AI answers also render in the Admin SPA. Always target the Viewer entry
  // point instead of inheriting a current /admin path.
  const url: URL = new URL('/', window.location.origin);
  url.searchParams.set('accountId', accountId);
  url.searchParams.set('groupId', groupId);
  url.searchParams.set('messageId', messageId);
  return url.toString();
}
