import { fetchJson } from '../utils/api';

export interface SpecialFollowItem {
  uid: string;
  alias: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  screenName: string | null;
  avatarUrl: string | null;
}

export interface SpecialFollowUnreadMessage {
  messageId: string;
  messageTime: number | null;
  senderUid: string;
  senderName: string | null;
  alias: string;
  contentPreview: string;
}

export interface GroupUnreadSpecialFollowsResponse {
  count: number;
  truncated: boolean;
  messages: SpecialFollowUnreadMessage[];
  followUids: string[];
}

export interface SpecialFollowGroupSummary {
  accountId: string;
  groupId: string;
  count: number;
}

export interface SpecialFollowUnreadSummaryResponse {
  followUids: string[];
  byGroup: Record<string, SpecialFollowGroupSummary>;
}

export async function listSpecialFollows(signal?: AbortSignal): Promise<{ follows: SpecialFollowItem[]; maxCount: number }> {
  const response = await fetchJson<{ follows?: SpecialFollowItem[]; maxCount?: number }>('/api/admin/special-follows', {
    signal,
  });
  return {
    follows: Array.isArray(response.follows) ? response.follows : [],
    maxCount: Number(response.maxCount ?? 200),
  };
}

export async function createSpecialFollow(input: {
  uid: string;
  alias?: string;
  enabled?: boolean;
}): Promise<SpecialFollowItem> {
  const response = await fetchJson<{ follow: SpecialFollowItem }>('/api/admin/special-follows', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  return response.follow;
}

export async function updateSpecialFollow(
  uid: string,
  input: { alias?: string; enabled?: boolean },
): Promise<SpecialFollowItem> {
  const response = await fetchJson<{ follow: SpecialFollowItem }>(
    `/api/admin/special-follows/${encodeURIComponent(uid)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
  return response.follow;
}

export async function deleteSpecialFollow(uid: string): Promise<void> {
  await fetchJson<{ ok: boolean }>(`/api/admin/special-follows/${encodeURIComponent(uid)}`, {
    method: 'DELETE',
  });
}

export async function getGroupUnreadSpecialFollows(
  accountId: string,
  groupId: string,
  signal?: AbortSignal,
): Promise<GroupUnreadSpecialFollowsResponse> {
  const response = await fetchJson<Partial<GroupUnreadSpecialFollowsResponse>>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/special-follows/unread`,
    { signal },
  );
  return {
    count: Number(response.count ?? 0),
    truncated: Boolean(response.truncated),
    messages: Array.isArray(response.messages) ? response.messages : [],
    followUids: Array.isArray(response.followUids) ? response.followUids : [],
  };
}

export async function markSpecialFollowRead(
  accountId: string,
  groupId: string,
  messageId: string,
): Promise<void> {
  await fetchJson(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/special-follows/read`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messageId }),
    },
  );
}

export async function getSpecialFollowUnreadSummary(
  accountId?: string | null,
  signal?: AbortSignal,
): Promise<SpecialFollowUnreadSummaryResponse> {
  const params: URLSearchParams = new URLSearchParams();
  if (accountId) params.set('accountId', accountId);
  const query: string = params.toString();
  const response = await fetchJson<Partial<SpecialFollowUnreadSummaryResponse>>(
    `/api/ui/special-follows/unread-summary${query ? `?${query}` : ''}`,
    { signal },
  );
  return {
    followUids: Array.isArray(response.followUids) ? response.followUids : [],
    byGroup: response.byGroup ?? {},
  };
}
