# Crawler Architecture Design — Single Acquisition Plane

**Date:** 2026-07-05 · **Branch:** `dev` · **Status:** approved design baseline.
Implementation is to be executed by GPT/Codex following §25 exactly.

> **Method note.** This design was produced by re-reading the current source
> first-hand (collector, weibo transport, db schema/repos, viewer ingest, CLI
> tool, compose, tests, and all prior docs). It deliberately does **not**
> assume the current architecture is good, and does not trust prior reviews
> (`CRAWLER_ARCHITECTURE_REVIEW.md`, `task.crawler.md`, `REFACTOR_PLAN.md`) —
> every claim below was re-verified against the tree, with `file:line`
> anchors. Where the verdict is "keep", it is because the code earned it, not
> because it exists.

---

## 1. Background understanding

### 1.1 What this system is

A TypeScript + Playwright + PostgreSQL platform that archives Weibo group-chat
messages and pushes keyword alerts. Services (docker-compose): `collector`
(Playwright ingestion), `viewer` (Fastify web/admin/API/WebSocket), `matcher`
(rule matching over an `alert_events` outbox), `telegram-worker` /
`discord-worker` (delivery), plus `postgres` (source of truth) and `redis`
(optional, rebuildable low-latency hint layer).

### 1.2 The crawler as it exists today

The crawler has been through two hardening rounds already — the P0 fixes and
2026-07-02 structural refactor (`REFACTOR_PLAN.md`: single-page quantum, job +
account leases, durable ingest policy, migration 0016), then the 2026-07-05
consolidation (`task.crawler.md` phases 0–5: one history-walk core, cookie
gateway, one CLI tool, monotonic cursor, `--once` fix). All of that is
verified as landed in source. Current shape:

```
startCollector (src/services/collector-service.ts:223)
 ├─ --once: sequential one-pass per account
 └─ persistent: AccountSupervisor (collector/supervisor.ts:25)
     ├─ reconcile every 15 s against enabled accounts in DB
     ├─ per-account crash-recovery restart loop, keyed on immutable configId
     └─ onboarding loop — viewer→collector handoff via DB rows
        (account_onboarding_sessions, db/schema.ts:32)

runAccountWorker (collector-service.ts:28)
 ├─ account lease acquire/renew/release (repo/accounts.ts:154;
 │  account_leases table, db/schema.ts:184)
 ├─ persistent Chromium context per account; waitForLogin
 ├─ WeiboGateway — narrow transport over in-page fetch (weibo/gateway.ts:17)
 ├─ LatestScheduler — per-group dedup of latest-poll triggers
 │  (collector/latest-scheduler.ts:20)
 ├─ startup pass: initSessionAndQueueGapFills + inline crawlHistory per group
 │  (collector-service.ts:197-208; collector/history.ts:36) — disabled in
 │  production via `--no-history` (docker-compose.yml:63)
 ├─ inline per-group profile sync, startup + hourly
 │  (collector-service.ts:88-92,144-154; services/profile-scraper.ts)
 ├─ realtime Bayeux long-poll page → scheduler.trigger
 │  (collector/realtime-worker.ts:9; weibo/realtime.ts)
 └─ flat fair loop: one history-job page quantum + one maintenance pass +
    short sleep (collector-service.ts:163-173)
```

**History/backfill** is a durable DB job queue: `claimDueHistoryJob` claims
one due job with `FOR UPDATE SKIP LOCKED` + a per-job lease
(repo/groups.ts:449), the worker processes exactly one page
(`runHistoryJobQuantum`, collector/history.ts:155), then releases it with a
`next_run_at`. Retries use exponential backoff (max 5 attempts); operator
cancel, duration budgets, and `completion_reason` exist. Crash recovery is
lease expiry — no bulk status resets.

**Ingestion policy** is durable: every write path declares an `IngestSource`
(collector/messages.ts:22); only `realtime`/`latest-poll` are alert-eligible;
the decision is persisted per message row (`messages.source`,
`messages.alert_eligible`, db/schema.ts:109-110), so the matcher's
compensating backfill can never resurrect old history into alerts.
*(Superseded 2026-07-11: the notify workstream made all standard sources
alert-eligible with per-rule `ingestSources` filtering — see the §13-D
deviation note.)*

**Transports.** Two `WeiboGateway` implementations: in-page fetch on the
logged-in Playwright page (gateway.ts:22) and a cookie-header Node `fetch`
used by the viewer (gateway.ts:32). Both enforce timeouts and validate the
response: a 200 without a `messages` array throws typed
`WeiboApiError('malformed')` instead of reading as "history exhausted"
(weibo/api.ts:67-74).

**Other Weibo-touching surfaces:**
- Viewer process: `syncLatestGroupMessages` / `fetchOlderGroupMessages` /
  `sendGroupTextMessage` (viewer/services/weibo/client.ts) plus the media
  asset proxy and fid repair.
- CLI backfill `npm run history` (tools/history-crawl-core.ts) — own browser,
  lease-aware, human-paced (6–18 s between pages), built on the shared
  `fetchHistoryPage` core.
- Profile scraper — in-page fetches with its own local `SCRAPE_DELAY_MS`.

**Tests:** 247 `test()` cases (node:test + `createTestDatabase()` per-test
schema), including quantum end-to-end with a fake gateway
(history.quantum.test.ts), scheduler dedup, fid-queue shedding, ingest-policy
matrix, and persist idempotency. No browser needed anywhere in the suite.

### 1.3 What prior docs got right and wrong

The prior review's roadmap has been substantially executed: quantum ✅,
job + account leases ✅, durable alert eligibility ✅, walk-core consolidation
✅, monotonic cursor (`advanceOldestMid`, repo/groups.ts:267) ✅, viewer auth
gate (registered-user database Sessions shared by Viewer/admin) ✅ — the
old "no auth" finding is stale. What prior docs **under-weighted** is the
subject of this design: request pacing, error semantics, the viewer as a
second uncoordinated acquisition plane, and observability. Those are now the
weakest parts of the system.

---

## 2. Goals

1. **Survive Weibo risk control.** One component must own "how fast and how
   much does account X talk to Weibo," across every request type and process.
   Today nobody can answer that question.
2. **Honest failure semantics.** Auth expiry, rate limiting, and risk control
   must be distinguished, surfaced to the operator, and stop the crawler from
   burning retries blindly.
3. **One acquisition plane.** All Weibo traffic for an account flows through
   the collector's leased, paced, policy-aware runtime — no second ingest
   path with different rules.
4. **Everything deferred is a durable job** — startup history and profile
   sync use the same claim/lease/retry machinery as history jobs, not inline
   loops.
5. **Observable:** health endpoints, worker heartbeats, queue/lag metrics,
   and a per-account crawler status the admin UI can render.
6. **Maintainable and testable by construction:** every new seam fits the
   existing fake-gateway + test-database pattern, no browser required.
7. **Phased, zero-data-loss, implementable by GPT/Codex** with objective
   acceptance criteria per phase.

## 3. Non-goals

- **No queue/infra replacement.** No Kafka, BullMQ, K8s, or a separate
  crawler microservice. PostgreSQL as the queue (`SKIP LOCKED` + leases) is
  correct at this scale and already battle-tested here.
- **No scraping-approach change.** Playwright login + Bayeux realtime +
  in-page fetch remain the primary session mechanism (see §22 trade-off on a
  cookie-only transport).
- **No changes to matcher/notify/delivery** beyond what the ingest boundary
  requires — that pipeline was redesigned separately and is sound.
- **No anti-bot pacing *value* changes** — this design centralizes *where*
  pacing lives; defaults stay equivalent to today's observable behavior.
- Media-proxy hardening (F8), Telegram sender-level authz (F17), full FK
  rollout, secrets encryption: real issues, separate tracks.
- No frontend redesign; only a backend status endpoint the UI can adopt
  later.

---

## 4. Current architecture

Reference table of where each crawler concern lives today (verified):

| Concern | Where it lives | Mechanism |
|---|---|---|
| Account ownership | `account_leases` + supervisor | DB lease TTL 120 s, renewed on the 30 s heartbeat (collector-service.ts:49,134) |
| History/backfill/catch-up | `history_jobs` | single-page quantum, job lease, `next_run_at`, retry backoff, cancel, `completion_reason` |
| Latest/realtime | LatestScheduler + Bayeux page | event-driven + fallback timer (`pollIntervalMs`, default 15 s) |
| Startup deep-history | inline `crawlHistory` loop | bounded by `historyScrollPages` (config.ts:62) — **disabled in prod** (`--no-history`) |
| Profile/member sync | inline loops in the worker | startup + hourly, own `SCRAPE_DELAY_MS` |
| fid enrichment | in-memory bounded queue | cap 500, dedup, drain deadline (fid-queue.ts:29) |
| Ingest policy | `IngestSource` → `alert_eligible` | durable on the message row |
| Transport | `WeiboGateway` ×2 (page, cookie) | timeout + validation + typed `WeiboApiError` |
| Viewer ingest | viewer process, cookie gateway | sync-latest / fetch-older / send (client.ts) |
| CLI backfill | own browser + account lease | shared `fetchHistoryPage` core, human pacing |
| Dedup | PK upsert; partial unique active-job index; `uq_alert_events_msg` | idempotent everywhere |
| Cursor ownership | `advanceOldestMid` (monotonic min) + explicit `resetCrawlCursor` | single owner |
| Observability | pino file logs; WS events (`history-job-updated`, `group-updated`, `account-status`) | **no** health endpoints, heartbeat table, or metrics |

## 5. Current architecture problems

### 5.1 What works well (kept on merit — see §8)

The durable-queue spine (PG + `SKIP LOCKED` + leases), single-page quantum
scheduling, idempotent persistence with big-int-safe message-id ordering,
durable ingest/alert policy, the `WeiboGateway` seam with typed errors, the
supervisor with crash-recovery restart, session/gap bookkeeping
(`crawl_sessions`, `findGaps`, `sealGap`), the bounded fid queue, and the
browser-free test pattern. These survived an adversarial re-read.

### 5.2 What is fragile

- **P-RATE — pacing is fragmented and partially absent.** Backfill jobs pace
  via `interval_seconds`, but **catch-up jobs release with
  `next_run_at = now`** (history.ts:299) and re-run at loop cadence (~200 ms
  sleep, collector-service.ts:172) — a large gap is paged as fast as Weibo
  answers, with no humanized delay. Latest polls, profile sync
  (`SCRAPE_DELAY_MS`), fid fetches (concurrency 2, unpaced), viewer fetches
  (unpaced), and the CLI (6–18 s) each carry their own rules, yet all share
  one Weibo session per account. There is no per-account budget and no
  backoff that spans request types. This is the most likely way the system
  dies in production.
- **P-ERR — one error code for three different problems.**
  `WeiboApiError('malformed')` covers auth expiry, rate limiting, and
  risk-control interstitials alike (api.ts:67-74). The quantum retries 5×
  with backoff and then fails *the job*; nothing marks *the account* as
  broken, nothing pauses other request types, and a dead session is only
  discoverable in logs.
- **P-PLANE — the viewer is a second, uncoordinated acquisition plane.**
  `syncLatestGroupMessages`/`fetchOlderGroupMessages` execute Weibo requests
  in the viewer process (client.ts:50-87): outside the account lease, outside
  any pacing, invisible to the collector. The monotonic cursor guard makes
  the concurrency *safe*, not *coordinated* — an admin clicking "load older"
  during a risk-control episode keeps poking Weibo.

### 5.3 What is hard to maintain

- **P-INLINE — startup work bypasses the job system it duplicates.** Inline
  `crawlHistory` (history.ts:36) re-implements what a backfill job does minus
  lease/retry/cancel/pacing; production disables it (`--no-history`), so the
  dev-only path is guaranteed to drift. The inline startup/hourly
  profile-sync loops are not promptly cancelable mid-list (the old F-P1
  residual) and are invisible to the queue.
- **Config drift around it:** `historyScrollPages` and the `--no-history`
  flag exist only to modulate this inline path.

### 5.4 What is hard to test

The account-worker conductor itself (collector-service.ts:28-184): login,
page wiring, maintenance timers, and the fair loop are one ~150-line closure
over a live Playwright context. Everything *below* it is well tested; the
conductor has no tests and can only be smoke-tested manually.

### 5.5 What is hard to scale

Nothing structural at target scale (a handful of accounts, tens of groups):
leases already permit multiple collector processes, and the queue partitions
by account. The true ceiling is **Weibo tolerance per account** — which is
exactly P-RATE/P-ERR, not process architecture.

### 5.6 What is not durable / not atomic

- **P-TXN — a persisted page is not atomic.** `persistBatch` upserts row by
  row (persist.ts:66-111); alert-outbox inserts and cursor/session advances
  are separate statements (messages.ts:59-93; history.ts:280-285). A crash
  mid-page leaves partial state that the matcher's compensating scan papers
  over (repo/alerts.ts:30). It works, but correctness rests on a compensating
  job where a transaction would do — and `db.transaction` is already used
  elsewhere (repo/accounts.ts:193).

### 5.7 What should not be carried forward

1. Inline startup `crawlHistory` + inline profile-sync loops (and the
   `historyScrollPages` / `--no-history` knobs that exist only for them).
2. Direct viewer→Weibo reads (`sync-latest`, `fetch-older`).
3. The flat `malformed` error semantics with job-level-only retries.
4. Catch-up paging with no pacing floor.
5. Non-transactional page persistence.
6. The zero-observability posture (logs only).

---

## 6. Proposed architecture

One sentence: **keep the durable-queue spine; put a per-account *session
governor* (request budget + circuit breaker + session state machine) under the
gateway; fold all deferred work into the job queue; route viewer-initiated
acquisition through the collector as command rows (the proven onboarding
pattern); make each persisted page one transaction; and add
heartbeats/health/status.**

```
                     ┌────────────────────────────────────────────────┐
 viewer ─commands──► │ collector — per-account worker (leased)        │
 (crawl_commands)    │                                                │
                     │  AccountSessionGovernor                        │
                     │   ├─ token-bucket budget (all request classes) │
                     │   ├─ circuit breaker (auth / rate / risk)      │
                     │   └─ session state machine                     │
                     │        active ⇄ degraded → needs-login         │
                     │              │                                 │
                     │        WeiboGateway (page-backed)              │
                     │              │                                 │
                     │  realtime page      fair loop per tick:        │
                     │  (Bayeux) ──trigger─► ① 1 command quantum      │
                     │                       ② 1 crawl-job quantum    │
                     │                       ③ maintenance, sleep     │
                     └───────────────┬────────────────────────────────┘
                                     │ ONE txn per page:
                                     │ users/messages/assets upserts
                                     │ + alert_events + cursor/session
                                     ▼
                                PostgreSQL ─alert_events─► matcher ─► push_jobs ─► workers
                                     │
                                     └─ worker_heartbeats ─► viewer /health + /api/admin/crawler/status
```

Components:

1. **`AccountSessionGovernor`** (new, `src/services/collector/governor.ts`) —
   pure logic, no Playwright, clock-injectable:
   - *Budget:* one token bucket per account (default sustained 1 request/2 s,
     burst 3; config-tunable). Every gateway call acquires a token; waits are
     jittered ±20%. Request classes `latest > command > job`, with one token
     of headroom reserved for the `latest` class so realtime polls never
     starve behind a backfill.
   - *Circuit breaker:* `recordOutcome(class)` with outcomes
     `ok | auth | rate-limit | risk | transient`. Auth/risk outcomes open the
     breaker: background acquisition pauses for an exponential, capped
     cooldown, and a cheap **auth probe** (`queryPrimaryInfo`) decides
     between `degraded` (transient — resume at doubled pacing floors for a
     cool-down window) and `needs-login` (durable — stop crawling, surface to
     the operator).
   - *Session state machine*, persisted to `accounts.session_status` +
     `session_checked_at` so the admin UI can render it and workers skip
     doomed accounts.
2. **Error taxonomy** (extend `WeiboApiError`): split today's `malformed`
   into `auth | rate-limit | risk-control | malformed` using response
   discriminators (HTTP status, Weibo error codes/body markers,
   login-redirect signatures) in one tested classifier. Unknown remains
   `malformed` and is treated as risk-class (fail-safe: slow down and probe,
   never conclude "exhausted", never lose data).
3. **Generalized crawl jobs:** `history_jobs` gains kinds `initial-backfill`
   and `profile-sync` plus a nullable `payload_json` for kind-specific
   params. The quantum dispatches per kind. Inline startup `crawlHistory` and
   the inline profile-sync loops are deleted; startup *enqueues* jobs.
   Recurring profile sync = re-enqueue with `next_run_at = now + interval` on
   completion (no cron machinery).
4. **Crawl commands** (new table `crawl_commands`): the viewer inserts command
   rows (`sync-latest | fetch-older`) and the collector claims them at the top
   of its fair loop and executes them through the governor. Read operations
   that require fresh data await command completion. `send-message` stays a
   direct viewer call (interactive write, low volume) and reports its usage so
   the governor can account for it (§14); after Weibo accepts a send, Viewer
   returns immediately and reconciles the archive through a background
   `sync-latest` command. Realtime refresh is emitted only after that command
   persists the message. This is exactly the onboarding handoff pattern already
   proven in this codebase (account_onboarding_sessions).
   **Completion note 2026-07-11:** `repair-fids` is also a collector command.
   It replaces the viewer's cookie-backed fid repair path and hands work to
   the governed per-account fid queue; this closes the residual acquisition
   plane identified during the post-implementation architecture audit.
5. **Transactional page persist:** one `db.transaction` wraps message/user/
   asset upserts + alert-event inserts + cursor/session advance. Redis hints
   publish after commit. The matcher's compensating backfill remains as
   defense in depth.
6. **Observability:** `worker_heartbeats` table updated on the existing 30 s
   heartbeat cadence; viewer `/health/live` + `/health/ready`; auth-gated
   `GET /api/admin/crawler/status` joining heartbeats, leases, job-queue
   aggregates, and command backlog.

## 7. Why this design is better

- **It attacks the actual top risk.** Prior rounds hardened *internal*
  correctness (leases, cursors, idempotency) — and succeeded. The remaining
  failure modes are *external*: Weibo throttling or expiring an account
  session, silently. The governor + taxonomy + state machine address exactly
  that, in one tested place.
- **It removes the last two "shadow crawlers."** Inline startup work and
  viewer-side fetches are the only acquisition paths still outside the
  lease/queue/policy machinery. After this, the invariant is true by
  construction: *one leased runtime per account performs all acquisition.*
- **It converges on machinery that already exists** — job queue, leases,
  onboarding-style command handoff, `db.transaction`, the 30 s heartbeat —
  rather than adding infrastructure. Every phase is a small delta on a proven
  pattern, which is what makes it practical for GPT/Codex to implement.
- **It makes the system diagnosable.** "Is the crawler healthy?" becomes one
  endpoint and one table instead of grepping pino files.
- **What it deliberately does not do** is rip out the queue/quantum/lease
  spine. An adversarial read found that spine correct, crash-safe, and
  well-tested; replacing it (e.g., with BullMQ or a standalone crawler
  service) would re-introduce risk to the strongest part of the system while
  doing nothing about pacing, error semantics, or observability.

## 8. What existing parts should be kept

| Keep | Why |
|---|---|
| PostgreSQL as source of truth **and** queue (`SKIP LOCKED` + leases) | Correct at this scale; crash-safe; no new infra to operate |
| Single-page quantum + `next_run_at` pacing (history.ts:155) | Right execution model; the governor slots *under* it, the floors *into* it |
| Account leases + supervisor keyed on immutable `configId` | Solves ownership incl. CLI/onboarding; enables multi-process later |
| `IngestSource` → durable `alert_eligible` policy | Permanently closes the alert-flood bug class |
| `WeiboGateway` seam + fake-gateway tests | The governor wraps it; tests stay browser-free |
| `fetchHistoryPage` walk core; monotonic `advanceOldestMid` + `resetCrawlCursor` | Freshly consolidated single-owner semantics |
| Normalizer → classify → upsert persistence | Idempotent, recall-safe, tested; only gains a txn wrapper |
| Bayeux realtime listener + LatestScheduler dedup | Works; realtime stays event-driven, never queued |
| Bounded fid queue with load shedding | Right call for best-effort enrichment |
| `crawl_sessions` gap detection / catch-up jobs | Sound design for coverage guarantees |
| Alert outbox → matcher → push_jobs pipeline | Out of scope; interfaces frozen |
| CLI `history` tool (lease-aware, shared core) | Operator escape hatch; already human-paced |
| node:test + `createTestDatabase()` + fake gateway pattern | All new seams must fit it |

## 9. What existing parts should be replaced

| Replace | With | Why |
|---|---|---|
| Inline startup `crawlHistory` + `historyScrollPages` + `--no-history` (history.ts:36; collector-service.ts:197-208; config.ts:62; docker-compose.yml:63) | Enqueued `initial-backfill` job with a page budget | Dead-in-prod divergence; no lease/retry/cancel/pacing; not promptly cancelable |
| Inline startup + hourly profile-sync loops (collector-service.ts:88-92,144-154) | Recurring `profile-sync` crawl jobs | Same machinery as everything else: cancelable, paced, observable |
| Viewer direct Weibo reads (client.ts:50-87) | `crawl_commands` rows executed by the collector | Ends the second acquisition plane; honors budget/breaker/lease |
| Flat `WeiboApiError('malformed')` semantics (api.ts:67) | `auth / rate-limit / risk-control / malformed` taxonomy + account session state machine | Retries stop being blind; operators see `needs-login`; the breaker gets a signal |
| Catch-up `next_run_at = now` (history.ts:299) | Kind-specific jittered pacing floor | Closes the one unpaced hot path |
| Non-atomic page persist (persist.ts + messages.ts) | One `db.transaction` per page | Correctness by transaction, not compensating scan |
| No health/heartbeat/metrics | `worker_heartbeats`, `/health/*`, `/api/admin/crawler/status` | Minimum viable operability |

**Considered and rejected replacements:** cookie-only HTTP transport as
primary (fingerprinting risk — §22); renaming `history_jobs` (a live-queue
rename buys nothing; the misnomer is documented instead); moving the crawler
to its own repo/service (no isolation benefit at this scale, large migration
cost).

## 10. Affected files/modules

| Area | Files |
|---|---|
| **New** | `src/services/collector/governor.ts` (+ `.test.ts`), `src/services/collector/commands.ts` (+ `.test.ts`), `src/db/repo/commands.ts`, `src/db/repo/heartbeats.ts`, `src/viewer/routes/crawler-status.ts`, migration `drizzle-pg/0020_crawler_governor.sql` (+ journal entry), Weibo failure fixtures in `src/testing/fake-weibo.ts` |
| **Modified** | `src/weibo/api.ts` (taxonomy + classifier), `src/weibo/gateway.ts` (governor hook), `src/services/collector-service.ts` (fair loop gains command quantum; loses inline passes), `src/services/collector/history.ts` (kind dispatch, pacing floors), `src/services/collector/messages.ts` + `src/weibo/persist.ts` (transactional persist), `src/db/schema.ts`, `src/db/repo/groups.ts` (job kinds/payload), `src/db/repo/accounts.ts` (session status), `src/viewer/services/weibo/client.ts` (command issuance behind flag), `src/services/viewer-service.ts` (/health), `src/config.ts` (governor knobs, deprecations), `docker-compose.yml` (drop `--no-history`, healthchecks), `README.md`, `HISTORY_CRAWLER.md` |
| **Deleted code paths** | inline startup `crawlHistory` pass; inline profile-sync loops; direct viewer fetch path (Phase 5); `--no-history` semantics (flag kept as warning no-op) |
| **Untouched** | matcher, `src/notify/*`, telegram/discord workers, `weibo/realtime.ts` internals, normalizer/classifier/urls, fid queue, frontend components, drizzle migrations 0000–0019 |

## 11. Data model changes

All additive; one migration `0020_crawler_governor.sql` (the advisory-locked
single migration owner already exists).

```sql
-- accounts: session health, operator-visible
ALTER TABLE accounts ADD COLUMN session_status text NOT NULL DEFAULT 'unknown';
  -- 'unknown' | 'active' | 'degraded' | 'needs-login'
ALTER TABLE accounts ADD COLUMN session_checked_at integer;

-- history_jobs: generalized kinds + kind-specific params
ALTER TABLE history_jobs ADD COLUMN payload_json jsonb;
-- job_kind (text) gains values 'initial-backfill' and 'profile-sync'; the
-- existing partial unique index on active (account_id, group_id, job_kind)
-- extends to them automatically.

-- viewer → collector command handoff (mirrors account_onboarding_sessions)
CREATE TABLE crawl_commands (
  id           serial PRIMARY KEY,
  account_id   text NOT NULL,
  group_id     text NOT NULL,
  kind         text NOT NULL,            -- 'sync-latest' | 'fetch-older' | 'repair-fids'
  payload_json jsonb,                    -- e.g. { "count": 20 }
  status       text NOT NULL DEFAULT 'pending',
                                         -- pending|running|succeeded|failed|expired
  result_json  jsonb,
  error        text,
  claimed_by   text,
  claimed_at   integer,
  expires_at   integer NOT NULL,         -- collector skips expired commands
  created_at   integer NOT NULL,
  updated_at   integer NOT NULL
);
CREATE INDEX idx_crawl_commands_claim
  ON crawl_commands (status, account_id, created_at);
CREATE UNIQUE INDEX uq_crawl_commands_active
  ON crawl_commands (account_id, group_id, kind)
  WHERE status IN ('pending','running');

-- collector observability
CREATE TABLE worker_heartbeats (
  worker_key        text PRIMARY KEY,    -- account configId
  owner             text NOT NULL,       -- host#pid
  session_status    text NOT NULL DEFAULT 'unknown',
  breaker_state     text NOT NULL DEFAULT 'closed',  -- closed|open|half-open
  last_beat_at      integer NOT NULL,
  last_realtime_at  integer,
  last_poll_ok_at   integer,
  requests_last_min integer NOT NULL DEFAULT 0,
  counters_json     jsonb,               -- rolling outcome counters by class
  updated_at        integer NOT NULL
);
```

No destructive DDL. Existing rows behave identically under defaults
(`session_status='unknown'` is treated as `active` until the first probe).
Rollback = drop the new columns/tables.

## 12. API/service changes

**Viewer HTTP API (contracts preserved, internals change):**
- `POST /api/history/jobs`, `POST /api/history/jobs/backfill`, job status/stop
  routes — **unchanged** request/response shapes.
- The routes backing "sync latest" and "load older"
  (viewer/routes/messages.ts) keep their shapes; behind the
  `viewerAcquisition: 'commands'` flag they enqueue a `crawl_commands` row and
  await completion (bounded wait; on deadline → `504` with a
  heartbeat-derived hint such as "collector offline since …"). Under
  `'direct'` (initial default) behavior is byte-identical to today.
- **New:** `GET /health/live` (process up, no auth), `GET /health/ready`
  (DB `select 1`, no auth), `GET /api/admin/crawler/status` (auth-gated):
  per account → `{ sessionStatus, breakerState, leaseOwner, lastBeatAt,
  lastRealtimeAt, lastPollOkAt, requestsLastMin, queueDepth, oldestDueAt,
  failedJobs24h, pendingCommands }`.
- Existing `POST /api/admin/refetch-fid-meta` now enqueues one governed
  `repair-fids` command per affected account/group and reports queued work;
  the viewer no longer performs cookie-backed fid acquisition itself.

**Collector service:** no HTTP surface added (health derives from
heartbeats). CLI flags: `--no-history` becomes a warning no-op.

**Events (WS/Redis):** shapes unchanged; `account-status` gains an optional
additive `sessionStatus` field.

**Internal service seams:** `WeiboGateway` unchanged in signature; the
governor wraps it via a decorator (`withGovernor(gateway, governor, class)`),
so all existing call sites and tests keep working.

## 13. Execution flow

**A. Account worker lifecycle (persistent mode):**
1. Supervisor reconcile → `runAccountWorker`; acquire account lease (skip
   account if held elsewhere).
2. Launch Chromium profile → `waitForLogin` → cookie/profile/contact sync
   (unchanged).
3. **Changed:** instead of inline history + profile passes, startup now
   *enqueues*: per group, `initSessionAndQueueGapFills` (unchanged — first
   page + gap detection + catch-up jobs), one `initial-backfill` job if the
   group has never been backfilled, and one `profile-sync` job. Startup
   completes in seconds regardless of group count.
4. Start realtime Bayeux page (unchanged).
5. **Fair loop per tick:** ① claim one due `crawl_command` and execute it
   (human-priority); else ② one crawl-job quantum (`canceling` first, then
   catch-up, then backfill/initial-backfill/profile-sync/manual by
   `next_run_at`); ③ maintenance pass (fallback poll, heartbeat + lease renew
   + heartbeat-row write, session refresh); ④ sleep 200 ms (busy) / 1 s
   (idle).
6. Shutdown: drain fid queue, close pages, release lease, mark heartbeat
   offline (unchanged shape).

**B. One quantum (any kind):**
governor token (class `job`) → gateway request → classify outcome →
`ok`: transactional persist (§16) → release with kind-specific `next_run_at`
floor; `transient/timeout/http`: existing attempt-counted backoff;
`auth/risk`: **no attempt burned** — release untouched with cooldown, open
breaker, schedule probe.

**C. Realtime message:** Bayeux event → `scheduler.trigger(groupId)` →
`pollLatest` acquires a `latest`-class token (reserved headroom) → persist
with `source='realtime'` (alert-eligible) → alert outbox row (same txn) →
Redis hint → viewer WS.

**D. Viewer "load older" (flag = `commands`):** route inserts
`crawl_commands(kind='fetch-older')` (dedup: unique active index coalesces
double-clicks) → collector claims it next tick → governor token (class
`command`) → `fetchHistoryPage` → transactional persist
(`source='viewer-older'`, non-eligible) + `advanceOldestMid` → command row
`succeeded` + `result_json` → route responds. Deadline exceeded → `expired` /
`504`.
**Deviation note 2026-07-11:** `viewer-older` rows persist **alert-eligible**
and enter the outbox like every other standard source; the notify workstream
(landed after this design) moved alert policy from durable per-source
eligibility to per-rule `ingestSources` filtering (default
`['realtime','latest-poll']`, src/notify/ingest-sources.ts), with sources
operator-selectable per rule in the admin UI. Durable non-eligibility
(`silent-bulk`) remains only for CLI mass imports. Reviewed and accepted
2026-07-11: consistent with catchup/backfill handling; alerting on history
sources is an explicit per-rule opt-in, not a default.

**E. Session failure:** any request classified `auth`/`risk` → breaker opens
→ auth probe → OK: `degraded`, half-open, doubled floors for the cooldown
window → probe fails: `needs-login` persisted, job/command claiming stops
(lease + heartbeat continue so ownership and visibility are retained),
`account-status` event fires → operator re-logs-in (existing headed/
onboarding flow) → next successful probe flips back to `active`.

## 14. Scheduling/queueing strategy

- **Pacing lives in the queue** (`next_run_at`), as today, with per-kind
  floors: backfill/`initial-backfill` → existing `interval_seconds`
  (default 6 s); **catch-up → jittered floor, default uniform 3–8 s** (new
  config `catchupIntervalMsRange`, chosen to match the CLI's human-pacing
  philosophy while staying below backfill's default); `profile-sync` →
  current `SCRAPE_DELAY_MS` equivalent between member claims; manual jobs →
  unchanged.
- **Priority order within a tick:** canceling jobs → commands → catch-up →
  everything else by `created_at` (extends the existing `ORDER BY CASE` in
  `claimDueHistoryJob`). Commands preempt background jobs because a human is
  waiting.
- **Latest/realtime stay event-driven** through LatestScheduler — never
  queued behind backfills; they pass only through the token bucket, which
  reserves headroom for them.
- **Recurring jobs** (profile-sync) re-enqueue themselves on completion with
  `next_run_at = now + PROFILE_SYNC_INTERVAL` (daily default). No cron
  subsystem.
- The token bucket is the **cross-kind backstop**, not the scheduler: with
  floors correctly set it should rarely block; when many concerns fire at
  once it bounds the aggregate.

## 15. Error handling and retry strategy

- **Gateway layer:** every failure classified
  `auth | rate-limit | risk-control | malformed | timeout | http`.
  Classification lives in one function with fixture tests; unknown →
  `malformed`, handled as risk-class (fail-safe: slow down and probe; never
  "exhausted"; never data loss).
- **Job level (unchanged for transient classes):** `timeout/http/malformed`
  → exponential backoff via `next_run_at` (10 s·2ⁿ cap 300 s), max 5
  attempts, then `failed` + `completion_reason='error'`.
- **Account level (new):** `auth`/`risk-control` outcomes do **not** count as
  job attempts. The job is released untouched with
  `next_run_at = now + cooldown`; the breaker opens; the probe adjudicates
  (§13-E). `rate-limit` outcomes halve the bucket refill for a cooldown
  window and count as a normal transient at the job level.
- **Commands:** execution failure → `status='failed'` + error text returned
  to the waiting HTTP request. Collector down → command expires → viewer
  returns `504` with a heartbeat-derived explanation.
- **Realtime path:** unchanged (inner Bayeux reconnect + outer restart loop
  with `expBackoffMs`), except failures also flow into
  `governor.recordOutcome` so a dying session trips the breaker from the
  realtime side too.
- **Granularity trade-off:** the breaker is per-account, not per-group,
  because Weibo risk control acts on the session, not the chat.

## 16. Rate limiting strategy

- **Token bucket per account** in the governor: capacity 3, refill 1 token /
  2 s (defaults; config `weiboRateLimit: { burst, intervalMs }`).
  Acquisition is awaitable with ±20% jitter. Classes:
  `latest` (realtime-triggered polls) > `command` (human waiting) > `job`
  (background); one token of headroom is reserved for `latest`.
- **Every collector request type draws from the same bucket:** history pages,
  latest polls, contacts, group info/members, profile scrapes, fid meta.
- **Cross-process traffic:** after Phase 4, the only remaining external
  Weibo callers are viewer `send-message` and the CLI tool. Send-message
  reports usage via a small repo call (`recordExternalRequest(accountId)`)
  that the governor reads on its heartbeat tick and deducts from the next
  refill window — deliberately approximate; a strict distributed limiter is
  not warranted at this volume. The CLI runs only while it holds the account
  lease (collector not driving that account), so it is exempt by
  construction.
  **Conformance note 2026-07-11:** the `verify-range-cookies` operator tool
  (post-design) initially walked history unleased and unpaced; it now
  acquires the account lease per account (skipping accounts leased
  elsewhere), renews it every page, and paces pages with the CLI's 6–18 s
  human delays — exempt by construction, same as the CLI.
- **Observe-then-enforce rollout:** the governor ships in log-only mode first
  (§20) so real traffic calibrates the defaults before they can throttle
  anything.
- **Pacing floors (§14) remain the primary human-like rhythm**; the bucket
  bounds the *sum* of concurrent activity and gives risk-control episodes a
  single choke point.

## 17. Deduplication strategy

Unchanged mechanisms, restated as invariants the new work must preserve:

- **Messages:** PK `(account_id, group_id, message_id)` + idempotent upsert
  with recall protection; `alert_eligible` only upgrades 0→1.
- **Jobs:** partial unique index on active `(account_id, group_id, job_kind)`
  — automatically covers the new kinds; enqueue APIs stay
  `ON CONFLICT`-safe.
- **Commands (new):** partial unique index on active
  `(account_id, group_id, kind)` — repeated "load older" clicks coalesce onto
  the in-flight command; the route returns the existing command's result.
- **Alerts:** `uq_alert_events_msg`; **push jobs:**
  `uq_push_jobs_alert_rule_target` (downstream, untouched).
- **Fid queue:** keyed dedup with message-id merge (unchanged).

## 18. Persistence strategy

- **One transaction per persisted page** — new `persistPageAtomically` in the
  ingest module wraps: user/message/asset upserts → alert-event inserts (per
  policy) → cursor/session advance (`advanceOldestMid` /
  `updateSessionOldest`). Redis hints publish only after commit. Row-by-row
  upserts remain (simple, idempotent) but inside the txn; pages are ≤ 100
  rows so the lock window is small.
- Failure inside the txn → whole page rolls back and retries via job
  machinery; no partial pages. The matcher's compensating backfill stays as
  defense in depth for pre-existing rows.
- `raw_json` retention, bytea proxy cache, Chromium profiles volume,
  `crawl_state`/`crawl_sessions` semantics: unchanged.

## 19. Observability/logging requirements

- **Heartbeats:** every account worker upserts its `worker_heartbeats` row on
  the existing 30 s cadence (same timer as lease renewal): session status,
  breaker state, rolling per-class outcome counters, last realtime/poll
  timestamps, requests-last-minute. Beat older than 90 s ⇒ worker presumed
  dead (surfaced in the status endpoint).
- **Endpoints:** `/health/live`, `/health/ready` (viewer);
  `GET /api/admin/crawler/status` (auth-gated) joining heartbeats + leases +
  job aggregates (queue depth, oldest due `next_run_at`, failed-in-24 h) +
  command backlog.
- **Compose:** viewer healthcheck on `/health/ready`; collector health is
  heartbeat freshness (no HTTP server added to the collector).
- **Logging:** pino stays; new structured events with account/group/kind
  fields: `governor.breaker_open`, `governor.probe_result`,
  `session.status_changed`, `command.claimed`, `command.finished`. House
  rule: never log cookies/tokens/auth material.
- **Metrics:** kept in-process, flushed into `counters_json` (rolling 1 h):
  requests by outcome class, pages persisted, messages saved, breaker trips,
  command latency. Sufficient for the admin panel; Prometheus export is
  explicitly deferred.

## 20. Backward compatibility considerations

- **HTTP contracts unchanged** (§12); the command-backed routes return the
  same shapes, with `504` as the new failure mode when the collector is
  down — strictly more honest than today's silent staleness.
- **WS/Redis event shapes unchanged**; only additive fields.
- **Config:** `historyScrollPages` deprecated but honored (maps to the
  `initial-backfill` page budget); `--no-history` a warning no-op; all new
  keys optional with safe defaults; `viewerAcquisition` default flipped to
  `'commands'` in Phase 5.
- **DB:** additive-only; an old collector binary still runs against the new
  schema (defaults), enabling stop-old-start-new deploys.
- **CLI:** `npm run history` / `history:full` names and behavior unchanged.
- **Tests:** the 247 existing tests keep passing except the small set each
  phase explicitly lists as characterization updates.

## 21. Migration strategy

1. **Migration first, alone:** ship `0020` with no consumer — zero behavior
   change; exercised automatically by the per-test schema machinery.
2. **Observe-mode governor before enforcement:** the governor lands log-only
   (Phase 2), enforcement flips on by config default one phase later
   (Phase 3), de-risking mis-tuned budgets against a live Weibo session.
3. **Flagged viewer cutover:** `viewerAcquisition: 'direct' | 'commands'`
   defaults `direct` in Phase 4; flip to `commands` + delete the direct path
   in Phase 5 after a soak. This is the only place two implementations
   coexist across a phase boundary — everywhere else, addition and deletion
   happen in the same phase.
4. **Rollback:** each phase is one revertable commit; migration rollback =
   drop the new objects (documented in the migration header). No phase
   mutates or reinterprets existing rows.
5. **Conflicts between current code and this design** are enumerated in
   Appendix B with their safest migration path; implementers must not
   "fix" them opportunistically outside their assigned phase.

## 22. Risks and trade-offs

| Risk / trade-off | Assessment & mitigation |
|---|---|
| Mis-tuned budget starves realtime polls | Observe-mode phase first; reserved `latest` headroom; env overrides for all knobs |
| Error-classification heuristics wrong (Weibo bodies are undocumented) | Fail-safe default (unknown → risk-class = slow down + probe; never data loss, never false "exhausted"); fixtures grown from `captures/`; `malformed` tripwire retained |
| Command round-trip adds ~0.5–2 s to "load older" | Commands preempt jobs; UI already has loading states; flagged rollout with a soak |
| Collector down ⇒ viewer commands fail | Explicit `504` + heartbeat-derived message — better than today's silent stale data |
| Per-page txn enlarges lock window | Pages ≤ 100 rows over disjoint PKs; negligible at this write volume |
| Governor is in-process, not distributed | The account lease already guarantees one runtime per account, making per-process = per-account; approximate accounting covers send-message |
| Cookie-only HTTP transport was considered and rejected as primary | In-page fetch rides the real browser TLS/header/JS fingerprint; a Node fetch fleet is more detectable. Cookie gateway remains for commands executed *by the collector*? No — commands run on the page gateway; the cookie gateway remains only as the tested fallback seam |
| More tables/states to understand | Offset by deleting two whole acquisition paths and one config axis; net conceptual surface shrinks |
| Scope creep into matcher/notify | Hard non-goal (§3); interfaces frozen |

## 23. Phased implementation plan

Six phases; each is one commit/PR, independently revertable, with
`npm test && npm run typecheck` green at every boundary.

- **Phase 0 — Characterization + fixtures (no production changes).** ✅ Landed
  in worktree 2026-07-06; tests/typecheck green, phase commit deferred because
  `.git` is read-only in this sandbox. Pin
  current behavior with tests: catch-up releases `next_run_at = now`;
  startup-pass side effects (incl. `--once`); viewer fetch-older direct
  behavior. Add captured/synthesized Weibo failure fixtures (auth expiry,
  rate-limit, risk-control, genuine empty page) to `src/testing/fake-weibo.ts`.
- **Phase 1 — Migration `0020` + error taxonomy.** ✅ Landed in worktree
  2026-07-06; tests/typecheck green, phase commit deferred because `.git` is
  read-only in this sandbox. Ship schema (§11). Extend
  `WeiboApiError` with the classifier; both gateways route failures through
  it; the quantum treats `auth|risk-control` as non-attempt-burning (release
  with cooldown). No governor yet.
- **Phase 2 — Governor (observe mode) + session state machine +
  heartbeats.** `governor.ts` (bucket + breaker + probe, clock-injected),
  ✅ Landed in worktree 2026-07-06; tests/typecheck green, phase commit
  deferred because `.git` is read-only in this sandbox. Wired under the gateway
  **log-only**; `accounts.session_status`
  persistence; `needs-login` stops job/command claiming and emits
  `account-status`; heartbeat-row writes on the 30 s cadence.
- **Phase 3 — Enforcement + pacing floors + job generalization.** ✅ Landed in
  worktree 2026-07-06; tests/typecheck/compose config green, phase commit
  deferred because `.git` is read-only in this sandbox. Governor
  enforcement on by default; catch-up jittered floor; `initial-backfill` +
  `profile-sync` job kinds with quantum dispatch; **delete** inline startup
  `crawlHistory` and inline profile-sync loops; startup enqueues jobs;
  deprecate `historyScrollPages`/`--no-history`; update compose command.
- **Phase 4 — Crawl commands (flagged) + transactional persist.** ✅ Landed in
  worktree 2026-07-06; tests/typecheck green, phase commit deferred because
  `.git` is read-only in this sandbox.
  `crawl_commands` repo + collector command quantum + viewer routes issue
  commands behind `viewerAcquisition` (default `direct`);
  `persistPageAtomically` adopted by all collector persist paths.
- **Phase 5 — Observability surface + cutover + cleanup.** ✅ Landed in
  worktree 2026-07-06; tests/typecheck/compose config/grep checks green,
  phase commit deferred because `.git` is read-only in this sandbox.
  `/health/live`, `/health/ready`, `GET /api/admin/crawler/status`; compose
  healthchecks; `viewerAcquisition` default flipped to `commands`; direct
  viewer fetch path deleted; direct viewer sends now report external request
  usage for governor accounting; `README.md`/`HISTORY_CRAWLER.md` updated;
  old review docs marked where this work supersedes findings.
  **Post-review note 2026-07-06:** after the direct viewer fetch path was
  removed, the commands-only `viewerAcquisition` config key was also removed
  rather than retained as a dead rollback switch.
  **Completion note 2026-07-11:** the final architecture audit closed the
  remaining governor/state-machine gaps: durable `needs-login`, probe-only
  recovery, rate-limit/degraded pacing, realtime failure accounting,
  profile-sync session-error propagation, atomic startup-session persistence,
  governed fid repair, sanitized transport errors, and rolling one-hour
  crawler metrics. The additive `RealtimeOptions.onFailure` callback plus
  removal of raw handshake/subscribe response bodies from errors are the
  minimum approved exceptions to rule 9 needed to satisfy §15 and the auth
  material rule; Bayeux transport behavior remains unchanged.

  **Approved runtime extension note 2026-08-10:** a malformed runtime probe may
  perform one controlled, startup-style browser refresh (Weibo home → chat URL),
  cookie synchronization, and authenticated primary-profile verification. Message
  acquisition is paused for the duration of that refresh. The recovery is bound to
  an opaque governor token: any concurrent auth or risk outcome invalidates it, so
  a stale profile success cannot manufacture `active`; a failed refresh keeps the
  breaker in its normal exponential cooldown. The independent rate-limit window
  remains effective after a successful session recovery. This is a narrow runtime
  extension of the probe state machine, not a new acquisition path or a change to
  the existing pacing policy.

## 24. Acceptance criteria for each phase

**Phase 0**
- New characterization tests + fixtures committed; production code untouched
  (`git diff` limited to test/fixture files).
- `npm test` and `npm run typecheck` green.

**Phase 1**
- Migration verified additive (runs in the per-test schema machinery;
  defaults leave existing rows behaviorally identical).
- Fixture-driven classifier tests green for all four failure classes + the
  genuine-empty-page case.
- Quantum test proves an `auth` failure does **not** increment `attempts`,
  does not mark the job failed/exhausted, and releases with a future
  `next_run_at`.
- All Phase-0 tests green except the explicitly updated auth-retry
  characterization (listed in the commit message).

**Phase 2**
- Governor unit suite green with injected clock: refill/burst, class
  priority + reserved `latest` headroom, breaker open/half-open/close, probe
  decision matrix, observe-mode passthrough.
- Integration test: scripted auth failure → breaker → probe-fail →
  `needs-login` persisted → the loop stops claiming jobs/commands; probe-ok
  path resumes.
- Heartbeat row updates on cadence in a worker-loop test.
- **No throttling behavior change** — Phase-0 pacing characterizations still
  pass unmodified.

**Phase 3**
- Pacing tests assert released catch-up `next_run_at ≥ floor` (jitter within
  configured range).
- Dispatch tests for `initial-backfill` (honors page budget →
  `completion_reason='page-limit'`) and `profile-sync` (re-enqueues with
  future `next_run_at` on completion).
- `grep` proves inline `crawlHistory` startup pass and inline profile-sync
  loops are gone; `--once` regression test updated to assert enqueue-based
  startup + one latest poll per group.
- `docker compose config` shows the collector command without `--no-history`.

**Phase 4**
- Command repo tests: claim, active-dedup coalescing, expiry.
- End-to-end route test (flag=`commands`): enqueue → fake collector executes
  → HTTP response carries the result; deadline → `504`.
- Flag=`direct`: Phase-0 viewer characterizations pass byte-identical.
- Crash-injection txn test: a throw mid-page leaves zero rows from that page
  (no messages, no alert_events, cursor unchanged).

**Phase 5**
- Status endpoint integration test: auth-gated; returns per-account session/
  breaker/lease/queue/command fields; stale heartbeat reported as offline.
- `/health/live` + `/health/ready` tested (ready fails when DB is down).
- Direct viewer fetch path deleted (grep); full suite + typecheck green.
- Manual smoke checklist executed and pasted into the PR: headed login on one
  account, status endpoint inspection, one forced-cooldown drill (inject an
  auth fixture), one viewer "load older" round-trip.

## 25. GPT/Codex Implementation Prompt

```
Read design.md in the repository root. It is the approved architecture for
the crawler workstream. Your job is implementation, not design.

Binding rules:
1. Follow design.md strictly. Do NOT redesign, rename, re-scope, or "improve"
   the architecture. If a design decision seems wrong or impossible, STOP and
   report the conflict — do not work around it silently.
2. Implement the phases in §23 IN ORDER (0 → 5). Do not start a phase until
   every acceptance criterion in §24 for the previous phase is met. One
   commit (or PR) per phase, message prefixed "crawler-governor phase N:".
3. Phase 0 (characterization tests + fixtures) must be committed and green
   BEFORE any production code changes.
4. After every phase run: npm test && npm run typecheck — both must pass.
   Never weaken or delete an existing test to make a phase pass; the only
   permitted test changes are those each phase's acceptance criteria
   explicitly name.
5. House conventions are mandatory: node:test + createTestDatabase(), fake
   WeiboGateway (no Playwright in unit tests), pino child loggers, .js import
   suffixes, drizzle schema style, additive-only migrations registered in
   drizzle-pg/meta/_journal.json.
6. Zero data loss: no destructive DDL/DML; every migration statement must be
   additive; existing rows must behave identically under the new defaults.
7. Never log or persist cookies, tokens, or other auth material in the new
   code paths (governor, heartbeats, commands, status endpoint).
8. Preserve all existing anti-bot pacing VALUES. This work centralizes where
   pacing lives; it does not retune it. New defaults must match §14/§16.
9. Do not touch: matcher, src/notify/*, telegram/discord workers,
   weibo/realtime.ts internals, normalizer/classifier, frontend components,
   or migrations 0000–0019. The sole approved exception is the additive,
   behavior-neutral `RealtimeOptions.onFailure` callback and removal of raw
   Bayeux response bodies from handshake/subscribe errors, recorded in the
   2026-07-11 Phase-5 completion note and required by §15 plus rule 7.
10. Keep design.md updated: check off each phase in §23 as it lands; record
    any approved deviation inline with a dated note.

At the end of every phase report: each acceptance criterion → pass/fail;
files created/modified/deleted; test counts before/after; and the exact list
of shipped behavior changes (it must match the phase's documented list).
```

---

## Appendix A — Explicit assumptions

1. **Weibo risk control is session-scoped, not group-scoped** — hence
   per-account breaker/budget. If evidence shows per-group throttling, floors
   can move into `payload_json` without schema changes.
2. **Viewer "load older" tolerates ~1–2 s added latency** via the command
   path; the frontend already renders loading states on that route.
3. **Failure fixtures can be captured** from real sessions (the `captures/`
   directory exists for this). Until captured, classification relies on
   documented markers and defaults unknowns to risk-class.
4. **`npm run history` remains an operator tool** that runs only while it
   holds the account lease (collector not driving that account); it is
   exempt from the in-process governor by construction.
5. **Single collector replica** stays the deployment default. Leases make a
   second replica safe; the per-process governor is then still per-account
   because the lease serializes account ownership.
6. The uncommitted `1.png` and the in-flight admin-modal work (`task.md`) are
   unrelated to this workstream and must not be touched.

## Appendix B — Conflicts between current code and this design

| Current code | Conflicts with | Safest migration path |
|---|---|---|
| Catch-up releases `next_run_at = now` (history.ts:299) | §14 pacing floor | Phase 3, only after Phase 0 pins current behavior |
| Inline startup pass + `--no-history` (collector-service.ts:197-208; docker-compose.yml:63) | §9 jobs-only deferred work | Phase 3, addition-then-deletion within one commit |
| Viewer direct Weibo reads (client.ts:50-87) | §6 single acquisition plane | Phase 4 behind `viewerAcquisition` flag; delete in Phase 5 after soak |
| Single `malformed` error code (api.ts:67) | §15 taxonomy | Phase 1; unknown responses keep `malformed` as the fail-safe tripwire |
| Non-transactional page persist (persist.ts; messages.ts) | §18 per-page txn | Phase 4; matcher compensating backfill retained as a net |
| No heartbeats/health anywhere | §19 | Phases 2 + 5, additive only |
| `history_jobs` name vs generalized kinds | §6 item 3 | Keep the name; document the misnomer (renaming a live queue table has cost, no benefit) |

## Appendix C — Quote Link Contract

**Added 2026-08-08.** Quote parsing preserves Weibo's nested reply structure,
while source navigation is available only when persistence can resolve a
deterministic preceding source message in the same account and group. Text
matching uses exact content, with escaped prefix matching only for an explicit
trailing `…`; an explicit quoted sender remains authoritative, and a missing
sender may be filled only from the exact selected source row. Same-second
ordering uses message ID as the tie-breaker. When a source message is itself a
quote envelope, its visible reply text is also a deterministic source match;
the same rules are applied recursively to nested quote nodes, with each child
bounded by its parent's resolved source.

When the exact source row has a stable sender UID but no usable display
nickname, the resolved quote retains that UID as `senderUid`; the Viewer uses
`@UID` as an identity fallback and upgrades to the nickname if a later source
or profile refresh supplies one.

Media placeholder bodies (`图片`, `文件`, `视频`, `链接`, `微博`, `表情`, and
`动画表情`) are an intentional non-linkable case. They must not be matched by
media type or by literal placeholder text, because neither identifies the
original message. Viewer therefore shows a source arrow only for an existing
`quote.messageId`; each nested node may expose its own arrow when its own source
ID exists. Clicking an arrow uses an internal button and reuses the normal
message context-window, smooth-scroll, URL, and highlight path rather than
introducing a second navigation implementation.
