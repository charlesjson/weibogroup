/**
 * Resolve free-form Telegram push targets into deliverable `chat_id` values.
 *
 * Pure and dependency-free so both the collector/matcher (delivery) and the Vue
 * admin UI (live preview) can import it. Accepts, per line:
 *   - t.me / telegram.me links:      https://t.me/mychannel  → @mychannel
 *   - @usernames (public chats):     @mychannel              → @mychannel
 *   - numeric ids:                   -1001234567890, 12345   → as-is
 *   - annotated forms:               我的频道 (from t.me/mychannel) → @mychannel
 *
 * What it deliberately CANNOT resolve (Telegram Bot API limits, not parser gaps):
 *   - invite links (t.me/+…, t.me/joinchat/…): the bot must be added and you use
 *     the numeric id — an invite link is not a chat_id.
 *   - a specific user by @username / link: bots can only DM a user by numeric id,
 *     and only after the user has /start-ed the bot.
 */

export type TargetKind = 'username' | 'numeric' | 'invite' | 'unknown' | 'empty';

export interface ResolvedTarget {
  /** The original line, preserved for display. */
  raw: string;
  /** Deliverable chat_id (`@name` or numeric string), or null if not usable. */
  chatId: string | null;
  kind: TargetKind;
  /** Human-readable reason when chatId is null. */
  warning?: string;
}

// Telegram usernames: start with a letter, 5–32 chars total, [A-Za-z0-9_].
const USERNAME_BODY = '[A-Za-z][A-Za-z0-9_]{4,31}' satisfies string;
const TME_LINK: RegExp = new RegExp(`(?:https?:\\/\\/)?(?:t(?:elegram)?\\.me)\\/(\\S+)`, 'i');
const AT_USERNAME: RegExp = new RegExp(`@(${USERNAME_BODY})`);

const INVITE_WARNING =
  '邀请链接不能作为推送目标：先把 Bot 加入该群/频道，再用其数字 chat id' satisfies string;
const UNKNOWN_WARNING =
  '无法识别为频道/群/chat id（推送给用户需填数字 id，且对方需先 /start 这个 Bot）' satisfies string;

/** Resolve a single line to a deliverable target. */
export function resolveChatTarget(raw: string): ResolvedTarget {
  const trimmed: string = raw.trim();
  if (!trimmed) return { raw, chatId: null, kind: 'empty' };

  // 1) A t.me link anywhere wins (covers "label (from t.me/x)").
  const link: RegExpMatchArray | null = trimmed.match(TME_LINK);
  if (link) {
    const path: string = link[1].replace(/[)\]>"'.,;]+$/, ''); // strip trailing punctuation like ")"
    const firstSegment: string = path.split(/[/?#]/)[0];
    if (firstSegment.startsWith('+') || /^joinchat$/i.test(firstSegment)) {
      return { raw, chatId: null, kind: 'invite', warning: INVITE_WARNING };
    }
    const name: string = firstSegment.replace(/^@/, '');
    if (name) return { raw, chatId: `@${name}`, kind: 'username' };
  }

  // 2) An explicit @username anywhere (e.g. "label <@name>" / "label - @name").
  const at: RegExpMatchArray | null = trimmed.match(AT_USERNAME);
  if (at) return { raw, chatId: `@${at[1]}`, kind: 'username' };

  // 3) The whole line (ignoring surrounding spaces) is numeric → a chat id.
  const compact: string = trimmed.replace(/\s+/g, '');
  if (/^-?\d+$/.test(compact)) return { raw, chatId: compact, kind: 'numeric' };

  // 4) A numeric id embedded in a label, e.g. "客服 -1001234567890".
  const embedded: RegExpMatchArray | null = trimmed.match(/-?\d{6,}/);
  if (embedded) return { raw, chatId: embedded[0], kind: 'numeric' };

  return { raw, chatId: null, kind: 'unknown', warning: UNKNOWN_WARNING };
}

/**
 * Resolve many lines, returning the deduped deliverable chat_ids plus the
 * per-line resolution (for UI preview / warnings).
 */
export function resolveTargets(lines: string[]): { targets: string[]; resolved: ResolvedTarget[] } {
  const resolved: ResolvedTarget[] = lines.map(resolveChatTarget);
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const item of resolved) {
    if (item.chatId && !seen.has(item.chatId)) {
      seen.add(item.chatId);
      targets.push(item.chatId);
    }
  }
  return { targets, resolved };
}
