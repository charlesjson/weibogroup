import { defineConfig } from 'drizzle-kit';

// Migrations are generated from src/schema.ts into ./drizzle and applied at
// startup by the Drizzle migrator (see src/db.ts). We only ever run
// `drizzle-kit generate` — never `push` against a live DB, because the deployed
// database is baselined (see src/db.ts) and column-order drift would make push
// attempt destructive table recreation.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle-pg',
  dbCredentials: {
    url: process.env.WEIBO_CHAT_DB_URL ?? 'postgres://postgres:postgres@localhost:5432/weibogroup',
  },
});
