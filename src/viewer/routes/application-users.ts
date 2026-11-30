import type { FastifyInstance, FastifyReply } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import { hashPassword, isValidPassword, isValidUsername, normalizeUsername } from '../../auth/password.js';
import {
  createApplicationUserContract,
  listApplicationUsersContract,
  listSecurityAuditContract,
  resetApplicationUserPasswordContract,
  revokeApplicationUserSessionsContract,
  updateApplicationUserContract,
  type CreateUserBody,
  type ResetPasswordBody,
  type SecurityAuditQuery,
  type UpdateUserBody,
  type UserParams,
} from '../contracts/application-users.js';
import {
  AdministratorRequiredError,
  LastAdministratorError,
  ManagedUserNotFoundError,
  SelfUserManagementError,
  UsernameTakenError,
} from '../../db/repo/auth.js';
import type { ViewerContext } from '../context.js';
import { requireAdministrator, requirePrincipal } from '../user-auth.js';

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
      code: 'ADMINISTRATOR_REQUIRED',
      error: 'Active administrator role is required',
    });
  }
  if (error instanceof LastAdministratorError) {
    return reply.code(409).send({
      code: 'LAST_ADMINISTRATOR_REQUIRED',
      error: 'At least one active administrator must remain',
    });
  }
  throw error;
}

export function registerApplicationUserRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute(app, listApplicationUsersContract, {}, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    return {
      users: await context.db.auth.listManagedUsers(Math.floor(Date.now() / 1000)),
    };
  });

  registerContractRoute<{ Querystring: SecurityAuditQuery }>(
    app,
    listSecurityAuditContract,
    {},
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      return { events: await context.db.auth.listSecurityEvents(request.query.limit ?? 200) };
    },
  );

  registerContractRoute<{ Body: CreateUserBody }>(
    app,
    createApplicationUserContract,
    {},
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      const username: string = normalizeUsername(request.body.username);
      if (!isValidUsername(username)) {
        return reply.code(400).send({ code: 'INVALID_USERNAME', error: 'Username format is invalid' });
      }
      if (!isValidPassword(request.body.password)) {
        return reply.code(400).send({ code: 'INVALID_PASSWORD', error: 'Password length is invalid' });
      }
      try {
        const actor: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
        const user: Awaited<ReturnType<typeof context.db.auth.createManagedUser>> =
          await context.db.auth.createManagedUser({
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
      } catch (error: unknown) {
        return managementError(error, reply);
      }
    },
  );

  registerContractRoute<{ Params: UserParams; Body: UpdateUserBody }>(
    app,
    updateApplicationUserContract,
    {},
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      const username: string | undefined =
        request.body.username === undefined ? undefined : normalizeUsername(request.body.username);
      if (username !== undefined && !isValidUsername(username)) {
        return reply.code(400).send({ code: 'INVALID_USERNAME', error: 'Username format is invalid' });
      }
      try {
        const user: Awaited<ReturnType<typeof context.db.auth.updateManagedUser>> =
          await context.db.auth.updateManagedUser(request.params.userId, requirePrincipal(request).userId, {
            ...request.body,
            ...(username !== undefined ? { username } : {}),
          });
        const actor: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
        await context.db.auth.recordSecurityEvent({
          actorUserId: actor.userId,
          targetUserId: user.id,
          action: 'user.update',
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
          detailJson: { ...request.body },
        });
        return { user };
      } catch (error: unknown) {
        return managementError(error, reply);
      }
    },
  );

  registerContractRoute<{ Params: UserParams; Body: ResetPasswordBody }>(
    app,
    resetApplicationUserPasswordContract,
    {},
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
        const actor: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
        await context.db.auth.recordSecurityEvent({
          actorUserId: actor.userId,
          targetUserId: request.params.userId,
          action: 'user.password.reset',
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
        });
        return { ok: true };
      } catch (error: unknown) {
        return managementError(error, reply);
      }
    },
  );

  registerContractRoute<{ Params: UserParams }>(
    app,
    revokeApplicationUserSessionsContract,
    {},
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      try {
        await context.db.auth.revokeManagedUserSessions(
          request.params.userId,
          requirePrincipal(request).userId,
        );
        const actor: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
        await context.db.auth.recordSecurityEvent({
          actorUserId: actor.userId,
          targetUserId: request.params.userId,
          action: 'user.sessions.revoke',
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
        });
        return { ok: true };
      } catch (error: unknown) {
        return managementError(error, reply);
      }
    },
  );
}
