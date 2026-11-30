import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createApiError } from './contracts/common.js';
import type { ChatDatabase } from '../db/index.js';
import { cookieValue, hashSessionToken, USER_SESSION_COOKIE } from '../auth/session.js';
import { rootLogger } from '../logger.js';

export interface ResolvedBrowserSession {
  user: NonNullable<Awaited<ReturnType<ChatDatabase['auth']['resolveSession']>>>;
  tokenHash: string;
}

export async function resolveBrowserSession(
  request: FastifyRequest,
  db: ChatDatabase,
): Promise<ResolvedBrowserSession | undefined> {
  const token: string | undefined = cookieValue(request.headers.cookie, USER_SESSION_COOKIE);
  if (!token) return undefined;
  const tokenHash: string = hashSessionToken(token);
  const user: Awaited<ReturnType<typeof db.auth.resolveSession>> = await db.auth.resolveSession(
    tokenHash,
    Math.floor(Date.now() / 1000),
  );
  return user ? { user, tokenHash } : undefined;
}

function requiresBrowserIdentity(url: string): boolean {
  const pathname: string = url.split('?', 1)[0];
  return (
    pathname.startsWith('/api/ui/') ||
    pathname.startsWith('/api/admin/') ||
    pathname === '/ws' ||
    pathname === '/api/auth/me' ||
    pathname === '/api/auth/logout' ||
    pathname === '/api/auth/change-password'
  );
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function expectedRequestOrigin(request: FastifyRequest): string | undefined {
  const protocol: string =
    firstHeader(request.headers['x-forwarded-proto'])?.split(',')[0]?.trim() || request.protocol;
  let host: string | undefined =
    firstHeader(request.headers['x-forwarded-host'])?.split(',')[0]?.trim() || request.headers.host;
  const port: string | undefined = firstHeader(request.headers['x-forwarded-port'])?.split(',')[0]?.trim();
  if (!host) return undefined;
  const hostHasPort: boolean = host.startsWith('[') ? host.includes(']:') : /:\d+$/.test(host);
  const defaultPort: '443' | '80' = protocol === 'https' ? '443' : '80';
  if (!hostHasPort && port && port !== defaultPort) host = `${host}:${port}`;
  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return undefined;
  }
}

export function hasAllowedWebSocketOrigin(request: FastifyRequest): boolean {
  const origin: string | undefined = request.headers.origin;
  const expected: string | undefined = expectedRequestOrigin(request);
  if (!origin || !expected) return false;
  try {
    return new URL(origin).origin === expected;
  } catch {
    return false;
  }
}

export function requirePrincipal(request: FastifyRequest): NonNullable<FastifyRequest['principal']> {
  if (!request.principal) throw new Error('Authenticated principal is missing');
  return request.principal;
}

export function isAdministrator(request: FastifyRequest): boolean {
  return requirePrincipal(request).role === 'admin';
}

/** Send the shared denial response before any administrator-only work runs. */
export function requireAdministrator(request: FastifyRequest, reply: FastifyReply): boolean {
  if (isAdministrator(request)) return true;
  void reply.code(403).send(createApiError('ADMINISTRATOR_REQUIRED', 'Administrator role is required'));
  return false;
}

export function registerUserSessionAuthHook(app: FastifyInstance, db: ChatDatabase): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!requiresBrowserIdentity(request.url)) return;
    const sessionToken: string | undefined = cookieValue(request.headers.cookie, USER_SESSION_COOKIE);
    const session: ResolvedBrowserSession | undefined = await resolveBrowserSession(request, db);
    if (!session) {
      rootLogger.warn(
        {
          method: request.method,
          endpoint: request.url.split('?', 1)[0],
          sessionCookiePresent: Boolean(sessionToken),
          reason: sessionToken ? 'invalid_or_expired' : 'missing',
        },
        'browser session rejected',
      );
      return reply
        .code(401)
        .send({ code: 'AUTHENTICATION_REQUIRED', error: 'A valid user session is required' });
    }
    if (request.url.split('?', 1)[0] === '/ws' && !hasAllowedWebSocketOrigin(request)) {
      return reply
        .code(403)
        .send({ code: 'WEBSOCKET_ORIGIN_REJECTED', error: 'WebSocket origin is not allowed' });
    }
    request.principal = {
      userId: session.user.id,
      username: session.user.username,
      role: session.user.role,
      credential: 'session',
      sessionTokenHash: session.tokenHash,
    };
  });
}
