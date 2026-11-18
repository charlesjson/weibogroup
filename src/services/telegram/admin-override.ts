export function parseAdminOverride(raw: string): { ids: Set<string>; usernames: Set<string> } {
  const ids = new Set<string>();
  const usernames = new Set<string>();
  for (const token of raw
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean)) {
    if (/^-?\d+$/.test(token)) ids.add(token);
    else usernames.add(token.replace(/^@/, '').toLowerCase());
  }
  return { ids, usernames };
}

export function matchesAdminOverride(
  sender: { chatId?: string; userId?: string; username?: string },
  allowlist: { ids: Set<string>; usernames: Set<string> },
): boolean {
  if (sender.chatId && allowlist.ids.has(sender.chatId)) return true;
  if (sender.userId && allowlist.ids.has(sender.userId)) return true;
  if (!sender.username) return false;
  return allowlist.usernames.has(sender.username.replace(/^@/, '').toLowerCase());
}
