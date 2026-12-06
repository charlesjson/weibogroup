import { fetchJson } from '../utils/api';

export type ApplicationUserRole = 'admin' | 'user';
export type ApplicationUserStatus = 'pending' | 'active' | 'disabled';

export interface ManagedApplicationUser {
  id: string;
  username: string;
  role: ApplicationUserRole;
  status: ApplicationUserStatus;
  lastLoginAt: number | null;
  createdAt: number;
  updatedAt: number;
  accountCount: number;
  apiTokenCount: number;
  ruleCount: number;
  activeSessionCount: number;
}

export async function listApplicationUsers(): Promise<ManagedApplicationUser[]> {
  return (await fetchJson<{ users: ManagedApplicationUser[] }>('/api/admin/application-users')).users;
}

export async function createApplicationUser(input: {
  username: string;
  password: string;
  role: ApplicationUserRole;
}): Promise<void> {
  await fetchJson('/api/admin/application-users', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function updateApplicationUser(
  userId: string,
  patch: { username?: string; role?: ApplicationUserRole; status?: 'active' | 'disabled' },
): Promise<void> {
  await fetchJson(`/api/admin/application-users/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export async function resetApplicationUserPassword(userId: string, password: string): Promise<void> {
  await fetchJson(`/api/admin/application-users/${encodeURIComponent(userId)}/reset-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
}

export async function revokeApplicationUserSessions(userId: string): Promise<void> {
  await fetchJson(`/api/admin/application-users/${encodeURIComponent(userId)}/revoke-sessions`, {
    method: 'POST',
  });
}

export async function deleteApplicationUser(userId: string): Promise<void> {
  await fetchJson(`/api/admin/application-users/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
  });
}

export async function batchDeleteApplicationUsers(
  userIds: string[],
): Promise<{ ok: boolean; deletedUserIds: string[]; deletedCount: number }> {
  return await fetchJson<{ ok: boolean; deletedUserIds: string[]; deletedCount: number }>(
    '/api/admin/application-users/batch-delete',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userIds }),
    },
  );
}
