# Crawler Governor Refactor Plan

Status: in progress  
Working branch: `dev` (not `master`; dedicated branch creation failed because `.git` is read-only in this sandbox)  
Source design: `design.md`, especially §23 phases and §24 acceptance criteria.

## Goal

Implement the approved "single acquisition plane" crawler refactor from `design.md`: typed Weibo failure taxonomy, additive schema for session state/commands/heartbeats, per-account governor, generalized durable crawl jobs, command-backed viewer acquisition, transactional page persistence, and health/status observability.

## Background With Anchors

- `design.md:255` defines the target architecture: durable PostgreSQL queue, per-account session governor under the gateway, viewer acquisition through collector command rows, transactional page persistence, and heartbeat/status visibility.
- `design.md:713` requires phases 0 through 5 in order, with `npm test && npm run typecheck` green after every phase.
- `design.md:804` binds implementation rules: follow the design strictly, use node:test and fake gateways, keep `.js` import suffixes, make migrations additive, never log auth material, and avoid matcher/notify/frontend/migration 0000-0019 scope.
- `design.md:862` says the in-flight `task.md` admin-modal work is unrelated and must not be touched; this file is the crawler progress tracker instead.
- `src/services/collector-service.ts:85` runs startup collection inline, and `src/services/collector-service.ts:87` plus `src/services/collector-service.ts:144` run profile sync inline; Phase 3 replaces these with jobs.
- `src/services/collector-service.ts:223` treats `--no-history` by mutating `historyScrollPages`; Phase 3 turns this into a warning no-op.
- `src/services/collector/history.ts:36` contains the inline `crawlHistory` loop that duplicates job machinery; Phase 3 removes it after Phase 0 characterization.
- `src/services/collector/history.ts:155` is the single-page history quantum; `src/services/collector/history.ts:299` currently releases catch-up/manual pages with `next_run_at = now`, which Phase 0 pins and Phase 3 changes.
- `src/db/repo/groups.ts:449` claims due history jobs with `FOR UPDATE SKIP LOCKED`; Phase 3 extends the queue instead of replacing it.
- `src/db/schema.ts:14` defines accounts without session status, `src/db/schema.ts:142` defines history jobs without `payload_json`, and no command/heartbeat tables exist; Phase 1 adds these.
- `src/weibo/api.ts:54` defines `WeiboApiError` as `malformed | http | timeout`, and `src/weibo/api.ts:67` maps missing `messages` to `malformed`; Phase 1 adds the taxonomy.
- `src/weibo/gateway.ts:17` is the narrow gateway seam; Phase 2 wraps it with `withGovernor(...)`.
- `src/services/collector/messages.ts:32` and `src/weibo/persist.ts:52` persist messages and alert events outside one transaction; Phase 4 adds transaction-scoped persistence.
- `src/viewer/services/weibo/client.ts:50` and `src/viewer/services/weibo/client.ts:61` are direct viewer Weibo read helpers; Phase 4 keeps direct mode behind a flag, Phase 5 removes it.
- `src/services/viewer-service.ts:130` already auth-gates `/api/admin/*`; Phase 5 adds unauthenticated health routes and an auth-gated crawler status route.

## Design Decisions

- Use one additive migration, `drizzle-pg/0020_crawler_governor.sql`, for accounts session columns, `history_jobs.payload_json`, `crawl_commands`, and `worker_heartbeats`.
- Keep the live queue table name `history_jobs`; add job kinds rather than rename.
- Keep `WeiboGateway` signatures stable; use a decorator for governor accounting/enforcement.
- Implement `AccountSessionGovernor` as clock-injected pure logic in `src/services/collector/governor.ts`; observe-only in Phase 2, enforcing by default in Phase 3.
- Mirror the onboarding handoff pattern for `crawl_commands`: repo claim/complete/expire methods plus one collector command quantum per loop tick.
- Preserve existing anti-bot pacing values; only centralize where pacing is enforced.
- Post-review cleanup: after Phase 5 deleted the direct viewer read path, remove the now-dead `viewerAcquisition` config key instead of leaving a commands-only rollback switch.
- Existing tests may be changed only where a phase acceptance criterion explicitly allows it.

## Guardrails

- Do not touch matcher, `src/notify/*`, telegram/discord workers, `src/weibo/realtime.ts` internals, normalizer/classifier logic, frontend components, or migrations `0000` through `0019`.
- Do not log cookies, tokens, auth headers, or raw auth material.
- Do not add new infrastructure or dependencies.
- Keep existing HTTP response shapes unchanged except for designed command timeout `504`s and new health/status endpoints.
- Keep all new tests browser-free with fake gateways and `createTestDatabase()`.
- Keep `task.md` restored and untouched by this crawler work.

## Implementation Steps

- [x] Phase 0 - characterization tests and fixtures only.
  - [x] Add fake Weibo failure fixtures for auth expiry, rate limiting, risk control, malformed unknown response, and genuine empty page.
  - [x] Pin current catch-up release behavior (`next_run_at = now`) in a test.
  - [x] Pin current one-shot startup behavior, including inline startup history followed by one latest poll (existing test already covers this; keep it as Phase 0 characterization).
  - [x] Pin direct viewer Weibo read success behavior in existing viewer client tests.
  - [x] Verify production-code diff remains limited to test/fixture files for Phase 0.
  - [x] Run `npm test` and `npm run typecheck`.
- [x] Phase 1 - additive migration and error taxonomy.
  - [x] Add migration `0020_crawler_governor.sql` and journal entry.
  - [x] Extend Drizzle schema/types/accounts mapping/history job mapping for session state and payload JSON.
  - [x] Add response classifier and fixture-driven tests for `auth`, `rate-limit`, `risk-control`, `malformed`, and genuine empty page.
  - [x] Route page and cookie gateway failures through typed `WeiboApiError` classification.
  - [x] Update history quantum so `auth` and `risk-control` release without burning attempts and schedule a cooldown.
  - [x] Run `npm test` and `npm run typecheck`.
- [x] Phase 2 - observe-mode governor, session state, and heartbeats.
  - [x] Implement `AccountSessionGovernor` with token bucket, class priority/headroom, breaker, probe decisions, and observe-mode passthrough.
  - [x] Add account repo methods for session status. Direct send external request accounting was implemented during Phase 5 via `worker_heartbeats.external_requests_pending`.
  - [x] Add heartbeat repo and wire it into `ChatDatabase`.
  - [x] Wrap collector gateway in observe mode, persist session status, emit additive `sessionStatus`, and stop claiming jobs when the account is `needs-login`.
  - [x] Add worker heartbeat writes on the 30-second cadence.
  - [x] Run `npm test` and `npm run typecheck`.
- [x] Phase 3 - enforcement, pacing floors, and generalized jobs.
  - [x] Enable governor enforcement by default through config.
  - [x] Add catch-up jitter floor config/defaults and tests.
  - [x] Add `initial-backfill` and `profile-sync` job enqueue/dispatch/payload support.
  - [x] Delete inline startup `crawlHistory` and inline profile-sync loops; startup enqueues jobs.
  - [x] Deprecate `historyScrollPages` mapping and make `--no-history` a warning no-op.
  - [x] Remove `--no-history` from compose collector command.
  - [x] Run `npm test`, `npm run typecheck`, and `docker compose config`.
- [x] Phase 4 - crawl commands and transactional persistence.
  - [x] Add command repo tests for claim, active dedup, completion, failure, and expiry.
  - [x] Implement collector command quantum and prioritize it ahead of background jobs.
  - [x] Add `viewerAcquisition: 'direct' | 'commands'` config with default `direct`.
  - [x] Route viewer sync/fetch-older through commands when flagged, preserving direct behavior otherwise.
  - [x] Add `persistMessagesAtomically` and adopt it in collector persist paths with post-commit fid queueing.
  - [x] Add crash-injection transaction test.
  - [x] Run `npm test` and `npm run typecheck`.
- [x] Phase 5 - health/status, cutover, and cleanup.
  - [x] Add DB aggregate reads for crawler status: account session state, account leases, worker heartbeats, history queue aggregates, and command backlog counts.
  - [x] Add unauthenticated `/health/live` and `/health/ready` routes.
  - [x] Add auth-gated `GET /api/admin/crawler/status` with heartbeats, leases, job aggregates, and command backlog.
  - [x] Add route tests for admin auth, stale heartbeat offline status, and health readiness failure.
  - [x] Add compose viewer healthcheck and heartbeat-based collector status docs.
  - [x] Add direct viewer send external request accounting for governor deduction on the collector heartbeat tick.
  - [x] Flip `viewerAcquisition` default to `commands` and delete direct viewer fetch path.
  - [x] Update `README.md`, `HISTORY_CRAWLER.md`, and mark superseded review-doc items.
  - [x] Run `npm test`, `npm run typecheck`, `docker compose config`, and grep checks for deleted direct paths.
- [x] Post-review completion pass - close correctness gaps found after the Phase 5 worktree.
  - [x] Reclaim stale `running` crawl commands and expire stale active commands before enqueue dedup.
  - [x] Return `504`-class command timeout errors with heartbeat-derived collector context.
  - [x] Add `AccountSessionGovernor.execute(...)` and govern profile sync, contact sync, fid metadata, session refresh, and auth probes in addition to `queryMessages`.
  - [x] Validate HTTP-200 primary-info/contact/member responses so auth/risk bodies are typed `WeiboApiError`s.
  - [x] Preserve realtime/poll heartbeat timestamps and atomically consume external viewer request accounting.
  - [x] Keep periodic `profile-sync` alive after a terminal failed job by enqueueing the next cycle.
  - [x] Remove the dead `viewerAcquisition` config/documentation knob now that direct viewer reads are deleted.
  - [x] Add targeted regression tests for the above.
- [x] Final architecture-conformance pass - close the 2026-07-11 design audit findings.
  - [x] Make `needs-login` a hard acquisition stop and recover only through a successful auth probe.
  - [x] Apply doubled refill pacing during rate-limit and degraded cooldown windows; preserve latest/command/job priority.
  - [x] Propagate governed profile auth/risk failures to the durable job boundary without burning attempts.
  - [x] Feed realtime listener failures into the account governor.
  - [x] Persist the startup page and crawl-session boundary in one transaction.
  - [x] Move viewer fid repair into collector commands and the governed fid queue.
  - [x] Sanitize transport errors before logs or command persistence.
  - [x] Flush rolling one-hour request and crawler activity metrics through heartbeats.

## Verification Log

- [x] Attempted `git checkout -- task.md`; blocked by read-only `.git/index.lock`, so `task.md` was restored from `HEAD:task.md` by patch instead.
- [x] Dedicated branch attempt recorded as blocked by read-only `.git`; current branch remains `dev`, which satisfies the "do not work directly on master" safety condition.
- [x] Confirm `git diff -- task.md` is empty after restore.
- [x] Phase 0 verification: `npm test` passed (249 tests); `npm run typecheck` passed. Phase commit is deferred because `.git` is read-only.
- [x] Phase 1 verification: `npm test` passed (254 tests); `npm run typecheck` passed. Phase commit is deferred because `.git` is read-only.
- [x] Phase 2 verification: `npm test` passed (262 tests); `npm run typecheck` passed. Phase commit is deferred because `.git` is read-only.
- [x] Phase 3 verification: `npm test` passed (264 tests); `npm run typecheck` passed; `docker compose config` passed and collector command has no `--no-history`. Phase commit is deferred because `.git` is read-only.
- [x] Phase 4 verification: `npm test` passed (271 tests); `npm run typecheck` passed. Phase commit is deferred because `.git` is read-only.
- [x] Phase 5 targeted/full test run after route/client changes: `npm test` passed (271 tests); `npm run typecheck` passed.
- [x] Phase 5 final verification after direct-send accounting follow-up: `npm test` passed (274 tests); `npm run typecheck` passed; `docker compose config` passed; grep checks found no direct viewer fetch path in `src/viewer/services/weibo/client.ts`; package/README/history/compose/config docs contain no active `--no-history` references; `git diff -- task.md` remained empty.
- [x] Post-review targeted verification: `npm run typecheck` passed; targeted crawler-governor suite passed (37 tests): commands, heartbeats, governor, history quantum, viewer Weibo client, and Weibo API classifier.
- [x] Post-review final verification: `npm test` passed (283 tests); `npm run typecheck` passed; `docker compose config` passed; grep found no active `viewerAcquisition` references in `src`, `config.example.yaml`, `README.md`, `HISTORY_CRAWLER.md`, or `docker-compose.yml`; `git diff -- task.md` remained empty.
- [x] Final architecture-conformance verification: `npm test` passed (388 tests); typecheck, compose config, diff checks, and independent Standards/Spec review passed.

## Deferred Or Blocked Items

- Historical phases 0-5 remain consolidated in the existing implementation commit; the final architecture-conformance corrections are committed separately once verification completes.
- Phase-5 live smoke remains environment-blocked: this workspace has no authorized headed Weibo login session for the required login/status/forced-cooldown/load-older drill. Browser-free automated coverage now exercises the same governor, DB command/job, status, transaction, and heartbeat cadence seams.
