import { eq, inArray, type AnyColumn, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { accounts } from './schema.js';
import type * as schema from './schema.js';

type DrizzleDB = NodePgDatabase<typeof schema>;

/** Build the account ownership predicate shared by tenant-scoped reads. */
export function ownedAccountCondition(
  db: DrizzleDB,
  accountId: AnyColumn,
  ownerUserId?: string,
): SQL | undefined {
  if (!ownerUserId) return undefined;
  return inArray(
    accountId,
    db.select({ accountId: accounts.accountId }).from(accounts)
      .where(eq(accounts.ownerUserId, ownerUserId)),
  );
}
