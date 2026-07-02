// Typed client for account/group/admin-stats endpoints.
import { fetchJson } from '../utils/api';
import type { Account, AdminStats, Group, UserProfile } from '../types';

export async function listAccounts(): Promise<Account[]> {
  return (await fetchJson<{ accounts: Account[] }>('/api/accounts')).accounts ?? [];
}

export async function listAccountGroups(accountId: string): Promise<Group[]> {
  return (await fetchJson<{ groups: Group[] }>(`/api/accounts/${encodeURIComponent(accountId)}/groups`)).groups ?? [];
}

export async function getAdminStats(): Promise<AdminStats> {
  return fetchJson<AdminStats>('/api/admin/stats');
}

export async function setGroupTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
  await fetchJson(`/api/admin/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tracked }),
  });
}

/** Deletes collected messages for a whole account, or one group when given. */
export async function deleteAccountMessages(accountId: string, groupId?: string | null): Promise<void> {
  const base = `/api/admin/accounts/${encodeURIComponent(accountId)}/messages`;
  const path = groupId ? `${base}?groupId=${encodeURIComponent(groupId)}` : base;
  await fetchJson(path, { method: 'DELETE' });
}

export async function listGroupMembers(
  accountId: string,
  groupId: string,
  params: URLSearchParams,
): Promise<{ members: UserProfile[]; total: number }> {
  const data = await fetchJson<{ members?: UserProfile[]; total?: number }>(
    `/api/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/members?${params}`,
  );
  return { members: data.members ?? [], total: data.total ?? 0 };
}

export async function listUserProfiles(params: URLSearchParams): Promise<{ users: UserProfile[]; total: number }> {
  const data = await fetchJson<{ users?: UserProfile[]; total?: number }>(`/api/users?${params}`);
  return { users: data.users ?? [], total: data.total ?? data.users?.length ?? 0 };
}
