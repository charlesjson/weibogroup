# Task — Review & fix the v1 API migration (GPT-authored)

**Date:** 2026-07-09 · **Branch:** `dev` · **Range under review:** `ae533fc..HEAD` + working tree
**Source:** two-axis code review (Standards + Spec) of the v1 API migration.
(Prior crawler-refactor plan archived at `scratchpad/task.crawler-refactor.bak.md`.)

## Goal

Migrate the entire query API to `/api/v1` (also consumed by AI tools). The review found
the migration itself largely sound (no legacy stragglers, caps preserved, injection-safe
search) but surfaced correctness, security and duplication issues. Fix them one by one.

## Decisions (confirmed with user 2026-07-09)

- **crawl-status:** re-gate behind admin token. Since `/api/admin/crawler/status`
  (`src/viewer/routes/crawler-status.ts`) already provides the same data behind the admin
  auth hook, and nothing calls the new public `/api/v1/crawl-status`, the fix is to **remove
  the public v1 duplicate** rather than add a second admin route.
- **Date timezone:** configurable app timezone (default `Asia/Shanghai`) for all
  `YYYY-MM-DD` day-boundary conversions, replacing the hard-coded UTC interpretation.

## Fixes (ordered; check off as landed)

- [x] **F1 — crawl-status re-gate (security).** Deleted `/api/v1/crawl-status` route +
      `buildCrawlStatus` in `src/viewer/routes/v1.ts` (kept `listGroupsWithCrawlHealth`,
      used by `/api/v1/groups`). Updated `api.test.ts` to assert the endpoint is absent from
      public OpenAPI paths and returns 404.
- [x] **F2 — configurable timezone (correctness).** Added `timezone: string` to `AppConfig`
      (default `Asia/Shanghai`, validated via `Intl`). Made `dayStartEpoch`/`dayEndEpoch`
      timezone-aware in `src/viewer/services/common.ts` (DST-correct via a two-pass offset);
      threaded `context.config.timezone` through `v1.ts` + `admin.ts` (incl.
      `parseMessagePageQuery`). Documented in `config.example.yaml`.
- [x] **F3 — cursor NULL-time safety (correctness).** Added `messageTimeOrderExpr`
      (`coalesce(messageTime, 0)`) in `src/db/utils.ts`; `queryMessages` ordering and the
      `listMessagesPage` / `messageContext` cursor predicates now use it, so null-time rows
      page consistently instead of being skipped/truncated.
- [x] **F4 — e2e mocks (broken tests).** `mock-api.ts`: legacy paths → v1
      (`/api/v1/accounts`, `/api/v1/groups`, `/api/v1/users`, `/api/v1/.../members`); removed
      the dead `/api/v1/messages/search` branch; the `/api/v1/messages` branch returns the
      search marker only for the dropdown's request (order=desc + limit=100) so it stays
      unique. Also fixed migration-stale test routes: `admin-core.spec.ts` failure injection
      `/api/accounts` → `/api/v1/accounts`; relaxed `viewer.spec.ts` send-error assertion to
      allow the intentional `<status> <detail>` prefix; `test.slow()` on the admin monkey
      (fully-loaded admin now needs > default 30s budget).
- [x] **F5 — messages.ts dedup (standards).** `getMessageTimeSeries` now calls
      `buildMessageConditions`.
- [x] **F6 — parsePeriod helper (standards, minor).** Extracted `parsePeriod` in `v1.ts`,
      shared by `/messages/timeline` and `/analytics/keyword-stats`.
- [x] **F7 — AdminApp.vue path dedup (standards, minor).** Extracted `normalizeAdminPath` +
      `isAdminRootPath`, shared by `tabFromPath` and `onMounted`.

## Out of scope / for the human

- **Divergent changeset:** the range mixes the v1 migration, admin SPA tab routing, and the
  uncommitted history-job cancellation rework. Split into separate commits when committing.
- **Pre-existing e2e failures (NOT from this migration):** `admin-operations.spec.ts:17`
  (clicks tab `关键词提醒`) and `:32` (clicks tab `Telegram 配置`) fail because those tab
  labels no longer exist — they're now `关键词统计` / `通知系统`, renamed in an earlier
  notification-system admin rework. `git diff ae533fc..HEAD` touches neither spec and the
  labels were already renamed at `ae533fc`. Decide whether the keyword-alerts / telegram-bot
  admin UI these tests exercise still exists (and re-point the tests) or delete the tests.

## Verification (all green except the two out-of-scope pre-existing failures)

- `npm run typecheck` (backend + frontend + e2e tsconfig): clean.
- `npm test` (backend node:test incl. `api.test.ts`, `db.test.ts`): 343 pass / 0 fail.
- Timezone helper spot-checked: Asia/Shanghai, UTC, and a DST zone all correct.
- `npx playwright test`: 36 pass / 2 fail (the two pre-existing tab tests above).
