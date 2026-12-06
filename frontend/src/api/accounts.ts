// Typed client for account/group/admin-stats endpoints.
import { fetchJson } from '../utils/api';
import type { Account, AdminStats, Group, ManagedAccount, UserProfile } from '../types';

export async function listAccounts(): Promise<Account[]> {
  const accounts: Account[] = [];
  let cursor: string | null = null;
  do {
    const params: URLSearchParams = new URLSearchParams({ limit: '500' });
    if (cursor) params.set('cursor', cursor);
    const page = await fetchJson<{ accounts?: Account[]; nextCursor?: string | null }>(
      `/api/ui/accounts?${params}`,
    );
    accounts.push(...(page.accounts ?? []));
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return accounts;
}

export async function listManagedAccounts(
  state: 'active' | 'archived' | 'all' = 'all',
): Promise<ManagedAccount[]> {
  const params: URLSearchParams = new URLSearchParams({ state });
  return (await fetchJson<{ accounts?: ManagedAccount[] }>(`/api/admin/accounts?${params}`)).accounts ?? [];
}

export async function archiveAccount(accountId: string): Promise<void> {
  await fetchJson(`/api/admin/accounts/${encodeURIComponent(accountId)}/archive`, { method: 'POST' });
}

export async function restoreAccount(accountId: string): Promise<void> {
  await fetchJson(`/api/admin/accounts/${encodeURIComponent(accountId)}/restore`, { method: 'POST' });
}

export async function permanentlyDeleteAccount(
  accountId: string,
  confirmation: string,
  deleteProfile = true,
): Promise<void> {
  const params: URLSearchParams = new URLSearchParams({ deleteProfile: deleteProfile ? '1' : '0' });
  await fetchJson(`/api/admin/accounts/${encodeURIComponent(accountId)}?${params}`, {
    method: 'DELETE',
    headers: { 'If-Match': JSON.stringify(confirmation) },
  });
}

export async function requestProfileSync(accountId: string, groupId: string): Promise<void> {
  await fetchJson(
    `/api/admin/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/profile-sync`,
    { method: 'POST' },
  );
}

export async function listAccountGroups(accountId: string, signal?: AbortSignal): Promise<Group[]> {
  const groups: Group[] = [];
  let cursor: string | null = null;
  do {
    const params: URLSearchParams = new URLSearchParams({ accountId, limit: '1000' });
    if (cursor) params.set('cursor', cursor);
    const page = await fetchJson<{ groups?: Group[]; nextCursor?: string | null }>(
      `/api/ui/groups?${params}`,
      { signal },
    );
    groups.push(...(page.groups ?? []));
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return groups;
}

export async function getAdminStats(): Promise<AdminStats> {
  return fetchJson<AdminStats>('/api/admin/stats');
}

export async function updateAccount(
  accountId: string,
  patch: { label: string; profileDir: string; enabled: boolean },
): Promise<void> {
  await fetchJson(`/api/admin/accounts/${encodeURIComponent(accountId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export async function setGroupTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
  await fetchJson(
    `/api/admin/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tracked }),
    },
  );
}

export async function saveGroupOrder(accountId: string, groupIds: string[]): Promise<void> {
  await fetchJson(`/api/admin/accounts/${encodeURIComponent(accountId)}/groups/order`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ groupIds }),
  });
}

export async function saveAccountOrder(accountIds: string[]): Promise<void> {
  await fetchJson('/api/admin/accounts/order', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountIds }),
  });
}

/** Deletes collected messages for a whole account, or one group when given. */
export async function deleteAccountMessages(accountId: string, groupId?: string | null): Promise<void> {
  const base: string = `/api/admin/accounts/${encodeURIComponent(accountId)}/messages`;
  const path: string = groupId ? `${base}?groupId=${encodeURIComponent(groupId)}` : base;
  await fetchJson(path, { method: 'DELETE' });
}

export async function listGroupMembers(
  accountId: string,
  groupId: string,
  params: URLSearchParams,
  signal?: AbortSignal,
): Promise<{ members: UserProfile[]; total: number }> {
  const data = await fetchJson<{ members?: UserProfile[]; total?: number }>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/members?${params}`,
    { signal },
  );
  return { members: data.members ?? [], total: data.total ?? 0 };
}

export async function listUserProfiles(
  params: URLSearchParams,
  signal?: AbortSignal,
): Promise<{ users: UserProfile[]; total: number }> {
  const data = await fetchJson<{ users?: UserProfile[]; total?: number }>(`/api/ui/users?${params}`, {
    signal,
  });
  return { users: data.users ?? [], total: data.total ?? data.users?.length ?? 0 };
}

export function markGroupRead(accountId: string, groupId: string, messageId: string) {
  return fetchJson<import('./wire').GroupReadState>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/read-position`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messageId }),
      keepalive: true,
    },
  );
}

export function markGroupAllRead(accountId: string, groupId: string) {
  return fetchJson<import('./wire').GroupReadState>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/read-all`,
    {
      method: 'POST',
      keepalive: true,
    },
  );
}
