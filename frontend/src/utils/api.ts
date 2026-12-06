import { translate } from '../i18n';

const DEFAULT_TIMEOUT_MS = 30_000 satisfies number;
/**
 * Viewer and admin API routes are protected by the HttpOnly `wg_session`
 * cookie. All calls through this module target the same reverse-proxied app
 * origin, so credentials must be included even when a caller supplies other
 * RequestInit fields. Keeping this invariant here prevents a single endpoint
 * from accidentally turning an authenticated request into an anonymous one.
 */
const API_CREDENTIALS: RequestCredentials = 'include';
export const AUTHENTICATION_REQUIRED_EVENT = 'weibogroup:authentication-required' satisfies string;

export type ApiRequestInit = RequestInit & {
  timeoutMs?: number;
  notifyAuthenticationRequired?: boolean;
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly detail: string,
  ) {
    super(`${status} ${detail}`);
    this.name = 'HttpError';
  }
}

const AI_ERROR_KEYS: Readonly<Record<string, string>> = {
  LLM_PROVIDER_ERROR: 'viewer.aiErrorProvider',
  LLM_PROVIDER_TIMEOUT: 'viewer.aiErrorProviderTimeout',
  LLM_PROVIDER_RESPONSE_TOO_LARGE: 'viewer.aiErrorProviderResponseTooLarge',
  LLM_PROVIDER_REQUEST_FAILED: 'viewer.aiErrorProvider',
  LLM_PROVIDER_RESPONSE_READ_FAILED: 'viewer.aiErrorProvider',
  LLM_DISABLED: 'viewer.aiErrorDisabled',
  LLM_PROVIDER_NOT_CONFIGURED: 'viewer.aiErrorNotConfigured',
  AI_RATE_LIMITED: 'viewer.aiErrorRateLimited',
  AI_CONCURRENCY_LIMITED: 'viewer.aiErrorConcurrency',
  AI_QUEUE_LIMITED: 'viewer.aiErrorQueue',
  NO_UNREAD_MESSAGES: 'viewer.noUnreadMessages',
  NO_MESSAGES: 'viewer.aiErrorNoMessages',
  QUESTION_REQUIRED: 'viewer.aiErrorQuestionRequired',
};

export function localizedAiError(error: unknown): string {
  if (error instanceof HttpError && error.code) return localizedAiErrorCode(error.code);
  return localizedError(error, 'viewer.aiErrorGeneric');
}

export function localizedAiErrorCode(code: string | null | undefined): string {
  const key: string | undefined = code ? AI_ERROR_KEYS[code] : undefined;
  return key ? translate(key) : translate('viewer.aiErrorGeneric');
}

export function localizedError(error: unknown, fallbackKey = 'common.requestFailed'): string {
  if (error instanceof HttpError) {
    switch (error.code) {
      case 'DATABASE_UNAVAILABLE':
        return translate('viewer.searchDatabaseBusy');
      case 'WEIBO_SESSION_EXPIRED':
      case 'DM_COOKIES_REQUIRED':
        return translate('common.weiboSessionExpired');
      case 'WEIBO_UPSTREAM_REJECTED': {
        const trimmed = error.detail.trim();
        return trimmed
          ? translate('common.weiboUpstreamRejectedDetail', { detail: trimmed })
          : translate('common.weiboUpstreamRejected');
      }
      case 'DM_UPSTREAM_UNAVAILABLE':
        return translate('common.dmUpstreamUnavailable');
      case 'DM_UPSTREAM_REJECTED':
        return translate('common.weiboUpstreamRejected');
      case 'ACCOUNT_ARCHIVED':
        return translate('common.accountArchived');
      case 'SEND_NOT_SENT':
        return translate('common.sendNotSent');
      case 'SEND_BUSY':
        return translate('common.sendBusy');
      default:
        return translate('common.requestFailedWithStatus', {
          status: error.status,
        });
    }
  }
  if (error instanceof DOMException && error.name === 'AbortError') return translate('common.requestTimeout');
  return translate(fallbackKey);
}

async function withCheckedResponse<T>(
  url: string,
  options: ApiRequestInit | undefined,
  consume: (response: Response) => T | Promise<T>,
): Promise<T> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    notifyAuthenticationRequired = true,
    ...fetchOptions
  }: ApiRequestInit = options ?? {};

  const controller: AbortController = new AbortController();
  const timer: ReturnType<typeof setTimeout> = setTimeout(() => controller.abort(), timeoutMs);
  const externalSignal: AbortSignal | null | undefined = fetchOptions.signal;
  const abortFromCaller = (): void => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener('abort', abortFromCaller, { once: true });

  try {
    const requestInit: RequestInit = {
      ...fetchOptions,
      credentials: API_CREDENTIALS,
      signal: controller.signal,
    };
    const response: Response = await fetch(url, requestInit);
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      const detail: string = String(body.error || response.statusText);
      const code: string | undefined = typeof body.code === 'string' ? body.code : undefined;
      if (notifyAuthenticationRequired && response.status === 401 && typeof window !== 'undefined') {
        window.dispatchEvent(new Event(AUTHENTICATION_REQUIRED_EVENT));
      }
      throw new HttpError(response.status, code, detail);
    }
    return await consume(response);
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', abortFromCaller);
  }
}

export async function fetchJson<T = unknown>(url: string, options?: ApiRequestInit): Promise<T> {
  return withCheckedResponse(url, options, (response) => response.json() as Promise<T>);
}

export interface BlobResponse {
  blob: Blob;
  contentDisposition: string | null;
}

/** Sends a request whose successful response is a download rather than JSON. */
export async function fetchBlob(url: string, options?: ApiRequestInit): Promise<BlobResponse> {
  return withCheckedResponse(url, options, async (response) => ({
    blob: await response.blob(),
    contentDisposition: response.headers.get('content-disposition'),
  }));
}

/** Sends a request whose successful response intentionally has no JSON body. */
export async function fetchVoid(url: string, options?: ApiRequestInit): Promise<void> {
  await withCheckedResponse(url, options, () => undefined);
}
