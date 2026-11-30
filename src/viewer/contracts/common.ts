import type {
  FastifyContextConfig,
  FastifyInstance,
  FastifySchema,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
  RouteGenericInterface,
  RouteHandlerMethod,
} from 'fastify';
import {
  MAX_PASSWORD_LENGTH,
  MAX_USERNAME_LENGTH,
  MIN_PASSWORD_LENGTH,
  MIN_USERNAME_LENGTH,
} from '../../auth/password.js';
import { PG_INTEGER_MAX } from '../../utils/pg-integer.js';

export { PG_INTEGER_MAX, PG_INTEGER_MIN } from '../../utils/pg-integer.js';

export type HttpMethod = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';

export interface RouteContract {
  readonly method: HttpMethod;
  readonly path: string;
  readonly schema: FastifySchema;
}

export interface RouteExamples {
  readonly parameters?: Readonly<Record<string, string | number | boolean>>;
  readonly success?: unknown;
  readonly errors?: Readonly<
    Record<
      string,
      {
        readonly description: string;
        readonly example: unknown;
      }
    >
  >;
}

export interface AiRouteContract extends RouteContract {
  readonly operationId: string;
  readonly examples: RouteExamples;
}

export function defineRouteContract<const T extends RouteContract>(contract: T): T {
  return contract;
}

export interface ContractRouteOptions {
  readonly attachValidation?: boolean;
  readonly config?: FastifyContextConfig;
  readonly hide?: boolean;
}

/** Register a route using the method, path and schema owned by its contract. */
export function registerContractRoute<RouteGeneric extends RouteGenericInterface = RouteGenericInterface>(
  app: FastifyInstance,
  contract: RouteContract,
  options: ContractRouteOptions,
  handler: RouteHandlerMethod<
    RawServerDefault,
    RawRequestDefaultExpression<RawServerDefault>,
    RawReplyDefaultExpression<RawServerDefault>,
    RouteGeneric
  >,
): void {
  const { hide, ...routeOptions }: ContractRouteOptions = options;
  app.route<RouteGeneric>({
    ...routeOptions,
    method: contract.method,
    url: contract.path,
    schema: hide ? { ...contract.schema, hide: true } : contract.schema,
    handler,
  });
}

export function defineAiRouteContract<
  const OperationId extends string,
  const T extends RouteContract & { readonly examples: RouteExamples },
>(
  operationId: OperationId,
  contract: T,
): Omit<T, 'schema'> & {
  readonly operationId: OperationId;
  readonly schema: T['schema'] & { readonly operationId: OperationId };
} {
  return {
    ...contract,
    operationId,
    schema: { ...contract.schema, operationId },
  } as Omit<T, 'schema'> & {
    readonly operationId: OperationId;
    readonly schema: T['schema'] & { readonly operationId: OperationId };
  };
}

export const nullableStringSchema = { anyOf: [{ type: 'string' }, { type: 'null' }] } as const;
export const nullableIntegerSchema = { anyOf: [{ type: 'integer' }, { type: 'null' }] } as const;

export const openObjectSchema = { type: 'object', additionalProperties: true } as const;
export const emptyObjectSchema = { type: 'object', additionalProperties: false, properties: {} } as const;

export const apiErrorSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['code', 'error'],
  properties: {
    code: { type: 'string', description: 'Stable machine-readable error code' },
    error: { type: 'string', description: 'Human-readable error message' },
  },
} as const;

export interface ApiErrorBody {
  code: string;
  error: string;
}

export function createApiError(code: string, error: string): ApiErrorBody {
  return { code, error };
}

export const positiveIntegerIdParamsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { type: 'string', pattern: '^[1-9]\\d*$' } },
} as const;

export const integerIdParamsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { type: 'integer', minimum: 1, maximum: PG_INTEGER_MAX } },
} as const;

export const usernameSchema = {
  type: 'string',
  minLength: MIN_USERNAME_LENGTH,
  maxLength: MAX_USERNAME_LENGTH,
} as const;

export const passwordSchema = {
  type: 'string',
  minLength: MIN_PASSWORD_LENGTH,
  maxLength: MAX_PASSWORD_LENGTH,
} as const;

export const currentPasswordSchema = {
  type: 'string',
  minLength: 1,
  maxLength: MAX_PASSWORD_LENGTH,
} as const;
