import { fetchJson, HttpError } from '../utils/api';

export interface AuthUser {
  id: string;
  username: string;
  role: 'admin' | 'user';
}

export interface AuthStatus {
  setupRequired: boolean;
  registrationEnabled: boolean;
  lazycatSsoEnabled?: boolean;
  lazycatLinkPending?: boolean;
  lazycatSetupRequired?: boolean;
}

export function getAuthStatus(): Promise<AuthStatus> {
  return fetchJson<AuthStatus>('/api/auth/status');
}

export async function getCurrentUser(): Promise<AuthUser | null> {
  try {
    const result = await fetchJson<{ user: AuthUser }>('/api/auth/me', {
      notifyAuthenticationRequired: false,
    });
    return result.user;
  } catch (error: unknown) {
    if (error instanceof HttpError && error.status === 401) return null;
    throw error;
  }
}

export async function loginUser(username: string, password: string): Promise<AuthUser> {
  const result = await fetchJson<{ user: AuthUser }>('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  return result.user;
}

export async function registerUser(input: { username: string; password: string }): Promise<AuthUser> {
  const result = await fetchJson<{ user: AuthUser }>('/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  return result.user;
}

export async function logoutUser(): Promise<void> {
  await fetchJson('/api/auth/logout', { method: 'POST' });
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await fetchJson('/api/auth/change-password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}
