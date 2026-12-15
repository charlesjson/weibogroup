import { and, asc, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { aiPromptProfiles } from '../schema.js';
import type * as schema from '../schema.js';

export interface AiPromptProfile {
  id: string;
  ownerUserId: string;
  name: string;
  promptOverlay: string;
  version: number;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CreateAiPromptProfileInput {
  ownerUserId: string;
  name: string;
  promptOverlay: string;
  isDefault?: boolean;
}
export interface UpdateAiPromptProfileInput {
  name?: string;
  promptOverlay?: string;
  isDefault?: boolean;
}

const normalize = (name: string, overlay: string): { name: string; overlay: string } => {
  const normalizedName: string = name.trim();
  const normalizedOverlay: string = overlay.trim();
  if (!normalizedName || normalizedName.length > 80)
    throw new Error('prompt profile name must be 1-80 characters');
  if (normalizedOverlay.length > 2000)
    throw new Error('prompt profile overlay must be at most 2000 characters');
  return { name: normalizedName, overlay: normalizedOverlay };
};
const fromRow = (row: typeof aiPromptProfiles.$inferSelect): AiPromptProfile => ({
  ...row,
  isDefault: row.isDefault === 1,
});

export class AiPromptProfilesRepo {
  constructor(private readonly db: NodePgDatabase<typeof schema>) {}

  async listForOwner(ownerUserId: string): Promise<AiPromptProfile[]> {
    const rows: (typeof aiPromptProfiles.$inferSelect)[] = await this.db
      .select()
      .from(aiPromptProfiles)
      .where(eq(aiPromptProfiles.ownerUserId, ownerUserId))
      .orderBy(asc(aiPromptProfiles.name));
    return rows.map(fromRow);
  }
  async getForOwner(id: string, ownerUserId: string): Promise<AiPromptProfile | undefined> {
    const rows: (typeof aiPromptProfiles.$inferSelect)[] = await this.db
      .select()
      .from(aiPromptProfiles)
      .where(and(eq(aiPromptProfiles.id, id), eq(aiPromptProfiles.ownerUserId, ownerUserId)))
      .limit(1);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }
  async findByName(ownerUserId: string, name: string): Promise<AiPromptProfile | undefined> {
    const rows: (typeof aiPromptProfiles.$inferSelect)[] = await this.db
      .select()
      .from(aiPromptProfiles)
      .where(
        and(
          eq(aiPromptProfiles.ownerUserId, ownerUserId),
          // Uses functional unique index uq_ai_prompt_profiles_owner_name_ci without ILIKE wildcard hazards.
          eq(sql<string>`lower(${aiPromptProfiles.name})`, name.trim().toLowerCase()),
        ),
      )
      .limit(1);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }
  async create(input: CreateAiPromptProfileInput): Promise<AiPromptProfile> {
    const normalized: ReturnType<typeof normalize> = normalize(input.name, input.promptOverlay);
    return this.db.transaction(async (tx) => {
      const now: number = Math.floor(Date.now() / 1000);
      if (input.isDefault)
        await tx
          .update(aiPromptProfiles)
          .set({ isDefault: 0, updatedAt: now })
          .where(eq(aiPromptProfiles.ownerUserId, input.ownerUserId));
      const rows: (typeof aiPromptProfiles.$inferSelect)[] = await tx
        .insert(aiPromptProfiles)
        .values({
          id: randomUUID(),
          ownerUserId: input.ownerUserId,
          name: normalized.name,
          promptOverlay: normalized.overlay,
          version: 1,
          isDefault: input.isDefault ? 1 : 0,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!rows[0]) throw new Error('failed to create prompt profile');
      return fromRow(rows[0]);
    });
  }
  async update(
    id: string,
    ownerUserId: string,
    input: UpdateAiPromptProfileInput,
  ): Promise<AiPromptProfile | undefined> {
    return this.db.transaction(async (tx) => {
      const existing: (typeof aiPromptProfiles.$inferSelect)[] = await tx
        .select()
        .from(aiPromptProfiles)
        .where(and(eq(aiPromptProfiles.id, id), eq(aiPromptProfiles.ownerUserId, ownerUserId)))
        .limit(1)
        .for('update');
      if (!existing[0]) return undefined;
      const name: string =
        input.name === undefined ? existing[0].name : normalize(input.name, existing[0].promptOverlay).name;
      const overlay: string =
        input.promptOverlay === undefined
          ? existing[0].promptOverlay
          : normalize(name, input.promptOverlay).overlay;
      const overlayChanged: boolean = overlay !== existing[0].promptOverlay;
      const now: number = Math.floor(Date.now() / 1000);
      if (input.isDefault)
        await tx
          .update(aiPromptProfiles)
          .set({ isDefault: 0, updatedAt: now })
          .where(eq(aiPromptProfiles.ownerUserId, ownerUserId));
      const rows: (typeof aiPromptProfiles.$inferSelect)[] = await tx
        .update(aiPromptProfiles)
        .set({
          name,
          promptOverlay: overlay,
          ...(overlayChanged ? { version: existing[0].version + 1 } : {}),
          ...(input.isDefault === undefined ? {} : { isDefault: input.isDefault ? 1 : 0 }),
          updatedAt: now,
        })
        .where(eq(aiPromptProfiles.id, id))
        .returning();
      return rows[0] ? fromRow(rows[0]) : undefined;
    });
  }
  async setDefault(id: string, ownerUserId: string): Promise<AiPromptProfile | undefined> {
    return this.update(id, ownerUserId, { isDefault: true });
  }
  async deleteForOwner(id: string, ownerUserId: string): Promise<boolean> {
    const rows: { id: string }[] = await this.db
      .delete(aiPromptProfiles)
      .where(and(eq(aiPromptProfiles.id, id), eq(aiPromptProfiles.ownerUserId, ownerUserId)))
      .returning({ id: aiPromptProfiles.id });
    return rows.length > 0;
  }
}
