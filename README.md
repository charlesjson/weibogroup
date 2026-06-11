# Weibo Group Chat Platform

TypeScript + Playwright scraper for `https://api.weibo.com/chat#/chat`.

## Architecture

The project now runs as two services:

- `collector`: Playwright-based ingestion service. It logs in to Weibo, tracks multiple accounts, listens for realtime group updates, backfills history, normalizes messages, and writes PostgreSQL.
- `viewer`: web UI service. It serves the message/admin pages, proxies authenticated media, exposes the API, and pushes updates to browsers through WebSocket.
- `redis`: optional but recommended when `collector` and `viewer` are split. `collector` publishes `group-updated` events and `viewer` subscribes to them. If Redis is not configured, `viewer` falls back to polling PostgreSQL for changes.

## What Was Observed

- Chat page: `https://api.weibo.com/chat#/chat`
- Target group: `茧房建筑师协会`
- Resolved group id: `4761715839862414`
- History API: `https://api.weibo.com/webim/groupchat/query_messages.json`
- Latest page: `max_mid=0`
- Older page: `max_mid=<oldest message id from previous batch>`
- Realtime transport observed on the page: Bayeux-style long polling via `https://web.im.weibo.com/im/connect`
- The scraper uses page-context `fetch(..., credentials: 'include')`, because direct API requests did not reproduce the logged-in page behavior reliably.

## Setup

```bash
npm install
```

The browser login profile is stored in `.weibo-profile`. Keep that directory if you want to preserve login state.

## Configure

Edit `config.example.json` or set `WEIBO_CHAT_CONFIG=/path/to/config.json`.

Important fields:

- `accounts`: accounts to run. Each account uses an isolated Playwright `profileDir`.
- `targetGroups`: groups to scrape. If `id` is omitted, the scraper tries to resolve it from the contacts list by `name`.
- `databaseUrl`: PostgreSQL connection string.
- `historyScrollPages`: number of historical pages to fetch per startup. Each page uses `queryCount`.
- `pollIntervalMs`: interval for continuous latest-message polling.
- `realtimeEnabled`: enables Bayeux long-poll push listening on `web.im.weibo.com`.
- `realtimeConnectTimeoutMs`: client-side timeout for a single long-poll connect request.
- `webPort`: local web UI port.
- `headless`: keep `true` on servers. Use `--headed` only for first login or when cookie refresh requires browser interaction.
- `executablePath`: explicit Chromium path, useful on servers.
- `chromiumArgs`: extra Chromium flags. On many servers, `["--no-sandbox"]` is required.

## Run

First login or refresh login state with a visible browser:

```bash
npm run collector:headed -- --once --no-history
```

If the browser asks for login, complete login in the Chromium window. The saved `profileDir` will be reused later by headless runs.

Fetch configured history pages once and exit:

```bash
npm run collector:once
```

Run persistently:

```bash
npm run collector
```

Run persistently without backfilling history pages:

```bash
npm run collector -- --no-history
```

Start the web UI:

```bash
npm run viewer
```

Persistent mode is hybrid:

- The realtime listener subscribes to `/im/<current user id>` through `web.im.weibo.com/im`.
- When a target group push event arrives, it immediately fetches `query_messages.json?max_mid=0` and writes complete messages into PostgreSQL.
- `pollIntervalMs` still runs as a fallback timer, so missed long-poll events or reconnects do not permanently stop ingestion.
- Transient long-poll errors such as `AbortError` or `Failed to fetch` are treated as reconnects. After repeated failures the realtime page is reloaded automatically.
- The realtime layer only emits group-update events; message fetching and database writes stay in the normal scraper path.
- The web UI opens a local WebSocket at `/ws` and refreshes the active account/group view when `viewer` receives a `group-updated` event.
- Multiple enabled accounts run as separate workers with separate browser profiles and realtime listeners.

## Server Notes

- Production servers should normally run `headless: true`.
- Perform first login on a machine with a GUI using the same `profileDir`, then copy that profile directory to the server if needed.
- Keep `realtimeEnabled: true`; fallback polling still protects ingestion if the realtime long-poll reconnects.
- If Chromium is launched as `root`, `chromiumArgs: ["--no-sandbox"]` is often necessary.
- If you see occasional `AbortError` or `Failed to fetch`, that is usually a transport reconnect, not message loss by itself.
- For split deployment, set `redisUrl`. `collector` publishes `group-updated` events with `accountId + groupId`, and `viewer` pushes them to browsers over WebSocket.
- If Redis is temporarily unavailable, `viewer` still works by polling PostgreSQL for group changes.

Skip history and only fetch the latest batch once:

```bash
npm run collector:latest
```

## Docker

Containerized split deployment:

```bash
cp config.docker.example.json config/config.json
docker compose up -d --build
```

Services in `docker-compose.yml`:

- `collector`: headless Chromium + Playwright
- `viewer`: HTTP API + WebSocket UI on port `8787`
- `redis`: event bus between the two

Mounted volumes:

- `./config` -> `/app/config`
- `./data` -> `/app/data`
- `./profiles` -> `/app/profiles`

Open `http://localhost:8787` unless `webPort` has been changed in the config file.

The web UI includes:

- Account rail with avatar and nickname, collapsible to avatar-only.
- Group list for the selected account. `✅` marks groups with recent active scraping; `◌` means configured for scraping but the scraper process is not currently active.
- Chronological message view with sender, sender id, avatar, send time, text, links, images, and indexed assets.
- Authenticated Weibo image assets are displayed through the local `/api/assets/proxy` endpoint, using the account cookies refreshed by the scraper.
- Search over content, sender name, sender id, and raw message JSON.
- A dedicated admin page for adding accounts by `accountId` and `profileDir`.
- Admin actions for enabling/disabling group tracking and deleting scraped messages for the current account or group.
- An admin stats bar summarizing tracked groups, total messages, member records, and scraped users.
- Logged-in accounts rendered as cards, each listing its groups with scraping status; expanding a group pages through its members and opens a profile modal per user.
- A user database tab listing every captured Weibo user with profile details from the `users` table.

See `CHANGELOG.md` for a dated history of admin/UI changes.

## Database

Default database: `postgres://postgres:postgres@localhost:5432/weibogroup`.

Tables:

- `accounts`: configured and discovered account profiles.
- `groups`: tracked group metadata.
- `users`: sender metadata from `from_user`.
- `messages`: normalized message row plus full `raw_json`.
- `messages.message_time`, `messages.sender_uid`, `messages.sender_name`, and `users.avatar_url` are used by the web UI to display send time, sender, and avatar.
- `message_assets`: extracted links, images, fids, schemes, nested Weibo statuses, and fid metadata.
- `crawl_state`: newest and oldest message cursors for each group.

The primary message key is `account_id + group_id + message_id`. Because every message is stored with full `raw_json`, unknown or new Weibo message types are preserved even if they are not fully normalized yet.

### Schema and migrations

The schema is defined with [Drizzle ORM](https://orm.drizzle.team/) in `src/schema.ts`, and queries run through `drizzle-orm/node-postgres` in `src/db.ts`. PostgreSQL migrations live in `drizzle-pg/` and are generated from the schema:

```bash
npm run db:generate   # after editing src/schema.ts, regenerate the migration
```

Migrations are applied automatically at startup (the Drizzle migrator runs in the `ChatDatabase` constructor). A database created before Drizzle was adopted is **baselined** on first launch — the initial migration is recorded as already applied so existing tables are not recreated. Do not run `drizzle-kit push` against a populated database.

## Validation Commands

```bash
npm test
npm run typecheck
npm run probe:history
npm run collector:latest
```

### Database tests

The test suite now defaults to a real PostgreSQL connection and creates an isolated
temporary schema per test database instance.

Default test connection:

```bash
postgres://postgres:postgres@localhost:5432/weibogroup
```

Override it with:

```bash
WEIBO_CHAT_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/weibogroup npm test
```

If you need the old in-memory compatibility path temporarily:

```bash
npm run test:memory
```
