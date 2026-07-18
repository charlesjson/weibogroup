import type { FastifyInstance } from 'fastify';
import { hashApiToken, isApiToken, type ApiTokenScope } from '../api-token.js';
import type { ChatDatabase } from '../db/index.js';

export interface ApiTokenAuthOptions {
  db: Pick<ChatDatabase, 'apiTokens'>;
  required: boolean;
}

function authError(code: string, error: string): { code: string; error: string } {
  return { code, error };
}

function requiredScope(method: string, configuredScope?: ApiTokenScope): ApiTokenScope {
  if (configuredScope) return configuredScope;
  return method === 'GET' || method === 'HEAD' ? 'api:read' : 'api:write';
}

export function registerApiTokenAuthHook(app: FastifyInstance, options: ApiTokenAuthOptions): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/v1/')) return;

    const authorization = request.headers.authorization;
    if (authorization === undefined) {
      if (!options.required) return;
      return reply.code(401).send(authError('API_TOKEN_REQUIRED', 'A Bearer API token is required'));
    }

    if (!authorization.startsWith('Bearer ')) {
      return reply.code(401).send(authError('INVALID_API_TOKEN', 'Authorization must use a Bearer API token'));
    }
    const rawToken = authorization.slice('Bearer '.length);
    if (!isApiToken(rawToken)) {
      return reply.code(401).send(authError('INVALID_API_TOKEN', 'The API token is invalid'));
    }

    const token = await options.db.apiTokens.findByHash(hashApiToken(rawToken));
    if (!token) {
      return reply.code(401).send(authError('INVALID_API_TOKEN', 'The API token is invalid'));
    }
    if (token.status === 'revoked') {
      return reply.code(401).send(authError('API_TOKEN_REVOKED', 'The API token has been revoked'));
    }
    if (token.status === 'expired') {
      return reply.code(401).send(authError('API_TOKEN_EXPIRED', 'The API token has expired'));
    }

    const scope = requiredScope(request.method, request.routeOptions.config.apiTokenScope);
    if (!token.scopes.includes(scope)) {
      return reply.code(403).send(authError(
        'API_TOKEN_SCOPE_REQUIRED', `The API token requires the ${scope} scope`,
      ));
    }
    await options.db.apiTokens.touchLastUsed(token.id);
  });
}
