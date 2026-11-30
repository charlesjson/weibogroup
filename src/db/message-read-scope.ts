import { eq, gte, lte, type AnyColumn, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from './schema.js';
import type { MessageQuery } from './types.js';
import { ownedAccountCondition } from './account-ownership.js';

type DrizzleDB = NodePgDatabase<typeof schema>;

interface MessageReadColumns {
  accountId: AnyColumn;
  groupId: AnyColumn;
  senderUid: AnyColumn;
  messageTime: AnyColumn;
  isDeleted: AnyColumn;
}

export type MessageReadScope = Pick<
  MessageQuery,
  'ownerUserId' | 'accountId' | 'groupId' | 'senderUid' | 'fromTs' | 'toTs'
>;

/**
 * Compile the invariant scope for request-facing message reads.
 *
 * Ownership is enforced at the repository seam, and soft-deleted messages are
 * excluded before any lexical or semantic candidate expansion occurs.
 */
export function messageReadScopeConditions(
  db: DrizzleDB,
  columns: MessageReadColumns,
  scope: MessageReadScope,
): SQL[] {
  const conditions: SQL[] = [eq(columns.isDeleted, 0)];
  const ownerCondition: SQL<unknown> | undefined = ownedAccountCondition(
    db,
    columns.accountId,
    scope.ownerUserId,
  );
  if (ownerCondition) conditions.push(ownerCondition);
  if (scope.accountId) conditions.push(eq(columns.accountId, scope.accountId));
  if (scope.groupId) conditions.push(eq(columns.groupId, scope.groupId));
  if (scope.senderUid) conditions.push(eq(columns.senderUid, scope.senderUid));
  if (scope.fromTs !== undefined) conditions.push(gte(columns.messageTime, scope.fromTs));
  if (scope.toTs !== undefined) conditions.push(lte(columns.messageTime, scope.toTs));
  return conditions;
}
