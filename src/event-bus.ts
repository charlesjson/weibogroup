import { createClient, type RedisClientType } from 'redis';
import type { AppConfig } from './config.js';
import type {
  GroupUpdateEvent,
  HistoryJobUpdateEvent,
  AccountStatusEvent,
  RealtimeEvent,
} from './types.js';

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

function createRedis(url: string): RedisClientType {
  return createClient({
    url,
    socket: {
      reconnectStrategy(retries) {
        return Math.min(1000 * retries, 5000);
      },
    },
  });
}

async function connectWithTimeout(client: RedisClientType, timeoutMs: number): Promise<void> {
  await Promise.race([
    client.connect(),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`Redis connect timeout after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]);
}

export async function createEventPublisher(config: AppConfig, onStatus?: (message: string) => void): Promise<EventPublisher> {
  if (!config.redisUrl) {
    onStatus?.('event publisher disabled: redisUrl is not configured');
    return {
      async publishGroupUpdated() {},
      async publishHistoryJobUpdated() {},
      async publishAccountStatus() {},
      async close() {},
    };
  }

  const client = createRedis(config.redisUrl);
  client.on('error', (error) => {
    onStatus?.(`event publisher redis error: ${error instanceof Error ? error.message : String(error)}`);
  });

  try {
  await connectWithTimeout(client, config.redisConnectTimeoutMs);
    onStatus?.(`event publisher connected to ${config.redisUrl}`);
  } catch (error) {
    onStatus?.(`event publisher disabled: ${error instanceof Error ? error.message : String(error)}`);
    client.destroy();
    return {
      async publishGroupUpdated() {},
      async publishHistoryJobUpdated() {},
      async publishAccountStatus() {},
      async close() {},
    };
  }

  return {
    async publishGroupUpdated(event: GroupUpdateEvent): Promise<void> {
      if (!client.isOpen) return;
      try { await client.publish(config.redisChannel, JSON.stringify(event)); } catch { /* connection dropped */ }
    },
    async publishHistoryJobUpdated(event: HistoryJobUpdateEvent): Promise<void> {
      if (!client.isOpen) return;
      try { await client.publish(config.redisChannel, JSON.stringify(event)); } catch { /* connection dropped */ }
    },
    async publishAccountStatus(event: AccountStatusEvent): Promise<void> {
      if (!client.isOpen) return;
      try { await client.publish(config.redisChannel, JSON.stringify(event)); } catch { /* connection dropped */ }
    },
    async close(): Promise<void> {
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

  const client = createRedis(config.redisUrl);
  client.on('error', (error) => {
    onStatus?.(`event subscriber redis error: ${error instanceof Error ? error.message : String(error)}`);
  });

  try {
  await connectWithTimeout(client, config.redisConnectTimeoutMs);
    await client.subscribe(config.redisChannel, (raw) => {
      try {
        const payload = JSON.parse(raw) as RealtimeEvent;
        if (
          payload?.type === 'group-updated'
          && payload.accountId
          && payload.groupId
        ) {
          onEvent(payload);
          return;
        }
        if (
          payload?.type === 'history-job-updated'
          && typeof payload.id === 'number'
          && payload.accountId
          && payload.groupId
        ) onEvent(payload);
        if (payload?.type === 'account-status' && payload.accountId) onEvent(payload);
      } catch (error) {
        onStatus?.(`event subscriber payload error: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    onStatus?.(`event subscriber connected to ${config.redisUrl} channel ${config.redisChannel}`);
    return {
      available: true,
      async close(): Promise<void> {
        if (client.isOpen) await client.quit().catch(() => undefined);
      },
    };
  } catch (error) {
    onStatus?.(`event subscriber disabled: ${error instanceof Error ? error.message : String(error)}`);
    client.destroy();
    return { available: false, async close() {} };
  }
}
