import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';

export interface Schema {
  description?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
}

interface Operation {
  operationId: string;
  description: string;
  parameters?: { name: string; description?: string }[];
  responses: Record<string, { content?: Record<string, { schema: Schema }> }>;
  requestBody?: { content: Record<string, { schema: Schema }> };
  'x-mcp-read-only'?: boolean;
  'x-mcp-enabled'?: boolean;
  'x-mcp-destructive'?: boolean;
  'x-weibogroup-capability'?: string;
}

/** Inspect the document actually served by the Viewer. */
export function publishedOperations(app: FastifyInstance) {
  const result = new Map<string, Operation & { method: string }>();
  for (const path of Object.values(app.swagger().paths ?? {})) {
    for (const method of ['get', 'post', 'patch', 'delete', 'put'] as const) {
      const operation: Operation | undefined = path?.[method];
      if (operation?.operationId) result.set(operation.operationId, { ...(operation as Operation), method });
    }
  }
  return result;
}

export function requireOperation(operations: ReturnType<typeof publishedOperations>, name: string) {
  const operation: ReturnType<typeof operations.get> = operations.get(name);
  assert.ok(operation, `${name} is present in OpenAPI`);
  return operation;
}
