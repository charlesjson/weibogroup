# Crawler Architecture Review

> Archive note (2026-07-05): this is a historical audit, not the active task
> list. Several findings have since been fixed; use `task.crawler.md` and the
> current source as the implementation baseline. Obvious terminology drift
> (`push_jobs`, Redis persistence) has been corrected below, but old line
> anchors may no longer match.

**Review date:** 2026-07-01
**Baseline:** branch `dev`, commit `75caef9` plus the working-tree P0 fixes described in §4.
**Method:** First-hand static read of every service, the DB layer, the event bus, and the Compose/Nginx deployment. Type checking (`tsc --noEmit`) and the full test suite (202 tests) pass on the reviewed tree. No live Weibo/Telegram calls, load tests, or fault injection were performed; the Docker daemon was not queried, so running-container state is not a basis for any conclusion.

> This review was written by independently reading the code, not by trusting a prior audit. Where a claim is load-bearing it cites `file:line`. The four P0 items in §4 have already been fixed in this working tree; everything in §6 is still open.

---

## 1. Summary

The system is built on a sound spine: **PostgreSQL is the single source of truth; processes are split by responsibility; queues use `FOR UPDATE SKIP LOCKED`; message writes are idempotent on `(account_id, group_id, message_id)`; Redis is an optional low-latency hint layer; each account runs an isolated Chromium context.** These are the right foundations and do not need rewriting.

The weaknesses are at the **system boundaries**, not in the algorithms:

1. The account main loop historically ran everything sequentially, so one long job could starve the rest. *(fixed — §4, P0-2)*
2. Worker ownership was keyed on a value the worker mutates, allowing duplicate workers. *(fixed — §4, P0-3)*
3. Weibo transport had no timeout and no response validation, so a 200-with-no-body was read as "history complete." *(fixed — §4, P0-4)*
4. Every persisted message — including deep history — was pushed into the realtime alert outbox. *(fixed — §4, P0-5, with a documented residual)*
5. The Web API still has **no authentication/authorization** (deferred by request — dev phase).
6. The collector has **no account-level lease**, so it cannot be safely scaled or rolling-deployed. *(open — §6)*

**Guidance:** finish the boundary hardening (auth, account lease, unified ingestor) before any large module refactor. Rearranging directories or adding interface names does not fix scheduling, ownership, or trust boundaries.

---

## 2. Container & Data Topology

```mermaid
flowchart LR
    Browser --> Nginx[nginx :8080/:8443]
    Nginx --> Viewer[viewer / Fastify :8787]
    Viewer --> PG[(PostgreSQL)]
    Viewer <--> Redis[(Redis pub/sub + asset cache)]

    Collector[collector / Playwright] --> Weibo[Weibo web/API/Bayeux]
    Collector --> PG
    Collector --> Redis

    Matcher[matcher] --> PG
    TelegramWorker[telegram-worker] --> PG
    TelegramWorker --> TG[Telegram Bot API]

    PG -->|alert_events| Matcher
    Matcher -->|push_jobs| PG
    PG -->|push_jobs| TelegramWorker
```

| Container | Responsibility | Durable state | Depends on | Comment |
|---|---|---|---|---|
| `postgres` | All business facts, jobs, outboxes | `postgres-data` | disk | Correct source of truth. Needs backups, resource limits, a single migration owner. |
| `redis` | collector→viewer events + viewer asset cache | `redis-data` (`appendonly yes`, RDB snapshots) | disk | Redis is still an accessory cache/event hint layer, not the durable notification queue. |
| `collector` | login, realtime, latest/history, members/profiles, FID meta, onboarding | `weibo-profiles` vol, PG | Weibo, PG, Redis | Broadest failure domain: many jobs share one account loop + one Playwright page. |
| `viewer` | HTTP/WS, admin UI, media proxy, **direct Weibo send** | PG, Redis cache | PG, Redis, Weibo | Read API + admin control plane + a Weibo client with account cookies in one unauthenticated surface. |
| `matcher` | consume `alert_events`, match routes/keywords, emit `push_jobs` | PG | PG | Durable-claim design is sound. Also runs a compensating outbox backfill (see §4, P0-5). |
| `telegram-worker` | deliver alerts + Bot command polling | PG | PG, Telegram | At-least-once delivery; current worker hot-reloads token/proxy/API changes (§6, F9). |
| `nginx` | TLS, static, reverse proxy | host `public/`, certs | viewer | Static source disconnected from the image build; no auth layer; CSP defined but not sent. |

**Persistence boundaries.** PG is the durable business store (`messages`, `history_jobs`, `crawl_sessions`, `alert_events`, `push_jobs` all recover on restart). Redis persists operational cache/event-hint data but remains rebuildable. Chromium profiles live solely in the `weibo-profiles` named volume and must stay consistent with `accounts.profile_dir`.

---

## 3. Runtime Flows

### 3.1 Account collection (`runAccountWorker`, `src/services/collector-service.ts`)

1. Supervisor reconciles enabled accounts every 15 s (`:200`, `:211-214`).
2. Each account launches a persistent Chromium context and waits for login (`:34-37`).
3. Cookies saved; UID resolved; contacts + tracked groups synced (`:39-46`).
4. First page per group → `crawl_sessions` + gap-fill jobs (`:62-69`).
5. Bayeux realtime page starts in the background (`:78-83`).
6. The main loop drives history jobs **and** interleaves maintenance (heartbeat, fallback poll, session refresh, profile sync) — see §4 P0-2 for how this now works.

### 3.2 Message persistence & alerts

```mermaid
sequenceDiagram
    participant C as collector
    participant P as PostgreSQL
    participant M as matcher
    participant T as telegram-worker
    C->>P: persistBatch (users/messages/assets, idempotent)
    C->>P: insert alert_events  (realtime/latest-poll ONLY, post-fix)
    M->>P: claim alert_events (SKIP LOCKED)
    M->>P: recordKeywordHits + insert push_jobs
    T->>P: claim push_jobs (SKIP LOCKED)
    T->>TG: sendMessage
    T->>P: sent / failed(+retry backoff) / dead
```

Idempotency keys and DB claims are correct. Message upsert and `alert_events` insert are **not** in one transaction; the matcher's `backfillAlertEventsFromMessages` is the compensating net (now recency-bounded — §4 P0-5).

### 3.3 Viewer realtime (`src/viewer/ws/realtime.ts`, `src/services/viewer-service.ts`)

- Normal: collector → Redis pub/sub → viewer → WebSocket.
- Redis down **at startup**: viewer polls PG every 2 s.
- Redis up at startup: viewer still runs a low-rate PG reconcile as a safety net, so a later Redis drop degrades to eventual consistency rather than silence. *(current tree; resolves F5)*

---

## 4. P0 Fixes Applied in This Tree

All four were verified against source before and after the change; `tsc` + 202 tests green.

### P0-2 — History jobs no longer starve account maintenance
**Was:** the loop did `await processHistoryJobs(...)` to completion *before* any heartbeat/poll/session/profile work (`collector-service.ts:93-134`); backfill/catchup run unbounded (`history.ts:198-199`). A multi-hour backfill silenced heartbeats → account shows offline while actually collecting.
**Now:** maintenance is extracted into a `runMaintenance()` closure and threaded into the history loop as an `onMaintenance` callback — invoked after every persisted page (`history.ts`, after `updateHistoryJobProgress`) and on every tick of the pacing wait (`waitForHistoryJobInterval`, `onTick`). Each branch is timer-gated, so frequent calls are cheap. Heartbeats/polls/session-refresh now fire on schedule during long backfills.
**Files:** `src/services/collector-service.ts`, `src/services/collector/history.ts`.
**Residual:** this is interleaving, not a true fair scheduler. A single job still holds the page for its full duration; a future `next_run_at` + single-page-quantum model (§7) is the durable design.

### P0-3 — Stable worker ownership
**Was:** supervisor keyed the worker map on `account.id` (`supervisor.ts:38`), but `runAccountWorker` mutates `account.id` in place after login (`collector-service.ts:41-45`). The `finally` cleanup then looked the entry up under the *new* id → the old key leaked and the next reconcile spawned a **duplicate worker** for the same profile.
**Now:** the map is keyed on the immutable `account.configId` (`supervisor.ts` — `start`/`reconcile`/`finally`). `configId` never changes across the post-login UID rename, so cleanup matches and reconcile sees the worker as already-running. This also removes the `resetRunningJobs` contention path, since duplicates can no longer exist.
**Files:** `src/services/collector/supervisor.ts`.

### P0-4 — Weibo failures are no longer read as "history complete"
**Was:** `fetchJsonInPage` checked only `response.ok`, had no timeout, and no schema validation (`api.ts:54-68`); the history loop treated an empty `messages` (even a 200 auth/risk-control page) as `exhausted = true`.
**Now:** `fetchJsonInPage` wraps the in-page `fetch` in an `AbortController` timeout (`WEIBO_REQUEST_TIMEOUT_MS`, default 20 s). `queryGroupMessages` validates that `messages` is an array and otherwise throws a typed `WeiboApiError('malformed')`. That throw routes into `processHistoryJobs`' existing `catch` → `failHistoryJob` (retryable) instead of the exhausted path. A genuinely empty page (`messages: []`) still falls through to the count-30 retry → exhausted, preserving correct end-of-history behavior.
**Files:** `src/weibo/api.ts`.

### P0-5 — Historical messages no longer flood the realtime alert pipeline
**Was:** `persistMessages` inserted an `alert_event` for every newly saved message regardless of source (`messages.ts:31-67`); a deep backfill could page thousands of old messages to Telegram.
**Now:** `persistMessages` takes a fail-closed `notify` flag (default `false`). Only `pollLatest` — the shared realtime + fallback-timer path — passes `true`. History paths (`crawlHistory`, `initSessionAndQueueGapFills`, `processHistoryJobs`) keep the default and are index-only.
**Critical interaction found & closed:** the matcher's compensating scan `backfillAlertEventsFromMessages` re-created `alert_events` for *any* message lacking one (`WHERE ae.id IS NULL`, no source/recency filter, `alerts.ts`), which would have **re-injected exactly the history the collector now skips**. It is now recency-bounded (`m.message_time >= now - ALERT_BACKFILL_MAX_AGE_SEC`, default 900 s): a realtime message that lost its alert to a crash is recovered (message_time ≈ now), while old history is excluded.
**Files:** `src/services/collector/messages.ts`, `src/db/repo/alerts.ts`.
**Residual (important):** the recency gate is a **heuristic**, not policy. A manual backfill of the last <15 min could still be alerted, and the semantics live in two places. The correct long-term fix is a **durable per-message `alert_eligible` (ingestion-source) column** set at persist time, so both the inline insert and the compensating scan filter on policy rather than wall-clock. Tracked as F-A in §6.

---

## 5. What Is Genuinely Well Designed

1. **Service decomposition** — collector/matcher/telegram-worker/viewer have distinct failure domains.
2. **Durable queues** — `alert_events`/`push_jobs` use atomic claims, `SKIP LOCKED`, and stale-claim reclaim (`matcher-service.ts`, `telegram-worker-service.ts`, `discord-worker-service.ts`).
3. **Idempotent writes** — PK + upsert + recall protection tolerate re-collection (`persist.ts`).
4. **Big-int-safe message IDs** — `compareMessageId` and SQL ordering avoid `Number.MAX_SAFE_INTEGER` cursor bugs.
5. **Redis as accessory** — `createEventPublisher`/`Subscriber` degrade to no-ops without crashing (`event-bus.ts:50-59, 112-115`).
6. **Per-account browser isolation** — one persistent context per account.
7. **Test DB isolation** — each DB test builds its own schema and runs migrations, enabling parallel repo tests.
8. **Graceful drain paths exist** — viewer and telegram-worker install SIGTERM handlers and flush (`viewer-service.ts:103-118`, `telegram-worker-service.ts:266-289`).

---

## 6. Open Findings (verified, ranked)

### High priority

**F0 — Web API has no authN/authZ** *(deferred by request; dev phase)*
The only Fastify hook registered is `onClose` (`viewer-service.ts:90`), yet ~23 mutating routes exist — `POST /api/messages/send` (sends a real Weibo group message), `DELETE /api/admin/accounts/:id/messages`, all Telegram bot/route CRUD, keyword CRUD, and onboarding/login. Do not expose this service to an untrusted network until an auth gate (global `preHandler`/`onRequest` hook) is added.

**F-A — Alert eligibility is not durably recorded** *(P0-5 residual)*
Persist the ingestion source/eligibility on the message row and filter both the inline `alert_events` insert and `backfillAlertEventsFromMessages` on it. Removes the recency heuristic entirely.

**F1 — No account lease / not horizontally scalable**
Nothing stops a second collector process from launching a worker for the same account. Profiles are exclusive (Chromium single-instance lock), the supervisor has no DB lease, and `resetRunningJobs(accountId)` has no owner check (`groups.ts:516-523`). Short term: pin collector `replicas=1` + stop-old-before-start-new. Long term: an `account_leases` table (or advisory lock) with fencing tokens validated on every job claim and write. *(P0-3 removed the intra-process duplicate; this is the inter-process case.)*

**F5 — Redis failover decided only at startup** *(resolved in current tree)*
The reviewed code only started the DB polling fallback when Redis was unavailable at boot. Current `viewer-service.ts` now always runs a low-rate DB reconcile even when Redis is connected, so Redis remains the low-latency hint path while the offline watchdog keeps working after a post-startup Redis drop.

**F6 — No single migration owner**
Every service runs `migrate()` inside `ChatDatabase.open()` (`db/index.ts:73-94`) and Compose starts all four concurrently — no advisory lock, no dedicated migrate job. Introduce a one-shot `migrate` container that others `depends_on: service_completed_successfully`; take a `pg_advisory_lock` around migration.

**F9 — Telegram bot hot-reload is incomplete** *(resolved in current tree)*
The reviewed code kept pollers solely by bot id and registered them before `bot.launch()` resolved. Current Telegram/Discord workers fingerprint runtime config and only register running clients after launch/login succeeds; failed starts are retried by the next refresh.

**F11 — Onboarding profile swap is unsafe**
`driveOnboarding` recursively deletes an existing `/profiles/<uid>` then renames the temp dir in (`onboarding.ts:112-115`). If a worker is already running for that UID this corrupts its live profile. FS replace + DB upsert are not atomic, and the outer `catch` writes `status:'failed'` with no compare-and-set, able to clobber a `canceled` state (`:65-69`). Lease-lock + stop the account first; stage→backup→atomic rename; require an allowed prior state for terminal updates.

**F17 — Telegram admin check authorizes the chat, not the sender**
`admin()` gates on `ctx.chat?.id ∈ adminChatIds` and never inspects `ctx.from.id` (`telegram/commands.ts:106-110`). If a *group* chat id is allowlisted, every member of that group can run `/addkeyword`, `/mute`, etc. Separate `allowedChatIds` from `adminUserIds`, and require sender membership (or live Telegram admin status) for writes in group chats.

**F8 — Viewer media proxy is unbounded**
Concurrency is capped at 3, but upstream fetches have no timeout and each response is fully buffered via `arrayBuffer()` then written to PG bytea + base64 to Redis with no per-object/total size cap (`viewer/services/weibo/asset-proxy.ts`). Stream instead; enforce Content-Length/byte and total-cache limits; add an AbortSignal timeout; don't store large blobs in PG.

**F-FID — In-memory FID queue is effectively unbounded**
`createFidWorkQueue` bounds only `active=2`; `pending` is an unbounded array with no dedup, no backpressure (`enqueue` is sync/void), and no AbortSignal (`fid-queue.ts:17-19, 61-72`). A long backfill grows it without limit and `drain()` blocks shutdown until it empties. Cap + dedup by fid; make it cancelable; ideally make FID enrichment a durable PG job.

### Medium priority

- **F-P1 — Startup work isn't promptly cancelable.** Login, contact sync, per-group session init, and a full profile scrape run before the loop's `shouldStop` checks (`collector-service.ts:33-76`); the profile scraper has no internal AbortSignal. Combined with the 25 s in-code shutdown timer vs. Docker's default 10 s `stop_grace_period` (`:167-170`), SIGKILL can arrive mid-drain. Thread one AbortSignal through all long loops; set `stop_grace_period`.
- **F-DEDUP — History job dedup has a race.** `enqueueBackfillJob`/`enqueueCatchupJob` select-then-insert with no partial unique constraint (`groups.ts:280-360`); two concurrent HTTP requests can both insert active jobs. Use `INSERT ... ON CONFLICT` on a partial unique index of active `(account_id, group_id, kind)`.
- **F-FK — Integrity depends on app conventions.** No FKs for groups→accounts, messages→groups, assets→messages, jobs/sessions→groups, members→groups. `renameAccount` hand-updates 8 tables (`accounts.ts:110-121`) — a fragile pattern. Prefer an immutable internal account PK with the Weibo UID as an updatable business column, so renames stop being multi-table PK rewrites.
- **F-STATIC — Nginx static build chain is broken.** The viewer/telegram images build the Vite bundle, but Nginx mounts host `./public` (`docker-compose.yml:120`), which is git/docker-ignored. A clean `docker compose up --build` can serve a blank UI. Either `COPY --from` a dedicated frontend stage into the Nginx image, or serve all static through the viewer.
- **F-SEED — Supervisor hot path is heavy and clobbers config.** Every 15 s, `loadRuntimeAccounts` calls `seedConfigAccounts` + the management-oriented `listAccounts` (join over groups+messages with distinct counts, `accounts.ts:37-55`, `repo/accounts.ts:60-79`), and re-lets YAML overwrite DB `enabled`/`profileDir`/`label` — so disabling an account in the UI can be undone on the next reconcile. Add a lightweight `listEnabledRuntimeAccounts()`; seed only at startup; define YAML-vs-DB precedence.
- **F-CREDS — Secrets in plaintext.** Cookies, bot tokens, proxy passwords stored plaintext in PG; Compose uses the default `postgres/postgres` (`docker-compose.yml:7-8`); `config/config.yaml` is tracked in git. Use env/secret injection for the DB password; envelope-encrypt sensitive columns; ignore all runtime config variants.
- **F-HEALTH — No app health checks or resource limits.** Only PG/Redis have healthchecks; collector/viewer/matcher/telegram-worker/nginx have none; no CPU/mem limits; pino writes to unrotated files; no backup job. Add `/health/live` + `/health/ready`, a worker-heartbeat table, log rotation, and limits.
- **F-WATERMARK — Same-second polling gap.** History-job fallback and realtime state polling compare on second-resolution `updated_at`; an update in the same second after the read is skipped. Use a composite `(updated_at, id)` cursor.

### Low priority / maintainability
- `ChatDatabase` is passed whole to most service functions despite the "narrow repo" comment (`db/index.ts:38-45`); use `Pick<ChatDatabase, …>` capability types to shrink blast radius and enable DB-less unit tests.
- Repos leak `Record<string, unknown>` (`repo/accounts.ts`, `repo/groups.ts`), pushing `String()`/`Number()` casts to callers; define row/DTO types per query.
- Frontend imports backend `src/` directly (`frontend/src/types.ts`, `TelegramConfig.vue`); extract a `src/shared`/contracts package.
- `processHistoryJobs` has 9 positional params and mixes claim/fetch/persist/cursor/cancel/duration/events; group deps into a context object (§7).
- Job `status`/`kind`/onboarding status are free text with no CHECK constraints; time mixes epoch-s, epoch-ms, `Date.now()`. Add enums/CHECKs; standardize on `…AtEpochSec` or `timestamptz`.
- `history_jobs` has no `completion_reason` (exhausted vs duration vs page-limit vs operator), so the UI can't explain why a job stopped.
- Delivery is at-least-once (crash after Telegram 200 but before `markSent` re-sends on stale claim); document it, don't imply exactly-once.
- Nginx defines `$csp_header` but never `add_header`s it, and it includes `unsafe-inline` (`nginx/nginx.conf:8-11`).
- README/Compose drift: README still documents `./profiles` bind mount vs. the `weibo-profiles` named volume; the collector command force-passes `--no-history` (`docker-compose.yml:46`).

---

## 7. Recommended Target Architecture (incremental, no rewrite)

```mermaid
flowchart LR
    Migrate[one-shot migrate] --> PG[(PostgreSQL)]
    Coordinator[collector coordinator] --> Lease[account lease + fencing token]
    Lease --> Runtime[Account runtime]
    Runtime --> Gateway[WeiboGateway: timeout + typed errors]
    Runtime --> Fair[Fair scheduler: next_run_at quanta]
    Fair --> Latest[latest]
    Fair --> History[history one-page]
    Fair --> Profile[profile batch]
    Latest --> Ingestor[MessageIngestor: source+policy, one txn]
    History --> Ingestor
    Ingestor --> PG
    Ingestor --> Outbox[(alert outbox by policy)]
    Outbox --> Matcher --> Delivery[(push_jobs)] --> Worker[telegram-worker]
    PG --> Reconcile[always-on low-rate reconcile] --> WS[WebSocket]
    Redis[(hints)] --> WS
```

Four boundaries are worth making explicit — they map directly onto the open findings:

```ts
interface WeiboGateway {                                   // F0-4 done at transport; formalize the types
  queryMessages(i: { groupId: string; beforeMid: string; count: number }, s: AbortSignal):
    Promise<{ kind: 'page'; messages: WeiboMessage[] } | { kind: 'end' }>;
}
interface MessageIngestor {                                // F-A: source/policy in ONE place, one txn
  ingest(i: { accountId: string; group: ResolvedGroup; messages: WeiboMessage[];
    source: 'realtime'|'latest-poll'|'catchup'|'backfill'|'startup'|'viewer-send';
    notify: boolean }): Promise<IngestResult>;
}
interface HistoryJobStore {                                // P0-2 residual: single-page quantum + lease
  claimNext(i: { accountId: string; owner: string; leaseSeconds: number }): Promise<HistoryJob | undefined>;
  release(i: { id: number; nextRunAt: number }): Promise<void>;
  finish(i: { id: number; reason: CompletionReason }): Promise<void>;
}
interface AccountLease {                                    // F1: exclusive ownership + fencing
  acquire(key: string, owner: string, ttl: number): Promise<FencingToken | undefined>;
  renew(t: FencingToken): Promise<boolean>;
}
```

**History job state model (durable):** `status(queued|running|waiting|canceling|succeeded|failed|canceled)`, `lease_owner`, `lease_expires_at`, `next_run_at`, `attempts/max_attempts`, `completion_reason`, `cursor_mid/fetched/saved`, `deadline_at`. Process **one page per claim**; pace via `next_run_at`, never by sleeping inside the account loop. This retires the P0-2 residual: no callback interleaving needed once no single call holds the page.

**Core per-page transaction:** (1) upsert users/messages/assets → (2) insert outbox per source/policy → (3) advance cursor/checkpoint → commit → (4) publish Redis hint. FID meta, Telegram delivery, and media caching stay outside as retryable async enrichment.

---

## 8. Interaction Map (containers ↔ files)

| Interaction | Producer (file) | Channel | Consumer (file) | Risk today |
|---|---|---|---|---|
| new message → alert | `collector/messages.ts` `persistMessages(notify)` | `alert_events` (PG) | `matcher-service.ts` | source policy now correct inline; durability of policy = F-A |
| crash recovery of alerts | `messages` table | `alerts.ts` `backfillAlertEventsFromMessages` | `matcher-service.ts` | recency-heuristic gate (F-A) |
| route match → delivery | `matcher-service.ts` `insertPushJobs` | `push_jobs` (PG) | `telegram-worker-service.ts` / `discord-worker-service.ts` | at-least-once; fine |
| realtime hint | collector `EventPublisher` | Redis channel + PG reconcile | `viewer/ws/realtime.ts` | Redis loss increases latency; PG reconcile is the safety net |
| account online/offline | collector heartbeat / `finally` | Redis + PG | `viewer/ws/realtime.ts` watchdog | watchdog runs with the always-on reconcile |
| account id rename | `collector-service.ts` `account.id =` | in-proc object + `renameAccount` | `supervisor.ts` map | key now `configId` (P0-3 fixed) |
| profile ownership | `onboarding.ts` rename | filesystem `weibo-profiles` | `runAccountWorker` launch | unsynchronized swap (F11) |
| schema evolution | `db/index.ts` `migrate()` ×4 | PG migration table | all services | concurrent, no owner (F6) |
| static assets | viewer/telegram Vite build | image `/app/public` vs host `./public` | `nginx` | source mismatch (F-STATIC) |

---

## 9. Testing & Observability Gaps

Strong today: repos, pure functions, normalization, URL builders, realtime helpers, routing/target resolution (202 tests). Missing, in priority order:

1. **Collector orchestration** — heartbeat/latest-poll continue during a long backfill (regression test for P0-2).
2. **API contract** — `queryGroupMessages` throws on 200-without-`messages`; empty page still exhausts (P0-4).
3. **Alert policy** — backfill produces zero `alert_events`; matcher backfill does not resurrect old history (P0-5 + F-A).
4. **Supervisor** — id rename keeps one worker; disable persists across reconcile; two-instance lease (F1).
5. **Redis** — post-startup disconnect → DB reconcile engages; offline watchdog fires (covered by current implementation, add regression coverage if this path changes).
6. **Telegram/Discord worker** — config fingerprint restart and failed-start retry are now implemented; add explicit unit/integration coverage around mocked launch/login failures.
7. **Onboarding** — re-onboard a running UID doesn't corrupt the live profile; cancel not clobbered by failed (F11).
8. **Docker** — clean `up --build` smoke test serves UI + API + WS (F-STATIC); concurrent-startup migration (F6).

**Metrics worth emitting:** per-account last successful poll / realtime event / session refresh; history queue depth + page latency + cursor age; FID pending/active/dropped; `alert_events`/`push_jobs` count + oldest-age by state; Weibo HTTP error categories (429/auth); Redis subscriber state + WS client count; PG pool used/waiting.

---

## 10. Prioritized Roadmap

**Phase 1 — boundaries (mostly done)**
1. ✅ P0-2 interleave maintenance · ✅ P0-3 stable key · ✅ P0-4 timeout+validation · ✅ P0-5 policy + bounded backfill.
2. ⬜ F0 auth gate (deferred, dev phase) · ✅ F-A durable `alert_eligible` column *(2026-07-02 refactor — migration 0016; recency heuristic removed)* · ⬜ F-STATIC build chain.

**Phase 2 — account runtime** *(largely done in the 2026-07-02 refactor — see REFACTOR_PLAN.md)*
✅ `next_run_at` single-page history quantum + fair scheduler (retires P0-2 residual, incl. job leases + retry backoff + `completion_reason`); ⬜ one AbortSignal through all loops (F-P1); ✅ bounded FID queue (F-FID: cap + dedup + deadline drain); ✅ account leases (F1, `account_leases`; fencing on job release via `lease_owner` check); ⬜ batched/cancelable profile sync. Also ✅ F5 (always-on viewer DB reconcile) and ✅ F-SEED (seed-once + lightweight reconcile query).

**Phase 3 — data & interface** *(partially done 2026-07-02)*
✅ `WeiboGateway` + unified ingest policy on `persistMessages`/`persistBatch` (every write path declares source + alert eligibility); ✅ `completion_reason`; ✅ single migration owner (F6, advisory lock); ✅ F-DEDUP partial unique indexes; ✅ Telegram/Discord worker config fingerprints and failed-start retry (F9); ⬜ strongly-typed repo DTOs; ⬜ shared contracts package; ⬜ broader FKs + CHECK constraints; ⬜ onboarding CAS + atomic swap (F11); ⬜ sender-level Telegram authz (F17).

**Phase 4 — operations**
health/readiness + metrics; DB/profile backup & restore drills; Compose resource limits + `stop_grace_period` + log rotation; CI: typecheck, tests, migration upgrade, Docker smoke, security tests.

---

## 11. Final Assessment

The architecture is fundamentally sound and should be evolved, not rewritten. The two patterns worth replacing are **"the account loop runs everything sequentially"** (partially addressed by P0-2's interleaving; fully retired by the `next_run_at` quantum model) and **"every module receives the whole `ChatDatabase`/`Page`."** The target invariant is clear and achievable within the existing four-service shape, without Kafka/K8s:

> PostgreSQL owns durable state and commands; Redis provides only low-latency hints; exactly one lease-holding browser runtime may operate an account; every remote request can time out and cancel; long work is sliced into short quanta; and all message writes pass through one ingestor with an explicit source and notification policy.

Of the four P0 items, three are structurally complete and one (P0-5) is functionally complete via a recency gate with a clearly-scoped durable follow-up (F-A).
