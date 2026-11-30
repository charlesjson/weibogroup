/**
 * Recursive parser for Weibo group-chat quote/reply content.
 *
 * The wire format (built by `buildReplyContent` on the send side) is:
 *
 *   「@sender:quotedContent」\n- - - - - - - - - - - - - - -\nreplyText
 *
 * For multi-level quotes, `quotedContent` is itself a full quote string,
 * producing a nested structure:
 *
 *   「@alice:「@bob:original」\n- - - - - - - - - - - - - - -\naliceReply」\n- - - - - - - - - - - - - - -\nreplyText
 *
 * The parser produces a tree of `ParsedQuote` nodes, each describing who was
 * quoted, what they said, and (optionally) what they themselves quoted.
 */

import type { ApiQuote } from '../types.js';

const QUOTE_SEPARATOR = '」\n- - - - - - - - - - - - - - -\n' satisfies string;

/** Quote payloads that are media labels rather than deterministic message text. */
export const MEDIA_QUOTE_PLACEHOLDERS: Set<string> = new Set([
  '图片',
  '文件',
  '视频',
  '链接',
  '微博',
  '表情',
  '动画表情',
]);

export function isMediaQuotePlaceholder(value: string): boolean {
  return MEDIA_QUOTE_PLACEHOLDERS.has(value);
}

/** Match `@sender:` (or the full-width `@sender：`) quote prefix. */
const SENDER_PREFIX_RE: RegExp = /^@([^:：]{1,80})[:：]/u;

/** Safety limit to prevent stack overflow on pathological input. */
const MAX_DEPTH = 10 satisfies number;

export type ParsedQuote = ApiQuote;

/**
 * Parse a message `content` string into a structured quote tree.
 * Returns `null` when the content does not contain the quote format.
 */
export function parseQuoteContent(content: string, depth = 0): ParsedQuote | null {
  if (!content.startsWith('「') || depth >= MAX_DEPTH) return null;

  const lastSep: number = content.lastIndexOf(QUOTE_SEPARATOR);
  if (lastSep <= 0) return null;

  const quotedContent: string = content.substring(1, lastSep);
  const reply: string = content.substring(lastSep + QUOTE_SEPARATOR.length);

  let sender: string | null = null;
  let remaining: string = quotedContent;
  const senderMatch: RegExpExecArray | null = SENDER_PREFIX_RE.exec(quotedContent);
  if (senderMatch) {
    sender = senderMatch[1];
    remaining = quotedContent.substring(senderMatch[0].length);
  }

  let nested: ParsedQuote | null;
  if (remaining.startsWith('「')) {
    nested = parseQuoteContent(remaining, depth + 1);
    if (!nested) {
      nested = remaining ? { sender: null, text: remaining, nested: null } : null;
    }
  } else {
    nested = remaining ? { sender: null, text: remaining, nested: null } : null;
  }

  return { sender, text: reply, nested, quotedContent: remaining };
}
