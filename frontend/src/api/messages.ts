// Typed client for viewer message endpoints (list/window/context/search/send).
import { fetchJson } from '../utils/api';
import type { Message, SearchResult } from '../types';

export async function listMessages(params: URLSearchParams): Promise<Message[]> {
  return (await fetchJson<{ messages: Message[] }>(`/api/v1/messages?${params}`)).messages ?? [];
}

export async function messageContext(params: URLSearchParams): Promise<Message[]> {
  return (await fetchJson<{ messages: Message[] }>(`/api/v1/messages/context?${params}`)).messages ?? [];
}

export async function messageWindow(params: URLSearchParams): Promise<Message[]> {
  return (await fetchJson<{ messages: Message[] }>(`/api/v1/messages/window?${params}`)).messages ?? [];
}

export async function searchMessages(params: URLSearchParams): Promise<SearchResult[]> {
  return (await fetchJson<{ messages: SearchResult[] }>(`/api/v1/messages/search?${params}`)).messages ?? [];
}

/** Resolves the newest message id on/before a date; null when none exists. */
export async function jumpToMessage(params: URLSearchParams): Promise<string | null> {
  const data = await fetchJson<{ messageId: string | null }>(`/api/v1/messages/jump?${params}`).catch(() => null);
  return data?.messageId ?? null;
}

export async function sendGroupMessage(accountId: string, groupId: string, content: string): Promise<void> {
  await fetchJson(`/api/v1/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content }),
  });
}
