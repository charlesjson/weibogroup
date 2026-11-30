import { randomInt } from 'node:crypto';
import type { ChatDatabase } from '../db/index.js';
import { isPermissionLevel, type PermissionLevel } from '../db/repo/whitelist.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' satisfies string;
const LEVEL_RANK: Record<PermissionLevel, number> = { viewer: 1, admin: 2, owner: 3 };
const DEFAULT_AUTH_CODE_TTL_SECONDS: number = 24 * 60 * 60;

export function generateAuthCode(length = 8): string {
  let out: string = '';
  for (let i: number = 0; i < length; i += 1) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

export function maskAuthCode(code: string): string {
  if (code.length <= 4) return '****';
  return code.slice(0, 2) + '****' + code.slice(-2);
}

export function normalizeAuthCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z2-9]/g, '');
}

export function maxLevel(levels: Array<PermissionLevel | undefined>): PermissionLevel | undefined {
  let best: PermissionLevel | undefined;
  for (const level of levels) {
    if (!level) continue;
    if (!best || LEVEL_RANK[level] > LEVEL_RANK[best]) best = level;
  }
  return best;
}

export async function issueAuthCode(
  db: ChatDatabase,
  input: {
    ownerUserId: string;
    level?: PermissionLevel;
    note?: string;
    maxUses?: number;
    expiresAt?: number;
    createdBy?: string;
  },
): Promise<{ id: number; code: string; level: string; expiresAt: number }> {
  const now: number = Math.floor(Date.now() / 1000);
  const requestedExpiresAt: number = Math.floor(Number(input.expiresAt));
  const expiresAt: number =
    Number.isFinite(requestedExpiresAt) && requestedExpiresAt > now
      ? requestedExpiresAt
      : now + DEFAULT_AUTH_CODE_TTL_SECONDS;
  const level: PermissionLevel = isPermissionLevel(input.level) ? input.level : 'admin';
  const requestedMaxUses: number = Math.floor(Number(input.maxUses ?? 1));
  const maxUses: number = Number.isFinite(requestedMaxUses) && requestedMaxUses > 0 ? requestedMaxUses : 1;
  for (let attempts: number = 0; attempts < 5; attempts += 1) {
    const code: string = generateAuthCode();
    try {
      const row: Awaited<ReturnType<typeof db.whitelist.createAuthCode>> = await db.whitelist.createAuthCode({
        ownerUserId: input.ownerUserId,
        code,
        level,
        note: input.note ?? '',
        maxUses,
        expiresAt,
        createdBy: input.createdBy ?? 'admin',
      });
      return { id: row.id, code, level: row.level, expiresAt: row.expiresAt };
    } catch (error: unknown) {
      if (attempts === 4) throw error;
    }
  }
  throw new Error('授权码生成失败');
}

export async function redeemAuthCode(
  db: ChatDatabase,
  input: {
    ownerUserId: string;
    code: string;
    platform: string;
    channelConfigId: number;
    chatId: string;
    chatType?: string;
    displayName?: string;
    userId?: string;
    userName?: string;
    source?: string;
  },
): Promise<
  | { ok: true; level: PermissionLevel; grantId: number; authCodeId: number }
  | { ok: false; reason: 'invalid' | 'expired' }
> {
  const code: string = normalizeAuthCode(input.code);
  const now: number = Math.floor(Date.now() / 1000);
  const codeRow: Awaited<ReturnType<typeof db.whitelist.redeemAuthCode>> = await db.whitelist.redeemAuthCode(
    code,
    now,
    input.ownerUserId,
  );
  if (!codeRow) return { ok: false, reason: 'invalid' };
  const level: PermissionLevel = isPermissionLevel(codeRow.level) ? codeRow.level : 'viewer';
  const grant: Awaited<ReturnType<typeof db.whitelist.upsertGrant>> = await db.whitelist.upsertGrant({
    ownerUserId: codeRow.ownerUserId,
    platform: input.platform,
    channelConfigId: input.channelConfigId,
    chatId: input.chatId,
    chatType: input.chatType ?? '',
    displayName: input.displayName ?? '',
    userId: input.userId ?? '',
    userName: input.userName ?? '',
    level,
    source: input.source ?? 'bot',
    authCodeId: codeRow.id,
    enabled: true,
    verifiedAt: now,
  });
  await db.activity.log({
    ownerUserId: codeRow.ownerUserId,
    kind: 'auth',
    platform: input.platform,
    channelConfigId: input.channelConfigId,
    chatId: input.chatId,
    userId: input.userId ?? '',
    action: 'auth.redeem.ok',
    detailJson: { level, authCodeId: codeRow.id },
  });
  return { ok: true, level, grantId: grant.id, authCodeId: codeRow.id };
}

export async function getPermission(
  db: ChatDatabase,
  scope: {
    ownerUserId: string;
    platform: string;
    channelConfigId: number;
    chatId: string;
    userId?: string;
    write?: boolean;
  },
): Promise<PermissionLevel | undefined> {
  const rows: Awaited<ReturnType<typeof db.whitelist.findEnabledGrants>> =
    await db.whitelist.findEnabledGrants(scope);
  const levels: PermissionLevel[] = [];
  for (const row of rows) {
    const level: PermissionLevel = isPermissionLevel(row.level) ? row.level : 'viewer';
    if (row.userId) levels.push(level);
    else if (!scope.write) levels.push(level === 'owner' || level === 'admin' ? 'viewer' : level);
  }
  return maxLevel(levels);
}

export function canRead(level: PermissionLevel | undefined): boolean {
  return level === 'viewer' || level === 'admin' || level === 'owner';
}

export function canWrite(level: PermissionLevel | undefined): boolean {
  return level === 'admin' || level === 'owner';
}

export function canOwn(level: PermissionLevel | undefined): boolean {
  return level === 'owner';
}
