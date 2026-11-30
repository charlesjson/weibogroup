import { check, integer, jsonb, pgTable, type AnyPgTable } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Migration-only inventory. Removing a feature from runtime must not make the
// next unrelated migration silently drop its persisted settings and rollback data.
export const retainedMarketDataSettings = pgTable(
  'market_data_settings',
  {
    id: integer('id').primaryKey(),
    enabled: integer('enabled').notNull().default(0),
    configJson: jsonb('config_json').notNull().default({}),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    check('market_data_settings_singleton_check', sql`${t.id} = 1`),
    check('market_data_settings_enabled_check', sql`${t.enabled} in (0, 1)`),
  ],
) satisfies AnyPgTable;
