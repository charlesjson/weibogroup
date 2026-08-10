import { MAX_MESSAGE_CONTENT_LENGTH, WEIBO_MEDIA_TYPES, type Message } from '../types';
const REPLY_SEPARATOR = '- - - - - - - - - - - - - - -';
const REPLY_SUFFIX = `」\n${REPLY_SEPARATOR}\n`;
const REPLY_SEPARATOR_LINE = `\n${REPLY_SEPARATOR}\n`;
const REPLY_BODY_BUDGET = MAX_MESSAGE_CONTENT_LENGTH - 1 - REPLY_SUFFIX.length;

export interface ReplyTargetDetails {
  quotedContent: string;
  sender: string;
}

type ReplySourceMessage = Pick<Message, 'messageId' | 'accountId' | 'groupId'>
  & Partial<Pick<Message, 'mediaType' | 'assets' | 'content' | 'senderName' | 'senderUid' | 'quote' | 'rawJson'>>;

function isImagePlaceholder(message: ReplySourceMessage, content: string): boolean {
  const hasImage = Number(message.mediaType) === WEIBO_MEDIA_TYPES.IMAGE
    || message.assets?.some((asset) => asset.assetType === 'image');
  return Boolean(hasImage && (!content || content === '分享图片'));
}

function rawMessageContent(message: ReplySourceMessage): { content: string; fromRaw: boolean } {
  const rawContent = message.rawJson?.content;
  if (typeof rawContent === 'string' && rawContent) return { content: rawContent, fromRaw: true };
  return { content: message.content || '', fromRaw: false };
}

function rawEnvelopeSender(content: string): string {
  return content.trimStart().match(/^「@([^:]{1,80}):/u)?.[1]?.trim() || '';
}

/**
 * Mobile nested payloads can already contain one complete outer envelope.
 * Remove only that boundary for the composer preview; the inner raw text and
 * its reply order stay untouched before the canonical wrapper is rebuilt.
 */
function unprefixRawEnvelope(content: string, sender: string): string {
  if (!sender) return content;
  const prefix = `「@${sender}:`;
  const normalized = content.trimStart();
  if (!normalized.startsWith(prefix)) return content;
  const body = normalized.slice(prefix.length);
  const boundary = body.lastIndexOf(REPLY_SUFFIX);
  if (boundary < 0) return content;
  const nested = body.slice(0, boundary);
  const quoted = nested.startsWith('「') ? nested : `「${nested}」`;
  return `${quoted}${REPLY_SEPARATOR_LINE}${body.slice(boundary + REPLY_SUFFIX.length)}`;
}

export function replyTargetDetails(
  message: ReplySourceMessage,
  mediaFallback: string,
  imageFallback: string,
): ReplyTargetDetails {
  const raw = rawMessageContent(message);
  const content = raw.content;
  const normalizedContent = content.trim();
  const rawSender = raw.fromRaw ? rawEnvelopeSender(content) : '';
  const sourceSender = normalizedContent.startsWith('「')
    ? rawSender || message.quote?.sender?.trim() || ''
    : '';
  const sender = sourceSender || message.senderName?.trim() || message.senderUid?.trim() || '';
  const quotedContent = sourceSender ? unprefixRawEnvelope(content, sourceSender) : content;
  return {
    quotedContent: isImagePlaceholder(message, normalizedContent)
      ? imageFallback.trim()
      : normalizedContent ? quotedContent : mediaFallback.trim(),
    sender,
  };
}

function replyQuotePrefix(details: ReplyTargetDetails): string {
  return details.sender ? `@${details.sender}:` : '';
}

/** Maximum user draft length while reserving at least one character for the quote. */
export function replyDraftLimit(details: ReplyTargetDetails): number {
  return Math.max(0, REPLY_BODY_BUDGET - replyQuotePrefix(details).length - 1);
}

function truncateQuote(content: string, limit: number): string {
  if (content.length <= limit) return content;
  if (limit <= 0) return '';
  if (limit === 1) return '…';
  return `${content.slice(0, limit - 1)}…`;
}

/** Build the plain-text quote format emitted by Weibo group-chat replies. */
export function buildReplyContent(draft: string, details: ReplyTargetDetails): string {
  const prefix = replyQuotePrefix(details);
  const quoteBudget = Math.max(0, REPLY_BODY_BUDGET - prefix.length - draft.length);
  const quotedContent = truncateQuote(details.quotedContent, quoteBudget);
  return `「${prefix}${quotedContent}${REPLY_SUFFIX}${draft}`;
}
