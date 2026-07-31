import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpArgumentBinding, McpToolCatalog, McpToolOperation } from './openapi-tools.js';
import { boundedFetch, BoundedFetchError } from './bounded-fetch.js';
import { isRecord } from '../utils/helpers.js';

const JSON_CONTENT_TYPE = 'application/json';
const UPSTREAM_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;

export interface McpHttpExecutionOptions {
  apiBaseUrl: URL;
  apiToken: string;
  timeoutMs: number;
  maxResponseBytes: number;
  fetch?: typeof fetch;
}

export class McpToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpToolInputError';
  }
}

function ensureExecutionOptions(options: McpHttpExecutionOptions): void {
  if (options.apiBaseUrl.protocol !== 'http:' && options.apiBaseUrl.protocol !== 'https:') {
    throw new McpToolInputError('apiBaseUrl must use http or https');
  }
  if (!options.apiToken.trim()) throw new McpToolInputError('apiToken must not be blank');
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new McpToolInputError('timeoutMs must be a positive safe integer');
  }
  if (!Number.isSafeInteger(options.maxResponseBytes) || options.maxResponseBytes <= 0) {
    throw new McpToolInputError('maxResponseBytes must be a positive safe integer');
  }
}

function scalarToString(value: unknown, name: string): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  throw new McpToolInputError(`argument ${name} must be a string, finite number, or boolean`);
}

function pathArgumentToString(value: unknown, name: string): string {
  const rendered = scalarToString(value, name);
  if (rendered === '.' || rendered === '..') {
    throw new McpToolInputError(`unsafe dot-segment path argument: ${name}`);
  }
  return rendered;
}

function operationUrl(baseUrl: URL, operation: McpToolOperation, args: Record<string, unknown>): URL {
  let route = operation.routePath;
  for (const binding of operation.arguments) {
    if (binding.location !== 'path') continue;
    const value = args[binding.name];
    if (value === undefined) throw new McpToolInputError(`required path argument is missing: ${binding.name}`);
    route = route.split(`{${binding.name}}`).join(encodeURIComponent(pathArgumentToString(value, binding.name)));
  }
  if (/\{[^{}]+\}/.test(route)) throw new McpToolInputError(`unresolved route parameter in ${operation.routePath}`);

  const normalizedBase = new URL(baseUrl.toString());
  normalizedBase.search = '';
  normalizedBase.hash = '';
  if (!normalizedBase.pathname.endsWith('/')) normalizedBase.pathname += '/';
  const url = new URL(route.replace(/^\/+/, ''), normalizedBase);
  const expectedPathPrefix = `${normalizedBase.pathname}api/v1/`;
  if (url.origin !== normalizedBase.origin || !url.pathname.startsWith(expectedPathPrefix)) {
    throw new McpToolInputError(`resolved route escaped the configured AI API prefix: ${operation.routePath}`);
  }
  for (const binding of operation.arguments) {
    if (binding.location !== 'query') continue;
    const value = args[binding.name];
    if (value === undefined) continue;
    appendQueryArgument(url.searchParams, binding, value);
  }
  return url;
}

function appendQueryArgument(params: URLSearchParams, binding: McpArgumentBinding, value: unknown): void {
  if (!Array.isArray(value)) {
    params.append(binding.name, scalarToString(value, binding.name));
    return;
  }
  const values = value.map((item) => scalarToString(item, binding.name));
  if (binding.explode === false) {
    params.append(binding.name, values.join(','));
    return;
  }
  for (const item of values) params.append(binding.name, item);
}

function requestBody(operation: McpToolOperation, args: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!operation.hasRequestBody) return undefined;
  const body: Record<string, unknown> = {};
  for (const binding of operation.arguments) {
    if (binding.location !== 'body') continue;
    const value = args[binding.name];
    if (value !== undefined) body[binding.name] = value;
  }
  return body;
}

function textResult(
  operation: McpToolOperation,
  status: number | undefined,
  value: Record<string, unknown>,
  isError: boolean,
): CallToolResult {
  const errorCode = isError && typeof value.code === 'string' ? value.code : undefined;
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(isError ? {} : { structuredContent: value }),
    ...(isError ? { isError: true } : {}),
    _meta: {
      operationId: operation.name,
      ...(status === undefined ? {} : { httpStatus: status }),
      ...(errorCode ? { errorCode } : {}),
    },
  };
}

function adapterError(
  operation: McpToolOperation,
  code: string,
  error: string,
  status?: number,
): CallToolResult {
  return textResult(operation, status, { code, error }, true);
}

function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

function upstreamHttpError(
  operation: McpToolOperation,
  response: Response,
  responseText: string,
): CallToolResult {
  let code = 'UPSTREAM_HTTP_ERROR';
  try {
    const parsed = parseJson(responseText);
    if (isRecord(parsed) && typeof parsed.code === 'string' && UPSTREAM_ERROR_CODE_PATTERN.test(parsed.code)) {
      code = parsed.code;
    }
  } catch {
    // A reverse proxy may return plain text/HTML. Never forward that body to the AI client.
  }
  return adapterError(operation, code, `REST API returned HTTP ${response.status}`, response.status);
}

export async function executeMcpTool(
  catalog: McpToolCatalog,
  toolName: string,
  args: Record<string, unknown>,
  options: McpHttpExecutionOptions,
): Promise<CallToolResult> {
  ensureExecutionOptions(options);
  const operation = catalog.operations.get(toolName);
  if (!operation) throw new McpToolInputError(`unknown tool: ${toolName}`);

  const validation = operation.validateArguments(args);
  if (!validation.valid) {
    throw new McpToolInputError(`invalid arguments for ${toolName}: ${validation.errorMessage}`);
  }

  const url = operationUrl(options.apiBaseUrl, operation, validation.data);
  const body = requestBody(operation, validation.data);
  let serializedBody: string | undefined;
  try {
    serializedBody = body === undefined ? undefined : JSON.stringify(body);
  } catch {
    throw new McpToolInputError(`arguments for ${toolName} are not JSON serializable`);
  }

  let response: Response;
  let responseText: string;
  try {
    ({ response, responseText } = await boundedFetch(
      url,
      {
        method: operation.method,
        headers: {
          accept: JSON_CONTENT_TYPE,
          authorization: `Bearer ${options.apiToken}`,
          ...(serializedBody === undefined ? {} : { 'content-type': JSON_CONTENT_TYPE }),
        },
        ...(serializedBody === undefined ? {} : { body: serializedBody }),
      },
      {
        timeoutMs: options.timeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        fetch: options.fetch,
      },
    ));
  } catch (error) {
    if (error instanceof BoundedFetchError && error.kind === 'timeout') {
      return adapterError(
        operation,
        'UPSTREAM_TIMEOUT',
        `REST API did not finish responding within ${options.timeoutMs} ms`,
        error.status,
      );
    }
    if (error instanceof BoundedFetchError && error.kind === 'response_too_large') {
      return adapterError(
        operation,
        'UPSTREAM_RESPONSE_TOO_LARGE',
        `REST API response exceeded ${error.limit ?? options.maxResponseBytes} bytes`,
        error.status,
      );
    }
    if (error instanceof BoundedFetchError && error.kind === 'request_failed') {
      return adapterError(operation, 'UPSTREAM_UNREACHABLE', 'REST API request failed before a response was received');
    }
    return adapterError(
      operation,
      'UPSTREAM_RESPONSE_READ_FAILED',
      'REST API response could not be read',
      error instanceof BoundedFetchError ? error.status : undefined,
    );
  }

  if (!response.ok) return upstreamHttpError(operation, response, responseText);
  let parsed: unknown;
  try {
    parsed = parseJson(responseText);
  } catch {
    return adapterError(operation, 'UPSTREAM_INVALID_JSON', 'REST API returned a non-JSON success response', response.status);
  }
  if (!isRecord(parsed)) {
    return adapterError(operation, 'UPSTREAM_INVALID_RESPONSE', 'REST API success response must be a JSON object', response.status);
  }
  const outputValidation = operation.validateOutput?.(parsed);
  if (outputValidation && !outputValidation.valid) {
    return adapterError(
      operation,
      'UPSTREAM_INVALID_RESPONSE',
      'REST API success response did not match the advertised output schema',
      response.status,
    );
  }
  return textResult(operation, response.status, outputValidation?.data ?? parsed, false);
}
