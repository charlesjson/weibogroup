import { MAX_MESSAGE_CONTENT_LENGTH, WEIBO_MEDIA_TYPES, type Message } from '../types';
const REPLY_SEPARATOR = '- - - - - - - - - - - - - - -';
const REPLY_SUFFIX = `」\n${REPLY_SEPARATOR}\n`;
const REPLY_BODY_BUDGET = MAX_MESSAGE_CONTENT_LENGTH - 1 - REPLY_SUFFIX.length;

export interface ReplyTargetDetails {
  quotedContent: string;
  sender: string;
}

type ReplySourceMessage = Pick<Message, 'messageId' | 'accountId' | 'groupId'> &
  Partial<
    Pick<Message, 'mediaType' | 'assets' | 'content' | 'senderName' | 'senderUid' | 'quote' | 'rawJson'>
  >;

function isImagePlaceholder(message: ReplySourceMessage, content: string): boolean {
  const hasImage =
    Number(message.mediaType) === WEIBO_MEDIA_TYPES.IMAGE ||
    message.assets?.some((asset) => asset.assetType === 'image');
  return Boolean(hasImage && (!content || content === '分享图片'));
}

function rawMessageContent(message: ReplySourceMessage): string {
  const rawContent = message.rawJson?.content;
  if (typeof rawContent === 'string' && rawContent) return rawContent;
  return message.content || '';
}

export function replyTargetDetails(
  message: ReplySourceMessage,
  mediaFallback: string,
  imageFallback: string,
): ReplyTargetDetails {
  const content = rawMessageContent(message);
  const normalizedContent = content.trim();
  // A message's quote sender authored the inner quotation, not this message.
  // Wrap the complete source envelope under its actual author; stripping it
  // would erase a level of the conversation when replying to a reply.
  const sender = message.senderName?.trim() || message.senderUid?.trim() || '';
  return {
    quotedContent: isImagePlaceholder(message, normalizedContent)
      ? imageFallback.trim()
      : normalizedContent
        ? content
        : mediaFallback.trim(),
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
