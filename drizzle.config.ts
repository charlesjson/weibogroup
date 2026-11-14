import { defineConfig } from 'drizzle-kit';

// Runtime and retained schema declarations generate migrations in ./drizzle-pg,
// applied at startup by the Drizzle migrator (src/db/index.ts). We only run
// `drizzle-kit generate` — never `push` against a live DB, because the deployed
// database is baselined and column-order drift would make push
// attempt destructive table recreation.
export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/db/schema.ts', './src/db/retained-schema.ts'],
  out: './drizzle-pg',
  dbCredentials: {
    url: process.env.WEIBO_CHAT_DB_URL ?? 'postgres://postgres:postgres@localhost:5432/weibogroup',
  },
});
