import type { ChatDatabase } from '../db/index.js';

export interface ConfiguredGroupTracking {
  id: string;
  name: string;
  tracked?: boolean;
}

export async function syncConfiguredGroupTracking(
  db: Pick<ChatDatabase, 'upsertGroup' | 'setGroupTracked'>,
  accountId: string,
  group: ConfiguredGroupTracking,
): Promise<void> {
  const tracked = group.tracked !== false;
  await db.upsertGroup(accountId, group.id, group.name, undefined, tracked);
  await db.setGroupTracked(accountId, group.id, tracked);
}
