import type { FastifyInstance } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import { apiTokenPrefix, generateApiToken, hashApiToken, type ApiTokenRecord } from '../../api-token.js';
import {
  createApiTokenContract,
  deleteApiTokenContract,
  getApiTokenAuditContract,
  listApiTokensContract,
  revokeApiTokenContract,
  type ApiTokenAuditQuery,
  type ApiTokenIdParams,
  type CreateApiTokenBody,
} from '../contracts/api-tokens.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';

function parseTokenId(value: string): number | undefined {
  if (!/^[1-9]\d*$/.test(value)) return undefined;
  const id: number = Number.parseInt(value, 10);
  return Number.isSafeInteger(id) ? id : undefined;
}

export function registerApiTokenRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute<{ Body: CreateApiTokenBody }>(
    app,
    createApiTokenContract,
    {},
    async (request, reply) => {
      const name: string = request.body.name.trim();
      if (!name) {
        return reply.code(400).send({ code: 'INVALID_TOKEN_NAME', error: 'name must not be blank' });
      }
      const now: number = Math.floor(Date.now() / 1000);
      if (request.body.expiresAt !== undefined && request.body.expiresAt <= now) {
        return reply
          .code(400)
          .send({ code: 'INVALID_TOKEN_EXPIRY', error: 'expiresAt must be in the future' });
      }

      const token: string = generateApiToken();
      const principal: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
      const record: Awaited<ReturnType<typeof context.db.apiTokens.create>> =
        await context.db.apiTokens.create({
          ownerUserId: principal.userId,
          name,
          tokenHash: hashApiToken(token),
          prefix: apiTokenPrefix(token),
          scopes: request.body.scopes,
          expiresAt: request.body.expiresAt,
        });
      return reply.code(201).send({ token, record });
    },
  );

  registerContractRoute(app, listApiTokensContract, {}, async (request) => ({
    tokens: await context.db.apiTokens.list(requirePrincipal(request).userId),
  }));

  registerContractRoute<{ Params: ApiTokenIdParams; Querystring: ApiTokenAuditQuery }>(
    app,
    getApiTokenAuditContract,
    {},
    async (request, reply) => {
      const id: number | undefined = parseTokenId(request.params.id);
      if (id === undefined)
        return reply.code(404).send({ code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' });
      if (
        request.query.from !== undefined &&
        request.query.to !== undefined &&
        request.query.from > request.query.to
      ) {
        return reply
          .code(400)
          .send({ code: 'INVALID_AUDIT_RANGE', error: 'from must be earlier than or equal to to' });
      }
      const ownerUserId: string = requirePrincipal(request).userId;
      const token: Awaited<ReturnType<typeof context.db.apiTokens.get>> = await context.db.apiTokens.get(
        ownerUserId,
        id,
      );
      if (!token) return reply.code(404).send({ code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' });
      const result: Awaited<ReturnType<typeof context.db.apiTokens.listAuditLogs>> =
        await context.db.apiTokens.listAuditLogs(ownerUserId, id, request.query);
      return { token, ...result };
    },
  );

  registerContractRoute<{ Params: ApiTokenIdParams }>(
    app,
    revokeApiTokenContract,
    {},
    async (request, reply) => {
      const id: number | undefined = parseTokenId(request.params.id);
      const token: ApiTokenRecord | undefined =
        id === undefined
          ? undefined
          : await context.db.apiTokens.revoke(requirePrincipal(request).userId, id);
      if (!token) return reply.code(404).send({ code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' });
      return token;
    },
  );

  registerContractRoute<{ Params: ApiTokenIdParams }>(
    app,
    deleteApiTokenContract,
    {},
    async (request, reply) => {
      const id: number | undefined = parseTokenId(request.params.id);
      const destroyed: boolean =
        id !== undefined && (await context.db.apiTokens.destroy(requirePrincipal(request).userId, id));
      if (!destroyed)
        return reply.code(404).send({ code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' });
      return reply.code(204).send();
    },
  );
}
