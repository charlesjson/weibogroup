import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  hashPassword, isValidPassword, isValidUsername, normalizeUsername,
} from '../../auth/password.js';
import {
  AdministratorRequiredError, LastAdministratorError, ManagedUserNotFoundError,
  SelfUserManagementError, UsernameTakenError,
  type AppUserRole,
} from '../../db/repo/auth.js';
import type { ViewerContext } from '../context.js';
import { isAdministrator, requirePrincipal } from '../user-auth.js';

interface UserParams {
  userId: string;
}

interface CreateUserBody {
  username: string;
  password: string;
  role?: AppUserRole;
}

interface UpdateUserBody {
  username?: string;
  role?: AppUserRole;
  status?: 'active' | 'disabled';
}

interface ResetPasswordBody {
  password: string;
}

function requireAdministrator(request: FastifyRequest, reply: FastifyReply): boolean {
  if (isAdministrator(request)) return true;
  void reply.code(403).send({
    code: 'ADMINISTRATOR_REQUIRED', error: 'Administrator role is required',
  });
  return false;
}

function managementError(error: unknown, reply: FastifyReply): unknown {
  if (error instanceof UsernameTakenError) {
    return reply.code(409).send({ code: 'USERNAME_TAKEN', error: 'Username is already registered' });
  }
  if (error instanceof ManagedUserNotFoundError) {
    return reply.code(404).send({ code: 'APPLICATION_USER_NOT_FOUND', error: 'Application user not found' });
  }
  if (error instanceof SelfUserManagementError) {
    return reply.code(409).send({
      code: 'SELF_MANAGEMENT_FORBIDDEN',
      error: 'Use the normal account controls instead of mutating the current administrator here',
    });
  }
  if (error instanceof AdministratorRequiredError) {
    return reply.code(403).send({
      code: 'ADMINISTRATOR_REQUIRED', error: 'Active administrator role is required',
    });
  }
  if (error instanceof LastAdministratorError) {
    return reply.code(409).send({
      code: 'LAST_ADMINISTRATOR_REQUIRED', error: 'At least one active administrator must remain',
    });
  }
  throw error;
}

export function registerApplicationUserRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.get('/api/admin/application-users', { schema: { hide: true } }, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    return {
      users: await context.db.auth.listManagedUsers(Math.floor(Date.now() / 1000)),
    };
  });

  app.get<{ Querystring: { limit?: number } }>('/api/admin/security-audit', {
    schema: {
      hide: true,
      querystring: {
        type: 'object', additionalProperties: false,
        properties: { limit: { type: 'integer', minimum: 1, maximum: 500, default: 200 } },
      },
    },
  }, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    return { events: await context.db.auth.listSecurityEvents(request.query.limit ?? 200) };
  });

  app.post<{ Body: CreateUserBody }>('/api/admin/application-users', {
    schema: {
      hide: true,
      body: {
        type: 'object', additionalProperties: false, required: ['username', 'password'],
        properties: {
          username: { type: 'string', minLength: 3, maxLength: 32 },
          password: { type: 'string', minLength: 12, maxLength: 256 },
          role: { type: 'string', enum: ['admin', 'user'], default: 'user' },
        },
      },
    },
  }, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    const username = normalizeUsername(request.body.username);
    if (!isValidUsername(username)) {
      return reply.code(400).send({ code: 'INVALID_USERNAME', error: 'Username format is invalid' });
    }
    if (!isValidPassword(request.body.password)) {
      return reply.code(400).send({ code: 'INVALID_PASSWORD', error: 'Password length is invalid' });
    }
    try {
      const actor = requirePrincipal(request);
      const user = await context.db.auth.createManagedUser({
        actorUserId: actor.userId,
        username,
        passwordHash: await hashPassword(request.body.password),
        role: request.body.role ?? 'user',
      });
      await context.db.auth.recordSecurityEvent({
        actorUserId: actor.userId,
        targetUserId: user.id,
        action: 'user.create',
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
        detailJson: { username: user.username, role: user.role },
      });
      return reply.code(201).send({ user });
    } catch (error) {
      return managementError(error, reply);
    }
  });

  app.patch<{ Params: UserParams; Body: UpdateUserBody }>('/api/admin/application-users/:userId', {
    schema: {
      hide: true,
      params: {
        type: 'object', additionalProperties: false, required: ['userId'],
        properties: { userId: { type: 'string', minLength: 1 } },
      },
      body: {
        type: 'object', additionalProperties: false, minProperties: 1,
        properties: {
          username: { type: 'string', minLength: 3, maxLength: 32 },
          role: { type: 'string', enum: ['admin', 'user'] },
          status: { type: 'string', enum: ['active', 'disabled'] },
        },
      },
    },
  }, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    const username = request.body.username === undefined
      ? undefined
      : normalizeUsername(request.body.username);
    if (username !== undefined && !isValidUsername(username)) {
      return reply.code(400).send({ code: 'INVALID_USERNAME', error: 'Username format is invalid' });
    }
    try {
      const user = await context.db.auth.updateManagedUser(
        request.params.userId,
        requirePrincipal(request).userId,
        { ...request.body, ...(username !== undefined ? { username } : {}) },
      );
      const actor = requirePrincipal(request);
      await context.db.auth.recordSecurityEvent({
        actorUserId: actor.userId,
        targetUserId: user.id,
        action: 'user.update',
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
        detailJson: { ...request.body },
      });
      return { user };
    } catch (error) {
      return managementError(error, reply);
    }
  });

  app.post<{ Params: UserParams; Body: ResetPasswordBody }>(
    '/api/admin/application-users/:userId/reset-password',
    {
      schema: {
        hide: true,
        params: {
          type: 'object', additionalProperties: false, required: ['userId'],
          properties: { userId: { type: 'string', minLength: 1 } },
        },
        body: {
          type: 'object', additionalProperties: false, required: ['password'],
          properties: { password: { type: 'string', minLength: 12, maxLength: 256 } },
        },
      },
    },
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      if (!isValidPassword(request.body.password)) {
        return reply.code(400).send({ code: 'INVALID_PASSWORD', error: 'Password length is invalid' });
      }
      try {
        await context.db.auth.resetManagedUserPassword(
          request.params.userId,
          requirePrincipal(request).userId,
          await hashPassword(request.body.password),
        );
        const actor = requirePrincipal(request);
        await context.db.auth.recordSecurityEvent({
          actorUserId: actor.userId,
          targetUserId: request.params.userId,
          action: 'user.password.reset',
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
        });
        return { ok: true };
      } catch (error) {
        return managementError(error, reply);
      }
    },
  );

  app.post<{ Params: UserParams }>('/api/admin/application-users/:userId/revoke-sessions', {
    schema: {
      hide: true,
      params: {
        type: 'object', additionalProperties: false, required: ['userId'],
        properties: { userId: { type: 'string', minLength: 1 } },
      },
    },
  }, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    try {
      await context.db.auth.revokeManagedUserSessions(
        request.params.userId, requirePrincipal(request).userId,
      );
      const actor = requirePrincipal(request);
      await context.db.auth.recordSecurityEvent({
        actorUserId: actor.userId,
        targetUserId: request.params.userId,
        action: 'user.sessions.revoke',
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
      });
      return { ok: true };
    } catch (error) {
      return managementError(error, reply);
    }
  });
}
