import type { ChatDatabase } from '../db/index.js';

export interface ConfiguredGroupTracking {
  id: string;
  name: string;
  tracked?: boolean;
}

export async function syncConfiguredGroupTracking(
  db: Pick<ChatDatabase, 'groups'>,
  accountId: string,
  group: ConfiguredGroupTracking,
): Promise<void> {
  const tracked = group.tracked !== false;
  await db.groups.upsertGroup(accountId, group.id, group.name, undefined, tracked);
  await db.groups.setGroupTracked(accountId, group.id, tracked);
}
