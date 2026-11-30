import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { registerContractRoute } from '../contracts/common.js';
import type { ViewerContext } from '../context.js';
import {
  hashPassword,
  isValidPassword,
  isValidUsername,
  normalizeUsername,
  verifyPassword,
} from '../../auth/password.js';
import {
  authStatusContract,
  changePasswordContract,
  currentUserContract,
  loginContract,
  lazycatLoginContract,
  lazycatCallbackContract,
  logoutContract,
  registerContract,
  type ChangePasswordBody,
  type LoginBody,
  type LazycatLoginQuery,
  type LazycatCallbackQuery,
  type RegisterBody,
} from '../contracts/auth.js';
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
  ExternalIdentityConflictError,
  PlatformAdministratorRequiredError,
  RegistrationDisabledError,
  UsernameTakenError,
  type AppUserRecord,
  type AuthenticatedUser,
} from '../../db/repo/auth.js';
import { requirePrincipal } from '../user-auth.js';
import { OIDC_FLOW_COOKIE, OIDC_LINK_COOKIE } from '../../auth/lazycat-oidc.js';
import { loginLocation } from '../../auth/continuation.js';

const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$d2VpYm9ncm91cC1kdW1teQ$naW9Hv9bnEvF_MhABNRdqQVSFtV2uquKCsj2qW-kL1DzuGWgw5lN9spH2FQxZxZdMbww73KW6S8_NhmDm_emGw' satisfies string;
const LOGIN_WINDOW_SECONDS: number = 15 * 60;
const LOGIN_USER_LIMIT = 10 satisfies number;
const LOGIN_IP_LIMIT = 100 satisfies number;
const CHANGE_PASSWORD_LIMIT = 5 satisfies number;
const REGISTER_WINDOW_SECONDS: number = 60 * 60;
const REGISTER_IP_LIMIT = 20 satisfies number;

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
  const result: Awaited<ReturnType<typeof context.authRateLimiter.consume>> =
    await context.authRateLimiter.consume(key, limit, windowSeconds);
  if (result.allowed) return true;
  reply.header('retry-after', String(result.retryAfterSeconds));
  void reply.code(429).send({
    code: 'RATE_LIMITED',
    error: 'Too many authentication attempts',
    retryAfter: result.retryAfterSeconds,
  });
  return false;
}

async function establishSession(
  request: FastifyRequest,
  reply: FastifyReply,
  context: ViewerContext,
  user: AppUserRecord,
): Promise<void> {
  const token: string = generateSessionToken();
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
  const token: string = generateSessionToken();
  const user: AppUserRecord | undefined = await context.db.auth.createLoginSession({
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
  const oidc: typeof context.lazycatOidc = context.lazycatOidc;
  if (oidc) {
    registerContractRoute<{ Querystring: LazycatLoginQuery }>(
      app,
      lazycatLoginContract,
      {},
      async (request, reply) => {
        try {
          const flow: Awaited<ReturnType<typeof oidc.start>> = await oidc.start(request.query.callback);
          return reply
            .header('cache-control', 'no-store')
            .header('set-cookie', flow.cookie)
            .redirect(flow.location);
        } catch {
          return reply.code(503).send({ error: 'LazyCat sign-in is temporarily unavailable' });
        }
      },
    );
    registerContractRoute<{ Querystring: LazycatCallbackQuery }>(
      app,
      lazycatCallbackContract,
      {},
      async (request, reply) => {
        reply.header('cache-control', 'no-store');
        try {
          const result: Awaited<ReturnType<typeof oidc.complete>> = await oidc.complete(
            request.query.code,
            request.query.state,
            request.headers.cookie,
          );
          let userId: string | undefined = await context.db.auth.externalIdentityUserId(
            result.identity.issuer,
            result.identity.subject,
          );
          if (!userId && oidc.provisionNewUsers) {
            const status: Awaited<ReturnType<typeof context.db.auth.registrationStatus>> =
              await context.db.auth.registrationStatus();
            if (status.setupRequired && !result.identity.administrator) {
              return reply
                .code(403)
                .send({ error: 'A LazyCat administrator must initialize this application first' });
            }
            // The first verified platform administrator activates the bootstrap
            // owner. Subsequent new identities receive ordinary app-user roles.
            // Names never link an identity to an imported account.
            const user: AppUserRecord = await context.db.auth.provisionExternalUser({
              issuer: result.identity.issuer,
              subject: result.identity.subject,
              platformAdministrator: result.identity.administrator === true,
              username: result.identity.username,
              passwordHash: await hashPassword(randomBytes(48).toString('base64url')),
              registrationEnabled: context.config.registrationEnabled,
            });
            userId = user.id;
            await context.db.auth.recordSecurityEvent({
              actorUserId: userId,
              targetUserId: userId,
              action: 'user.register.lazycat',
              ...requestMetadata(request),
            });
          }
          if (!userId) {
            reply.header('set-cookie', [oidc.cookie(OIDC_FLOW_COOKIE, '', 0), result.linkCookie]);
            return reply.redirect(loginLocation(result.callback));
          }
          const credentials: AuthenticatedUser | undefined =
            await context.db.auth.findCredentialsById(userId);
          if (!credentials)
            return reply.code(403).send({ error: 'Linked application account is unavailable' });
          const user: AppUserRecord | undefined = await establishLoginSession(
            request,
            reply,
            context,
            credentials,
          );
          if (!user) return reply.code(403).send({ error: 'Linked application account is unavailable' });
          reply.header('set-cookie', [
            String(reply.getHeader('set-cookie')),
            oidc.cookie(OIDC_FLOW_COOKIE, '', 0),
            oidc.cookie(OIDC_LINK_COOKIE, '', 0),
          ]);
          await context.db.auth.recordSecurityEvent({
            actorUserId: user.id,
            targetUserId: user.id,
            action: 'user.login.lazycat',
            ...requestMetadata(request),
          });
          return reply.redirect(result.callback);
        } catch (error: unknown) {
          reply.header('set-cookie', oidc.cookie(OIDC_FLOW_COOKIE, '', 0));
          if (
            error instanceof RegistrationDisabledError ||
            error instanceof PlatformAdministratorRequiredError
          ) {
            return reply.code(403).send({ error: 'Account registration is unavailable for this identity' });
          }
          return reply.code(401).send({ error: 'LazyCat sign-in failed; start sign-in again' });
        }
      },
    );
  }
  const bindIdentity = async (request: FastifyRequest, user: AuthenticatedUser): Promise<void> => {
    const identity: ReturnType<NonNullable<typeof oidc>['pendingIdentity']> = oidc?.pendingIdentity(
      request.headers.cookie,
    );
    if (!identity) return;
    // A successful password login proves ownership of the imported account;
    // an authenticated OAuth callback proves ownership of the platform UID.
    // Require the login form's same-origin request before joining identities.
    if (request.headers.origin !== new URL(context.config.publicBaseUrl).origin) {
      throw new Error('OIDC account linking requires a same-origin login');
    }
    if (
      !(await context.db.auth.linkExternalIdentity({
        issuer: identity.issuer,
        subject: identity.subject,
        userId: user.id,
        expectedPasswordHash: user.passwordHash,
      }))
    )
      throw new Error('Account credentials changed');
    await context.db.auth.recordSecurityEvent({
      actorUserId: user.id,
      targetUserId: user.id,
      action: 'user.link.lazycat',
      ...requestMetadata(request),
    });
  };
  const clearPendingIdentity = (reply: FastifyReply): void => {
    if (oidc)
      reply.header('set-cookie', [
        String(reply.getHeader('set-cookie')),
        oidc.cookie(OIDC_LINK_COOKIE, '', 0),
      ]);
  };
  registerContractRoute(app, authStatusContract, {}, async (request) => {
    const status: Awaited<ReturnType<typeof context.db.auth.registrationStatus>> =
      await context.db.auth.registrationStatus();
    return {
      setupRequired: status.setupRequired,
      registrationEnabled: status.setupRequired || context.config.registrationEnabled,
      ...(oidc
        ? {
            lazycatSsoEnabled: true,
            lazycatLinkPending: Boolean(oidc.pendingIdentity(request.headers.cookie)),
            lazycatSetupRequired: oidc.provisionNewUsers && status.setupRequired,
          }
        : {}),
    };
  });

  registerContractRoute<{ Body: RegisterBody }>(app, registerContract, {}, async (request, reply) => {
    const username: string = normalizeUsername(request.body.username);
    if (!isValidUsername(username)) {
      return reply.code(400).send({ code: 'INVALID_USERNAME', error: 'Username format is invalid' });
    }
    if (!isValidPassword(request.body.password)) {
      return reply.code(400).send({ code: 'INVALID_PASSWORD', error: 'Password length is invalid' });
    }
    const status: Awaited<ReturnType<typeof context.db.auth.registrationStatus>> =
      await context.db.auth.registrationStatus();
    if (oidc?.provisionNewUsers && status.setupRequired) {
      return reply
        .code(403)
        .send({ error: 'Initialize this application by signing in as a LazyCat administrator' });
    }
    // Once setup is complete, a closed registration endpoint should reject
    // before running the deliberately expensive scrypt password hash. The
    // repository repeats this check transactionally to cover a concurrent
    // first-registration race.
    if (!status.setupRequired && !context.config.registrationEnabled) {
      return reply.code(403).send({ code: 'REGISTRATION_DISABLED', error: 'Registration is disabled' });
    }
    if (
      !(await consumeLimit(
        request,
        reply,
        context,
        `register:ip:${request.ip}`,
        REGISTER_IP_LIMIT,
        REGISTER_WINDOW_SECONDS,
      ))
    )
      return reply;
    try {
      const passwordHash: string = await hashPassword(request.body.password);
      const user: AppUserRecord = await context.db.auth.register({
        username,
        passwordHash,
        registrationEnabled: context.config.registrationEnabled,
      });
      await bindIdentity(request, { ...user, passwordHash });
      await establishSession(request, reply, context, user);
      clearPendingIdentity(reply);
      await context.db.auth.recordSecurityEvent({
        actorUserId: user.id,
        targetUserId: user.id,
        action: 'user.register',
        ...requestMetadata(request),
        detailJson: { role: user.role },
      });
      return reply.code(201).send({ user: publicUser(user) });
    } catch (error: unknown) {
      if (error instanceof RegistrationDisabledError) {
        return reply.code(403).send({ code: 'REGISTRATION_DISABLED', error: 'Registration is disabled' });
      }
      if (error instanceof UsernameTakenError) {
        return reply.code(409).send({ code: 'USERNAME_TAKEN', error: 'Username is already registered' });
      }
      throw error;
    }
  });

  registerContractRoute<{ Body: LoginBody }>(app, loginContract, {}, async (request, reply) => {
    const username: string = normalizeUsername(request.body.username);
    if (
      !(await consumeLimit(
        request,
        reply,
        context,
        `login:ip:${request.ip}`,
        LOGIN_IP_LIMIT,
        LOGIN_WINDOW_SECONDS,
      ))
    )
      return reply;
    const userLimitKey: string = `login:user:${request.ip}:${username}`;
    if (!(await consumeLimit(request, reply, context, userLimitKey, LOGIN_USER_LIMIT, LOGIN_WINDOW_SECONDS)))
      return reply;
    const user: AuthenticatedUser | undefined = isValidUsername(username)
      ? await context.db.auth.findForLogin(username)
      : undefined;
    const passwordValid: boolean = await verifyPassword(
      request.body.password,
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user || !passwordValid) {
      await context.db.auth.recordSecurityEvent({
        targetUserId: user?.id,
        action: 'user.login',
        outcome: 'failure',
        ...requestMetadata(request),
        detailJson: { username },
      });
      return reply
        .code(401)
        .send({ code: 'INVALID_CREDENTIALS', error: 'Username or password is incorrect' });
    }
    const currentUser: AppUserRecord | undefined = await establishLoginSession(request, reply, context, user);
    if (!currentUser) {
      await context.db.auth.recordSecurityEvent({
        targetUserId: user.id,
        action: 'user.login',
        outcome: 'failure',
        ...requestMetadata(request),
        detailJson: { username, reason: 'credentials_changed' },
      });
      return reply
        .code(401)
        .send({ code: 'INVALID_CREDENTIALS', error: 'Username or password is incorrect' });
    }
    try {
      await bindIdentity(request, { ...currentUser, passwordHash: user.passwordHash });
    } catch (error: unknown) {
      // A local login already succeeded, but do not leave that newly issued
      // session active when account linking fails.
      const issuedCookie: string = String(reply.getHeader('set-cookie'));
      const issuedToken: string | undefined = cookieValue(issuedCookie, USER_SESSION_COOKIE);
      if (issuedToken) await context.db.auth.revokeSession(hashSessionToken(issuedToken));
      reply.header('set-cookie', serializeExpiredUserSessionCookie({ secure: secureRequest(request) }));
      return reply
        .code(error instanceof ExternalIdentityConflictError ? 409 : 403)
        .send({ error: 'Unable to link LazyCat identity to this account' });
    }
    clearPendingIdentity(reply);
    await context.authRateLimiter?.reset(userLimitKey).catch(() => undefined);
    await context.db.auth.recordSecurityEvent({
      actorUserId: currentUser.id,
      targetUserId: currentUser.id,
      action: 'user.login',
      ...requestMetadata(request),
    });
    return { user: publicUser(currentUser) };
  });

  registerContractRoute(app, currentUserContract, {}, async (request) => {
    const principal: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
    return { user: { id: principal.userId, username: principal.username, role: principal.role } };
  });

  registerContractRoute(app, logoutContract, {}, async (request, reply) => {
    const principal: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
    const token: string | undefined = cookieValue(request.headers.cookie, USER_SESSION_COOKIE);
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

  registerContractRoute<{ Body: ChangePasswordBody }>(
    app,
    changePasswordContract,
    {},
    async (request, reply) => {
      const principal: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
      const rateLimitKey: string = `password-change:session:${principal.sessionTokenHash}`;
      if (
        !(await consumeLimit(
          request,
          reply,
          context,
          rateLimitKey,
          CHANGE_PASSWORD_LIMIT,
          LOGIN_WINDOW_SECONDS,
        ))
      )
        return reply;
      if (!isValidPassword(request.body.newPassword)) {
        return reply.code(400).send({ code: 'INVALID_PASSWORD', error: 'Password length is invalid' });
      }
      const credentials: AuthenticatedUser | undefined = await context.db.auth.findCredentialsById(
        principal.userId,
      );
      if (!credentials || !(await verifyPassword(request.body.currentPassword, credentials.passwordHash))) {
        await context.db.auth.recordSecurityEvent({
          actorUserId: principal.userId,
          targetUserId: principal.userId,
          action: 'user.password.change',
          outcome: 'failure',
          ...requestMetadata(request),
        });
        return reply
          .code(401)
          .send({ code: 'INVALID_CURRENT_PASSWORD', error: 'Current password is incorrect' });
      }
      const changed: boolean = await context.db.auth.changeOwnPassword({
        userId: principal.userId,
        expectedPasswordHash: credentials.passwordHash,
        newPasswordHash: await hashPassword(request.body.newPassword),
        currentSessionTokenHash: principal.sessionTokenHash!,
      });
      if (!changed) {
        return reply
          .code(409)
          .send({ code: 'PASSWORD_CHANGED_CONCURRENTLY', error: 'Password changed concurrently; retry' });
      }
      await context.db.auth.recordSecurityEvent({
        actorUserId: principal.userId,
        targetUserId: principal.userId,
        action: 'user.password.change',
        ...requestMetadata(request),
      });
      await context.authRateLimiter?.reset(rateLimitKey).catch(() => undefined);
      return { ok: true };
    },
  );
}
