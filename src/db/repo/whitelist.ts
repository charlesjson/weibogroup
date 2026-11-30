import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { authCodes, whitelistGrants } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';

export const PERMISSION_LEVELS = ['owner', 'admin', 'viewer'] as const;

export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

export function isPermissionLevel(value: unknown): value is PermissionLevel {
  return typeof value === 'string' && PERMISSION_LEVELS.some((level) => level === value);
}

export interface GrantInput {
  ownerUserId: string;
  platform: string;
  channelConfigId: number;
  chatId: string;
  chatType?: string;
  displayName?: string;
  userId?: string;
  userName?: string;
  level?: PermissionLevel;
  source?: string;
  authCodeId?: number | null;
  enabled?: boolean;
  verifiedAt?: number | null;
}

export type GrantPatch = Partial<
  Pick<GrantInput, 'level' | 'enabled' | 'chatType' | 'displayName' | 'userName'>
>;

export class WhitelistRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async upsertGrant(input: GrantInput): Promise<{ id: number }> {
    const [row]: { id: number }[] = await this.db
      .insert(whitelistGrants)
      .values({
        ownerUserId: input.ownerUserId,
        platform: input.platform,
        channelConfigId: input.channelConfigId,
        chatId: input.chatId,
        chatType: input.chatType ?? '',
        displayName: input.displayName ?? '',
        userId: input.userId ?? '',
        userName: input.userName ?? '',
        level: input.level ?? 'viewer',
        source: input.source ?? 'backend',
        authCodeId: input.authCodeId ?? null,
        enabled: input.enabled === false ? 0 : 1,
        verifiedAt: input.verifiedAt ?? null,
        createdAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [
          whitelistGrants.platform,
          whitelistGrants.channelConfigId,
          whitelistGrants.chatId,
          whitelistGrants.userId,
        ],
        set: {
          chatType: sql`coalesce(nullif(excluded.chat_type, ''), ${whitelistGrants.chatType})`,
          displayName: sql`coalesce(nullif(excluded.display_name, ''), ${whitelistGrants.displayName})`,
          userName: sql`coalesce(nullif(excluded.user_name, ''), ${whitelistGrants.userName})`,
          level: sql`excluded.level`,
          source: sql`excluded.source`,
          authCodeId: sql`excluded.auth_code_id`,
          enabled: sql`excluded.enabled`,
          verifiedAt: sql`coalesce(excluded.verified_at, ${whitelistGrants.verifiedAt})`,
          updatedAt: nowEpochSql,
        },
        ...(input.ownerUserId ? { setWhere: eq(whitelistGrants.ownerUserId, input.ownerUserId) } : {}),
      })
      .returning({ id: whitelistGrants.id })
      .execute();
    if (!row) throw new Error('whitelist grant belongs to another user');
    return row;
  }

  async listGrants(
    filters: {
      platform?: string;
      channelConfigId?: number;
      chatId?: string;
      level?: string;
      enabled?: boolean;
      ownerUserId?: string;
    } = {},
  ): Promise<Array<typeof whitelistGrants.$inferSelect>> {
    const where: SQL[] = [];
    if (filters.platform) where.push(eq(whitelistGrants.platform, filters.platform));
    if (filters.ownerUserId) where.push(eq(whitelistGrants.ownerUserId, filters.ownerUserId));
    if (filters.channelConfigId != null)
      where.push(eq(whitelistGrants.channelConfigId, filters.channelConfigId));
    if (filters.chatId) where.push(eq(whitelistGrants.chatId, filters.chatId));
    if (filters.level) where.push(eq(whitelistGrants.level, filters.level));
    if (filters.enabled != null) where.push(eq(whitelistGrants.enabled, filters.enabled ? 1 : 0));
    return this.db
      .select()
      .from(whitelistGrants)
      .where(where.length ? and(...where) : undefined)
      .orderBy(
        asc(whitelistGrants.platform),
        asc(whitelistGrants.channelConfigId),
        asc(whitelistGrants.chatId),
        asc(whitelistGrants.userId),
      )
      .execute();
  }

  async getGrant(id: number, ownerUserId?: string): Promise<typeof whitelistGrants.$inferSelect | undefined> {
    const rows: (typeof whitelistGrants.$inferSelect)[] = await this.db
      .select()
      .from(whitelistGrants)
      .where(
        and(
          eq(whitelistGrants.id, id),
          ownerUserId ? eq(whitelistGrants.ownerUserId, ownerUserId) : undefined,
        ),
      )
      .limit(1)
      .execute();
    return rows[0];
  }

  async updateGrant(id: number, patch: GrantPatch, ownerUserId: string): Promise<boolean> {
    const update: Record<string, unknown> = { updatedAt: nowEpochSql };
    if (patch.level !== undefined) update.level = patch.level;
    if (patch.enabled !== undefined) update.enabled = patch.enabled ? 1 : 0;
    if (patch.chatType !== undefined) update.chatType = patch.chatType;
    if (patch.displayName !== undefined) update.displayName = patch.displayName;
    if (patch.userName !== undefined) update.userName = patch.userName;
    const rows: { id: number }[] = await this.db
      .update(whitelistGrants)
      .set(update)
      .where(and(eq(whitelistGrants.id, id), eq(whitelistGrants.ownerUserId, ownerUserId)))
      .returning({ id: whitelistGrants.id });
    return rows.length > 0;
  }

  async deleteGrant(id: number, ownerUserId: string): Promise<boolean> {
    const rows: { id: number }[] = await this.db
      .delete(whitelistGrants)
      .where(and(eq(whitelistGrants.id, id), eq(whitelistGrants.ownerUserId, ownerUserId)))
      .returning({ id: whitelistGrants.id });
    return rows.length > 0;
  }

  async findEnabledGrants(scope: {
    ownerUserId?: string;
    platform: string;
    channelConfigId: number;
    chatId: string;
    userId?: string;
  }): Promise<Array<typeof whitelistGrants.$inferSelect>> {
    const userId: string = scope.userId ?? '';
    return this.db
      .select()
      .from(whitelistGrants)
      .where(
        and(
          eq(whitelistGrants.platform, scope.platform),
          scope.ownerUserId ? eq(whitelistGrants.ownerUserId, scope.ownerUserId) : undefined,
          eq(whitelistGrants.channelConfigId, scope.channelConfigId),
          eq(whitelistGrants.chatId, scope.chatId),
          eq(whitelistGrants.enabled, 1),
          sql`(${whitelistGrants.userId} = '' or ${whitelistGrants.userId} = ${userId})`,
        ),
      )
      .execute();
  }

  async createAuthCode(input: {
    ownerUserId: string;
    code: string;
    level?: PermissionLevel;
    note?: string;
    maxUses?: number;
    expiresAt: number;
    createdBy?: string;
  }): Promise<typeof authCodes.$inferSelect> {
    const [row]: (typeof authCodes.$inferSelect)[] = await this.db
      .insert(authCodes)
      .values({
        ownerUserId: input.ownerUserId,
        code: input.code,
        level: input.level ?? 'admin',
        note: input.note ?? '',
        maxUses: input.maxUses ?? 1,
        usedCount: 0,
        expiresAt: input.expiresAt,
        createdBy: input.createdBy ?? 'admin',
        createdAt: nowEpochSql,
      })
      .returning()
      .execute();
    return row;
  }

  async listAuthCodes(limit = 50, ownerUserId?: string): Promise<Array<typeof authCodes.$inferSelect>> {
    return this.db
      .select()
      .from(authCodes)
      .where(ownerUserId ? eq(authCodes.ownerUserId, ownerUserId) : undefined)
      .orderBy(desc(authCodes.createdAt), desc(authCodes.id))
      .limit(limit)
      .execute();
  }

  async getAuthCodeByCode(code: string): Promise<typeof authCodes.$inferSelect | undefined> {
    const rows: (typeof authCodes.$inferSelect)[] = await this.db
      .select()
      .from(authCodes)
      .where(eq(authCodes.code, code))
      .limit(1)
      .execute();
    return rows[0];
  }

  async redeemAuthCode(
    code: string,
    now: number,
    ownerUserId?: string,
  ): Promise<typeof authCodes.$inferSelect | undefined> {
    const [row]: (typeof authCodes.$inferSelect)[] = await this.db
      .update(authCodes)
      .set({ usedCount: sql`${authCodes.usedCount} + 1` })
      .where(
        and(
          eq(authCodes.code, code),
          ownerUserId ? eq(authCodes.ownerUserId, ownerUserId) : undefined,
          sql`${authCodes.expiresAt} > ${now}`,
          sql`${authCodes.usedCount} < ${authCodes.maxUses}`,
        ),
      )
      .returning()
      .execute();
    return row;
  }

  async revokeAuthCode(id: number, ownerUserId: string): Promise<boolean> {
    const rows: { id: number }[] = await this.db
      .update(authCodes)
      .set({ expiresAt: nowEpochSql })
      .where(and(eq(authCodes.id, id), eq(authCodes.ownerUserId, ownerUserId)))
      .returning({ id: authCodes.id });
    return rows.length > 0;
  }
}
