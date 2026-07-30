import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ViewerContext } from '../context.js';
import {
  hashPassword, isValidPassword, isValidUsername, normalizeUsername, verifyPassword,
} from '../../auth/password.js';
import {
  generateSessionToken,
  hashSessionToken,
  serializeExpiredUserSessionCookie,
  serializeUserSessionCookie,
  USER_SESSION_COOKIE,
  USER_SESSION_MAX_AGE_SECONDS,
  cookieValue,
} from '../../auth/session.js';
import {
  RegistrationDisabledError, UsernameTakenError, type AppUserRecord, type AuthenticatedUser,
} from '../../db/repo/auth.js';
import { requirePrincipal } from '../user-auth.js';

interface RegisterBody {
  username: string;
  password: string;
}

interface LoginBody {
  username: string;
  password: string;
}

interface ChangePasswordBody {
  currentPassword: string;
  newPassword: string;
}

const DUMMY_PASSWORD_HASH = 'scrypt$16384$8$1$d2VpYm9ncm91cC1kdW1teQ$naW9Hv9bnEvF_MhABNRdqQVSFtV2uquKCsj2qW-kL1DzuGWgw5lN9spH2FQxZxZdMbww73KW6S8_NhmDm_emGw';
const LOGIN_WINDOW_SECONDS = 15 * 60;
const LOGIN_USER_LIMIT = 10;
const LOGIN_IP_LIMIT = 100;
const CHANGE_PASSWORD_LIMIT = 5;
const REGISTER_WINDOW_SECONDS = 60 * 60;
const REGISTER_IP_LIMIT = 20;

const credentialsSchema = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['username', 'password'],
  properties: {
    username: { type: 'string' as const, minLength: 3, maxLength: 32 },
    password: { type: 'string' as const, minLength: 12, maxLength: 256 },
  },
};

function publicUser(user: AppUserRecord): Pick<AppUserRecord, 'id' | 'username' | 'role'> {
  return { id: user.id, username: user.username, role: user.role };
}

function secureRequest(request: FastifyRequest): boolean {
  return request.protocol === 'https';
}

function requestMetadata(request: FastifyRequest): { ipAddress: string; userAgent?: string } {
  return { ipAddress: request.ip, userAgent: request.headers['user-agent'] };
}

async function consumeLimit(
  request: FastifyRequest,
  reply: FastifyReply,
  context: ViewerContext,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  if (!context.authRateLimiter) return true;
  const result = await context.authRateLimiter.consume(key, limit, windowSeconds);
  if (result.allowed) return true;
  reply.header('retry-after', String(result.retryAfterSeconds));
  void reply.code(429).send({
    code: 'RATE_LIMITED', error: 'Too many authentication attempts', retryAfter: result.retryAfterSeconds,
  });
  return false;
}

async function establishSession(
  request: FastifyRequest,
  reply: FastifyReply,
  context: ViewerContext,
  user: AppUserRecord,
): Promise<void> {
  const token = generateSessionToken();
  await context.db.auth.createSession({
    userId: user.id,
    tokenHash: hashSessionToken(token),
    expiresAt: Math.floor(Date.now() / 1000) + USER_SESSION_MAX_AGE_SECONDS,
    userAgent: request.headers['user-agent'],
  });
  reply.header('set-cookie', serializeUserSessionCookie(token, { secure: secureRequest(request) }));
}

async function establishLoginSession(
  request: FastifyRequest,
  reply: FastifyReply,
  context: ViewerContext,
  credentials: AuthenticatedUser,
): Promise<AppUserRecord | undefined> {
  const token = generateSessionToken();
  const user = await context.db.auth.createLoginSession({
    userId: credentials.id,
    expectedPasswordHash: credentials.passwordHash,
    tokenHash: hashSessionToken(token),
    expiresAt: Math.floor(Date.now() / 1000) + USER_SESSION_MAX_AGE_SECONDS,
    userAgent: request.headers['user-agent'],
  });
  if (!user) return undefined;
  reply.header('set-cookie', serializeUserSessionCookie(token, { secure: secureRequest(request) }));
  return user;
}

export function registerAuthRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.get('/api/auth/status', { schema: { hide: true } }, async () => {
    const status = await context.db.auth.registrationStatus();
    return {
      setupRequired: status.setupRequired,
      registrationEnabled: status.setupRequired || context.config.registrationEnabled,
    };
  });

  app.post<{ Body: RegisterBody }>('/api/auth/register', {
    schema: { hide: true, body: credentialsSchema },
  }, async (request, reply) => {
    const username = normalizeUsername(request.body.username);
    if (!isValidUsername(username)) {
      return reply.code(400).send({ code: 'INVALID_USERNAME', error: 'Username format is invalid' });
    }
    if (!isValidPassword(request.body.password)) {
      return reply.code(400).send({ code: 'INVALID_PASSWORD', error: 'Password length is invalid' });
    }
    const status = await context.db.auth.registrationStatus();
    // Once setup is complete, a closed registration endpoint should reject
    // before running the deliberately expensive scrypt password hash. The
    // repository repeats this check transactionally to cover a concurrent
    // first-registration race.
    if (!status.setupRequired && !context.config.registrationEnabled) {
      return reply.code(403).send({ code: 'REGISTRATION_DISABLED', error: 'Registration is disabled' });
    }
    if (!await consumeLimit(
      request, reply, context, `register:ip:${request.ip}`, REGISTER_IP_LIMIT, REGISTER_WINDOW_SECONDS,
    )) return reply;
    try {
      const user = await context.db.auth.register({
        username,
        passwordHash: await hashPassword(request.body.password),
        registrationEnabled: context.config.registrationEnabled,
      });
      await establishSession(request, reply, context, user);
      await context.db.auth.recordSecurityEvent({
        actorUserId: user.id,
        targetUserId: user.id,
        action: 'user.register',
        ...requestMetadata(request),
        detailJson: { role: user.role },
      });
      return reply.code(201).send({ user: publicUser(user) });
    } catch (error) {
      if (error instanceof RegistrationDisabledError) {
        return reply.code(403).send({ code: 'REGISTRATION_DISABLED', error: 'Registration is disabled' });
      }
      if (error instanceof UsernameTakenError) {
        return reply.code(409).send({ code: 'USERNAME_TAKEN', error: 'Username is already registered' });
      }
      throw error;
    }
  });

  app.post<{ Body: LoginBody }>('/api/auth/login', {
    schema: { hide: true, body: credentialsSchema },
  }, async (request, reply) => {
    const username = normalizeUsername(request.body.username);
    if (!await consumeLimit(
      request, reply, context, `login:ip:${request.ip}`, LOGIN_IP_LIMIT, LOGIN_WINDOW_SECONDS,
    )) return reply;
    const userLimitKey = `login:user:${request.ip}:${username}`;
    if (!await consumeLimit(
      request, reply, context, userLimitKey, LOGIN_USER_LIMIT, LOGIN_WINDOW_SECONDS,
    )) return reply;
    const user = isValidUsername(username) ? await context.db.auth.findForLogin(username) : undefined;
    const passwordValid = await verifyPassword(request.body.password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!user || !passwordValid) {
      await context.db.auth.recordSecurityEvent({
        targetUserId: user?.id,
        action: 'user.login',
        outcome: 'failure',
        ...requestMetadata(request),
        detailJson: { username },
      });
      return reply.code(401).send({ code: 'INVALID_CREDENTIALS', error: 'Username or password is incorrect' });
    }
    const currentUser = await establishLoginSession(request, reply, context, user);
    if (!currentUser) {
      await context.db.auth.recordSecurityEvent({
        targetUserId: user.id,
        action: 'user.login',
        outcome: 'failure',
        ...requestMetadata(request),
        detailJson: { username, reason: 'credentials_changed' },
      });
      return reply.code(401).send({ code: 'INVALID_CREDENTIALS', error: 'Username or password is incorrect' });
    }
    await context.authRateLimiter?.reset(userLimitKey).catch(() => undefined);
    await context.db.auth.recordSecurityEvent({
      actorUserId: currentUser.id,
      targetUserId: currentUser.id,
      action: 'user.login',
      ...requestMetadata(request),
    });
    return { user: publicUser(currentUser) };
  });

  app.get('/api/auth/me', { schema: { hide: true } }, async (request) => {
    const principal = requirePrincipal(request);
    return { user: { id: principal.userId, username: principal.username, role: principal.role } };
  });

  app.post('/api/auth/logout', { schema: { hide: true } }, async (request, reply) => {
    const principal = requirePrincipal(request);
    const token = cookieValue(request.headers.cookie, USER_SESSION_COOKIE);
    if (token) await context.db.auth.revokeSession(hashSessionToken(token));
    await context.db.auth.recordSecurityEvent({
      actorUserId: principal.userId,
      targetUserId: principal.userId,
      action: 'user.logout',
      ...requestMetadata(request),
    });
    reply.header('set-cookie', serializeExpiredUserSessionCookie({ secure: secureRequest(request) }));
    return { ok: true };
  });

  app.post<{ Body: ChangePasswordBody }>('/api/auth/change-password', {
    schema: {
      hide: true,
      body: {
        type: 'object', additionalProperties: false, required: ['currentPassword', 'newPassword'],
        properties: {
          currentPassword: { type: 'string', minLength: 1, maxLength: 256 },
          newPassword: { type: 'string', minLength: 12, maxLength: 256 },
        },
      },
    },
  }, async (request, reply) => {
    const principal = requirePrincipal(request);
    const rateLimitKey = `password-change:session:${principal.sessionTokenHash}`;
    if (!await consumeLimit(
      request, reply, context, rateLimitKey, CHANGE_PASSWORD_LIMIT, LOGIN_WINDOW_SECONDS,
    )) return reply;
    if (!isValidPassword(request.body.newPassword)) {
      return reply.code(400).send({ code: 'INVALID_PASSWORD', error: 'Password length is invalid' });
    }
    const credentials = await context.db.auth.findCredentialsById(principal.userId);
    if (!credentials || !await verifyPassword(request.body.currentPassword, credentials.passwordHash)) {
      await context.db.auth.recordSecurityEvent({
        actorUserId: principal.userId,
        targetUserId: principal.userId,
        action: 'user.password.change',
        outcome: 'failure',
        ...requestMetadata(request),
      });
      return reply.code(401).send({ code: 'INVALID_CURRENT_PASSWORD', error: 'Current password is incorrect' });
    }
    const changed = await context.db.auth.changeOwnPassword({
      userId: principal.userId,
      expectedPasswordHash: credentials.passwordHash,
      newPasswordHash: await hashPassword(request.body.newPassword),
      currentSessionTokenHash: principal.sessionTokenHash!,
    });
    if (!changed) {
      return reply.code(409).send({ code: 'PASSWORD_CHANGED_CONCURRENTLY', error: 'Password changed concurrently; retry' });
    }
    await context.db.auth.recordSecurityEvent({
      actorUserId: principal.userId,
      targetUserId: principal.userId,
      action: 'user.password.change',
      ...requestMetadata(request),
    });
    await context.authRateLimiter?.reset(rateLimitKey).catch(() => undefined);
    return { ok: true };
  });
}
