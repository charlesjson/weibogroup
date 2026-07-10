# 2026-07-10 Clock Skew, Catch-Up Gaps, and Timezone Rendering Fix

This document is intended for review by another AI agent or engineer. It summarizes the bug, root cause, implementation strategy, changed areas, verification results, and the specific review questions I would like a reviewer to focus on.

## 1. User-Visible Symptoms

### 1.1 Possible missed messages after Docker restart/shutdown

The user reported that messages between the last shutdown and the next Docker startup appeared to be missing. The concern was that the catch-up crawler did not fully backfill the downtime window.

### 1.2 Telegram notification displayed two different times for the same message

For one message, Telegram showed two different times:

- Outer/header time: `2026/07/10 11:30:42`
- Alert body time: `2026-07-10 03:30:42`

The difference was exactly 8 hours. The user asked that all message times and other displayed times use one consistent timezone.

## 2. Root Cause

### 2.1 Catch-up jobs were vulnerable to process clock skew

The container or Node.js process clock was temporarily around 8 hours ahead. Some code persisted `Date.now()`-derived values into scheduling and lease columns, including:

- `history_jobs.next_run_at`
- `history_jobs.lease_expires_at`
- `crawl_sessions.gap_filled_at`
- account lease expiry fields
- worker heartbeat and external request accounting timestamps

Once those future timestamps were persisted, catch-up jobs or account workers could appear not due yet, or leases could appear unexpired for many hours. That could wedge catch-up work after a restart.

### 2.2 Notification body formatting was hardcoded to UTC

`src/notify/render.ts` previously formatted alert body times using UTC getters such as `getUTCFullYear()` and `getUTCHours()`.

The stored epoch was correct, but the rendered alert body always displayed UTC. In `Asia/Shanghai` or `Asia/Taipei`, this made the alert body 8 hours behind the expected wall-clock time.

### 2.3 Other UTC display and boundary risks

There were additional UTC-style code paths that could still make times inconsistent:

- Bot `/recent` displayed recent push times with `toISOString()`.
- Bot `/status` computed "today" using a UTC day boundary.
- CSV/XLSX message export formatted message times with `toISOString()`.
- The half-month verification script parsed `--from` and `--to` as UTC dates.

## 3. Fix Strategy

### 3.1 No application-level NTP client

The user suggested dynamically syncing time from an NTP server. I did not add an application-level NTP client.

Reasoning:

- NTP/chrony belongs at the host or container runtime layer.
- Adding network-based clock sync inside business logic would add another failure mode.
- The code-level requirement is to prevent one skewed Node.js process clock from corrupting durable scheduler state.

The implemented strategy is:

- Durable scheduling, leases, and heartbeat timestamps use database `now()`.
- In-process timers use monotonic time via `performance.now()`.
- Display, export, command output, and verification date windows use `config.timezone`.

### 3.2 Database time as the durable scheduling source of truth

History jobs, account leases, and heartbeat-style state now use database time:

- DB-side `extract(epoch from now())::int` is used for persisted scheduler/lease timestamps.
- History job release accepts relative delays; the repository computes `next_run_at` from DB time.
- Suspicious future unleased running history jobs can be reclaimed.
- Suspicious future account lease expirations can be stolen, so a future timestamp cannot wedge an account worker indefinitely.

### 3.3 Monotonic time for in-process loops

`src/services/collector-service.ts` now uses `performance.now()` for in-process periodic timing/cooldown logic. This avoids `Date.now()` jumps affecting local loop cadence.

### 3.4 Shared timezone utilities

Added `src/time.ts` with shared helpers:

- `formatZonedDateTime(epochSeconds, timeZone)`
- `dayStartEpoch(day, timeZone)`
- `dayEndEpoch(day, timeZone)`
- `currentDayStartEpoch(timeZone)`

Notification rendering, exports, Bot commands, viewer date filters, and the verification script now reuse the same timezone semantics.

## 4. Main Changed Areas

### 4.1 Catch-up, leases, and durable timestamps

- `src/db/repo/groups.ts`
  - History job timestamps now use DB time.
  - `releaseHistoryJob()` supports relative delay scheduling.
  - `claimDueHistoryJob()` can reclaim unleased running jobs with suspicious future `next_run_at`.
  - Profile-sync and catch-up enqueue/release scheduling also use DB time.

- `src/db/repo/accounts.ts`
  - Account lease acquire/renew uses DB time.
  - Suspicious future lease expiry is stealable.

- `src/db/repo/heartbeats.ts`
  - Worker heartbeats and external viewer request accounting use DB time.

- `src/services/collector/history.ts`
  - History quantum release/retry/profile-sync scheduling passes relative delays.
  - Duration calculations use DB current time.

- `src/services/collector-service.ts`
  - In-process loop timing now uses `performance.now()`.

### 4.2 Consistent timezone rendering

- `src/time.ts`
  - New shared timezone/date helper module.

- `src/notify/render.ts`
  - Telegram and Discord alert body times use `formatZonedDateTime()` instead of UTC getters.

- `src/services/telegram-notifier.ts`
- `src/services/telegram-worker-service.ts`
- `src/services/discord/provider.ts`
- `src/services/discord-worker-service.ts`
- `src/viewer/routes/notify.ts`
  - `config.timezone` is passed through the notification rendering path.

- `src/notify/commands-core.ts`
  - `/recent` displays time in the command scope timezone.
  - `/status` computes the "today" boundary in the command scope timezone.

- `src/viewer/services/common.ts`
  - The previous viewer day-boundary logic was moved into `src/time.ts`.

- `src/viewer/services/export.ts`
- `src/viewer/routes/v1.ts`
- `src/viewer/routes/admin.ts`
  - CSV/XLSX exported message times use the configured timezone.

### 4.3 Half-month verification script

- `src/tools/verify-range-cookies.ts`
  - Uses stored DB cookies through `createCookieWeiboGateway`.
  - Does not launch a browser or take over a Playwright profile.
  - Parses `--from` and `--to` using `config.timezone`.
  - Writes the timezone into the output JSON.
  - Advances the API cursor using `minMessageId`, matching the production history crawler.

## 5. Tests Added or Updated

- `src/services/collector/history.quantum.test.ts`
  - Covers history scheduling when the process wall clock jumps into the future.
  - Verifies scheduling remains based on database time.

- `src/db.test.ts`
  - Covers reclaiming a suspicious future history job.
  - Covers stealing a suspicious future account lease.

- `src/notify/render.test.ts`
  - Covers the user-reported epoch `1783654242`.
  - Asserts `Asia/Shanghai` and `Asia/Taipei` render `2026-07-10 11:30:42`.
  - Explicitly guards against regressing to `2026-07-10 03:30:42`.

- `src/viewer/services/export.test.ts`
  - Covers CSV export time formatting in the configured timezone.

- `src/notify/commands-core.test.ts`
  - Covers `/recent` no longer outputting ISO UTC strings.

## 6. Verification Performed

### 6.1 Local checks

```bash
npm run typecheck
npm test
```

Results:

- `npm run typecheck` passed.
- `npm test` passed: `358` tests.

### 6.2 Docker rebuild and restart

```bash
docker compose build collector viewer telegram-worker discord-worker
docker compose up -d collector viewer telegram-worker discord-worker
```

Observed runtime state:

- `collector` is performing normal latest polls.
- `viewer` is healthy.
- `telegram-worker` poller started.
- `discord-worker` started.

### 6.3 Database state checks

Important catch-up jobs:

```text
280 | catchup | succeeded | target-reached
281 | catchup | succeeded | target-reached
```

Open crawl sessions:

```text
count(*) from crawl_sessions where gap_filled_at is null = 0
```

Remaining queued history jobs:

```text
282 | profile-sync | queued
283 | profile-sync | queued
```

Those are normal periodic profile-sync jobs, not stuck catch-up jobs.

### 6.4 Half-month missing-message verification

Command:

```bash
node --import tsx src/tools/verify-range-cookies.ts --from 2026-06-26 --to 2026-07-10 --page-size 50
```

Output file:

```text
verify-range-2026-06-26-2026-07-10.json
```

Results:

```text
要开心鸭14群:
  DB: 144
  API in range: 143
  missing: 0

茧房建筑师协会:
  DB: 10576
  API in range: 10572
  missing: 0

Total missing: 0
```

Note: `DB count` can be higher than `API in range` because the DB may retain messages that the current Weibo API window no longer returns, including historical, recalled, or boundary messages. The verification target was: "for messages currently visible through the API in the requested date range, are any missing from local storage?" The answer was `0`.

## 7. Specific Review Questions for Another AI

Please focus review on these points:

1. In `src/db/repo/groups.ts`, are there any remaining `Date.now()`-derived durable scheduler fields that should instead use DB time?
2. Is the `claimDueHistoryJob()` reclaim condition for suspicious future running jobs conservative enough, or could it accidentally steal a valid long-running job?
3. In `src/db/repo/accounts.ts`, can the suspicious-future lease stealing logic break the exclusivity guarantee for an actually active worker?
4. Is `src/time.ts` correct for DST-capable IANA timezones? The production target is currently mainly `Asia/Shanghai` / `Asia/Taipei`.
5. Do all Telegram/Discord/template/custom-alert entry points receive `config.timezone`, or is there a missed notification path?
6. Does `src/tools/verify-range-cookies.ts` now match production history-crawler cursor semantics correctly by using `minMessageId`?
7. Should queued `profile-sync` jobs be separated from catch-up/backfill jobs in operational views, so they are not mistaken for stuck catch-up work?

## 8. Remaining Risks and Boundaries

- The application is now robust against a skewed Node.js process clock corrupting persisted scheduler state, but database server time remains the durable source of truth. Host-level NTP/chrony should still be kept healthy.
- The verification script cannot prove whether messages that the current Weibo API no longer returns ever existed. It only proves that the locally stored DB is not missing messages currently visible through the API in the requested date range.
- `task.md` had pre-existing local modifications in the worktree. This bug report does not rely on it as the source of truth; reviewers should inspect the actual code diff and test results.
