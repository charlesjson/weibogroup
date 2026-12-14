// Typed client for viewer message endpoints (list/window/context/send).
import { fetchJson, HttpError, type ApiRequestInit } from '../utils/api';
import type {
  ConversationPinResult,
  ConversationPinTargetType,
  DirectMessageActionReceipt,
  DirectMessageBlockResult,
  DirectMessageBlockStatusResult,
  DirectMessageContact,
  DirectMessageItem,
  GroupNotificationSettingResult,
  LiveGroupMessage,
  Message,
  PublicDirectMessageBlockResult,
  SearchMode,
  SearchResult,
  ShortUrlInfo,
  SyncWeiboEmojisResult,
  WeiboEmojiManifest,
  WeiboUserCandidate,
} from '../types';
import type { SendReceipt } from '../composables/useOutbox';

export type SearchFallbackReason =
  | 'not_configured'
  | 'provider_error'
  | 'index_error'
  | 'index_empty'
  | 'no_semantic_terms'
  | 'complex_expression'
  | 'cursor_pinned_lexical';

export type SearchFallbackDetail = 'timeout' | 'rate_limited' | 'auth_error' | 'network_error';

export interface SearchExecutionMetadata {
  requestedMode: SearchMode;
  appliedMode: SearchMode;
  semanticApplied: boolean;
  fallbackReason: SearchFallbackReason | null;
  fallbackDetail?: SearchFallbackDetail | null;
  embeddingModel: string | null;
  candidateLimit: number | null;
  semanticCandidateCount: number;
  lexicalCandidateCount?: number;
  candidateSetTruncated: boolean;
  tookMs?: number;
  embeddingMs?: number;
  embeddingCached?: boolean;
  indexCoverage?: number | null;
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

export async function searchMessagesPage(
  params: URLSearchParams,
  signal: AbortSignal,
  abortFetch = false,
): Promise<MessagePage<SearchResult>> {
  return listMessages<SearchResult>(params, abortFetch ? { signal } : undefined, signal);
}

export async function searchMessages(params: URLSearchParams, signal: AbortSignal): Promise<SearchResult[]> {
  return (await searchMessagesPage(params, signal, false)).messages;
}

/** Resolves the first message id in a date range; null only when none exists. */
export async function jumpToMessage(params: URLSearchParams): Promise<string | null> {
  const data = await fetchJson<{ messageId: string | null }>(`/api/ui/messages/jump?${params}`);
  return data.messageId;
}

const JSON_HEADERS = { 'content-type': 'application/json' } as const;
const MAX_IMAGE_FILENAME_LEN = 255 satisfies number;

function idempotencyHeaders(requestKey?: string): Record<string, string> | undefined {
  return requestKey ? { 'Idempotency-Key': requestKey } : undefined;
}

function postJson<T>(url: string, body: unknown, options?: { requestKey?: string; signal?: AbortSignal }): Promise<T> {
  return fetchJson<T>(url, {
    method: 'POST',
    headers: { ...JSON_HEADERS, ...idempotencyHeaders(options?.requestKey) },
    body: JSON.stringify(body),
    signal: options?.signal,
  });
}

function postMultipart<T>(url: string, formData: FormData, requestKey?: string): Promise<T> {
  return fetchJson<T>(url, {
    method: 'POST',
    headers: idempotencyHeaders(requestKey),
    body: formData,
    timeoutMs: 180_000,
  });
}

function clampImageFileName(fileName: string): string {
  const trimmed: string = fileName.trim() || 'image.png';
  if (trimmed.length <= MAX_IMAGE_FILENAME_LEN) return trimmed;
  const dot: number = trimmed.lastIndexOf('.');
  if (dot > 0 && trimmed.length - dot <= 16) {
    const ext: string = trimmed.slice(dot);
    return `${trimmed.slice(0, MAX_IMAGE_FILENAME_LEN - ext.length)}${ext}`;
  }
  return trimmed.slice(0, MAX_IMAGE_FILENAME_LEN);
}

export async function sendGroupMessage(
  accountId: string,
  groupId: string,
  content: string,
  requestKey?: string,
): Promise<SendReceipt> {
  return postJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages`,
    { content },
    { requestKey },
  );
}

export async function recallMessage(accountId: string, groupId: string, messageId: string): Promise<void> {
  await fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(messageId)}/recall`,
    { method: 'POST' },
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
  return postJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages/image`,
    { image: base64, fileName: clampImageFileName(fileName) },
    { requestKey },
  );
}

export interface VideoMetadata {
  width: number;
  height: number;
  duration: number;
}

function buildVideoFormData(video: File, metadata: VideoMetadata, uid?: string): FormData {
  const formData: FormData = new FormData();
  if (uid !== undefined) formData.append('uid', uid);
  formData.append('width', String(metadata.width));
  formData.append('height', String(metadata.height));
  formData.append('duration', String(metadata.duration));
  formData.append('video', video, video.name || 'video.mp4');
  return formData;
}

function buildFileFormData(file: File, uid?: string): FormData {
  const formData: FormData = new FormData();
  if (uid !== undefined) formData.append('uid', uid);
  const name: string = file.name || 'file';
  formData.append('fileName', name);
  formData.append('file', file, name);
  return formData;
}

export async function sendGroupVideo(
  accountId: string,
  groupId: string,
  video: File,
  metadata: VideoMetadata,
  requestKey?: string,
): Promise<SendReceipt> {
  return postMultipart(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages/video`,
    buildVideoFormData(video, metadata),
    requestKey,
  );
}

export async function sendGroupFile(
  accountId: string,
  groupId: string,
  file: File,
  requestKey?: string,
): Promise<SendReceipt> {
  return postMultipart(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages/file`,
    buildFileFormData(file),
    requestKey,
  );
}

export async function sendMessageAttitude(
  accountId: string,
  groupId: string,
  messageId: string,
  attitude: string,
  type: 1 | 2 = 1,
): Promise<{ ok: boolean; attitude: string; type: number }> {
  return postJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(messageId)}/attitude`,
    { attitude, type },
  );
}

export async function sendDirectMessage(
  accountId: string,
  uid: string,
  content: string,
  requestKey?: string,
): Promise<{ ok: boolean; uid: string; mid: string }> {
  return postJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages`,
    { uid, content },
    { requestKey },
  );
}

export async function sendDirectMessageImage(
  accountId: string,
  uid: string,
  image: Blob,
  fileName: string,
  requestKey?: string,
): Promise<{ ok: boolean; uid: string; mid: string }> {
  const base64: string = await blobToBase64(image);
  return postJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/image`,
    { uid, image: base64, fileName: clampImageFileName(fileName) },
    { requestKey },
  );
}

export async function sendDirectMessageFile(
  accountId: string,
  uid: string,
  file: File,
  requestKey?: string,
): Promise<{ ok: boolean; uid: string; mid: string; fid?: string }> {
  return postMultipart(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/file`,
    buildFileFormData(file, uid),
    requestKey,
  );
}

export async function sendDirectMessageVideo(
  accountId: string,
  uid: string,
  video: File,
  metadata: VideoMetadata,
  requestKey?: string,
): Promise<{ ok: boolean; uid: string; mid: string; fid?: string }> {
  return postMultipart(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/video`,
    buildVideoFormData(video, metadata, uid),
    requestKey,
  );
}

export async function recallDirectMessage(
  accountId: string,
  messageId: string,
): Promise<DirectMessageActionReceipt> {
  return fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/${encodeURIComponent(messageId)}/recall`,
    {
      method: 'POST',
    },
  );
}

export async function deleteDirectMessage(
  accountId: string,
  messageId: string,
): Promise<DirectMessageActionReceipt> {
  return fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/${encodeURIComponent(messageId)}/destroy`,
    {
      method: 'POST',
    },
  );
}

export async function destroyAllPublicDirectMessages(accountId: string): Promise<{ ok: boolean }> {
  return fetchJson(`/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/public/destroy-all`, {
    method: 'POST',
  });
}

export async function listBilateralFriends(
  accountId: string,
  options: { q?: string; signal?: AbortSignal } = {},
): Promise<WeiboUserCandidate[]> {
  const params = new URLSearchParams();
  if (options.q?.trim()) params.set('q', options.q.trim());
  const qs = params.toString();
  const data = await fetchJson<{ friends?: WeiboUserCandidate[] }>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/friends/bilateral${qs ? `?${qs}` : ''}`,
    { signal: options.signal },
  );
  return data.friends ?? [];
}

export async function lookupWeiboUser(
  accountId: string,
  query: { uid?: string; screenName?: string },
  options: { signal?: AbortSignal } = {},
): Promise<WeiboUserCandidate> {
  const params = new URLSearchParams();
  if (query.uid?.trim()) params.set('uid', query.uid.trim());
  if (query.screenName?.trim()) params.set('screenName', query.screenName.trim());
  const data = await fetchJson<{ user: WeiboUserCandidate }>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/weibo-users/lookup?${params}`,
    { signal: options.signal },
  );
  return data.user;
}

export async function setConversationPin(
  accountId: string,
  targetType: ConversationPinTargetType,
  targetId: string,
  pinned: boolean,
): Promise<ConversationPinResult> {
  return fetchJson(`/api/ui/accounts/${encodeURIComponent(accountId)}/conversations/pin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetType, targetId, pinned }),
  });
}

export async function getGroupNotificationSetting(
  accountId: string,
  groupId: string,
  signal?: AbortSignal,
): Promise<GroupNotificationSettingResult> {
  return fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/notification-setting`,
    { signal },
  );
}

export async function setGroupNotificationSetting(
  accountId: string,
  groupId: string,
  muted: boolean,
): Promise<GroupNotificationSettingResult> {
  return fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/notification-setting`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ muted }),
    },
  );
}

export async function checkDirectMessageBlock(
  accountId: string,
  options: { uids?: string[]; includePublic?: boolean; signal?: AbortSignal } = {},
): Promise<DirectMessageBlockStatusResult> {
  const params = new URLSearchParams();
  const cleanUids = (options.uids ?? []).map((u) => u.trim()).filter(Boolean);
  if (cleanUids.length) params.set('uids', cleanUids.join(','));
  if (options.includePublic) params.set('includePublic', '1');
  const qs = params.toString();
  const data = await fetchJson<Partial<DirectMessageBlockStatusResult>>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/block-status${qs ? `?${qs}` : ''}`,
    { signal: options.signal },
  );
  return {
    users: data.users ?? {},
    publicBlocked: data.publicBlocked ?? null,
  };
}

export async function setDirectMessageBlock(
  accountId: string,
  uids: string[],
  blocked: boolean,
): Promise<DirectMessageBlockResult> {
  return fetchJson(`/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/block`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uids, blocked }),
  });
}

export async function setPublicDirectMessageBlock(
  accountId: string,
  blocked: boolean,
): Promise<PublicDirectMessageBlockResult> {
  return fetchJson(`/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/public/block-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ blocked }),
  });
}

export async function fetchGroupMessagesLive(
  accountId: string,
  groupId: string,
  messageIds: string[],
  signal?: AbortSignal,
): Promise<LiveGroupMessage[]> {
  const data = await fetchJson<{ messages?: LiveGroupMessage[] }>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages/fetch-live`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messageIds }),
      signal,
    },
  );
  return data.messages ?? [];
}

export async function fetchDirectMessagesLive(
  accountId: string,
  messageIds: string[],
  signal?: AbortSignal,
): Promise<DirectMessageItem[]> {
  const data = await fetchJson<{ messages?: DirectMessageItem[] }>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/direct-messages/fetch-live`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messageIds }),
      signal,
    },
  );
  return data.messages ?? [];
}

export async function resolveShortUrl(
  accountId: string,
  url: string,
  signal?: AbortSignal,
): Promise<ShortUrlInfo> {
  const params = new URLSearchParams({ url: url.trim() });
  return fetchJson<ShortUrlInfo>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/short-url/info?${params}`,
    { signal },
  );
}

export async function getWeiboEmojiManifest(signal?: AbortSignal): Promise<WeiboEmojiManifest> {
  const data = await fetchJson<Partial<WeiboEmojiManifest>>('/api/ui/emojis/manifest', { signal });
  const emojis = data.emojis ?? {};
  return {
    emojis,
    updatedAt: data.updatedAt ?? null,
    count: typeof data.count === 'number' ? data.count : Object.keys(emojis).length,
  };
}

export async function syncWeiboEmojis(accountId: string): Promise<SyncWeiboEmojisResult> {
  const data = await fetchJson<Partial<SyncWeiboEmojisResult>>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/emojis/sync`,
    { method: 'POST' },
  );
  const emojis = data.emojis ?? {};
  return {
    ok: Boolean(data.ok),
    total: typeof data.total === 'number' ? data.total : Object.keys(emojis).length,
    added: typeof data.added === 'number' ? data.added : 0,
    updatedAt: data.updatedAt ?? null,
    emojis,
  };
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
