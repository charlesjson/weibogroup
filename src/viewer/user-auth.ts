import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ChatDatabase } from '../db/index.js';
import { cookieValue, hashSessionToken, USER_SESSION_COOKIE } from '../auth/session.js';

function requiresBrowserIdentity(url: string): boolean {
  const pathname = url.split('?', 1)[0];
  return pathname.startsWith('/api/ui/')
    || pathname.startsWith('/api/admin/')
    || pathname === '/ws'
    || pathname === '/api/auth/me'
    || pathname === '/api/auth/logout';
}

export function requirePrincipal(request: FastifyRequest): NonNullable<FastifyRequest['principal']> {
  if (!request.principal) throw new Error('Authenticated principal is missing');
  return request.principal;
}

export function isAdministrator(request: FastifyRequest): boolean {
  return requirePrincipal(request).role === 'admin';
}

export function registerUserSessionAuthHook(app: FastifyInstance, db: ChatDatabase): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!requiresBrowserIdentity(request.url)) return;
    const token = cookieValue(request.headers.cookie, USER_SESSION_COOKIE);
    const user = token
      ? await db.auth.resolveSession(hashSessionToken(token), Math.floor(Date.now() / 1000))
      : undefined;
    if (!user) {
      return reply.code(401).send({ code: 'AUTHENTICATION_REQUIRED', error: 'A valid user session is required' });
    }
    request.principal = {
      userId: user.id,
      username: user.username,
      role: user.role,
      credential: 'session',
      sessionTokenHash: hashSessionToken(token!),
    };
  });
}
