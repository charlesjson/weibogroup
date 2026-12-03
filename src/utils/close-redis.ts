import type { RedisClientType } from 'redis';

/** QUIT queues a command that can never receive a reply on a reconnecting
 * socket. At shutdown the service has stopped accepting new work. */
export async function closeRedis(client?: RedisClientType): Promise<void> {
  if (!client?.isOpen) return;
  if (!client.isReady) {
    client.destroy();
    return;
  }
  await client.close();
}
