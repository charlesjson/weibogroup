# Weibo Group Chat Scraper

TypeScript + Playwright scraper for `https://api.weibo.com/chat#/chat`.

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
- `databasePath`: SQLite database path.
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
npm run scrape:headed -- --once --no-history
```

If the browser asks for login, complete login in the Chromium window. The saved `profileDir` will be reused later by headless runs.

Fetch configured history pages once and exit:

```bash
npm run scrape:once
```

Run persistently:

```bash
npm run scrape
```

Run persistently without backfilling history pages:

```bash
npm run scrape -- --no-history
```

Persistent mode is hybrid:

- The realtime listener subscribes to `/im/<current user id>` through `web.im.weibo.com/im`.
- When a target group push event arrives, it immediately fetches `query_messages.json?max_mid=0` and writes complete messages into SQLite.
- `pollIntervalMs` still runs as a fallback timer, so missed long-poll events or reconnects do not permanently stop ingestion.
- Transient long-poll errors such as `AbortError` or `Failed to fetch` are treated as reconnects. After repeated failures the realtime page is reloaded automatically.
- The realtime layer only emits group-update events; message fetching and database writes stay in the normal scraper path.
- Multiple enabled accounts run as separate workers with separate browser profiles and realtime listeners.

## Server Notes

- Production servers should normally run `headless: true`.
- Perform first login on a machine with a GUI using the same `profileDir`, then copy that profile directory to the server if needed.
- Keep `realtimeEnabled: true`; fallback polling still protects ingestion if the realtime long-poll reconnects.
- If Chromium is launched as `root`, `chromiumArgs: ["--no-sandbox"]` is often necessary.
- If you see occasional `AbortError` or `Failed to fetch`, that is usually a transport reconnect, not message loss by itself.

Skip history and only fetch the latest batch once:

```bash
npm run scrape:latest
```

Start the local web UI:

```bash
npm run web
```

Open `http://localhost:8787` unless `webPort` has been changed in the config file.

The web UI includes:

- Account rail with avatar and nickname, collapsible to avatar-only.
- Group list for the selected account. `✅` marks groups with recent active scraping; `◌` means configured for scraping but the scraper process is not currently active.
- Chronological message view with sender, sender id, avatar, send time, text, links, images, and indexed assets.
- Authenticated Weibo image assets are displayed through the local `/api/assets/proxy` endpoint, using the account cookies refreshed by the scraper.
- Search over content, sender name, sender id, and raw message JSON.
- Admin form for adding accounts by `accountId` and `profileDir`.
- Admin actions for enabling/disabling group tracking and deleting scraped messages for the current account or group.

## Database

Default database: `data/weibo-chat.sqlite`.

Tables:

- `accounts`: configured and discovered account profiles.
- `groups`: tracked group metadata.
- `users`: sender metadata from `from_user`.
- `messages`: normalized message row plus full `raw_json`.
- `messages.message_time`, `messages.sender_uid`, `messages.sender_name`, and `users.avatar_url` are used by the web UI to display send time, sender, and avatar.
- `message_assets`: extracted links, images, fids, schemes, nested Weibo statuses, and fid metadata.
- `crawl_state`: newest and oldest message cursors for each group.

The primary message key is `account_id + group_id + message_id`. Because every message is stored with full `raw_json`, unknown or new Weibo message types are preserved even if they are not fully normalized yet.

## Validation Commands

```bash
npm run typecheck
npm run probe:history
npm run scrape:latest
```
