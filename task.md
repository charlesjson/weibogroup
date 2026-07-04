# Crawler Refactor Plan (planning only — no code changed yet)

> **File note:** the previous `task.md` (notification-system plan, all phases
> completed 2026-07-04) is preserved as `task.notify.md`. Analysis anchors below
> are against commit `2c96af3`; the notification work sits uncommitted on top of
> it but touches none of the crawler files referenced here (verified by
> `git status` over the crawler paths).

## 1. Current architecture summary

Process entry: `src/app/collector.ts` → `startCollector()` in
`src/services/collector-service.ts`.

```
startCollector (collector-service.ts:189)
 ├─ --once: sequential runAccountWorker per account (collector-service.ts:222)
 └─ persistent: AccountSupervisor (collector/supervisor.ts)
     ├─ reconcile every 15 s against enabled accounts in DB
     ├─ per-account crash-recovery restart loop (keyed by immutable configId)
     └─ onboarding loop (collector/onboarding.ts) drives QR/SMS login sessions

runAccountWorker (collector-service.ts:27)
 ├─ account lease (F1) — acquire/renew/release via db.accounts, TTL 120 s
 ├─ launch persistent Chromium profile (weibo/browser.ts), waitForLogin (collector/session.ts:130)
 ├─ cookie sync + profile sync + contact-group sync (session.ts / accounts.ts)
 ├─ WeiboGateway = narrow transport over in-page fetch (weibo/gateway.ts, weibo/api.ts)
 ├─ LatestScheduler (collector/latest-scheduler.ts) — per-group dedup (running/pending sets)
 ├─ startup: initSessionAndQueueGapFills + crawlHistory per group (collector/history.ts:34,60)
 ├─ realtime page: runRealtimeWorker (collector/realtime-worker.ts) → Bayeux long-poll
 │   (weibo/realtime.ts) → scheduler.trigger(groupId)
 └─ flat fair loop: one history-job page quantum (history.ts:153) + maintenance pass
     (fallback poll / heartbeat+lease renew / session refresh / profile sync) + short sleep
```

**Data flow (ingest):** every write path funnels into
`persistBatch` (`weibo/persist.ts:52`): normalize (`weibo/normalizer.ts`) →
classify → upsert user/message/assets → collect fids → ID aggregates.
`persistMessages` (`collector/messages.ts:32`) wraps it with the ingest-source →
alert-eligibility policy (only `realtime` / `latest-poll` may raise alerts) and
writes `alert_events` outbox rows consumed by the matcher service.

**History/backfill:** DB-backed job queue (`claimDueHistoryJob` with lease +
`next_run_at` pacing, retry backoff 10 s·2ⁿ capped 300 s, max 5 attempts,
operator cancel, duration budget). Sessions + gap detection
(`createSession`/`findGaps`/`sealGap`) drive catch-up jobs.

**fid enrichment:** bounded load-shedding queue, concurrency 2
(`collector/fid-queue.ts`).

**Other ingest paths (outside the collector):**
- Viewer: `viewer/services/weibo/client.ts` — its own raw `fetch` transport
  using cookies stored in DB (`syncLatestGroupMessages`, `fetchOlderGroupMessages`,
  send-message).
- CLI tools: `tools/history-crawl.ts` (npm `history`) and
  `tools/history-crawler.ts` (npm `history:full`) — two standalone slow
  backfill crawlers launching their own browser on the account's profile dir.

**Error handling:** `weibo/api.ts:56` defines typed `WeiboApiError`;
`queryGroupMessages` (api.ts:93) throws `malformed` when a 200 response lacks a
`messages` array (auth expiry / rate limit / risk control) so job paths retry
instead of self-sealing as "exhausted" (the P0-4 fix). Long-running loops
swallow maintenance errors with `.catch(() => undefined)` by design.

**Logging/notification:** pino child loggers per module/account/group; events
published on the event bus (`account-status`, `group-updated`,
`history-job-updated`); Telegram/Discord alerting is downstream via
`alert_events` (not part of the crawler).

## 2. Identified problems

Severity: 🔴 bug / correctness · 🟠 duplication & drift · 🟡 hygiene.

| # | Problem | Anchors |
|---|---------|---------|
| P1 🔴 | **`--once` mode is dead.** `startCollector` passes `() => true` as `shouldStop` (`collector-service.ts:229`), so `runAccountWorker` returns at the first `if (shouldStop()) return` (`collector-service.ts:85`) — before any history crawl, latest poll, or profile sync. `npm run collector:once` / `collector:latest` / `scrape:once` only log in and sync the group list. | collector-service.ts:85,229 |
| P2 🟠 | **Two ~330-line near-duplicate CLI crawlers.** `tools/history-crawl.ts` and `tools/history-crawler.ts` are diverged copies: different cursor-resume semantics (oldest message vs `state.oldestMid`), different session bootstrap (chat SPA + DB-cookie injection + auth probe vs `robots.txt` origin only), duplicated arg parsing, pacing, empty-page-retry, backoff. Both are wired in `package.json` (`history`, `history:full`). Fixes land in one and not the other. | tools/history-crawl.ts, tools/history-crawler.ts, package.json:11-12 |
| P3 🔴 | **Dead error-handling branches in both tools.** Each checks `if (!Array.isArray(result.messages))` *after* `queryGroupMessages`, but api.ts:99 now throws `WeiboApiError` in exactly that case — the branch is unreachable. The intended "session expired — log in and stop" fast path never runs; auth failures instead burn 5 generic retries (up to ~90 s each) before dying with a misleading message. | history-crawl.ts:236-242, history-crawler.ts:223-231, api.ts:93-106 |
| P4 🔴 | **Viewer ingest still has the pre-P0-4 bug.** `viewer/services/weibo/client.ts` bypasses `WeiboGateway`/`queryGroupMessages` with its own fetch: a missing `messages` array (auth expiry) is coerced to `[]` (client.ts:51,69), so `fetchOlderGroupMessages` returns `exhausted: true` on auth failure and `syncLatest` silently no-ops. It also writes `crawl_state.oldestMid` (client.ts:76) — state the collector's jobs treat as theirs. | viewer/services/weibo/client.ts:48-87 |
| P5 🟠 | **Four backward-crawl implementations.** Startup `crawlHistory` (history.ts:34), job quantum (history.ts:153), the two CLI tools, and viewer `fetchOlderGroupMessages` each reimplement the walk-back loop. The "empty page → retry once with count=30" heuristic exists in three places (history.ts:247, history-crawl.ts:256, history-crawler.ts:245) with different pacing; the stale-cursor clamp exists only in the quantum (history.ts:233). | see anchors |
| P6 🔴 | **CLI tools bypass the account lease (F1).** Both launch a Chromium context on the same `profileDir` a running collector may hold (history-crawl.ts:164, history-crawler.ts:211) — precisely the profile-corruption / double-crawl scenario the lease was introduced to prevent (collector-service.ts:41-49). | history-crawl.ts:164, history-crawler.ts:211 |
| P7 🟠 | **`crawl_state.oldestMid` has five writers and no owner.** Startup crawl, job quantum, viewer, and both tools all write it; concurrent writers can move the cursor in opposite directions (viewer "fetch older" clicked during a backfill job, or a CLI run beside the collector). There is no monotonicity guard in `updateState`. | history.ts:56,288; client.ts:76; history-crawl.ts:294-298; history-crawler.ts:293-299 |
| P8 🟡 | **`account.id` mutated in place after login.** The supervisor/lease already work around it by keying on `configId` (supervisor.ts:37-42), but the mutable shared `RuntimeAccount` remains a trap (restart loop reuses the mutated object). | collector-service.ts:61-64 |
| P9 🟡 | **`lastPollAt` written by non-poll paths.** `persistMessages` stamps `lastPollAt` on every batch, including backfill/catch-up pages (messages.ts:51-53), so a deep backfill masquerades as recent polling in state/UI. | collector/messages.ts:51 |
| P10 🟡 | **Scattered micro-duplication.** `randomInt`/`randInt` ×3 (session.ts:14, history-crawl.ts:41, history-crawler.ts:65); two hand-rolled interruptible sleeps in the tools duplicating `sleepInterruptibly`; four unrelated backoff formulas (realtime-worker.ts:41, realtime.ts:143, history.ts:30, tools' `15_000·n`). | see anchors |
| P11 🟡 | **N+1 in the hot loop.** Every job quantum loads *all* groups to resolve one group name (history.ts:175). | history.ts:175 |
| P12 🟠 | **Test coverage stops at pure helpers.** Tested: message-id, persistBatch, urls, realtime backoff math, session text predicates, 6 history helpers. Untested: `runHistoryJobQuantum` end-to-end (claim → page → release/fail), LatestScheduler dedup/pending semantics, fid-queue shedding/drain, supervisor reconcile/restart, ingest alert-policy matrix, viewer sync/older, both CLI tools, realtime-worker restart loop. The riskiest code has no safety net. | src/**/*.test.ts |
| P13 🟡 | **Realtime retry logic split across two loops.** `runRealtimeWorker` (outer restart + its own failure counter/backoff) and `runRealtimeListener` (inner reconnect + separate counters + page recovery) overlap; behavior on "recovery failed" vs "listener exited" is easy to change in one place and not the other. | realtime-worker.ts:16-48, realtime.ts:246-332 |
| P14 🟡 | **Onboarding can delete a live profile dir.** Re-onboarding an existing account `rm -rf`s and renames over `profiles/<uid>` (onboarding.ts:113-115) while a worker may hold that Chromium profile open (lease is keyed per account but onboarding doesn't check it). | collector/onboarding.ts:113-115 |

## 3. Refactor goals

1. **One history-walk core** shared by startup crawl, job quantum, CLI tool,
   and viewer "fetch older" — the count-30 retry, exhaustion detection, and
   cursor advance live in exactly one place.
2. **One transport contract**: everything that talks to `query_messages` goes
   through `WeiboGateway` (page-backed or cookie-backed) and sees
   `WeiboApiError` — auth expiry is never "exhausted".
3. **Single cursor owner**: `crawl_state.oldestMid` writes go through one repo
   function with a monotonic-min guard and an explicit-reset escape hatch.
4. **One CLI crawler**, lease-aware, replacing the duplicate pair.
5. **Fix `--once`** to actually perform one collection pass.
6. **Characterization tests first** so every consolidation step is provably
   behavior-preserving.

## 4. Non-goals

- No redesign of the supervisor / lease / job-queue architecture — it is sound
  and recently hardened; we build on it.
- No change to the DB schema or the notify/matcher pipeline (a separate plan is
  mid-flight in `task.md`).
- No new alerting behavior: the `IngestSource` → alert-eligibility policy stays
  byte-identical.
- No anti-bot pacing changes (delays, rest breaks, session-refresh browsing).
- No frontend/viewer UI changes beyond error propagation.

## 5. Proposed target architecture (incremental, not a rewrite)

```
src/weibo/
  gateway.ts        WeiboGateway + createPageWeiboGateway + NEW createCookieWeiboGateway
  history-walk.ts   NEW: fetchHistoryPage(gateway, groupId, cursor, count)
                    → { messages, oldestMid, exhausted } with the count-30 retry inside
  api.ts, persist.ts, normalizer.ts, realtime.ts   (unchanged shape)
src/services/collector/
  history.ts        crawlHistory + quantum now call history-walk; cursor writes via
                    db.groups.advanceOldestMid (monotonic)
  ...               (unchanged shape)
src/tools/
  history-crawl.ts  the ONE CLI crawler (lease-aware, gateway-based);
                    history-crawler.ts deleted, npm alias kept
src/viewer/services/weibo/
  client.ts         uses createCookieWeiboGateway for reads; WeiboApiError surfaces
                    as 401-style errors, never "exhausted"
src/utils/
  backoff.ts        NEW: expBackoffMs(base, attempt, cap) — used by realtime,
                    history retry, tools
  random.ts         NEW: randInt (single copy)
```

Ownership rules after refactor:
- `crawl_state.oldestMid`: written only via `advanceOldestMid` (min-guarded);
  callers: history-walk consumers. Viewer keeps *reading* it.
- `lastPollAt`: written only by poll-source ingests (P9).
- Account identity: `RuntimeAccount.id` becomes read-mostly; the post-login UID
  is returned, not mutated in (P8) — supervisor API unchanged.

## 6. Affected files

| Area | Files |
|------|-------|
| New | `src/weibo/history-walk.ts`, `src/utils/backoff.ts`, `src/utils/random.ts`, tests |
| Modified | `src/weibo/gateway.ts`, `src/services/collector/history.ts`, `src/services/collector/messages.ts`, `src/services/collector-service.ts`, `src/services/collector/session.ts`, `src/viewer/services/weibo/client.ts`, `src/tools/history-crawl.ts`, `src/db/repo/*groups*` (advanceOldestMid), `package.json` |
| Deleted | `src/tools/history-crawler.ts` |
| Untouched | supervisor, fid-queue, onboarding (except P14 guard), realtime internals, normalizer/classifier/persist, notify/matcher pipeline |

## 7. Phased implementation checklist

### Phase 0 — Characterization tests (no production code changes)
- [x] 0.1 Fake `WeiboGateway` test double (scripted pages, malformed responses, errors).
- [x] 0.2 `runHistoryJobQuantum` tests via `createTestDatabase()`: claim→page→release, retry backoff, max-attempts failure, cancel, catch-up target-reached + gap seal, count-30 retry, stale-cursor clamp.
- [x] 0.3 `LatestScheduler` tests: dedup while running, pending re-run, triggerAll refresh.
- [x] 0.4 `fid-queue` tests: dedup/merge, cap shedding, drain deadline.
- [x] 0.5 Ingest policy matrix test: every `IngestSource` → expected `alertEligible` + outbox rows.
- [x] 0.6 Viewer client tests capturing *current* behavior (including the P4 bug, marked as such).

### Phase 1 — Shared primitives (pure moves, behavior identical)
- [x] 1.1 `src/utils/random.ts` (`randInt`), `src/utils/backoff.ts` (`expBackoffMs`); replace the 3 rand copies and 4 inline backoff formulas; delete tool-local sleep loops in favor of `sleepInterruptibly`.
- [x] 1.2 `src/weibo/history-walk.ts`: `fetchHistoryPage` with the count-30 retry; adopt in `runHistoryJobQuantum` + `crawlHistory` (assert parity with Phase 0 tests).
  Phase-1 note: `crawlHistory` now calls the shared helper with its retry count pinned to the existing page size, so startup empty-page behavior remains unchanged until a later explicitly-approved behavior change.

### Phase 2 — One transport, honest errors
- [x] 2.1 `createCookieWeiboGateway(db, accountId)` in `weibo/gateway.ts` reusing the viewer's cookie-header logic; validates like `queryGroupMessages` (throws `WeiboApiError`).
- [x] 2.2 Viewer `syncLatest`/`fetchOlder` use it; auth failure → thrown error → HTTP error response, never `exhausted: true`. Update Phase-0 characterization tests to the *fixed* behavior (documented change).
- [x] 2.3 Tools: delete dead `!Array.isArray` branches; catch `WeiboApiError('malformed')` → print login instructions and exit(2) immediately.

### Phase 3 — One CLI crawler
- [x] 3.1 Merge the two tools into `tools/history-crawl.ts` (keep: DB-cookie injection + auth probe from history-crawl, `state.oldestMid` resume + sample logging from history-crawler; build on history-walk).
- [ ] 3.2 Acquire the account lease before launching the browser; refuse with a clear message if the collector holds it (env override `--steal-lease` deliberately NOT provided).
  Deferred by the top-level execution rule that the shipped behavior changes must remain exactly the allowed five; lease refusal would add a sixth observable change.
- [x] 3.3 Delete `tools/history-crawler.ts`; point both npm scripts (`history`, `history:full`) at the survivor; update HISTORY_CRAWLER.md.

### Phase 4 — State ownership fixes
- [x] 4.1 `advanceOldestMid(accountId, groupId, mid)` repo method: only moves the cursor toward older (min); explicit `resetCrawlCursor` for operator resets. Migrate all 5 writers.
- [x] 4.2 `lastPollAt` stamped only for `realtime`/`latest-poll` sources (P9).
- [x] 4.3 Fix `--once` (P1): pass a real stop signal; one full pass = startup sync + gap-fill init + history crawl (bounded by `historyScrollPages`) + one `pollLatest` per group, then return. Add a regression test with fake gateway.
- [x] 4.4 Stop mutating `account.id` (P8): `syncAccountProfile` returns the UID; worker uses a local `effectiveId`; supervisor untouched.

### Phase 5 — Hygiene (each independently droppable)
- [x] 5.1 Resolve group name via a single `getGroup(accountId, groupId)` lookup in the quantum (P11).
- [x] 5.2 Consolidate realtime restart policy: outer worker delegates backoff to `expBackoffMs`; document which loop owns reconnect vs page recovery (P13).
- [ ] 5.3 Onboarding guard (P14): skip the `rm`/`rename` swap if the target account's lease is currently held; mark session failed with a clear message instead.
  Deferred by the top-level execution rule that the shipped behavior changes must remain exactly the allowed five; failing onboarding while a lease is held would add a sixth observable change.

## 8. Testing strategy

- Framework: `node:test` + `createTestDatabase()` (existing house pattern),
  `npm test` (serial, dot reporter) + `npm run typecheck` after every phase.
- Phase 0 tests are the contract: Phases 1–3 must pass them **unchanged**
  (except the two explicitly documented behavior fixes: P3 fast-exit and P4
  viewer auth errors, whose tests are updated in the same commit as the fix).
- New seams (history-walk, cookie gateway, backoff) get direct unit tests with
  the fake gateway; no Playwright/browser needed anywhere in the suite.
- Manual smoke after Phase 3/4 (operator step, documented in PR): `npm run
  collector:once` against a scratch DB; one CLI crawl page against a test
  group; viewer "load older" with expired cookies shows an auth error.

## 9. Rollback / risk notes

- Every phase is an independent, behavior-preserving commit; revert any single
  phase without touching the others. Phases 0–1 are pure additions/moves.
- **Riskiest items:** 4.1 (a min-guard could block a legitimate operator cursor
  reset — mitigated by the explicit `resetCrawlCursor` path) and 4.3 (`--once`
  is currently a no-op, so *any* fix changes observable behavior; the chosen
  semantics are an assumption, see below).
- Tool deletion (3.3) keeps both npm script names, so operator muscle memory
  and cron entries keep working.
- The Weibo API itself is unversioned/undocumented; the fake-gateway tests
  encode our current assumptions, and `WeiboApiError('malformed')` remains the
  tripwire when Weibo changes shape.
- The notification-system changes (see `task.notify.md`) are complete but
  uncommitted in the working tree; commit or land them before starting this
  plan, and re-run the ingest policy matrix test after any merge — 
  `src/services/collector/messages.ts` (alert outbox) is shared ground.

## 10. Assumptions (made per instruction, flag if wrong)

1. **`--once` is supposed to collect** (login → sync → history pages →one
   latest poll → exit); the script names `collector:latest`/`scrape:once`
   support this. If it was intentionally reduced to "login/session refresh
   only", change 4.3 to just document that and rename the scripts.
2. **`tools/history-crawl.ts` is the keeper** (it has the newer DB-cookie
   bootstrap and auth probe); `history-crawler.ts`'s better resume semantics
   and sample logging are folded in rather than kept as a second binary.
3. Viewer "fetch older" returning an HTTP error (instead of a silent
   `exhausted`) on expired cookies is acceptable UX — the frontend already
   displays thrown route errors.
4. No second consumer of `crawl_state.lastPollAt` depends on backfills
   refreshing it (grep found only UI/status readers).

## 11. Codex/GPT execution prompt

```
Read task.md in the repo root (this crawler refactor plan). Execute Phases 0–5
in order. The design decisions are final — do not re-evaluate them.

Rules:
- Phase 0 (characterization tests) must be committed and fully green before any
  production code changes. Run: npm test && npm run typecheck.
- Phases 1–3 must not change observable behavior except the two documented
  fixes (§7 items 2.2 and 2.3); the Phase 0 tests are the contract — if one
  must change outside those two items, stop and report instead of adapting it.
- Follow house conventions: node:test + createTestDatabase(), pino child
  loggers, no Playwright types in pure logic modules (keep the WeiboGateway
  boundary), .js import suffixes, existing schema style for any repo methods.
- Never log cookies, tokens, or auth material (mind syncAccountCookies paths).
- Preserve all anti-bot pacing values exactly.
- Check off items in task.md as you complete them; if you must deviate, amend
  the plan section and note why.
- Commit per phase with a summary of tests run and their pass/fail counts.

Report at the end: completed/incomplete items per phase, files
created/modified/deleted per item, final test output, behavior changes shipped
(must be exactly: --once fix, viewer auth errors, tool fast-exit, cursor
monotonic guard, lastPollAt sources), and any deviations.
```
