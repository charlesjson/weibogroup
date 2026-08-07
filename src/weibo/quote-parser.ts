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

const QUOTE_SEPARATOR = '」\n- - - - - - - - - - - - - - -\n';

/** Match `@sender:` prefix at the start of quoted content. */
const SENDER_PREFIX_RE = /^@([^:]{1,80}):/;

/** Safety limit to prevent stack overflow on pathological input. */
const MAX_DEPTH = 10;

export interface ParsedQuote {
  /** Display name extracted from the `@sender:` prefix, or null if absent. */
  sender: string | null;
  /** The reply text at this quote level (what the quoter said). */
  text: string;
  /** The quoted message parsed recursively, or null at the innermost level. */
  nested: ParsedQuote | null;
  /** Raw content of the referenced message (without @sender: prefix), used for DB linking. */
  quotedContent?: string;
  /** ID of the actual referenced message in the database, populated by backfill. */
  messageId?: string | null;
}

/**
 * Parse a message `content` string into a structured quote tree.
 * Returns `null` when the content does not contain the quote format.
 */
export function parseQuoteContent(content: string, depth = 0): ParsedQuote | null {
  if (!content.startsWith('「') || depth >= MAX_DEPTH) return null;

  const lastSep = content.lastIndexOf(QUOTE_SEPARATOR);
  if (lastSep <= 0) return null;

  const quotedContent = content.substring(1, lastSep);
  const reply = content.substring(lastSep + QUOTE_SEPARATOR.length);

  let sender: string | null = null;
  let remaining = quotedContent;
  const senderMatch = SENDER_PREFIX_RE.exec(quotedContent);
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
