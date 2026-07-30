import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const ADMIN_SESSION_COOKIE = 'wg_admin';
export const ADMIN_SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export function safeSecretEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

function signSession(payload: string, adminToken: string): string {
  return createHmac('sha256', adminToken).update(payload).digest('hex');
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}

export function createAdminSessionValue(
  adminToken: string,
  nowEpoch = Math.floor(Date.now() / 1000),
): string {
  const expires = nowEpoch + ADMIN_SESSION_MAX_AGE_SECONDS;
  const payload = `admin:${expires}`;
  return `${Buffer.from(payload).toString('base64url')}.${signSession(payload, adminToken)}`;
}

export function hasValidAdminSession(
  cookieHeader: string | undefined,
  adminToken: string | undefined,
  nowEpoch = Math.floor(Date.now() / 1000),
): boolean {
  if (!adminToken) return false;
  const session = cookieValue(cookieHeader, ADMIN_SESSION_COOKIE);
  if (!session) return false;
  const [payload64, signature, ...extra] = session.split('.');
  if (!payload64 || !signature || extra.length > 0) return false;
  try {
    const payload = Buffer.from(payload64, 'base64url').toString('utf8');
    if (Buffer.from(payload, 'utf8').toString('base64url') !== payload64) return false;
    const [role, rawExpires, ...payloadExtra] = payload.split(':');
    const expires = Number(rawExpires);
    return role === 'admin'
      && payloadExtra.length === 0
      && Number.isSafeInteger(expires)
      && expires > nowEpoch
      && safeSecretEqual(signature, signSession(payload, adminToken));
  } catch {
    return false;
  }
}

export function serializeAdminSessionCookie(
  value: string,
  options: { secure?: boolean } = {},
): string {
  return [
    `${ADMIN_SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${ADMIN_SESSION_MAX_AGE_SECONDS}`,
    ...(options.secure ? ['Secure'] : []),
  ].join('; ');
}
