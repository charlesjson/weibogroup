import type { Page } from 'playwright';
import type { Logger } from '../logger.js';
import { expBackoffMs } from '../utils/backoff.js';
import { sleepInterruptibly } from '../utils/navigation.js';
import { createWebImHandshakePayload, webImHandshakeUrl } from './webim.js';

interface BayeuxMessage {
  id?: string;
  channel?: string;
  clientId?: string;
  subscription?: string;
  successful?: boolean;
  advice?: {
    interval?: number;
    timeout?: number;
    reconnect?: string;
  };
  data?: {
    type?: string;
    sub_type?: number;
    push_did?: string;
    info?: {
      gid?: number | string;
      current_version?: number | string;
      time?: number;
      from_uid?: number | string;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface RealtimeGroupEvent {
  groupId: string;
  currentVersion?: string;
  pushTime?: number;
  raw: BayeuxMessage;
}

export interface RealtimeOptions {
  userId: string;
  groupIds?: string[];
  isTrackedGroup?: (groupId: string) => boolean;
  connectTimeoutMs: number;
  shouldStop: () => boolean;
  recoverPage?: () => Promise<void>;
  onGroupEvent: (event: RealtimeGroupEvent) => Promise<void> | void;
  onFailure?: (error: unknown) => void;
  log?: Logger;
}

const endpoint = 'https://web.im.weibo.com/im/' satisfies string;
const handshakeEndpoint: string = webImHandshakeUrl().href;
const connectEndpoint = 'https://web.im.weibo.com/im/connect' satisfies string;
const defaultConnectAdviceTimeoutMs = 60_000 satisfies number;
const connectTimeoutGraceMs = 5_000 satisfies number;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function dispatchGroupEvent(
  event: RealtimeGroupEvent,
  options: RealtimeOptions,
  inFlightHandlers: Set<Promise<void>>,
): void {
  let task: Promise<void>;
  task = Promise.resolve()
    .then(async () => {
      await options.onGroupEvent(event);
    })
    .catch((eventError: unknown) => {
      options.log?.warn({ err: errorMessage(eventError) }, 'realtime group event handler failed');
    })
    .finally(() => {
      inFlightHandlers.delete(task);
    });
  inFlightHandlers.add(task);
}

async function drainInFlightHandlers(inFlightHandlers: Set<Promise<void>>, log?: Logger): Promise<void> {
  if (inFlightHandlers.size === 0) return;
  log?.info({ count: inFlightHandlers.size }, 'waiting for realtime event handlers to finish');
  await Promise.allSettled([...inFlightHandlers]);
}

async function postBayeux(
  page: Page,
  url: string,
  payload: unknown[],
  timeoutMs: number,
): Promise<BayeuxMessage[]> {
  return page.evaluate(
    async ({ requestUrl, requestPayload, requestTimeoutMs }) => {
      const controller: AbortController = new AbortController();
      let didTimeout: boolean = false;
      const timeout: number = window.setTimeout(() => {
        didTimeout = true;
        controller.abort();
      }, requestTimeoutMs);

      try {
        const response: Response = await fetch(requestUrl, {
          method: 'POST',
          credentials: 'include',
          headers: {
            accept: 'application/json, text/plain, */*',
            'content-type': 'application/json;charset=UTF-8',
          },
          body: JSON.stringify(requestPayload),
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText} for ${requestUrl}`);
        }

        return response.json();
      } catch (error: unknown) {
        if (didTimeout || controller.signal.aborted) {
          throw new Error(`Bayeux request timed out after ${requestTimeoutMs}ms for ${requestUrl}`);
        }
        throw error;
      } finally {
        window.clearTimeout(timeout);
      }
    },
    { requestUrl: url, requestPayload: payload, requestTimeoutMs: timeoutMs },
  ) as Promise<BayeuxMessage[]>;
}

function isTransientRealtimeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes('AbortError') ||
    error.message.includes('Failed to fetch') ||
    isBayeuxRequestTimeoutError(error)
  );
}

export function isBayeuxRequestTimeoutError(error: unknown): boolean {
  return errorMessage(error).includes('Bayeux request timed out after');
}

export function isDnsResolutionError(error: unknown): boolean {
  return errorMessage(error).includes('ERR_NAME_NOT_RESOLVED');
}

export function isNavigationTimeoutError(error: unknown): boolean {
  return errorMessage(error).includes('Timeout') && errorMessage(error).includes('domcontentloaded');
}

export function computeRealtimeBackoffMs(consecutiveFailures: number, error: unknown): number {
  const exponentialBackoffMs: number = expBackoffMs(3_000, Math.min(consecutiveFailures, 5), 60_000);
  if (isDnsResolutionError(error)) return Math.max(exponentialBackoffMs, 30_000);
  return exponentialBackoffMs;
}

export function computeRealtimeConnectRequestTimeoutMs(
  configuredTimeoutMs: number,
  serverAdviceTimeoutMs = defaultConnectAdviceTimeoutMs,
): number {
  const advisedTimeoutMs: number =
    Number.isFinite(serverAdviceTimeoutMs) && serverAdviceTimeoutMs > 0
      ? serverAdviceTimeoutMs
      : defaultConnectAdviceTimeoutMs;
  return Math.max(configuredTimeoutMs, advisedTimeoutMs + connectTimeoutGraceMs);
}

export function shouldRecoverRealtimePage(
  consecutiveFailures: number,
  lastRecoveryAt: number,
  now = Date.now(),
  cooldownMs = 2 * 60_000,
): boolean {
  return consecutiveFailures >= 3 && now - lastRecoveryAt >= cooldownMs;
}

function isClosedTargetError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes('Target page, context or browser has been closed');
}

async function handshake(page: Page, timeoutMs: number): Promise<string> {
  const response: BayeuxMessage[] = await postBayeux(
    page,
    handshakeEndpoint,
    createWebImHandshakePayload(),
    timeoutMs,
  );

  const first: BayeuxMessage = response[0];
  if (!first?.successful || !first.clientId) {
    throw new Error('Bayeux handshake failed');
  }

  return first.clientId;
}

async function subscribe(page: Page, clientId: string, userId: string, timeoutMs: number): Promise<void> {
  const response: BayeuxMessage[] = await postBayeux(
    page,
    endpoint,
    [
      {
        id: '2',
        channel: '/meta/subscribe',
        subscription: `/im/${userId}`,
        clientId,
      },
    ],
    timeoutMs,
  );

  if (!response.some((message) => message.channel === '/meta/subscribe' && message.successful)) {
    throw new Error('Bayeux subscribe failed');
  }
}

function extractGroupEvent(
  message: BayeuxMessage,
  isTrackedGroup: (groupId: string) => boolean,
): RealtimeGroupEvent | undefined {
  if (message.data?.type !== 'groupchat') return undefined;

  const gid: string | number | undefined = message.data.info?.gid;
  if (gid == null) return undefined;

  const groupId: string = String(gid);
  if (!isTrackedGroup(groupId)) return undefined;

  return {
    groupId,
    currentVersion:
      message.data.info?.current_version == null ? undefined : String(message.data.info.current_version),
    pushTime: message.data.info?.time,
    raw: message,
  };
}

export async function runRealtimeListener(page: Page, options: RealtimeOptions): Promise<void> {
  const groupIds: Set<string> = new Set(options.groupIds || []);
  const isTrackedGroup: (groupId: string) => boolean =
    options.isTrackedGroup || ((groupId: string) => groupIds.has(groupId));
  const inFlightHandlers = new Set<Promise<void>>();
  let clientId: string = '';
  let nextId: number = 3;
  let consecutiveFailures: number = 0;
  let totalFailuresSinceLastSuccess: number = 0;
  let lastRecoveryAt: number = 0;
  let connectAdviceTimeoutMs: number = defaultConnectAdviceTimeoutMs;

  while (!options.shouldStop()) {
    if (page.isClosed()) break;
    try {
      if (!clientId) {
        options.log?.info('realtime handshake starting');
        clientId = await handshake(page, options.connectTimeoutMs);
        options.log?.info({ clientId }, 'realtime handshake complete');
        await subscribe(page, clientId, options.userId, options.connectTimeoutMs);
        options.log?.info({ userId: options.userId }, 'realtime subscribed');
      }

      const response: BayeuxMessage[] = await postBayeux(
        page,
        connectEndpoint,
        [
          {
            id: String(nextId),
            channel: '/meta/connect',
            connectionType: 'long-polling',
            clientId,
          },
        ],
        computeRealtimeConnectRequestTimeoutMs(options.connectTimeoutMs, connectAdviceTimeoutMs),
      );
      nextId += 1;

      let groupEvents: number = 0;
      for (const message of response) {
        const event: RealtimeGroupEvent | undefined = extractGroupEvent(message, isTrackedGroup);
        if (event) {
          groupEvents += 1;
          dispatchGroupEvent(event, options, inFlightHandlers);
        }
      }
      if (groupEvents > 0) options.log?.info({ count: groupEvents }, 'realtime dispatched group events');

      const advice: { interval?: number; timeout?: number; reconnect?: string } | undefined = response.find(
        (message) => message.channel === '/meta/connect',
      )?.advice;
      if (typeof advice?.timeout === 'number') connectAdviceTimeoutMs = advice.timeout;
      if (advice?.reconnect === 'handshake') {
        options.log?.info('realtime server requested re-handshake');
        clientId = '';
      }
      consecutiveFailures = 0;
      totalFailuresSinceLastSuccess = 0;
      if (advice?.interval && !(await sleepInterruptibly(advice.interval, options.shouldStop))) break;
    } catch (error: unknown) {
      if (options.shouldStop() || page.isClosed() || isClosedTargetError(error)) break;
      options.onFailure?.(error);
      // This loop owns connect-level retries and page recovery for a live page;
      // the outer worker decides whether to restart the entire listener after we exit.
      consecutiveFailures += 1;
      totalFailuresSinceLastSuccess += 1;
      const err: string = errorMessage(error);
      if (isDnsResolutionError(error)) {
        options.log?.warn({ consecutiveFailures, err }, 'realtime DNS resolution failed, backing off');
      } else if (isTransientRealtimeError(error) || isNavigationTimeoutError(error)) {
        options.log?.info({ consecutiveFailures, err }, 'realtime connect interrupted, retrying');
      } else {
        options.log?.warn({ consecutiveFailures, err }, 'realtime connect error');
      }
      clientId = '';
      const backoffMs: number = computeRealtimeBackoffMs(consecutiveFailures, error);
      const now: number = Date.now();
      if (shouldRecoverRealtimePage(consecutiveFailures, lastRecoveryAt, now)) {
        lastRecoveryAt = now;
        options.log?.info(
          { consecutiveFailures, totalFailuresSinceLastSuccess, cooldownMs: 2 * 60_000 },
          'realtime page recovery starting after repeated connect failures',
        );
        let recoveryFailed: boolean = false;
        await (
          options.recoverPage
            ? options.recoverPage()
            : page.reload({ waitUntil: 'domcontentloaded', timeout: options.connectTimeoutMs })
        ).catch((recoveryError: unknown) => {
          options.log?.warn({ err: errorMessage(recoveryError) }, 'realtime page recovery failed');
          if (page.isClosed()) return;
          recoveryFailed = true;
        });
        // If recovery failed but the page is still open, the page is likely in
        // a broken state.  Exit the loop so the caller can restart the worker
        // with a fresh page — endlessly retrying against a broken page wastes
        // resources and produces no progress.
        if (recoveryFailed) break;
      }
      if (!(await sleepInterruptibly(backoffMs, options.shouldStop))) break;
    }
  }

  await drainInFlightHandlers(inFlightHandlers, options.log);
}
