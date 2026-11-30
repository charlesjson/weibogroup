import { createHash, randomBytes } from 'node:crypto';

export const USER_SESSION_COOKIE = 'wg_session' satisfies string;
export const USER_SESSION_MAX_AGE_SECONDS: number = 7 * 24 * 60 * 60;

export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest]: string[] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}

export function serializeUserSessionCookie(token: string, options: { secure?: boolean } = {}): string {
  return [
    `${USER_SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${USER_SESSION_MAX_AGE_SECONDS}`,
    ...(options.secure ? ['Secure'] : []),
  ].join('; ');
}

export function serializeExpiredUserSessionCookie(options: { secure?: boolean } = {}): string {
  return [
    `${USER_SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    ...(options.secure ? ['Secure'] : []),
  ].join('; ');
}
