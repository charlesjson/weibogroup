import { eq } from 'drizzle-orm';
import type { MarketDataConfig } from '../../market-data/types.js';
import { normalizeStoredMarketDataConfig } from '../../market-data/config.js';
import { marketDataSettings } from '../schema.js';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '../schema.js';

const MARKET_DATA_SETTINGS_ID = 1;

export interface MarketDataSettingsMutation {
  enabled: boolean;
  config: MarketDataConfig;
}

export interface MarketDataSettingsRecord {
  config: MarketDataConfig;
  updatedAt: number;
}

export class MarketDataSettingsRepo {
  constructor(private readonly db: NodePgDatabase<typeof schema>) {}

  private recordFromRow(
    row: typeof marketDataSettings.$inferSelect,
    fallback: MarketDataConfig,
  ): MarketDataSettingsRecord {
    return {
      config: normalizeStoredMarketDataConfig(row.configJson, {
        ...fallback,
        enabled: row.enabled === 1,
      }),
      updatedAt: row.updatedAt,
    };
  }

  async get(fallback: MarketDataConfig): Promise<MarketDataSettingsRecord | undefined> {
    const rows = await this.db
      .select()
      .from(marketDataSettings)
      .where(eq(marketDataSettings.id, MARKET_DATA_SETTINGS_ID))
      .limit(1);
    const row = rows[0];
    return row ? this.recordFromRow(row, fallback) : undefined;
  }

  async ensure(fallback: MarketDataConfig): Promise<MarketDataSettingsRecord> {
    const updatedAt: number = Math.floor(Date.now() / 1000);
    await this.db
      .insert(marketDataSettings)
      .values({
        id: MARKET_DATA_SETTINGS_ID,
        enabled: fallback.enabled ? 1 : 0,
        configJson: fallback,
        updatedAt,
      })
      .onConflictDoNothing({ target: marketDataSettings.id })
      .execute();
    const existing: MarketDataSettingsRecord | undefined = await this.get(fallback);
    if (!existing) throw new Error('Market data settings row could not be initialized');
    return existing;
  }

  async update(
    fallback: MarketDataConfig,
    mutate: (current: MarketDataConfig) => MarketDataSettingsMutation,
  ): Promise<MarketDataSettingsRecord> {
    return this.db.transaction(async (tx) => {
      const updatedAt: number = Math.floor(Date.now() / 1000);
      await tx
        .insert(marketDataSettings)
        .values({
          id: MARKET_DATA_SETTINGS_ID,
          enabled: fallback.enabled ? 1 : 0,
          configJson: fallback,
          updatedAt,
        })
        .onConflictDoNothing({ target: marketDataSettings.id })
        .execute();
      const rows = await tx
        .select()
        .from(marketDataSettings)
        .where(eq(marketDataSettings.id, MARKET_DATA_SETTINGS_ID))
        .limit(1)
        .for('update');
      const row = rows[0];
      if (!row) throw new Error('Market data settings row could not be initialized');
      const current: MarketDataConfig = this.recordFromRow(row, fallback).config;
      const next: MarketDataSettingsMutation = mutate(current);
      await tx
        .update(marketDataSettings)
        .set({
          enabled: next.enabled ? 1 : 0,
          configJson: next.config,
          updatedAt,
        })
        .where(eq(marketDataSettings.id, MARKET_DATA_SETTINGS_ID))
        .execute();
      return { config: next.config, updatedAt };
    });
  }
}
