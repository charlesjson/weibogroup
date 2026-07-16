import { MAX_MESSAGE_CONTENT_LENGTH, type Message } from '../types';
export const REPLY_SEPARATOR = '- - - - - - - - - - - - - - -';

export interface ReplyTargetDetails {
  quotedContent: string;
  sender: string;
}

export function replyTargetDetails(message: Message, mediaFallback: string): ReplyTargetDetails {
  return {
    quotedContent: message.content?.trim() || mediaFallback.trim(),
    sender: message.senderName?.trim() || message.senderUid?.trim() || '',
  };
}

function replySuffix(details: ReplyTargetDetails): string {
  return `」\n${REPLY_SEPARATOR}\n${details.sender ? `@${details.sender} ` : ''}`;
}

/** Maximum user draft length while reserving at least one character for the quote. */
export function replyDraftLimit(details: ReplyTargetDetails): number {
  return Math.max(0, MAX_MESSAGE_CONTENT_LENGTH - 1 - replySuffix(details).length - 1);
}

function truncateQuote(content: string, limit: number): string {
  if (content.length <= limit) return content;
  if (limit <= 0) return '';
  if (limit === 1) return '…';
  return `${content.slice(0, limit - 1)}…`;
}

/** Build the plain-text quote format emitted by Weibo group-chat replies. */
export function buildReplyContent(draft: string, details: ReplyTargetDetails): string {
  const normalizedDraft = draft.trim();
  const suffix = replySuffix(details);
  const quoteBudget = Math.max(0, MAX_MESSAGE_CONTENT_LENGTH - 1 - suffix.length - normalizedDraft.length);
  const quotedContent = truncateQuote(details.quotedContent, quoteBudget);
  return `「${quotedContent}${suffix}${normalizedDraft}`;
}
