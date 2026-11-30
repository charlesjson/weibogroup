import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hashApiToken, isApiToken, type ApiTokenScope } from '../api-token.js';
import type { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { isRecord } from '../utils/helpers.js';

export interface ApiTokenAuthOptions {
  db: Pick<ChatDatabase, 'apiTokens'>;
}

function authError(code: string, error: string): { code: string; error: string } {
  return { code, error };
}

function requiredScope(method: string, configuredScope?: ApiTokenScope): ApiTokenScope {
  if (configuredScope) return configuredScope;
  return method === 'GET' || method === 'HEAD' ? 'api:read' : 'api:write';
}

function requestIdentifier(
  request: { params: unknown; query: unknown },
  key: 'accountId' | 'groupId',
): string | undefined {
  for (const source of [request.params, request.query]) {
    if (!isRecord(source)) continue;
    const value: unknown = source[key];
    if (typeof value === 'string' && value && !/[\u0000-\u001f\u007f]/.test(value)) return value;
  }
  return undefined;
}

function responseErrorCode(payload: unknown): string | undefined {
  let parsed: unknown;
  try {
    if (typeof payload === 'string') parsed = JSON.parse(payload);
    else if (Buffer.isBuffer(payload)) parsed = JSON.parse(payload.toString('utf8'));
    else parsed = payload;
  } catch {
    return undefined;
  }
  return isRecord(parsed) && typeof parsed.code === 'string' ? parsed.code : undefined;
}

export function registerApiTokenAuthHook(app: FastifyInstance, options: ApiTokenAuthOptions): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/v1/')) return;

    const authorization: string | undefined = request.headers.authorization;
    if (authorization === undefined) {
      return reply.code(401).send(authError('API_TOKEN_REQUIRED', 'A Bearer API token is required'));
    }

    if (!authorization.startsWith('Bearer ')) {
      return reply
        .code(401)
        .send(authError('INVALID_API_TOKEN', 'Authorization must use a Bearer API token'));
    }
    const rawToken: string = authorization.slice('Bearer '.length);
    if (!isApiToken(rawToken)) {
      return reply.code(401).send(authError('INVALID_API_TOKEN', 'The API token is invalid'));
    }

    const token: Awaited<ReturnType<typeof options.db.apiTokens.findByHash>> =
      await options.db.apiTokens.findByHash(hashApiToken(rawToken));
    if (!token) {
      return reply.code(401).send(authError('INVALID_API_TOKEN', 'The API token is invalid'));
    }
    request.apiTokenAudit = { tokenId: token.id, startedAtMs: performance.now() };
    if (token.status === 'revoked') {
      return reply.code(401).send(authError('API_TOKEN_REVOKED', 'The API token has been revoked'));
    }
    if (token.status === 'expired') {
      return reply.code(401).send(authError('API_TOKEN_EXPIRED', 'The API token has expired'));
    }
    if (!token.ownerUsername || !token.ownerRole) {
      return reply.code(401).send(authError('INVALID_API_TOKEN', 'The API token owner is invalid'));
    }

    const scope: 'api:read' | 'api:write' = requiredScope(
      request.method,
      request.routeOptions.config.apiTokenScope,
    );
    if (!token.scopes.includes(scope)) {
      return reply
        .code(403)
        .send(authError('API_TOKEN_SCOPE_REQUIRED', `The API token requires the ${scope} scope`));
    }
    request.principal = {
      userId: token.ownerUserId,
      username: token.ownerUsername,
      role: token.ownerRole,
      credential: 'api-token',
      tokenId: token.id,
    };
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (request.apiTokenAudit && reply.statusCode >= 400) {
      request.apiTokenAudit.errorCode = responseErrorCode(payload);
    }
    return payload;
  });

  app.addHook('onResponse', (request, reply) => recordApiTokenRequest(options.db, request, reply.statusCode));
}

/** An HTTP upgrade hijacks the socket and skips the normal response-finished hook. */
export async function recordApiTokenRequest(
  db: ApiTokenAuthOptions['db'],
  request: FastifyRequest,
  statusCode: number,
): Promise<void> {
  const audit: typeof request.apiTokenAudit = request.apiTokenAudit;
  if (!audit) return;
  request.apiTokenAudit = undefined;
  const schema = request.routeOptions.schema as { operationId?: unknown } | undefined;
  try {
    await db.apiTokens.recordRequest({
      tokenId: audit.tokenId,
      requestId: String(request.id),
      method: request.method,
      route: request.routeOptions.url || request.url.split('?')[0],
      operationId: typeof schema?.operationId === 'string' ? schema.operationId : undefined,
      accountId: requestIdentifier(request, 'accountId'),
      groupId: requestIdentifier(request, 'groupId'),
      statusCode,
      durationMs: performance.now() - audit.startedAtMs,
      errorCode: audit.errorCode,
    });
  } catch (error: unknown) {
    rootLogger.warn(
      { err: error, tokenId: audit.tokenId, requestId: request.id },
      'API token audit write failed',
    );
  }
}
