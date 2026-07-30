import { fetchJson } from '../utils/api';

/** Exchanges the administrator secret for the server-managed HttpOnly session. */
export async function createAdminSession(token: string): Promise<void> {
  await fetchJson('/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
}
