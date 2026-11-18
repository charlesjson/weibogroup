export type LlmProviderErrorCode =
  | 'LLM_PROVIDER_ERROR'
  | 'LLM_PROVIDER_TIMEOUT'
  | 'LLM_PROVIDER_RESPONSE_TOO_LARGE'
  | 'LLM_PROVIDER_REQUEST_FAILED'
  | 'LLM_PROVIDER_RESPONSE_READ_FAILED'
  | 'LLM_PROVIDER_OUTPUT_TRUNCATED';

export class LlmProviderError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
    readonly code: LlmProviderErrorCode = 'LLM_PROVIDER_ERROR',
  ) {
    super(message);
    this.name = 'LlmProviderError';
  }
}

/** Stops the tool loop when another model turn could repeat an unsafe action. */
export class LlmToolAbortError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'LlmToolAbortError';
  }
}

export type LlmTransportErrorCode =
  | 'LLM_PROVIDER_TIMEOUT'
  | 'LLM_PROVIDER_RESPONSE_TOO_LARGE'
  | 'LLM_PROVIDER_REQUEST_FAILED'
  | 'LLM_PROVIDER_RESPONSE_READ_FAILED'
  | 'LLM_PROVIDER_OUTPUT_TRUNCATED';

export function llmTransportErrorCode(error: unknown): LlmTransportErrorCode | undefined {
  if (!(error instanceof LlmProviderError)) return undefined;
  return error.code === 'LLM_PROVIDER_TIMEOUT' ||
    error.code === 'LLM_PROVIDER_RESPONSE_TOO_LARGE' ||
    error.code === 'LLM_PROVIDER_REQUEST_FAILED' ||
    error.code === 'LLM_PROVIDER_RESPONSE_READ_FAILED' ||
    error.code === 'LLM_PROVIDER_OUTPUT_TRUNCATED'
    ? error.code
    : undefined;
}
