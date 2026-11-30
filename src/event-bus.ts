import { createClient, type RedisClientType } from 'redis';
import type { AppConfig } from './config.js';
import type { GroupUpdateEvent, HistoryJobUpdateEvent, AccountStatusEvent, RealtimeEvent } from './types.js';

export type { GroupUpdateEvent, HistoryJobUpdateEvent, AccountStatusEvent, RealtimeEvent };

export interface EventPublisher {
  publishGroupUpdated(event: GroupUpdateEvent): Promise<void>;
  publishHistoryJobUpdated(event: HistoryJobUpdateEvent): Promise<void>;
  publishAccountStatus(event: AccountStatusEvent): Promise<void>;
  close(): Promise<void>;
}

export interface EventSubscriber {
  available: boolean;
  close(): Promise<void>;
}

function createRedis(url: string, onError?: (message: string) => void): RedisClientType {
  const client: RedisClientType<{}, {}, {}, 3, {}> = createClient({
    url,
    socket: {
      reconnectStrategy(retries) {
        return Math.min(1000 * retries, 5000);
      },
    },
  });
  // Attach error handler immediately — before any async operation can emit an
  // error that would otherwise become an unhandled 'error' event and crash the process.
  client.on('error', (error: unknown) => {
    onError?.(`redis error: ${error instanceof Error ? error.message : String(error)}`);
  });
  return client;
}

async function connectWithTimeout(client: RedisClientType, timeoutMs: number): Promise<void> {
  await Promise.race([
    client.connect(),
    new Promise<void>((_, reject: (reason?: unknown) => void) => {
      setTimeout(() => reject(new Error(`Redis connect timeout after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]);
}

export async function createEventPublisher(
  config: AppConfig,
  onStatus?: (message: string) => void,
): Promise<EventPublisher> {
  if (!config.redisUrl) {
    onStatus?.('event publisher disabled: redisUrl is not configured');
    return {
      async publishGroupUpdated() {},
      async publishHistoryJobUpdated() {},
      async publishAccountStatus() {},
      async close() {},
    };
  }

  let closing: boolean = false;
  const client: RedisClientType = createRedis(config.redisUrl, (msg) => {
    if (!closing) onStatus?.(`event publisher ${msg}`);
  });

  try {
    await connectWithTimeout(client, config.redisConnectTimeoutMs);
    onStatus?.(`event publisher connected to ${config.redisUrl}`);
  } catch (error: unknown) {
    onStatus?.(`event publisher disabled: ${error instanceof Error ? error.message : String(error)}`);
    closing = true;
    client.destroy();
    return {
      async publishGroupUpdated() {},
      async publishHistoryJobUpdated() {},
      async publishAccountStatus() {},
      async close() {},
    };
  }

  const publishSafe = async (label: string, event: RealtimeEvent): Promise<void> => {
    if (!client.isOpen) return;
    try {
      await client.publish(config.redisChannel, JSON.stringify(event));
    } catch (error: unknown) {
      onStatus?.(
        `event publisher ${label} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return {
    async publishGroupUpdated(event: GroupUpdateEvent): Promise<void> {
      await publishSafe('group-updated', event);
    },
    async publishHistoryJobUpdated(event: HistoryJobUpdateEvent): Promise<void> {
      await publishSafe('history-job-updated', event);
    },
    async publishAccountStatus(event: AccountStatusEvent): Promise<void> {
      await publishSafe('account-status', event);
    },
    async close(): Promise<void> {
      closing = true;
      if (client.isOpen) await client.quit().catch(() => undefined);
    },
  };
}

export async function createEventSubscriber(
  config: AppConfig,
  onEvent: (event: RealtimeEvent) => void,
  onStatus?: (message: string) => void,
): Promise<EventSubscriber> {
  if (!config.redisUrl) {
    onStatus?.('event subscriber disabled: redisUrl is not configured');
    return { available: false, async close() {} };
  }

  let closing: boolean = false;
  const client: RedisClientType = createRedis(config.redisUrl, (msg) => {
    if (!closing) onStatus?.(`event subscriber ${msg}`);
  });

  try {
    await connectWithTimeout(client, config.redisConnectTimeoutMs);
    await client.subscribe(config.redisChannel, (raw) => {
      try {
        const payload = JSON.parse(raw) as RealtimeEvent;
        if (payload?.type === 'group-updated' && payload.accountId && payload.groupId) {
          onEvent(payload);
          return;
        }
        if (
          payload?.type === 'history-job-updated' &&
          typeof payload.id === 'number' &&
          payload.accountId &&
          payload.groupId
        )
          onEvent(payload);
        if (payload?.type === 'account-status' && payload.accountId) onEvent(payload);
      } catch (error: unknown) {
        onStatus?.(
          `event subscriber payload error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
    onStatus?.(`event subscriber connected to ${config.redisUrl} channel ${config.redisChannel}`);
    return {
      available: true,
      async close(): Promise<void> {
        closing = true;
        if (client.isOpen) await client.quit().catch(() => undefined);
      },
    };
  } catch (error: unknown) {
    onStatus?.(`event subscriber disabled: ${error instanceof Error ? error.message : String(error)}`);
    closing = true;
    client.destroy();
    return { available: false, async close() {} };
  }
}
