# Fix: Chrome profile lock deadlock after container recreate

**Date:** 2026-07-10 · **Branch:** `dev`
(Prior v1-API-review plan archived at `scratchpad/task.v1-api-review.bak.md`.)

## Goal
Collector account workers crash-loop on launch with
`The profile appears to be in use by another Google Chrome process (PID) on
another computer (<hostname>)`. Make `recoverChromeProfileLock` clean the stale
lock so launches recover automatically.

## Background
- `src/weibo/browser.ts:148` `recoverChromeProfileLock` reads the
  `SingletonLock` symlink (`<host>-<pid>`).
- `src/weibo/browser.ts:170-173`: if `owner.host !== hostname()` it returns
  `'skipped'` and never cleans the lock.
- Chrome records the lock host as the container hostname. Docker assigns a new
  hostname on every container recreate, so a lock left by a previous incarnation
  looks like "another computer" and is skipped forever → permanent crash loop.
- Profiles live on a container-local volume (`/app/profiles/*`), so a
  different-host lock is stale unless a live *local* process holds the profile.

## Implementation steps
1. [x] Added helper `liveLocalProcessHoldsProfile(pid, profileDir)` reusing
   `processExists` + `readProcessCommandLine` + `commandLineUsesProfileDir`.
2. [x] Cross-host branch removes the stale Singleton files (return
   `removed-stale-lock`) unless a live *local* process holds this exact profile
   (then `skipped`). Never kills a cross-host owner.
3. [x] Added tests: cross-host stale lock removed; cross-host + live local holder kept.

## Guardrails
- Keep same-host behavior + return values unchanged (existing tests must pass).
- Cross-host path only removes lock files; killing stays same-host + lease-gated.

## Verification
- `npm test` (browser.test.ts suite green).

---

# Fix 2: `__name is not defined` in page.evaluate (profile-scraper)

## Goal
Profile scrapes fail with `page.evaluate: ReferenceError: __name is not defined`.

## Background
- `tsx`/esbuild transpiles the app with `keepNames`, wrapping every named/assigned
  function with a module-local `__name()` helper.
- Passing such a function to Playwright `page.evaluate()` serializes it via
  `Function.toString()` and re-parses it in the page realm, where `__name` does
  not exist → ReferenceError. Affects all 10 evaluate sites (profile-scraper.ts,
  api.ts, realtime.ts, session.ts, onboarding.ts, verify-range.ts).

## Fix (done)
- [x] Added `ESBUILD_HELPER_SHIM` init script defining a no-op `globalThis.__name`
  in every page realm; injected via `applyWeiboInitScripts(ctx)` (helper shim +
  stealth) at both launch and post-recovery-retry sites in `browser.ts`.

## Verification
- [x] Reproduced the exact error in a fresh VM realm and confirmed the shim fixes it.
- [x] `npx tsc --noEmit` clean; `browser.test.ts` + `profile-scraper.test.ts` green (9/9).

---

# Post-review fixes: verify-range-cookies acquisition plane + design.md §13-D deviation

**Date:** 2026-07-11 · **Branch:** `dev`
Source: two-axis code review of the design.md implementation (Standards + Spec).

## Goal

Close the two findings the review confirmed:

1. **Unpaced Weibo caller outside the acquisition plane.**
   `src/tools/verify-range-cookies.ts:133-173` walks history pages back-to-back
   (200 ms every 10 pages), holds no account lease, and reports nothing to the
   governor — violating design.md §16 (only viewer send-message and the
   lease-holding CLI may talk to Weibo outside the collector) and §25 rule 8
   (no new pacing values).
2. **design.md §13-D describes a durable non-eligibility guarantee that no
   longer exists.** `viewer-older` rows persist alert-eligible + outbox rows
   (`src/services/collector/messages.ts:49-56`); alerting is controlled by
   per-rule `ingestSources` (default `['realtime','latest-poll']`,
   `src/notify/ingest-sources.ts:14`). **Decision (user, 2026-07-11): keep the
   code — it is consistent with catchup/backfill and the notify workstream's
   deliberate per-rule filtering (admin UI exposes `viewer-older` at
   `frontend/src/admin/telegram/NotifyPhase1.vue:100`) — and record the
   deviation in design.md per §25 rule 10.** No production code change.

## Background (file:line anchors)

- CLI precedent for operator tools: `src/tools/history-crawl-core.ts:75-92`
  (`acquireHistoryCrawlerAccountLease`, fail if collector holds the lease),
  defaults `MIN_DELAY_MS 6_000` / `MAX_DELAY_MS 18_000` (`:26-27`),
  `ACCOUNT_LEASE_TTL_SECONDS = env ACCOUNT_LEASE_TTL_SEC || 120` (`:23`).
- Lease API: `src/db/repo/accounts.ts:204,229,239`
  (`acquireAccountLease` / `renewAccountLease` / `releaseAccountLease`).
- Lease key is the immutable `configId || accountId`
  (`src/services/collector/accounts.ts:15`); resolve via
  `db.accounts.getAccount(accountId)` (`repo/accounts.ts:169`).
- design.md §16: CLI "runs only while it holds the account lease … exempt by
  construction" — the verify tool must earn the same exemption.

## Implementation steps

### A. `verify-range-cookies.ts` joins the acquisition plane
1. [x] Add exported `acquireVerificationLease(db, accountId)` →
   `{ leaseKey, owner, renew(), release() } | undefined` (undefined = leased
   elsewhere). Owner `` `${hostname()}#${process.pid}:verify-range` ``;
   TTL from `ACCOUNT_LEASE_TTL_SEC` (default 120), same as the CLI.
2. [x] Group the walk per account: acquire the lease once per account before
   its groups; if unavailable, **skip that account's groups** with a console
   warning and a result row `stoppedReason: 'account-leased'` (multi-account
   runs keep going; exit code unaffected). Release in `finally`.
   (Lease-lost mid-walk also aborts the group: `stoppedReason: 'lease-lost'`.)
3. [x] Renew the lease every page iteration (cheap single UPDATE; pages are
   6–18 s apart so a 120 s TTL never lapses mid-walk).
4. [x] Replace the `200 ms per 10 pages` sleep with per-page
   `randInt(minDelayMs, maxDelayMs)`, defaults 6 000/18 000 ms matching the
   CLI; expose `--min-delay` / `--max-delay` (seconds) like the CLI flags.
5. [x] Tests (`verify-range-cookies.test.ts`, fake `db.accounts`): acquire
   success wires key/owner into renew/release; configId-fallback key; acquire
   failure returns undefined; existing cursor tests untouched.

### B. design.md dated deviation notes (§25 rule 10)
6. [x] §13-D: dated note — `viewer-older` rows persist alert-eligible and
   enter the outbox; per-rule `ingestSources` (default realtime/latest-poll)
   controls alerting; durable non-eligibility remains only for the CLI's
   `silent-bulk` imports.
7. [x] §1.2 ingest-policy paragraph: bracketed dated note that per-rule source
   filtering superseded "only realtime/latest-poll are alert-eligible".
8. [x] §16: conformance note that `verify-range-cookies` is now lease-holding
   and human-paced like the CLI (exempt by construction).

## Guardrails

- No pacing-value invention: reuse the CLI's 6–18 s defaults verbatim (rule 8).
- No behavior change to `viewer-older` persistence (user decision above).
- Tool remains read-only against the DB; lease usage cannot block the
  collector (acquire fails fast, never waits).

## Verification

- [x] `npm test` green — 391 pass / 0 fail (incl. 3 new lease tests).
- [x] `npm run typecheck` clean (backend + frontend + e2e tsconfigs).
- [x] Grep: no remaining `setTimeout(resolve, 200)` fast-path in the verify tool.

---

# Fix: history job stuck "running" forever (breaker over-trip + un-enforced duration budget)

**Date:** 2026-07-11 · **Branch:** `dev`
Source: user report — job #331 (backfill) shows 运行中 for 22m+, progress frozen
at 2680/2680, never stops; job #333 frozen at 100/100. Diagnosed live against
the running stack + DB.

## Root cause (two defects, one visible symptom)

**Defect 1 — a benign profile-scrape miss trips the account-wide breaker.**
`profile-sync` fetches `weibo.com/ajax/profile/*` for arbitrary group members.
A deleted/private/garbled member makes `fetchProfileFromWeibo` throw
`WeiboApiError('…malformed')` (`profile-scraper.ts:146`). That call runs inside
`governor.execute('job', …)`; the governor maps `malformed → 'risk'`
(`governor.ts:66`), which sets the account `degraded` and **opens the circuit
breaker** (`governor.ts:188-191`). An open breaker pauses ALL background
acquisition — every backfill/catch-up for that account
(`shouldPauseBackgroundWork`). The session is actually healthy: the auth probe
`queryPrimaryInfo` keeps succeeding, and a live cookie curl of the profile
endpoint returned HTTP 200. profile-sync re-enqueues and keeps hitting the same
benign miss, so the breaker re-trips with escalating cooldown (30→60→120→240→
300s cap), starving backfills in widening windows.
Evidence: jobs 327/328 (profile-sync) `error='profile endpoint failed
(malformed)'`, both accounts `session_status='degraded'`, breaker `open`.

**Defect 2 — the duration budget can't fire while a job is paused.** The
deadline check lives INSIDE the quantum (`history.ts:298-305`). Between pages a
backfill stays `status='running'` (`releaseHistoryJob` never resets status).
While the breaker is open the fair loop never claims the job, so the deadline
never runs — job 331 (20-min budget) showed running ~28 min, only finalizing
(`completion_reason='duration'`) once the breaker briefly closed.

## Decisions (user, 2026-07-11)
- Defect 1 → **Don't trip the breaker on best-effort profile-sync malformed.**
  Still draw a rate token + record ok/rate-limit; a `malformed` outcome is
  recorded as a benign `transient` (never degrades / opens breaker). Genuine
  `auth`/`risk-control` from profile-sync still count. History/message-path
  malformed stays risk-class (design §15 unchanged).
- Defect 2 → **Add a duration-budget sweeper** in the maintenance pass (runs
  regardless of breaker state): finalize running, unleased, past-deadline jobs
  as `succeeded` + `completion_reason='duration'`.

## Implementation steps

### Defect 1 — scope malformed→transient to best-effort enrichment
1. [x] `governor.ts`: `outcomeFromErrorCode(code, malformedIsTransient=false)`;
   threaded optional `{ malformedIsTransient }` through `execute(cls, op, opts)`
   → `recordError(cls, err, malformedIsTransient)`. Default unchanged.
2. [x] `profile-scraper.ts`: pass `{ malformedIsTransient: true }` at both
   governor.execute sites (member list + per-user profile fetch).
3. [x] `fid-queue.ts`: same option at its `queryFileMeta` execute site (same
   best-effort class, same latent bug — prevents recurrence via fid path).
4. [x] Governor tests: best-effort malformed leaves session not-degraded +
   breaker closed; session-bearing malformed still opens; genuine risk-control
   still degrades even in best-effort mode (guards existing behavior).

### Defect 2 — duration-budget sweeper
5. [x] `db/repo/groups.ts`: `expireOverdueDurationJobs(accountId, now?)` — one
   UPDATE: `status='running' AND duration_seconds>0 AND started_at IS NOT NULL
   AND started_at+duration_seconds <= now AND (lease_owner IS NULL OR
   lease_expires_at <= now)` → set `succeeded`, `completion_reason='duration'`,
   `finished_at=now`, clear lease; RETURNING → full records.
6. [x] `history.ts`: `sweepDurationExpiredJobs(db, publisher, accountId, now?)`
   calls the repo method and publishes each via existing `publishHistoryJobUpdate`
   (optional `now` keeps it clock-injectable for tests).
7. [x] `collector-service.ts`: call the sweeper inside the 30s heartbeat-cadence
   block (cheap, breaker-independent). Logs swept job ids.
8. [x] Repo/integration tests: overdue+unleased → swept to succeeded/duration +
   published; within-budget untouched; actively-leased untouched; no-budget
   untouched.

## Guardrails
- Sweeper's `lease_owner IS NULL OR lease_expires_at <= now` guard prevents
  racing an active quantum (which enforces the deadline itself); no double
  finalize (`claimDueHistoryJob` ignores `succeeded`).
- Job-level retry semantics unchanged: profile-sync malformed still goes to
  `attempts++` (isSessionFailure is auth/risk-control only) — only the governor
  recording changes.
- No change to history/message-path malformed handling (design §15 intact).

## Verification
- [x] `npm test` (398 pass / 0 fail, +7 new) + `npm run typecheck` green.
- [x] Governor + repo/integration tests above pass.
- [ ] DEPLOY PENDING (user runs): rebuild collector image; confirm on the live
  stack that backfills progress while a profile-sync miss occurs (no breaker
  open from profile-sync), and a duration-overdue job flips to succeeded within
  ~30s even if degraded. Note: stuck jobs 331/333 already self-cleared to
  succeeded/duration; the fix prevents recurrence and enforces the budget on
  time (333 took 1729s to close a 1200s budget pre-fix).

---

# Fix: recover from inconclusive auth probes and expose paused history jobs

**Date:** 2026-07-13 · **Source:** live incident for 茧房建筑师协会 / job 407

## Goal and background

The account stopped ingesting after `src/services/collector/governor.ts:172-183`
treated an inconclusive `queryPrimaryInfo` failure as a confirmed login loss;
the old boolean probe transition then latched the account in `needs-login` even
though restarting the same browser profile recovered without new credentials.
Separately, `/api/admin/history-jobs` at `src/viewer/routes/admin.ts:114-130`
returned the durable job status verbatim, so
`frontend/src/admin/jobs/JobsTable.vue:26-62` displayed `running` and kept the
duration clock advancing after the collector heartbeat went stale.

## Implementation steps

1. [x] Add governor regression coverage proving malformed/timeout/HTTP/unknown
   probe failures are inconclusive and transient, keep the account degraded but
   acquisition-capable, and retain explicit auth/risk-control behavior.
2. [x] Split probe transitions into explicitly named success and confirmed-auth
   paths; inconclusive failures enter cautious half-open recovery while explicit
   risk-control remains breaker-protected.
3. [x] Add admin history-jobs route coverage for stale and missing worker
   heartbeats, deriving a paused runtime status without mutating durable state.
4. [x] Render paused jobs with a localized badge and freeze displayed elapsed
   time at the last job update while preserving polling and cancellation.
5. [x] Share worker-health mapping and typed history-job runtime statuses,
   document the fixes in `CHANGELOG.md`, review, verify, and commit.

## Design decisions and guardrails

- A malformed/timeout/HTTP/unknown probe is inconclusive, not proof that
  credentials are invalid. Ordinary session-bearing requests retain their
  existing fail-safe malformed classification.
- `history_jobs.status` remains the durable scheduler state. The API adds a
  presentation-only runtime status based on the account worker heartbeat.
- Heartbeat freshness uses the same 90-second threshold as crawler health.
- Preserve all unrelated dirty-worktree changes and deploy from a clean export
  of the committed revision so unfinished work is not included in images.

## Verification

- [x] Governor red/green regression tests, including transient counters.
- [x] Stale/missing-heartbeat API tests and paused-job Playwright coverage.
- [x] `npm run typecheck`.
- [x] `npm test` — 416 passed / 0 failed.
- [x] `npm run build`.
- [x] `git diff --check` and two-axis review; all concrete findings resolved.

# Fix: classify FID assets correctly and remove untyped escape hatches

**Date:** 2026-07-14 · **Source:** live collector FID/pg warning incident and follow-up type-safety request

## Goal and background

The collector repeatedly logged `failed to fetch fid meta` because
`src/weibo/normalizer.ts` classified nested linked-status `fid` values as WebIM
upload attachments. MSS returned permanent file-not-found responses for those
IDs. The same log window exposed overlapping pg Client queries caused by
parallel alert-outbox inserts inside one transaction. The follow-up requirement
is to replace explicit `any` variables, parameters, return values and assertions
with concrete SDK/domain types or `unknown` plus narrowing.

## Implementation steps

1. [x] Add red/green regressions for linked-status FID classification and
   overlapping transaction-client queries.
2. [x] Restrict MSS attachments to top-level `message.fids`; add migration 0025
   to remove unresolved/confirmed-error nested FID assets while preserving
   messages, top-level FIDs and already-resolved historical previews.
3. [x] Sequence alert-outbox writes on the transaction client.
4. [x] Replace all 36 explicit-any sites under `src/` and `frontend/` with
   Pino, Telegraf, Discord, repository patch, permission, rule, cursor-query and
   JSON boundary types.
5. [x] Re-run static, targeted, full-suite and live collector verification.

## Design decisions and guardrails

- Do not alter message/history cursors, history-job scheduling, catch-up pacing
  or fetch-older semantics.
- Top-level WebIM `fids` remain fully enriched; nested linked-status assets keep
  their independent status/image/URL extraction.
- External JSON is `unknown` until narrowed; dynamic SDK loading retains
  concrete imported types.
- Repository patch methods accept named domain patch types instead of raw
  request bodies.
- Preserve all unrelated dirty-worktree changes and stage only this task's
  files/hunks.

## Verification

- [x] Static explicit-any scan: 36 → 0.
- [x] `npm run typecheck` (backend, frontend and frontend e2e configs).
- [x] Type-change targeted tests: 54 passed / 0 failed.
- [x] Crawler-path targeted tests: 67 passed / 0 failed.
- [x] `npm test`: 419 passed / 0 failed.
- [x] `git diff --check`.
- [x] Live collector smoke: realtime subscriptions and latest polls active,
  top-level FID enrichment successful, repair command successful, zero FID
  failures and zero pg overlap warnings.

# Follow-up: close inferred `any` gaps at typed boundaries

**Date:** 2026-07-15 · **Branch:** `dev`

## Goal

Remove inferred `any` variables and contextually untyped callback parameters
from the checked backend, frontend, and E2E TypeScript projects without
changing runtime behavior.

## Implementation steps

1. [x] Type uninitialized locals, `Array.isArray` results, JSON parsing, and
   PostgreSQL query rows with domain or `unknown` types.
2. [x] Type promise rejection/error callback boundaries as `unknown`.
3. [x] Validate test JSON response/request objects before narrowing them.
4. [x] Preserve unrelated dirty-worktree changes and commit only this task's
   files and hunks.

## Verification

- [x] Compiler API scan: zero direct `any` variables/parameters in `src/`,
  `frontend/src/*.ts`, and `frontend/e2e/*.ts` (Vue's external handler generic
  defaults remain outside application-owned types).
- [x] `npm run typecheck`.
- [x] `npm run build`.
- [x] `npm test` — 419 passed / 0 failed.
- [x] `git diff --check`.
