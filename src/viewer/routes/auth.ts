import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ViewerContext } from '../context.js';
import {
  hashPassword, isValidPassword, isValidUsername, normalizeUsername, safeSecretEqual, verifyPassword,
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
  RegistrationDisabledError, SetupAuthorizationRequiredError, UsernameTakenError,
  type AppUserRecord,
} from '../../db/repo/auth.js';
import { requirePrincipal } from '../user-auth.js';

interface RegisterBody {
  username: string;
  password: string;
  setupToken?: string;
}

interface LoginBody {
  username: string;
  password: string;
}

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

export function registerAuthRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.get('/api/auth/status', { schema: { hide: true } }, async () => {
    const status = await context.db.auth.registrationStatus();
    return {
      setupRequired: status.setupRequired,
      registrationEnabled: status.setupRequired || context.config.registrationEnabled,
    };
  });

  app.post<{ Body: RegisterBody }>('/api/auth/register', {
    schema: {
      hide: true,
      body: {
        ...credentialsSchema,
        properties: {
          ...credentialsSchema.properties,
          setupToken: { type: 'string', maxLength: 512 },
        },
      },
    },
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
    const setupAuthorized = status.setupRequired
      && Boolean(context.config.adminToken)
      && safeSecretEqual(request.body.setupToken ?? '', context.config.adminToken ?? '');
    if (status.setupRequired && !context.config.adminToken) {
      return reply.code(503).send({ code: 'SETUP_SECRET_UNAVAILABLE', error: 'ADMIN_TOKEN is required for first-administrator setup' });
    }
    try {
      const user = await context.db.auth.register({
        username,
        passwordHash: await hashPassword(request.body.password),
        setupAuthorized,
        registrationEnabled: context.config.registrationEnabled,
      });
      await establishSession(request, reply, context, user);
      return reply.code(201).send({ user: publicUser(user) });
    } catch (error) {
      if (error instanceof SetupAuthorizationRequiredError) {
        return reply.code(403).send({ code: 'INVALID_SETUP_TOKEN', error: 'The setup token is invalid' });
      }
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
    const user = isValidUsername(username) ? await context.db.auth.findForLogin(username) : undefined;
    if (!user || !await verifyPassword(request.body.password, user.passwordHash)) {
      return reply.code(401).send({ code: 'INVALID_CREDENTIALS', error: 'Username or password is incorrect' });
    }
    await Promise.all([context.db.auth.markLogin(user.id), establishSession(request, reply, context, user)]);
    return { user: publicUser(user) };
  });

  app.get('/api/auth/me', { schema: { hide: true } }, async (request) => {
    const principal = requirePrincipal(request);
    return { user: { id: principal.userId, username: principal.username, role: principal.role } };
  });

  app.post('/api/auth/logout', { schema: { hide: true } }, async (request, reply) => {
    const token = cookieValue(request.headers.cookie, USER_SESSION_COOKIE);
    if (token) await context.db.auth.revokeSession(hashSessionToken(token));
    reply.header('set-cookie', serializeExpiredUserSessionCookie({ secure: secureRequest(request) }));
    return { ok: true };
  });
}
