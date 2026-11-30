import { eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { weiboEmojiAssets } from '../schema.js';
import type * as schema from '../schema.js';
import type { StoredWeiboEmojiAsset } from '../types.js';

export class WeiboEmojiRepo {
  constructor(private readonly db: NodePgDatabase<typeof schema>) {}

  async get(filename: string): Promise<StoredWeiboEmojiAsset | undefined> {
    const rows: (typeof weiboEmojiAssets.$inferSelect)[] = await this.db
      .select({
        filename: weiboEmojiAssets.filename,
        sourceUrl: weiboEmojiAssets.sourceUrl,
        contentType: weiboEmojiAssets.contentType,
        data: weiboEmojiAssets.data,
        fetchedAt: weiboEmojiAssets.fetchedAt,
      })
      .from(weiboEmojiAssets)
      .where(eq(weiboEmojiAssets.filename, filename))
      .limit(1)
      .execute();
    const row: (typeof rows)[number] = rows[0];
    if (!row) return undefined;
    return {
      filename: row.filename,
      sourceUrl: row.sourceUrl,
      contentType: row.contentType as StoredWeiboEmojiAsset['contentType'],
      data: row.data as Buffer,
      fetchedAt: row.fetchedAt,
    };
  }

  async upsert(asset: StoredWeiboEmojiAsset): Promise<void> {
    await this.db
      .insert(weiboEmojiAssets)
      .values({
        filename: asset.filename,
        sourceUrl: asset.sourceUrl,
        contentType: asset.contentType,
        data: asset.data,
        fetchedAt: asset.fetchedAt ?? Math.floor(Date.now() / 1000),
      })
      .onConflictDoUpdate({
        target: weiboEmojiAssets.filename,
        set: {
          sourceUrl: asset.sourceUrl,
          contentType: asset.contentType,
          data: asset.data,
          fetchedAt: asset.fetchedAt ?? Math.floor(Date.now() / 1000),
        },
      })
      .execute();
  }
}
