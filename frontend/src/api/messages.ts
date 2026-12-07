// Typed client for viewer message endpoints (list/window/context/send).
import { fetchJson, HttpError, type ApiRequestInit } from '../utils/api';
import type { DirectMessageContact, DirectMessageItem, Message, SearchMode, SearchResult } from '../types';
import type { SendReceipt } from '../composables/useOutbox';

export type SearchFallbackReason =
  | 'not_configured'
  | 'provider_error'
  | 'index_error'
  | 'index_empty'
  | 'no_semantic_terms'
  | 'complex_expression'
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

export async function listMessages<T extends Message = Message>(
  params: URLSearchParams,
  options?: ApiRequestInit,
  retrySignal = options?.signal,
): Promise<MessagePage<T>> {
  const url: string = `/api/ui/messages?${params}`;
  const read = (): Promise<Partial<MessagePage<T>>> => fetchJson<Partial<MessagePage<T>>>(url, options);
  const data: Partial<MessagePage<T>> = await read().catch(async (error: unknown) => {
    if (
      !params.has('q') ||
      !(error instanceof HttpError) ||
      error.status !== 503 ||
      error.code !== 'DATABASE_UNAVAILABLE'
    )
      throw error;
    retrySignal?.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    retrySignal?.throwIfAborted();
    return read();
  });
  return { messages: data.messages ?? [], nextCursor: data.nextCursor ?? null, search: data.search ?? null };
}

export async function messageContext(
  params: URLSearchParams,
  options?: ApiRequestInit,
): Promise<Message[]> {
  return (await fetchJson<{ messages: Message[] }>(`/api/ui/messages/context?${params}`, options)).messages ?? [];
}

export async function messageWindow(
  params: URLSearchParams,
  options?: ApiRequestInit,
): Promise<Message[]> {
  return (await fetchJson<{ messages: Message[] }>(`/api/ui/messages/window?${params}`, options)).messages ?? [];
}

export async function messagesByKeys(
  keys: Array<{ accountId: string; groupId: string; messageId: string }>,
  signal?: AbortSignal,
): Promise<Message[]> {
  return (
    (
      await fetchJson<{ messages: Message[] }>('/api/ui/messages/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keys, raw: false }),
        signal,
      })
    ).messages ?? []
  );
}

export async function searchMessages(params: URLSearchParams, signal: AbortSignal): Promise<SearchResult[]> {
  // Let an issued preview finish: aborting fetch does not cancel its SQL.
  // A superseded preview skips the retry and its results are discarded.
  return (await listMessages<SearchResult>(params, undefined, signal)).messages;
}

/** Resolves the first message id in a date range; null only when none exists. */
export async function jumpToMessage(params: URLSearchParams): Promise<string | null> {
  const data = await fetchJson<{ messageId: string | null }>(`/api/ui/messages/jump?${params}`);
  return data.messageId;
}

export async function sendGroupMessage(
  accountId: string,
  groupId: string,
  content: string,
  requestKey?: string,
): Promise<SendReceipt> {
  return fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(requestKey ? { 'Idempotency-Key': requestKey } : {}),
      },
      body: JSON.stringify({ content }),
    },
  );
}

export async function recallMessage(accountId: string, groupId: string, messageId: string): Promise<void> {
  await fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(messageId)}/recall`,
    {
      method: 'POST',
    },
  );
}

export async function sendGroupImage(
  accountId: string,
  groupId: string,
  image: Blob,
  fileName: string,
  requestKey?: string,
): Promise<SendReceipt> {
  const base64: string = await blobToBase64(image);
  return fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages/image`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(requestKey ? { 'Idempotency-Key': requestKey } : {}),
      },
      body: JSON.stringify({ image: base64, fileName }),
    },
  );
}

export interface VideoMetadata {
  width: number;
  height: number;
  duration: number;
}

export async function sendGroupVideo(
  accountId: string,
  groupId: string,
  video: File,
  metadata: VideoMetadata,
  requestKey?: string,
): Promise<SendReceipt> {
  const formData: FormData = new FormData();
  formData.append('width', String(metadata.width));
  formData.append('height', String(metadata.height));
  formData.append('duration', String(metadata.duration));
  formData.append('video', video);
  return fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages/video`,
    {
      method: 'POST',
      headers: requestKey ? { 'Idempotency-Key': requestKey } : undefined,
      body: formData,
    },
  );
}

export async function sendMessageAttitude(
  accountId: string,
  groupId: string,
  messageId: string,
  attitude: string,
  type: 1 | 2 = 1,
): Promise<{ ok: boolean; attitude: string; type: number }> {
  return fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(messageId)}/attitude`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ attitude, type }),
    },
  );
}

export async function sendDirectMessage(
  accountId: string,
  uid: string,
  content: string,
  requestKey?: string,
): Promise<{ ok: boolean; uid: string; mid: string }> {
  return fetchJson(`/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(requestKey ? { 'Idempotency-Key': requestKey } : {}),
    },
    body: JSON.stringify({ uid, content }),
  });
}

export async function sendDirectMessageImage(
  accountId: string,
  uid: string,
  image: Blob,
  fileName: string,
  requestKey?: string,
): Promise<{ ok: boolean; uid: string; mid: string }> {
  const base64: string = await blobToBase64(image);
  return fetchJson(`/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/image`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(requestKey ? { 'Idempotency-Key': requestKey } : {}),
    },
    body: JSON.stringify({ uid, image: base64, fileName }),
  });
}

export async function listDirectMessageContacts(
  accountId: string,
  options: { count?: number; refresh?: boolean; q?: string; signal?: AbortSignal } = {},
): Promise<DirectMessageContact[]> {
  const params = new URLSearchParams();
  if (options.count) params.set('count', String(options.count));
  if (options.refresh) params.set('refresh', '1');
  if (options.q?.trim()) params.set('q', options.q.trim());
  const qs = params.toString();
  const data = await fetchJson<{ contacts?: DirectMessageContact[] }>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/contacts${qs ? `?${qs}` : ''}`,
    { signal: options.signal },
  );
  return data.contacts ?? [];
}

export async function listDirectMessages(
  accountId: string,
  uid: string,
  options: {
    maxId?: string;
    count?: number;
    refresh?: boolean;
    backfill?: boolean;
    q?: string;
    signal?: AbortSignal;
  } = {},
): Promise<{
  messages: DirectMessageItem[];
  nextMaxId: string | null;
  selfUid: string | null;
  canBackfill: boolean;
}> {
  const params = new URLSearchParams();
  if (options.maxId) params.set('maxId', options.maxId);
  if (options.count) params.set('count', String(options.count));
  if (options.refresh) params.set('refresh', '1');
  if (options.backfill) params.set('backfill', '1');
  if (options.q?.trim()) params.set('q', options.q.trim());
  const qs = params.toString();
  const data = await fetchJson<{
    messages?: DirectMessageItem[];
    nextMaxId?: string | null;
    selfUid?: string | null;
    canBackfill?: boolean;
  }>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/${encodeURIComponent(uid)}/messages${qs ? `?${qs}` : ''}`,
    { signal: options.signal },
  );
  return {
    messages: data.messages ?? [],
    nextMaxId: data.nextMaxId ?? null,
    selfUid: data.selfUid ?? null,
    canBackfill: Boolean(data.canBackfill),
  };
}

export async function markDirectMessageRead(accountId: string, uid: string): Promise<void> {
  await fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/${encodeURIComponent(uid)}/read`,
    { method: 'POST' },
  );
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader: FileReader = new FileReader();
    reader.onload = () => {
      const result: string | ArrayBuffer | null = reader.result;
      if (typeof result === 'string') {
        resolve(result.slice(result.indexOf(',') + 1));
      } else {
        reject(new Error('Failed to read image as base64'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'));
    reader.readAsDataURL(blob);
  });
}
