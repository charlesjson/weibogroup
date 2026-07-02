# Refactor Plan — Database / Crawler / Code Architecture

**Date:** 2026-07-02 · **Branch:** `dev` · **Baseline:** commit `a47413b` (i18n)
**Prime constraint:** **zero data loss** — every schema change is additive; no destructive
DDL/DML except de-duplicating *active job rows* (progress is preserved on the surviving row's
cursor; message data is never touched).

This plan executes the recommendations of `CRAWLER_ARCHITECTURE_REVIEW.md` §7/§10
(Phase 2 "account runtime" + Phase 3 "data & interface"). The four P0 fixes are already in
the tree; this refactor retires their residuals structurally.

Progress checkboxes below are updated as each step lands, so an interrupted session can
resume exactly where it stopped.

---

## 0. Design decisions (fixed)

| Decision | Choice | Why |
|---|---|---|
| Alert policy storage | `messages.source` + `messages.alert_eligible` set at persist time | Retires the P0-5 recency heuristic (F-A). Existing rows default to `alert_eligible=0` → a matcher backfill can never resurrect old history. |
| History job execution | **Single-page quantum**: claim → one API page → release with `next_run_at` | Retires the P0-2 `onMaintenance` callback threading. No call ever holds the account loop longer than one page. |
| Job ownership | `lease_owner` + `lease_expires_at` on `history_jobs`, validated on claim | Crash recovery via lease expiry replaces `resetRunningJobs()`; groundwork for F1 (multi-collector). |
| Job retries | `attempts`/`max 5` + exponential `next_run_at` backoff | A transient Weibo error no longer terminally fails a deep backfill. |
| Job completion | `completion_reason` (`exhausted` \| `target-reached` \| `page-limit` \| `duration` \| `operator` \| `error`) | UI can explain why a job stopped (review "low priority" item, cheap here). |
| Duplicate active jobs | Partial unique index on active `(account_id, group_id, job_kind)` | Closes the F-DEDUP select-then-insert race at the DB level. |
| Migration ownership | `pg_advisory_lock` around `migrate()` | F6 — four services start concurrently under Compose. |
| Ingestion API | `persistMessages(..., source: IngestSource)` replaces the `notify` boolean | One place (`ALERT_ELIGIBLE_SOURCES`) maps source → policy; callers state facts, not policy. |
| Loop scheduling | Account loop = flat fair scheduler: `quantum → maintenance → short sleep` | History, polling, heartbeat, session refresh, profile sync all get timely turns. |

Because the system is headed for a **server deployment**, Phase E adds the robustness
items the review flags as deployment risks: exclusive account leases (F1), a bounded FID
queue (F-FID), a cheap supervisor reconcile that can't clobber UI toggles (F-SEED), and
Compose shutdown/restart hardening.

**Explicitly out of scope** (unchanged behavior, tracked in the review doc):
F0 viewer auth (deferred by request), F9/F17 Telegram poller/authz,
F11 onboarding swap, F8 media proxy streaming, full FK rollout,
shared frontend contracts package. The uncommitted frontend/i18n working-tree files are
left untouched.

---

## 1. Phase A — Database (migration `0016_ingest_policy_job_leases.sql`)

All statements additive / idempotent-safe on existing data:

- [x] `messages` + `source text NOT NULL DEFAULT 'unknown'`
- [x] `messages` + `alert_eligible integer NOT NULL DEFAULT 0`
- [x] Partial index `idx_messages_alert_eligible ON messages (inserted_at) WHERE alert_eligible = 1` (bounds the matcher's compensating scan)
- [x] `history_jobs` + `lease_owner text`, `lease_expires_at integer`, `next_run_at integer NOT NULL DEFAULT 0`, `attempts integer NOT NULL DEFAULT 0`, `pages_done integer NOT NULL DEFAULT 0`, `completion_reason text`
- [x] Backfill `pages_done` for finished jobs from `fetched_count/request_count` (best effort, display only)
- [x] De-dup active jobs: keep the **newest** active row per `(account_id, group_id, job_kind)`, mark older ones `canceled` with `completion_reason='superseded-duplicate'` (progress lives in messages + surviving cursor — no data loss)
- [x] Partial unique index `uq_history_jobs_active ON history_jobs (account_id, group_id, job_kind) WHERE status IN ('queued','running','canceling')`
- [x] Index `idx_history_jobs_claim ON history_jobs (account_id, status, next_run_at)`
- [x] Register in `drizzle-pg/meta/_journal.json`; mirror columns in `src/db/schema.ts`
- [x] F6: wrap `ChatDatabase.migrate()` in `pg_advisory_lock` on a dedicated key

## 2. Phase B — Ingestion policy (code)

- [x] `src/services/collector/messages.ts`: `persistMessages(db, group, msgs, fidQueue, source)`
      with `type IngestSource = 'realtime' | 'latest-poll' | 'fallback-timer' | 'startup' | 'catchup' | 'backfill' | 'manual-history'`;
      `ALERT_ELIGIBLE_SOURCES = {realtime, latest-poll, fallback-timer}`; boolean param removed
- [x] Thread `source` → `persistBatch` → `upsertMessage`: sets `source`, `alert_eligible` on
      insert; `alert_eligible` is **sticky upward** on conflict (never downgraded)
- [x] Callers updated: `pollLatest` (passes its trigger reason), history paths pass
      `'startup' | 'catchup' | 'backfill' | 'manual-history'`; viewer sync/fetch-older paths pass explicit sources (non-eligible, matching today's behavior)
- [x] `backfillAlertEventsFromMessages`: filter `m.alert_eligible = 1`; wall-clock recency
      becomes a scan bound only (default raised, env kept)
- [x] Tests: `telegram-pipeline.test.ts` updated for eligibility; new policy tests (backfill
      source produces no alert events; realtime does; matcher backfill ignores non-eligible)

## 3. Phase C — Crawler: single-page quantum + leases

- [x] `GroupsRepo.claimDueHistoryJob(accountId, owner, leaseSeconds)` — atomic
      `FOR UPDATE SKIP LOCKED` claim of `status IN ('queued','running','canceling') AND next_run_at <= now AND lease free/expired`; sets lease, `started_at = coalesce(...)`
- [x] `GroupsRepo.releaseHistoryJob(id, owner, {nextRunAt, cursorMid, fetchedCount, savedCount, pagesDone, attempts})` — owner-checked, clears lease
- [x] `completeHistoryJob` / `failHistoryJob` / `markHistoryJobCanceled` gain `completion_reason` + owner check; `failHistoryJob` becomes retry-aware (backoff release until `attempts >= 5`)
- [x] Delete `resetRunningJobs` (lease expiry supersedes it); update `db.test.ts`
- [x] Rewrite `processHistoryJobs` → `runHistoryJobQuantum(ctx)` in `src/services/collector/history.ts`:
      one claim, one page, one release; terminal transitions with `completion_reason`;
      no `onMaintenance` callback, no in-loop sleeps (`waitForHistoryJobInterval` deleted)
- [x] `HistoryQuantumContext` object replaces the 9 positional params
- [x] `collector-service.ts` loop: `quantum → runMaintenance → sleep(idle ? 1s : 200ms)`;
      remove `resetRunningJobs` call and `onMaintenance` threading
- [x] `mapHistoryJobRow` + `HistoryJobRecord` extended (`nextRunAt`, `attempts`, `pagesDone`, `completionReason`, `leaseOwner`, `leaseExpiresAt`)
- [x] Realtime/UI events unchanged in shape; `history-job-updated` still fired on claim-start, page progress, terminal

## 3a. Phase C2 — Decoupling (low coupling for server operation)

- [x] **`WeiboGateway` interface** (`src/weibo/gateway.ts`): wraps `queryGroupMessages` so
      crawler logic (history quantum, latest poll) depends on a narrow typed interface
      instead of a raw Playwright `Page`. The Playwright-backed implementation is created
      once per account worker; tests can inject a fake without a browser.
- [x] **Context objects instead of parameter fan-out:** `HistoryQuantumContext` and the
      account-worker deps travel as one typed object; no function takes 8+ positionals.
- [x] **Capability-narrowed DB access for the crawler:** the history/ingest modules accept
      `Pick<ChatDatabase, 'groups' | 'messages' | 'alerts'>`-style types rather than the
      whole `ChatDatabase`, shrinking the blast radius of repo changes.

## 3b. Phase E — Server robustness (crawler hardening)

- [x] **F1 account lease:** new table `account_leases (account_id PK, owner, expires_at)`
      (in migration `0016`). `runAccountWorker` acquires before launching Chromium, renews
      in maintenance (heartbeat cadence), releases in `finally`. A second collector process
      (or a stale duplicate after a rolling deploy) skips the account instead of corrupting
      the profile / double-crawling.
- [x] **F-FID bounded queue:** `fid-queue.ts` gains a pending cap (default 500), per-fid
      dedup, drop-oldest + warn on overflow, and a shutdown signal so `drain()` cannot
      block collector shutdown indefinitely.
- [x] **F-SEED cheap reconcile:** seed YAML accounts **once at startup**; the 15 s
      supervisor tick uses a new lightweight `listEnabledRuntimeAccounts()` (no
      group/message count joins), so a UI "disable" is never overwritten by config re-seed.
- [x] **F5 always-on reconcile:** the viewer runs its DB polling reconcile at a low rate
      **even when Redis is connected** (Redis stays the low-latency hint). A mid-run Redis
      drop no longer freezes realtime updates or the account-offline watchdog.
- [x] **Compose hardening:** `stop_grace_period: 35s` for the collector (in-code drain is
      25 s; Docker default 10 s SIGKILLs mid-drain), `restart: unless-stopped` everywhere,
      and PG healthcheck-gated `depends_on` (already present — verify).

## 4. Phase D — Verification & docs

- [x] `tsc --noEmit` clean (backend + frontend)
- [x] `npm test` green (206 tests after refactor, was 202 at baseline; +policy/lease coverage, includes migration 0016 exercised per test schema)
- [x] Migration dry-read: re-verify every `0016` statement is additive; confirm defaults on existing rows (`alert_eligible=0`, `next_run_at=0` → immediately claimable, resuming exactly like today's `resetRunningJobs`)
- [x] Update `README.md` (job model, ingestion sources) and tick the corresponding items in `CRAWLER_ARCHITECTURE_REVIEW.md` §10
- [ ] Suggested commit sequence: A → B → C+D (working tree left uncommitted for user review; commit when approved)

---

## 5. No-data-loss argument (for review)

1. **Messages/users/assets/profiles:** untouched by DDL except two new defaulted columns on
   `messages`; the upsert continues to be idempotent on `(account_id, group_id, message_id)`.
2. **Existing history jobs:** gain scheduling columns with defaults that reproduce current
   behavior (`next_run_at=0` = due now; `attempts=0`). Running jobs at upgrade time hold no
   lease → immediately reclaimable, same effect as today's `resetRunningJobs` on restart.
   Their cursor (`cursor_mid`) is preserved, so crawls resume at the same position.
3. **Duplicate-active cleanup** cancels *redundant queue rows only*; every persisted message
   stays; the surviving job's cursor continues from the DB's true oldest message anyway
   (`processHistoryJobs` already recomputes the cursor from `messages` on claim).
4. **Alert events:** existing rows untouched. Old messages become permanently non-eligible
   (`alert_eligible=0`) — this is the *intended* semantics (never alert on history) and
   cannot delete anything, only prevent future spurious inserts.
5. **Rollback:** the migration can be reverted by dropping the new columns/indexes; no
   existing column is modified, renamed, or dropped.

---

## 6. Phase F — Frontend structure (added 2026-07-02, after backend phases landed)

Goals: clear module boundaries (no reaching into backend internals), locale data out of
code, one typed API surface, and no 500–1000-line components. Pure restructuring — no
behavior change; verified by `tsc -p frontend` + `vite build`.

- [ ] **F-CONTRACTS — one import surface for backend code.** Frontend files import backend
      wire types only via `frontend/src/types.ts`, and `resolveChatTarget` via a re-export
      shim `frontend/src/utils/telegram.ts`. Add `@backend/*` tsconfig+vite alias pointing
      at `../src/*`; only those two boundary files may use it (documented in both).
- [ ] **F-I18N — split locale data from setup.** `frontend/src/i18n.ts` →
      `frontend/src/i18n/index.ts` (setup/persistence) + `frontend/src/i18n/locales/zh-CN.ts`
      + `frontend/src/i18n/locales/en.ts`. Import path `./i18n` unchanged for callers.
- [ ] **F-API — typed API client layer.** New `frontend/src/api/` modules (`viewer.ts`,
      `admin.ts`, `telegram.ts`, `jobs.ts`) own every endpoint URL + request/response type;
      components stop building `/api/...` strings inline. `utils/api.ts` (fetchJson) stays
      the transport.
- [ ] **F-TELEGRAM — split `admin/TelegramConfig.vue` (1026 lines).** New
      `frontend/src/admin/telegram/`: `model.ts` (entry types + parse/compose/summarize
      helpers), `BotCard.vue` (per-bot card incl. admin-chat-ids + routes list),
      `BotForm.vue`, `RouteForm.vue`, `DeliveryLog.vue`; `TelegramConfig.vue` remains the
      orchestrator (load state + wiring).
- [ ] **F-JOBS — split `admin/JobsLog.vue` (505 lines).** `admin/jobs/BackfillForm.vue`
      (create-backfill controls) + `admin/jobs/JobsTable.vue` (rows/pagination/stop);
      `JobsLog.vue` orchestrates polling + filters.
- [ ] **F-ASSETS — extract pure logic from `viewer/AssetRenderer.vue` (532 lines).**
      Classification/URL helpers + `processed` pipeline → `viewer/asset-model.ts` (pure,
      unit-testable); the component keeps rendering only.
- [ ] **F-VERIFY — `tsc -p frontend` clean, `vite build` green, both HTML entries render.**
      Commit as `refactor(frontend): ...` split by the steps above.

---

## R. UI reskin — 方案 D「Reading Room」(2026-07-02)

Port the approved paper/ink/cinnabar design study (`frontend/design-d.html`,
`frontend/design-d-admin.html`) into the production Vue app. Token-first: the palette
swap happens in `style.css` `@theme`; component edits are limited to typography,
structure (full-bleed panels, ink rail), and hardcoded-color cleanup.

- [x] **R1 — tokens.** `style.css`: Reading Room palette (light + warm-dark variant),
      serif/mono font vars, flat paper body bg, flatter radii/shadows, serif `h1`.
- [x] **R2 — viewer shell.** `ViewerApp.vue` full-bleed grid (no floating cards);
      `AccountRail.vue` → dark ink column with cinnabar active marker.
- [x] **R3 — viewer chrome.** `TopBar.vue` editorial header (serif title, mono meta,
      ink filter-pill nav); `GroupColumn.vue` hairline rows + cinnabar inset active.
- [x] **R4 — reading surface.** `MessageItem/SystemMessage/MessageList/Composer`:
      13.5px/1.8 body, mono timestamps, warm highlight wash, ink send button.
- [x] **R5 — admin.** `AdminApp.vue`: paper topbar with serif h1 + divided metrics strip,
      ink nav sidebar with cinnabar inset active.
- [x] **R6 — color sweep.** Replace hardcoded greens/whites in `AddAccountModal`,
      `JobsTable`, `GroupMembersPanel`, `AssetRenderer`, `SearchBox` et al with tokens.
- [x] **R7 — verify.** `vue-tsc` + `vite build` green; screenshot viewer & admin in
      light + dark; no functional changes.
