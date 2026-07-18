import type { ApiTokenScope } from '../api-token.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Explicit scope for routes whose HTTP method does not imply intent (for example read-only batch POSTs). */
    apiTokenScope?: ApiTokenScope;
  }

  interface FastifyRequest {
    apiTokenAudit?: {
      tokenId: number;
      startedAtMs: number;
      errorCode?: string;
    };
  }
}

export {};
