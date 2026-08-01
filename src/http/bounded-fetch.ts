/**
 * Shared outbound HTTP adapter for integrations that must bound both request
 * lifetime and response memory. Callers receive the response metadata and a
 * decoded body only after the complete body has passed the byte limit.
 */
export type BoundedFetchFailureKind =
  | 'timeout'
  | 'request_failed'
  | 'response_too_large'
  | 'response_read_failed';

export class BoundedFetchError extends Error {
  constructor(
    readonly kind: BoundedFetchFailureKind,
    message: string,
    readonly status?: number,
    readonly limit?: number,
  ) {
    super(message);
    this.name = 'BoundedFetchError';
  }
}

export interface BoundedFetchOptions {
  timeoutMs: number;
  maxResponseBytes: number;
  fetch?: typeof fetch;
  shouldReadBody?: (response: Response) => boolean;
}

export interface BoundedFetchResult {
  response: Response;
  responseText: string;
}

function parseContentLength(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

async function readBoundedResponse(
  response: Response,
  maxBytes: number,
  timeoutPromise: Promise<never>,
): Promise<string> {
  const declaredLength = parseContentLength(response.headers.get('content-length'));
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new BoundedFetchError(
      'response_too_large',
      `response exceeded ${maxBytes} bytes`,
      response.status,
      maxBytes,
    );
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), timeoutPromise]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new BoundedFetchError(
          'response_too_large',
          `response exceeded ${maxBytes} bytes`,
          response.status,
          maxBytes,
        );
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total).toString('utf8');
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function boundedFetch(
  input: string | URL,
  init: RequestInit,
  options: BoundedFetchOptions,
): Promise<BoundedFetchResult> {
  const controller = new AbortController();
  let timedOut = false;
  let rejectTimeout: ((reason?: unknown) => void) | undefined;
  const timeoutPromise: Promise<never> = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectTimeout?.(new Error('bounded fetch timed out'));
  }, options.timeoutMs);

  let response: Response;
  try {
    const responsePromise: Promise<Response> = Promise.resolve().then(
      () => (options.fetch ?? fetch)(input, { ...init, signal: controller.signal }),
    );
    response = await Promise.race([responsePromise, timeoutPromise]);
  } catch {
    clearTimeout(timeout);
    if (timedOut) {
      throw new BoundedFetchError('timeout', `request timed out after ${options.timeoutMs} ms`);
    }
    throw new BoundedFetchError('request_failed', 'request failed before a response was received');
  }

  if (options.shouldReadBody && !options.shouldReadBody(response)) {
    void response.body?.cancel().catch(() => undefined);
    clearTimeout(timeout);
    return { response, responseText: '' };
  }

  try {
    const responseText = await readBoundedResponse(
      response,
      options.maxResponseBytes,
      timeoutPromise,
    );
    clearTimeout(timeout);
    return { response, responseText };
  } catch (error) {
    clearTimeout(timeout);
    if (timedOut) {
      throw new BoundedFetchError(
        'timeout',
        `response body timed out after ${options.timeoutMs} ms`,
        response.status,
      );
    }
    if (error instanceof BoundedFetchError) throw error;
    throw new BoundedFetchError(
      'response_read_failed',
      'response body could not be read',
      response.status,
    );
  }
}
