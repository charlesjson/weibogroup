# Task: Multi-platform monitoring & notification system upgrade — design + refactor plan

> Status: **DESIGN APPROVED FOR IMPLEMENTATION — do not start until a phase is explicitly kicked off.**
> This document is the hand-off brief for implementing AIs. Work phase by phase, checking
> items off as you go. Read "Guardrails" before touching anything.

---

## 0. Executive summary

**1. Is refactoring recommended?** Yes — but an **incremental extension**, not a rewrite.
The existing DB-outbox pipeline (`alert_events` → matcher → `telegram_jobs` → telegram-worker)
is the right architecture and stays. What must change is the *data model* (free-text route
strings → first-class targets/rules/whitelist tables) and the *service boundaries*
(platform-specific delivery behind a `NotificationProvider` interface).

**11. Rewrite Telegram service in Go?** **No.** See §11 for the full analysis. The Telegram
worker is already an independent process, already runs multiple bots with per-bot proxies
concurrently, and the workload is low-volume I/O. A Go rewrite would duplicate the DB layer
and shared types for zero operational gain. No message queue is needed either — the PG
outbox with claim/lease already is the queue.

**Biggest pre-existing gap discovered during review:** `/api/admin/*` endpoints have **no
authentication** (`src/viewer/routes/telegram.ts:8` and siblings register handlers with no
preHandler). Any network peer can read bot tokens (masked) and rewrite rules. Fixing this is
a Phase 1 blocker — a permission system managed through an unauthenticated API is theater.

---

## 1. Current state assessment (with anchors)

### What exists and is sound (keep)

| Piece | Anchor | Notes |
|---|---|---|
| 4-service split: collector / matcher / telegram-worker / viewer | `src/app/*.ts` | Processes already independent; deploy topology unchanged |
| Outbox pattern: `alert_events` claimed by matcher | `src/db/schema.ts:398`, `src/services/matcher-service.ts:43` | Idempotent (unique per message), crash-safe via claim timeout |
| Job queue with retry/backoff/dead states | `src/db/schema.ts:419`, `src/services/telegram-worker-service.ts:151` | 429-aware backoff, drain-on-shutdown |
| Multi-bot with per-bot proxy | `src/db/schema.ts:309` (`telegram_bots.proxy*`), `src/services/telegram/proxy.ts` | http/socks5 per bot already works |
| Pure command core, Telegraf-free | `src/services/telegram/commands.ts:44` | The pattern to generalize for Discord |
| Free-form target parsing (`@name` / t.me link / numeric id) | `src/services/telegram/targets.ts:39` | Reuse as the *input* parser for the new target registry |
| Per-route filters (account/group/sender) + template | `src/services/telegram-routing.ts:71` | Matching semantics carry over into the rule engine |
| Delivery stats (partial) | `keyword_hit_deliveries` `src/db/schema.ts:364`, `telegram_jobs` rows | Base for statistics |

### Why the current model cannot satisfy the requirements

1. **Targets are strings, not entities.** `telegram_routes.targetChats` is a newline/comma
   blob resolved at match time (`telegram-routing.ts:105`). There is no chat_id registry, no
   chat type, no display name, no source (manual vs bot-discovered), no per-target
   enable/disable, no timestamps — all required fields.
2. **No per-chat rule isolation.** A route belongs to a *bot* and fans out to N targets with
   one shared keyword list. Requirement: different chats under the same bot need different
   keywords, different Weibo sources, different push strategies. Modeling that with routes
   forces one route per chat anyway — so make the rule chat-scoped and first-class.
3. **Flat, binary permissions.** `admin_chat_ids` CSV per bot (`schema.ts:329`,
   `commands.ts:15`) is admin-or-nothing. No owner/admin/viewer levels, no per-chat
   verification state, no verified-user record, no verification timestamps.
4. **No authentication flow.** `/start` replies with static text
   (`telegram-worker-service.ts:97`). No auth codes, no binding, no whitelist writes.
5. **Keyword matching is substring-only** (`telegram-routing.ts:56`). Requirement: exact /
   fuzzy / regex per rule.
6. **Global keywords leak across tenants.** `keyword_alerts` applies to every route
   (`matcher-service.ts:71` passes the global set into every match). With isolated per-chat
   rules, a global list violates isolation — it must become per-rule (with an optional
   explicit "inherit" flag if we want shared lists later).
7. **No Discord**, and delivery/commands are welded to Telegraf types at the wiring layer
   (fine) but also at the job schema level (`telegram_jobs` hardcodes Telegram) — needs a
   platform-tagged job table.
8. **No custom Bot API server.** `telegram-notifier.ts:1` and the Telegraf constructors
   never pass `apiRoot`; requirement says each bot can point at its own connection server.
9. **No audit trail.** Auth attempts, command executions, config changes are only pino logs.
10. **Admin API unauthenticated** (see §0).

---

## 2. Recommended architecture

### 2.1 Process topology (unchanged count, one rename, one addition)

```
collector ──▶ PG(alert_events) ──▶ matcher ──▶ PG(push_jobs, rule_hits)
                                                 │
                              ┌──────────────────┴──────────────────┐
                              ▼                                     ▼
                    telegram-worker (poll + push)        discord-worker (gateway + push)
                              │                                     │
                              └────────── PG(whitelist, auth, activity_logs) ──────────┘
                                                 ▲
                                       viewer (admin API + UI, now authenticated)
```

- **matcher** becomes platform-agnostic: it evaluates `monitor_rules` (all platforms) and
  emits `push_jobs` tagged with `platform`.
- **telegram-worker** keeps: per-bot Telegraf pollers (commands + auth flow) and a send loop
  claiming `push_jobs WHERE platform='telegram'`.
- **discord-worker** (new process, Phase 2): discord.js client per config (slash commands +
  auth flow) and a send loop claiming `push_jobs WHERE platform='discord'`.
- **viewer** gains admin auth middleware + new admin routes/pages.
- Redis stays optional; no MQ added (PG claim/lease is the queue and is proven here).

### 2.2 Module split — common vs per-platform

Create `src/notify/` for platform-agnostic code; platform code stays under
`src/services/telegram/` and new `src/services/discord/`.

**Common (`src/notify/`):**

| Module | Responsibility |
|---|---|
| `provider.ts` | `NotificationProvider` interface: `validateCredentials()`, `sendMessage(target, text/blocks)`, `resolveChatInput(raw)`, `start()/stop()` |
| `rules.ts` | Rule matching engine: keyword match (contains/exact/regex, with regex compile cache + timeout guard), source filters (weibo account/group/sender), pure functions |
| `auth.ts` | Auth-code issue/verify, whitelist upsert, permission lookup (`getPermission(platform, channelId, chatId, userId) → level`) |
| `commands-core.ts` | Pure command implementations shared across platforms (list/add/del/edit rules, status, stats, recent pushes) — takes `(db, scope {platform, channelConfigId, chatId, actorLevel}, args)`, returns plain text/keyboard data. Grown out of today's `telegram/commands.ts` pure layer |
| `render.ts` | Template rendering (`{{keywords}} {{sender}} {{group}} {{time}} {{content}}`) + per-platform escaping hooks (HTML for TG, markdown/embed for Discord) |
| `stats.ts` | Aggregation queries for admin + in-chat `/stats` |

**Per-platform (thin wiring only):**

| Concern | Telegram | Discord |
|---|---|---|
| Transport | Telegraf long-poll, `apiRoot` + proxy agent | discord.js v14 gateway (ws proxy agent) + REST (undici ProxyAgent) |
| Command surface | `/command` text + inline keyboards (existing stateless pattern, `task history: sr:` callbacks) | Slash commands + buttons (interactions) |
| Auth trigger | `/start` (DM), `/start`/`/bind` in group, channel-post binding (see §4) | `/bind` slash command in guild channel or DM |
| Target input formats | `@name`, `t.me/...`, numeric id (`targets.ts` reused) | channel id, `https://discord.com/channels/<guild>/<channel>`, user id |
| Message limits/format | 4096 chars, HTML | 2000 chars / embeds |
| Chat type taxonomy | `private` / `group` / `supergroup` / `channel` | `dm` / `guild_text` / `guild_announcement` … |

### 2.3 Service call relationships

- viewer → DB only (never calls workers directly). Worker config changes propagate via the
  existing poll-refresh pattern (`telegram-worker-service.ts:252`, 10 s cadence) — keep it.
- matcher → DB only.
- workers → DB + platform APIs.
- All writes to whitelist/rules/auth funnel through repo functions in `src/db/repo/` so the
  in-chat command path and the admin API path share one implementation and one audit hook.

---

## 3. Database design

Field-name conventions follow the existing schema (snake_case columns, camelCase Drizzle
keys, integer 0/1 flags, unix-seconds timestamps). Next migration number: **0017**.

### 3.1 Extended: `telegram_bots` (migration, additive)

```
ADD COLUMN api_root        text NOT NULL DEFAULT ''   -- custom Bot API server, '' = api.telegram.org
ADD COLUMN default_target  text NOT NULL DEFAULT ''   -- default push chat_id when a rule has none
ADD COLUMN remarks         text NOT NULL DEFAULT ''
-- keep: label, bot_token, enabled, proxy_* (already match requirements)
-- deprecate (keep until Phase 3 cleanup): chat_id, target_chats, keywords,
--   message_template, filter_accounts, filter_groups, admin_chat_ids
```

### 3.2 New: `discord_configs`

```
id serial PK, label text NOT NULL, bot_token text NOT NULL,
application_id text NOT NULL DEFAULT '', enabled int NOT NULL DEFAULT 1,
proxy_type/proxy_host/proxy_port/proxy_username/proxy_password (same shape as telegram_bots),
api_base text NOT NULL DEFAULT '',          -- custom REST base, '' = discord.com/api
default_target text NOT NULL DEFAULT '',    -- channel_id
remarks text NOT NULL DEFAULT '',
created_at int NOT NULL, updated_at int NOT NULL
```

### 3.3 New: `push_targets` — the target registry

```
id serial PK,
platform text NOT NULL,                 -- 'telegram' | 'discord'
channel_config_id int NOT NULL,         -- telegram_bots.id or discord_configs.id (per platform)
chat_id text NOT NULL,                  -- resolved id: '-100…', '@name' pending resolution, discord channel id
chat_type text NOT NULL DEFAULT '',     -- 'user'|'group'|'channel' (tg) ; 'dm'|'guild_text'|… (dc)
display_name text NOT NULL DEFAULT '',
username text NOT NULL DEFAULT '',      -- @handle when known
source text NOT NULL DEFAULT 'manual',  -- 'manual' (admin UI) | 'bot' (discovered via /start etc.)
enabled int NOT NULL DEFAULT 1,
created_at int NOT NULL, updated_at int NOT NULL,
UNIQUE (platform, channel_config_id, chat_id)
```

Note: `chat_type`/`display_name` for manually-entered `@name` targets are back-filled by the
worker on first successful `getChat`/send (source stays 'manual').

### 3.4 New: `whitelist_grants` — whitelist + permission in one table

A chat is **whitelisted** iff it has ≥1 enabled row. Backend-added chat-level entries use
`user_id = ''` (grants nothing user-specific, just allows the chat + sets a default level
for queries). Bot-verified entries carry the verified user.

```
id serial PK,
platform text NOT NULL, channel_config_id int NOT NULL,
chat_id text NOT NULL, chat_type text NOT NULL DEFAULT '',
display_name text NOT NULL DEFAULT '',
user_id text NOT NULL DEFAULT '',       -- verified platform user id ('' = chat-level entry)
user_name text NOT NULL DEFAULT '',
level text NOT NULL DEFAULT 'viewer',   -- 'owner' | 'admin' | 'viewer'
source text NOT NULL DEFAULT 'backend', -- 'backend' | 'bot'
auth_code_id int,                       -- which code verified this grant (nullable)
enabled int NOT NULL DEFAULT 1,
verified_at int, created_at int NOT NULL, updated_at int NOT NULL,
UNIQUE (platform, channel_config_id, chat_id, user_id)
```

### 3.5 New: `auth_codes`

```
id serial PK,
code text NOT NULL UNIQUE,              -- 8-char A-Z2-9, generated server-side only
level text NOT NULL DEFAULT 'admin',    -- level granted on redemption
note text NOT NULL DEFAULT '',
max_uses int NOT NULL DEFAULT 1, used_count int NOT NULL DEFAULT 0,
expires_at int NOT NULL,                -- default now + 24h
created_by text NOT NULL DEFAULT 'admin',
created_at int NOT NULL
```

Redemptions are recorded as `activity_logs` rows (kind='auth') + the `auth_code_id` on the
grant; no separate redemption table.

### 3.6 New: `monitor_rules` — replaces `telegram_routes`

**Design decision: one rule = one target chat.** Isolation, per-chat command editing, and
per-chat stats all fall out naturally. "Same rule in 10 chats" is handled by batch-create in
the admin UI, not by fan-out lists.

```
id serial PK,
platform text NOT NULL, channel_config_id int NOT NULL,
target_id int NOT NULL REFERENCES push_targets(id) ON DELETE CASCADE,
name text NOT NULL DEFAULT '',
keywords jsonb NOT NULL DEFAULT '[]',       -- string[]
match_type text NOT NULL DEFAULT 'contains',-- 'contains' | 'exact' | 'regex'
source_accounts jsonb NOT NULL DEFAULT '[]',-- weibo account_ids ([] = all)
source_groups jsonb NOT NULL DEFAULT '[]',  -- weibo group_ids ([] = all)  ← ids, not names (fixes name-match fragility in telegram-routing.ts:85)
source_sender_uids jsonb NOT NULL DEFAULT '[]',
source_sender_names jsonb NOT NULL DEFAULT '[]',
template text NOT NULL DEFAULT '',
push_strategy jsonb NOT NULL DEFAULT '{}',  -- { throttleSec?, silentFrom?, silentTo?, maxPerHour? }
enabled int NOT NULL DEFAULT 1,
created_by text NOT NULL DEFAULT 'admin',   -- 'admin' | 'tg:<user_id>' | 'dc:<user_id>'
created_at int NOT NULL, updated_at int NOT NULL
INDEX (platform, channel_config_id, enabled), INDEX (target_id)
```

### 3.7 New: `rule_hits` (successor of `keyword_hits`, rule-scoped)

```
id serial PK, rule_id int NOT NULL REFERENCES monitor_rules(id) ON DELETE CASCADE,
account_id/group_id/message_id text NOT NULL (FK → messages, cascade like keyword_hits),
matched_keyword text NOT NULL DEFAULT '',   -- '' for sender-only rules
message_time int, sender_uid text, sender_name text, created_at int NOT NULL,
UNIQUE (rule_id, account_id, group_id, message_id, matched_keyword)
```

### 3.8 New: `push_jobs` (successor of `telegram_jobs`, platform-tagged)

Same lifecycle columns as `telegram_jobs` (`status/attempts/next_retry_at/last_error/
claimed_at/sent_at`, claim query pattern from `src/db/repo/telegram.ts`), plus:

```
platform text NOT NULL, channel_config_id int NOT NULL,
rule_id int REFERENCES monitor_rules(id) ON DELETE SET NULL,
target_chat text NOT NULL, rule_hit_ids int[] NOT NULL DEFAULT [],
alert_json text NOT NULL, template text,
UNIQUE (alert_event_id, rule_id, target_chat)
```

### 3.9 New: `activity_logs`

```
id serial PK,
kind text NOT NULL,        -- 'auth' | 'command' | 'config' | 'delivery'
platform text NOT NULL DEFAULT '', channel_config_id int NOT NULL DEFAULT 0,
chat_id text NOT NULL DEFAULT '', user_id text NOT NULL DEFAULT '',
action text NOT NULL,      -- e.g. 'auth.redeem.ok', 'cmd./addkeyword', 'rule.update', 'push.failed'
detail_json jsonb NOT NULL DEFAULT '{}',
created_at int NOT NULL,
INDEX (kind, created_at DESC), INDEX (chat_id, created_at DESC)
```

Retention: prune > 90 days in the matcher's reconcile loop (cheap, no new process).

### 3.10 Legacy data migration (part of migration 0017 + a script)

Script `scripts/migrate-routes-to-rules.ts` (idempotent, dry-run flag):

1. For each `telegram_routes` row × each resolved line of `target_chats`
   (via `resolveTargets`, `src/services/telegram/targets.ts:74`): upsert `push_targets`
   (source='manual'), create one `monitor_rules` row copying keywords/filters/template.
   `filter_groups` names are mapped to group ids via the `groups` table; unmappable names go
   to a report file for manual fixup, and the rule is still created with that filter kept
   empty + flagged in `name` (`[需检查]` prefix).
2. Global `keyword_alerts` are **appended into every migrated rule's** keyword list
   (preserves behavior — union semantics — while ending global leakage).
3. `telegram_bots.admin_chat_ids` entries → `whitelist_grants` rows: numeric ids become
   chat-level entries with level 'admin', `@usernames` become user grants with
   `chat_id=''`→ skipped + reported (usernames can't be resolved offline; admin re-adds or
   the user re-verifies via /start).
4. Old tables (`telegram_routes`, `keyword_alerts`, `keyword_hits`,
   `keyword_hit_deliveries`, `telegram_jobs`) are **kept read-only** until Phase 3 cleanup;
   matcher/worker simply stop writing to them after cutover.

---

## 4. Authentication flows

### 4.1 Telegram

**Private chat:** user sends `/start` → bot registers/updates `push_targets`
(source='bot', chat_type='user') → replies asking for an auth code (「请发送后台生成的授权码
完成绑定」) → user sends the 8-char code as a plain message → `notify/auth.ts` verifies
(exists, not expired, used_count < max_uses, atomically increments) → creates
`whitelist_grants` (chat=user DM, user_id=sender, level=code.level, source='bot',
verified_at=now) → replies 「✅ 绑定成功，当前权限：admin」。

**Group:** bot added to group; a member sends `/start` (or `/bind`) → same flow, but the
code must be sent **in DM to the bot** (never in the group — codes are secrets); the DM
verify handler detects a pending group-bind session… **No sessions** (house rule): instead
the code message in DM is `/bind <code> <group指示>`? — Simpler, stateless design used here:
member runs `/bind <code>` **directly in the group**, and the bot immediately deletes the
member's message (`deleteMessage`, requires the bot to be group admin; if deletion fails,
warn that the code is now burned and it counts as used). On success: grant row for
(chat=group, user=sender), reply 「✅ 本群已加入白名单（操作者：@user，权限：admin）」.
Document both in `/help`; DM `/bind <code>` binds the DM itself.

**Channel:** bots can't read channel DMs and channel posts have no sender. Flow: admin adds
bot as channel admin → posts `/bind <code>` **as a channel post** → bot (channel admins'
posts arrive as `channel_post` updates) verifies and grants (chat=channel,
user_id='', chat-level entry) → posts 「✅ 本频道已加入白名单」 and deletes the code post.

**Unverified chats:** commands other than `/start`, `/bind`, `/help`, `/status` (sanitized)
get 「⛔ 本会话未验证，发送 /start 开始绑定」.

### 4.2 Discord

`/bind code:<code>` slash command (options are not echoed to the channel — inherently
safer than Telegram group flow). In DM → binds the user DM; in guild channel (requires the
invoker to have Manage Server or Administrator permission in that guild) → binds that
channel. Grant rows identical in shape (`platform='discord'`).

### 4.3 Permission model (single source of truth: `notify/auth.ts`)

| Level | Capabilities |
|---|---|
| `owner` | everything admin can + manage grants in this chat (`/grant`, `/revoke`), delete rules created by others |
| `admin` | create/edit/delete/enable/disable this chat's monitor rules, edit push strategy |
| `viewer` | read-only queries: `/rules`, `/stats`, `/recent` (sanitized) |
| unauthorized (no row) | `/start`, `/bind`, `/help`, `/status` (counts only, no config values) |

Resolution: `getPermission(platform, channelConfigId, chatId, userId)` = max(user grant in
this chat, chat-level entry's default level *for read-only capabilities only* — a chat-level
'admin' entry does **not** make every group member an admin; write actions always require a
user-specific grant). Admin-UI actions run as implicit `owner`.

Sensitive-data rule: in-chat replies never include bot tokens, proxy credentials, other
chats' rules, or auth codes. Command handlers only ever query scoped to their own
`(platform, channelConfigId, chatId)`.

---

## 5. Command interaction (both platforms, shared core)

Commands (Telegram `/x`, Discord slash `/x`), all funneling through `commands-core.ts`:

| Command | Min level | Behavior |
|---|---|---|
| `/start`, `/help` | — | onboarding / command list per current level |
| `/bind <code>` | — | §4 auth flow |
| `/status` | — | counts only (rules on/off, today's pushes for THIS chat) |
| `/rules` | viewer | list this chat's rules (inline keyboard cards — reuse the stateless `sr:<id>:<field>` pattern already shipped in `commands.ts`) |
| `/addrule <keywords…>` | admin | create rule for this chat (defaults: contains, all sources) |
| `/delrule <id>` | admin | delete (only rules belonging to this chat) |
| `/setrule <id> <field> <value>` | admin | edit keywords/matchtype/sources/template/strategy — port of existing `/setroute` incl. `-` clear sentinel and previous-value echo |
| `/mute <id>` / `/unmute <id>` | admin | toggle rule |
| `/stats [7d]` | viewer | hit/push counts for this chat |
| `/recent [n]` | viewer | last n pushes to this chat (content snippets only) |
| `/grant @user <level>` / `/revoke @user` | owner | manage this chat's grants |

Every executed command writes an `activity_logs` row (kind='command'). Keep the existing
hard rules: **no session middleware / Scenes** — callback data + ForceReply prompt text
carry all state; callback handlers re-check permission (`ctx.from` is present).

---

## 6. Backend admin pages (viewer UI)

Follow the existing admin design language (Reading Room 方案 D paper/ink/cinnabar) and
current component conventions in `frontend/src/admin/telegram/`. New/expanded tabs under
the admin app:

1. **通知渠道 (Channels)** — two sections, Telegram bots & Discord configs. Card per
   channel: label, masked token, enabled toggle, proxy, api_root/api_base, default target,
   remarks, "测试连接" (existing `/test` pattern, `viewer/routes/telegram.ts:93`),
   live poller status.
2. **推送目标 (Targets)** — table of `push_targets` filtered by platform/channel. The
   requirement's Enter-to-add input: a single text field accepting `@name` / `t.me/...` /
   numeric id / discord link, Enter appends a chip-row (client-side parse via the shared
   `targets.ts` resolver for instant warnings — it's already imported by the UI today);
   rows editable/deletable/toggleable, columns per §3.3 incl. source badge (手动/自动).
3. **白名单 (Whitelist)** — `whitelist_grants` CRUD: filter by platform/channel/chat,
   change level, enable/disable, delete; "生成授权码" dialog (level, note, expiry,
   max uses) with one-time display of the code; drill-down panel per chat showing its
   rules, recent pushes, recent auth/command logs (links into tabs 4/5).
4. **监控规则 (Rules)** — `monitor_rules` table: filters (platform, channel, chat, keyword
   substring, enabled), hit count column (from `rule_hits`), batch enable/disable/delete
   (checkbox rows), batch import (CSV/JSON textarea → preview → create), edit drawer with
   keyword chips, match-type select, weibo source pickers (accounts/groups from existing
   admin data), template editor with preview, push-strategy fields.
5. **统计与日志 (Stats & Logs)** — per-bot / per-chat / per-rule / per-keyword push & hit
   counts, success rate (from `push_jobs` statuses), failure list, and three log streams
   from `activity_logs` (推送 / 认证 / 命令), each with time-range + chat filters.

---

## 7. API design (all under authenticated `/api/admin/*`)

Admin auth (Phase 1, deliberately minimal): `ADMIN_TOKEN` in config; viewer adds a global
`onRequest` hook on `/api/admin/*` checking `Authorization: Bearer` or a signed session
cookie set by `POST /api/admin/login`. UI gets a login screen. (Full user accounts are out
of scope; single-operator tool.)

```
POST   /api/admin/login                       {token} → session cookie
GET|POST /api/admin/channels?platform=        list/create telegram bot or discord config
PATCH|DELETE /api/admin/channels/:platform/:id
POST   /api/admin/channels/:platform/:id/test

GET|POST /api/admin/targets?platform&channelId&enabled&q
PATCH|DELETE /api/admin/targets/:id
POST   /api/admin/targets/parse               {lines[]} → resolved preview (shared resolver)

GET|POST /api/admin/whitelist?platform&channelId&chatId&level
PATCH|DELETE /api/admin/whitelist/:id
GET    /api/admin/whitelist/:id/overview      linked rules + recent pushes + recent logs

GET|POST /api/admin/auth-codes                list (code masked after creation) / create
DELETE /api/admin/auth-codes/:id              revoke (sets expires_at=now)

GET|POST /api/admin/rules?platform&channelId&targetId&q&enabled&page
PATCH|DELETE /api/admin/rules/:id
POST   /api/admin/rules/batch                 {action:'enable'|'disable'|'delete', ids[]}
POST   /api/admin/rules/import                {rows[]} → per-row result
GET    /api/admin/rules/:id/hits?limit

GET    /api/admin/stats/overview?from&to      totals per platform/channel
GET    /api/admin/stats/by-chat | by-rule | by-keyword ?from&to&platform&channelId
GET    /api/admin/push-jobs?status&platform&channelId&limit   (replaces telegram-jobs)
GET    /api/admin/activity-logs?kind&chatId&from&to&limit
```

Existing `/api/admin/telegram-*` endpoints stay as thin aliases until the frontend is
migrated, then are removed (Phase 3).

---

## 8. Push, statistics & logging design

- **Matcher change** (`matcher-service.ts`): route cache → rule cache keyed by
  `(platform, channelConfigId)`; for each claimed `alert_event`, evaluate all enabled rules
  via `notify/rules.ts`; per match: insert `rule_hits`, insert one `push_jobs` row
  (unique-on-conflict-ignore keeps idempotency); apply `push_strategy` throttling at job
  creation (check last sent time per rule via a small in-memory map + `push_jobs` query).
- **Regex safety:** compile once per cache refresh; reject patterns > 200 chars at write
  time; wrap execution and auto-disable a rule (+ activity log) after 3 evaluation errors.
- **Workers**: claim `push_jobs` by platform; on send, update job status (existing
  sent/dead/retry logic ports over 1:1) and write `activity_logs` kind='delivery' only on
  failure (successes are queryable from `push_jobs`, don't double-store).
- **Stats**: computed live from `push_jobs` + `rule_hits` with indexed queries; if volume
  grows, Phase 3 adds a `stats_daily` rollup filled by the matcher reconcile loop —
  don't build it before it's needed.

---

## 9. What is deliberately NOT changing

- Collector, Weibo ingestion, messages/groups/users schema, history jobs: untouched.
- `alert_events` outbox contract: unchanged (matcher stays the only consumer).
- Stateless command UX (no Scenes), Chinese house style for bot replies.
- Deploy story: same `npm run <service>` entries; discord-worker added as
  `src/app/discord-worker.ts` + docker-compose service in Phase 2.

---

## 10. Guardrails for implementing AIs

- **Never log or echo bot tokens, proxy passwords, or auth codes** (mask like
  `viewer/routes/telegram.ts:15`). Auth codes are displayed exactly once at creation.
- Migrations are **additive only** until Phase 3; legacy tables are frozen, not dropped.
  Every phase must leave the system runnable with the *previous* frontend.
- The migration script must be idempotent and support `--dry-run` printing a diff report.
- All new command handlers: permission check FIRST, scoped queries ONLY
  (`platform + channelConfigId + chatId` in every WHERE), audit log LAST.
- Keep command cores pure (no Telegraf/discord.js types) — mirror `telegram/commands.ts`.
- Tests: `node:test` + `createTestDatabase()` (`src/db/testing.ts`); every new repo
  function and every pure command/rule/auth function gets coverage; port the existing
  routing tests (`telegram-routing.test.ts`) to the rule engine.
- Frontend: follow existing i18n coverage (commit `0f1d5c9` completed admin i18n — new
  strings must land in both locales), e2e specs live in `frontend/e2e/`.

---

## 11. Go rewrite evaluation — recommendation: NO

| Perspective | Assessment |
|---|---|
| Current language sufficiency | Node/TS handles the load: alerts are low-QPS (Weibo group chat volume), delivery is I/O-bound. No CPU-bound work in the worker. |
| Long-poll stability | Telegraf pollers have run per-bot with isolated failure domains (`bot.catch`, per-bot start/stop at `telegram-worker-service.ts:110-133`); webhook mode isn't needed for this deployment (no public ingress requirement). |
| Multi-bot concurrency | Already concurrent: N pollers + shared send loop in one event loop; tens of bots is trivial for Node. Go's concurrency advantage is irrelevant at this scale. |
| Proxy support | Per-bot http/socks5 agents already work (`telegram/proxy.ts`); Discord equally solvable in Node (undici ProxyAgent + ws agent). |
| Deployment | A Go service adds a second toolchain, second CI path, second config loader, and duplicates the Drizzle schema as hand-written SQL — the single biggest ongoing cost. |
| Backend integration | Everything integrates through PG today; a Go worker could too, but shared TypeScript types (`src/types.ts`) between worker/viewer/frontend would be lost. |
| Process split | Already split — telegram-worker is an independent process. Independence goals are met without changing language. |
| Message queue | Not needed: `alert_events`/`push_jobs` with claim + lease + retry IS a durable queue with exactly the delivery semantics required. Adding Kafka/RabbitMQ adds ops burden for zero functional gain. |
| When to revisit | Only if bot count grows to hundreds with webhook fan-in, or if a Bot-API-server self-host requires long-lived high-throughput connections Node can't sustain — neither is on the horizon. |

---

## 12. Phased implementation plan

### Phase 1 — Minimum available version (Telegram-only, new model live)

Goal: per-chat rules, target registry, whitelist + `/start` auth, authenticated admin API.

- [x] 1.1 Migration 0017: extend `telegram_bots` (§3.1); create `push_targets`,
      `whitelist_grants`, `auth_codes`, `monitor_rules`, `rule_hits`, `push_jobs`,
      `activity_logs` (§3.3–3.9). Drizzle schema + generated SQL.
- [x] 1.2 Repos: `src/db/repo/targets.ts`, `whitelist.ts`, `rules.ts`, `activity.ts`;
      extend `telegram.ts` for new bot columns. Unit tests per repo.
- [x] 1.3 `src/notify/` core: `rules.ts` (match engine w/ contains/exact/regex + source
      filters; port + extend `telegram-routing.ts` logic and tests), `auth.ts`
      (codes, grants, `getPermission`), `render.ts` (move from `telegram-notifier.ts`).
- [x] 1.4 Migration script `scripts/migrate-routes-to-rules.ts` (§3.10) + dry-run report.
- [x] 1.5 Matcher cutover: evaluate `monitor_rules` → `push_jobs` (+`rule_hits`);
      stop writing legacy tables. Feature flag `MATCHER_LEGACY_ROUTES=1` to fall back.
- [x] 1.6 Telegram worker: claim `push_jobs` (platform='telegram'); pass `apiRoot` into
      Telegraf + notifier `Telegram` client; back-fill target metadata on send.
- [x] 1.7 Auth flow in worker: `/start`, `/bind <code>` (DM/group/channel per §4.1),
      group code-message deletion, activity logging.
- [x] 1.8 Command surface rebase: existing commands re-scoped from bot-level to chat-level
      rules via `commands-core.ts`; permission gating by `getPermission` replaces
      `parseAdminAllowlist` (allowlist kept as emergency override via env only).
- [x] 1.9 Viewer: admin auth (`ADMIN_TOKEN` + login route + onRequest hook + UI login);
      new routes: targets (+parse preview), whitelist, auth-codes, rules (CRUD only),
      push-jobs list.
- [x] 1.10 Frontend: 通知渠道 (extend TelegramConfig with api_root/remarks/default target),
      推送目标 (Enter-to-add chips), 白名单, 监控规则 (list/create/edit/toggle/delete).
- [x] 1.11 Run migration on staging data; verify parity: replay N recent alert_events
      through old & new matcher, diff produced (bot, target, content) tuples.
- [x] 1.12 Update README architecture section + this file's checkboxes.

Phase 1 implementation note: verification used `config.example.yaml` against the local
PostgreSQL instance because the Docker config hostname `postgres` was not resolvable from
this execution environment. The route-to-rule migration was first run with `--dry-run`,
then applied idempotently to that local database, and parity was verified with
`scripts/verify-matcher-parity.ts --limit=20` (`diffs=0`).

### Phase 2 — Discord + full permission/rule parity

- [x] 2.1 `discord_configs` migration + repo + channels API/UI section.
- [x] 2.2 `src/services/discord/` provider: discord.js v14, REST + gateway proxy agents,
      custom `api_base`; `src/app/discord-worker.ts` + docker-compose entry.
- [x] 2.3 Slash-command registration per config; `/bind`, `/rules`, `/addrule`, `/setrule`,
      `/mute`, `/stats`, `/recent`, `/grant` wired to `commands-core.ts`.
- [x] 2.4 Discord targets in registry/UI (channel links, guild metadata back-fill).
- [x] 2.5 Matcher: no change needed (platform-tagged rules/jobs already) — verify with
      discord rules end-to-end.
- [x] 2.6 Owner-level commands + `/grant`/`/revoke` on both platforms; push_strategy
      (throttle/silent hours) enforcement in matcher.
- [x] 2.7 e2e: admin flows for discord config + whitelist; command-core tests for
      permission matrix (owner/admin/viewer/unauthorized × each command).

Phase 2 implementation note: `discord.js` was added to `package.json`, but
`npm install --package-lock-only --ignore-scripts` could not update
`package-lock.json` in this environment because registry access was denied
(`connect EPERM` to registry.npmjs.org). The worker imports `discord.js`
dynamically so local tests can still run without the package present; deployment
must refresh the lockfile in a network-enabled environment before `npm ci`.

### Phase 3 — Stats, batch ops, cleanup

- [x] 3.1 Stats API + 统计与日志 tab (per-bot/chat/rule/keyword, success rate, failures).
- [x] 3.2 Activity log streams UI (push/auth/command) + retention pruning.
- [x] 3.3 Rules batch enable/disable/delete + CSV/JSON import with preview.
- [x] 3.4 Whitelist drill-down overview endpoint + panel.
- [x] 3.5 `stats_daily` rollup **only if** live queries measurably slow (>500 ms).
- [x] 3.6 Cleanup migration: drop `telegram_routes`, `keyword_alerts`, `keyword_hits`,
      `keyword_hit_deliveries`, `telegram_jobs`, deprecated `telegram_bots` columns;
      remove legacy API aliases + `MATCHER_LEGACY_ROUTES` flag; delete dead code.
- [x] 3.7 Docs: README service table + mermaid update, CHANGELOG.

Phase 3 implementation note: on **2026-07-04**, live stats-query measurement against the
local PostgreSQL instance returned `listChatStats=21.80 ms`, `listRuleStats=2.06 ms`, and
`listKeywordStats=1.38 ms`, so the `>500 ms` threshold was not met and **no `stats_daily`
rollup was built**. Cleanup migration `0019_notify_cleanup_phase3.sql` is marked
irreversible and was verified only through scratch databases created by
`createTestDatabase()` / Drizzle migration tooling; applying it to production remains a
manual operator step.

### Verification (every phase)

- `npm test` green; new pure modules covered.
- Manual: create bot → generate code → `/start` + bind in a real group → add rule via
  command AND via UI → post matching Weibo message → alert arrives → `/stats` and admin
  stats agree → unauthorized user's `/addrule` rejected + logged.
- Migration dry-run diff reviewed before live run; legacy fallback flag verified once.
