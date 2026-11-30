import { registerPostRoute } from './read-post.js';
import { registerImageReadRoutes } from './images.js';
import { registerCollectionApiRoutes } from './collection.js';
import { registerNotificationDiagnosticRoutes } from './notification-diagnostics.js';
import type { FastifyInstance } from 'fastify';
import fastifyMultipart from '@fastify/multipart';
import type { RealtimeEvent } from '../../types.js';
import type { ViewerContext } from '../context.js';
import { registerAccountRoutes } from './accounts.js';
import { registerAdminRoutes } from './admin.js';
import { registerAssetRoutes } from './assets.js';
import { registerEmojiRoutes } from './emojis.js';
import { registerCrawlerStatusRoutes } from './crawler-status.js';
import { registerHistoryRoutes } from './history.js';
import { registerOnboardingRoutes } from './onboarding.js';
import { registerNotifyRoutes } from './notify.js';
import { registerQueryRoutes } from './v1.js';
import { registerAiExportRoutes } from './exports.js';
import { registerMonitorRoutes } from './monitor.js';
import { registerApiTokenRoutes } from './api-tokens.js';
import { registerApiTokenAuthHook } from '../api-token-auth.js';
import { registerUserSessionAuthHook } from '../user-auth.js';
import { registerAuthRoutes } from './auth.js';
import { registerSemanticSearchRoutes } from './semantic-search.js';
import { registerApplicationUserRoutes } from './application-users.js';
import { registerAiRoutes } from './ai.js';
import { registerLlmSettingsRoutes } from './llm-settings.js';
import { rootLogger } from '../../logger.js';
import { isRecord } from '../../utils/helpers.js';

const DATABASE_CONNECTIVITY_CODES: ReadonlySet<string> = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08008',
  '08P01',
  '57P01',
  '57P02',
  '57P03',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
]);
const DATABASE_CONNECTIVITY_PATTERN: RegExp =
  /(?:timeout exceeded when trying to connect|connection terminated|connection refused|connection reset|host unreachable|network is unreachable|could not connect|server closed the connection)/iu;

function apiErrorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function errorCause(error: unknown): unknown {
  if (error instanceof Error) return (error as Error & { cause?: unknown }).cause;
  return isRecord(error) ? error.cause : undefined;
}

function apiErrorCategory(error: unknown): 'database_unavailable' | 'database_query' | 'unhandled' {
  // Drizzle wraps PostgreSQL failures and may put the socket error in a
  // nested `cause`; inspect the bounded chain without serializing its SQL or
  // bound parameters into logs.
  let current: unknown = error;
  let databaseQuery: boolean = false;
  let databaseUnavailable: boolean = false;
  for (let depth: number = 0; current !== undefined && depth < 8; depth += 1) {
    const record: Record<string, unknown> | undefined = isRecord(current) ? current : undefined;
    const errorName: string = current instanceof Error ? current.name : String(record?.name ?? '');
    const errorMessage: string = current instanceof Error ? current.message : String(record?.message ?? '');
    const errorCode: string = typeof record?.code === 'string' ? record.code : '';
    if (
      errorName === 'DrizzleQueryError' ||
      errorName === '_DrizzleQueryError' ||
      /^Failed query:/u.test(errorMessage)
    ) {
      databaseQuery = true;
    }
    if (
      DATABASE_CONNECTIVITY_CODES.has(errorCode) ||
      (!/^Failed query:/u.test(errorMessage) && DATABASE_CONNECTIVITY_PATTERN.test(errorMessage))
    ) {
      databaseUnavailable = true;
    }
    current = errorCause(current);
  }
  if (databaseUnavailable) return 'database_unavailable';
  if (databaseQuery) return 'database_query';
  return 'unhandled';
}

function apiErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth: number = 0; current !== undefined && depth < 8; depth += 1) {
    const record: Record<string, unknown> | undefined = isRecord(current) ? current : undefined;
    const code: unknown = record?.code;
    if (typeof code === 'string' && /^[A-Za-z0-9_]+$/u.test(code)) return code;
    current = errorCause(current);
  }
  return undefined;
}

export async function registerApiRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): Promise<void> {
  await app.register(fastifyMultipart, {
    limits: { files: 1, fields: 0, parts: 1, fileSize: 500 * 1024 * 1024 },
    throwFileSizeLimit: true,
  });
  app.setErrorHandler((error, request, reply) => {
    const errorRecord: Record<string, unknown> | undefined = isRecord(error) ? error : undefined;
    if (errorRecord && 'validation' in errorRecord) {
      const message: string = error instanceof Error ? error.message : 'Request validation failed';
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: message });
    }
    if (request.url.startsWith('/api/')) {
      const route: string | undefined = request.routeOptions.url;
      const category: 'database_unavailable' | 'database_query' | 'unhandled' = apiErrorCategory(error);
      const searchUnavailable: boolean =
        category === 'database_unavailable' &&
        request.method === 'GET' &&
        (route === '/api/ui/messages' || route === '/api/v1/messages');
      const statusCode: number = typeof errorRecord?.statusCode === 'number' ? errorRecord.statusCode : 500;
      if (statusCode >= 400 && statusCode < 500) {
        return reply.code(statusCode).send({
          code: typeof errorRecord?.code === 'string' ? errorRecord.code : 'REQUEST_FAILED',
          error: error instanceof Error ? error.message : 'Request failed',
        });
      }
      rootLogger.error(
        {
          errorType: apiErrorType(error),
          errorCategory: category,
          errorCode: apiErrorCode(error),
          method: request.method,
          route,
          statusCode: searchUnavailable ? 503 : statusCode,
          requestId: request.id,
          durationMs: Math.round(reply.elapsedTime),
        },
        'API request failed',
      );
      if (searchUnavailable) {
        return reply.code(503).header('Retry-After', '1').send({
          code: 'DATABASE_UNAVAILABLE',
          error: 'Message search is temporarily unavailable',
        });
      }
      return reply.code(500).send({ code: 'INTERNAL_ERROR', error: 'Internal server error' });
    }
    return reply.send(error);
  });
  registerUserSessionAuthHook(app, context.db);
  registerApiTokenAuthHook(app, { db: context.db });
  registerAuthRoutes(app, context);
  registerApplicationUserRoutes(app, context);
  registerAiRoutes(app, context);
  registerLlmSettingsRoutes(app, context);
  registerApiTokenRoutes(app, context);
  registerSemanticSearchRoutes(app, context);
  registerCrawlerStatusRoutes(app, context);
  registerAccountRoutes(app, context);
  registerOnboardingRoutes(app, context);
  registerHistoryRoutes(app, context, broadcast);
  registerAssetRoutes(app, context);
  registerEmojiRoutes(app, context);
  registerAdminRoutes(app, context);
  registerAiExportRoutes(app, context);
  registerMonitorRoutes(app, context);
  registerCollectionApiRoutes(app, context, broadcast);
  registerNotificationDiagnosticRoutes(app, context);
  registerImageReadRoutes(app, context);
  registerPostRoute(app, context);
  registerNotifyRoutes(app, context);
  registerQueryRoutes(app, context, broadcast, 'external');
  await app.register(async (uiApp) => {
    uiApp.addHook('onRoute', (routeOptions) => {
      routeOptions.schema = { ...(routeOptions.schema ?? {}), hide: true };
    });
    registerQueryRoutes(uiApp, context, broadcast, 'browser');
  });
}
