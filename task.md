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
