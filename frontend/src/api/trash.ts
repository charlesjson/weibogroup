import type { Message } from '../types';
import { fetchJson } from '../utils/api';

export interface MessageKey {
  accountId: string;
  groupId: string;
  messageId: string;
}

export interface TrashMessage extends Message {
  deletedAt: number | null;
}

export interface TrashTarget {
  accountId?: string;
  groupId?: string;
  keys?: MessageKey[];
}

export async function listTrash(
  options: {
    accountId?: string;
    groupId?: string;
    limit: number;
    offset: number;
  },
  signal?: AbortSignal,
): Promise<{ messages: TrashMessage[]; total: number }> {
  const params: URLSearchParams = new URLSearchParams({
    limit: String(options.limit),
    offset: String(options.offset),
  });
  if (options.accountId) params.set('accountId', options.accountId);
  if (options.groupId) params.set('groupId', options.groupId);
  const response = await fetchJson<{ messages?: TrashMessage[]; total?: number }>(
    `/api/admin/messages/trash?${params}`,
    { signal },
  );
  return { messages: response.messages ?? [], total: response.total ?? 0 };
}

export async function restoreTrash(target: TrashTarget): Promise<number> {
  const response = await fetchJson<{ restored: number }>('/api/admin/messages/trash/restore', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(target),
  });
  return response.restored;
}

export async function purgeTrash(target: TrashTarget): Promise<{ messages: number; assets: number }> {
  const response = await fetchJson<{ deleted: { messages: number; assets: number } }>(
    '/api/admin/messages/trash/purge',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(target),
    },
  );
  return response.deleted;
}
