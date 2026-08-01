// Typed client for viewer message endpoints (list/window/context/send).
import { fetchJson } from '../utils/api';
import type { Message, SearchMode, SearchResult } from '../types';

export type SearchFallbackReason =
  | 'not_configured'
  | 'provider_error'
  | 'index_error'
  | 'index_empty'
  | 'no_semantic_terms'
  | 'cursor_pinned_lexical';

export interface SearchExecutionMetadata {
  requestedMode: SearchMode;
  appliedMode: SearchMode;
  semanticApplied: boolean;
  fallbackReason: SearchFallbackReason | null;
  embeddingModel: string | null;
  candidateLimit: number | null;
  semanticCandidateCount: number;
  candidateSetTruncated: boolean;
}

export interface MessagePage<T extends Message = Message> {
  messages: T[];
  nextCursor: string | null;
  search: SearchExecutionMetadata | null;
}

export async function listMessages<T extends Message = Message>(params: URLSearchParams): Promise<MessagePage<T>> {
  const data = await fetchJson<{
    messages?: T[];
    nextCursor?: string | null;
    search?: SearchExecutionMetadata | null;
  }>(`/api/ui/messages?${params}`);
  return { messages: data.messages ?? [], nextCursor: data.nextCursor ?? null, search: data.search ?? null };
}

export async function messageContext(params: URLSearchParams): Promise<Message[]> {
  return (await fetchJson<{ messages: Message[] }>(`/api/ui/messages/context?${params}`)).messages ?? [];
}

export async function messageWindow(params: URLSearchParams): Promise<Message[]> {
  return (await fetchJson<{ messages: Message[] }>(`/api/ui/messages/window?${params}`)).messages ?? [];
}

export async function searchMessages(params: URLSearchParams): Promise<SearchResult[]> {
  return (await listMessages<SearchResult>(params)).messages;
}

/** Resolves the first message id in a date range; null only when none exists. */
export async function jumpToMessage(params: URLSearchParams): Promise<string | null> {
  const data = await fetchJson<{ messageId: string | null }>(`/api/ui/messages/jump?${params}`);
  return data.messageId;
}

export async function sendGroupMessage(accountId: string, groupId: string, content: string): Promise<void> {
  await fetchJson(`/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content }),
  });
}
