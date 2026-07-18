import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpArgumentBinding, McpToolCatalog, McpToolOperation } from './openapi-tools.js';
import { isRecord } from '../utils/helpers.js';

const JSON_CONTENT_TYPE = 'application/json';
const MAX_ERROR_BODY_CHARACTERS = 2000;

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

class ResponseTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`response exceeded ${limit} bytes`);
    this.name = 'ResponseTooLargeError';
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

function operationUrl(baseUrl: URL, operation: McpToolOperation, args: Record<string, unknown>): URL {
  let route = operation.routePath;
  for (const binding of operation.arguments) {
    if (binding.location !== 'path') continue;
    const value = args[binding.name];
    if (value === undefined) throw new McpToolInputError(`required path argument is missing: ${binding.name}`);
    route = route.split(`{${binding.name}}`).join(encodeURIComponent(scalarToString(value, binding.name)));
  }
  if (/\{[^{}]+\}/.test(route)) throw new McpToolInputError(`unresolved route parameter in ${operation.routePath}`);

  const normalizedBase = new URL(baseUrl.toString());
  normalizedBase.search = '';
  normalizedBase.hash = '';
  if (!normalizedBase.pathname.endsWith('/')) normalizedBase.pathname += '/';
  const url = new URL(route.replace(/^\/+/, ''), normalizedBase);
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

function parseContentLength(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export async function readBoundedResponse(response: Response, maxBytes: number): Promise<string> {
  const declaredLength = parseContentLength(response.headers.get('content-length'));
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError(maxBytes);
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total).toString('utf8');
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
  details?: Record<string, unknown>,
): CallToolResult {
  return textResult(operation, status, { code, error, ...(details ?? {}) }, true);
}

function parseJson(text: string): unknown {
  if (!text) return {};
  return JSON.parse(text) as unknown;
}

function upstreamHttpError(
  operation: McpToolOperation,
  response: Response,
  responseText: string,
): CallToolResult {
  try {
    const parsed = parseJson(responseText);
    if (isRecord(parsed)) return textResult(operation, response.status, parsed, true);
  } catch {
    // A reverse proxy may return plain text/HTML. Return a stable MCP envelope below.
  }
  return adapterError(
    operation,
    'UPSTREAM_HTTP_ERROR',
    `REST API returned HTTP ${response.status}`,
    response.status,
    responseText ? { upstreamBody: responseText.slice(0, MAX_ERROR_BODY_CHARACTERS) } : undefined,
  );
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

  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      method: operation.method,
      headers: {
        accept: JSON_CONTENT_TYPE,
        authorization: `Bearer ${options.apiToken}`,
        ...(serializedBody === undefined ? {} : { 'content-type': JSON_CONTENT_TYPE }),
      },
      ...(serializedBody === undefined ? {} : { body: serializedBody }),
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timeout);
    if (timedOut) {
      return adapterError(operation, 'UPSTREAM_TIMEOUT', `REST API did not respond within ${options.timeoutMs} ms`);
    }
    return adapterError(operation, 'UPSTREAM_UNREACHABLE', 'REST API request failed before a response was received');
  }

  let responseText: string;
  try {
    responseText = await readBoundedResponse(response, options.maxResponseBytes);
  } catch (error) {
    clearTimeout(timeout);
    if (timedOut) {
      return adapterError(
        operation,
        'UPSTREAM_TIMEOUT',
        `REST API did not finish responding within ${options.timeoutMs} ms`,
        response.status,
      );
    }
    if (error instanceof ResponseTooLargeError) {
      return adapterError(
        operation,
        'UPSTREAM_RESPONSE_TOO_LARGE',
        `REST API response exceeded ${error.limit} bytes`,
        response.status,
      );
    }
    return adapterError(operation, 'UPSTREAM_RESPONSE_READ_FAILED', 'REST API response could not be read', response.status);
  }
  clearTimeout(timeout);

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
  return textResult(operation, response.status, parsed, false);
}
