# Task — Deepening refactor: crawler / notification / keyword reminders

**Date:** 2026-07-09 · **Branch:** `dev` · **Source:** `ARCHITECTURE_OPINION.md` (execute in ranked order)
**Progress record:** this file. Checkboxes are updated as each step lands; each phase ends with
`tsc --noEmit` + targeted tests, full `npm test` at the end.

## Goal

Execute the deepening plan in order #1 → #5 (#6 skipped — speculative, needs demonstrated
demand). Each phase concentrates one smeared concept into one module with one interface,
without changing process topology, job model, or settled decisions (REFACTOR_PLAN.md §0).

## Background anchors

- Shared delivery state machine: `src/notify/push-worker.ts:18` (`applyPushDeliveryResult`)
- Telegram inline copy of that machine: `src/services/telegram-worker-service.ts:488-499`
  (dead codes 400/401/403 — shared version also treats 404 as permanent)
- Duplicated send loops: `telegram-worker-service.ts:503-517` vs `discord-worker-service.ts:164-178`
- Payload re-parse + re-default: `telegram-worker-service.ts:446-462`, `discord-worker-service.ts:126-141`
- `NotificationProvider` (`src/notify/provider.ts:12`) has no `sendAlert` — the alert-delivery
  seam never actually existed; DiscordProvider carries `sendAlert` as an extra method
- Rule intake smear: `src/viewer/routes/notify.ts` (`normalizeStringArray`, `validateImportRows`),
  `src/notify/commands-core.ts` (`splitList`, `FIELD_MAP`), `src/db/repo/rules.ts` (asserts)
- Ingest glue: `src/services/collector/messages.ts:27-88` (hardcoded `alertEligible: true`,
  hand-built alert payload), `src/db/repo/alerts.ts` (SQL rebuild of the same payload)
- Matcher closure: `src/services/matcher-service.ts:39` (`runRuleEvent`)
- CLI crawl duplication: `src/tools/history-crawl-core.ts` vs `src/services/collector/history.ts`

## Phase 1 — Alert delivery module (candidate #1, Strong)

One delivery module owns: payload parse (once), claim-loop pump, delivery-result state machine.
Platform workers shrink to lifecycle management + a thin `AlertDeliveryAdapter`.

- [x] 1.1 `src/notify/delivery.ts`: `parseAlertPayload(alertJson) → NotifyAlert`;
      `AlertDeliveryAdapter { platform; send(job, alert); onSent?(job) }`;
      `deliverPushJob(db, adapter, job, log?)` — parse → send → `applyPushDeliveryResult` →
      optional `onSent` (errors swallowed + warned);
      `createPushJobPump({db, adapter, refresh, isShuttingDown, log})` — the shared
      `runSendLoop` scaffold (running-guard, claim 50, per-job shutdown check, final drain).
- [x] 1.2 `push-worker.ts`: `PushDeliveryResult` gains optional `permanent?: boolean`
      (adapter can force dead, e.g. channel config missing); wire into `applyPushDeliveryResult`.
- [x] 1.3 `telegram-worker-service.ts`: delete inline `sendPushJob` state machine + `runSendLoop`;
      add telegram adapter (botCache lookup → permanent dead when missing; `sendTelegramAlert`;
      `onSent` = metadata backfill). Poller lifecycle untouched.
- [x] 1.4 `discord-worker-service.ts`: same — adapter over `configCache` + `provider.sendAlert`;
      pump replaces `runSendLoop`.
- [x] 1.5 Tests `src/notify/delivery.test.ts`: 12 tests (parse ×3, deliver ×7, pump ×2).
- [x] 1.6 Verify: `tsc --noEmit` clean; notify + worker + notify-repo suites: 35 pass / 0 fail.

Behavior deltas (deliberate, note in CHANGELOG):
telegram 404 → dead (was retry); missing channel config also writes an activity
`push.dead` row (was silent dead); malformed alert JSON → dead-letter (was infinite
retry via parse-throw).

## Phase 2 — Rule intake module (candidate #2, Strong)

- [x] 2.1 New `src/notify/rule-intake.ts`: splitList / isRuleMatchType / ruleKeywordsError /
      ruleConditionError / ruleIngestSourcesError + normalizeRuleDraft / parseRuleDraft
      (`requireKeywords` = import's explicit stricter mode) / parseRulePatch.
- [x] 2.2 `viewer/routes/notify.ts`: local `normalizeStringArray` deleted; create/patch parse
      via intake (400 `{ok:false,error}` instead of repo-throw 500); `validateImportRows` now
      owns only row addressing, field validation delegated. Bonus: import preview now catches
      the >200-char regex cap (previously passed preview, threw on apply).
- [x] 2.3 `commands-core.ts`: local `splitList` deleted; /setrule uses isRuleMatchType +
      ruleKeywordsError (friendly ⚠️ replies where a repo throw used to be swallowed by
      telegraf's error logger).
- [x] 2.4 Repo asserts delegate to the shared validation table (messages unchanged).
- [x] 2.5 Tests `src/notify/rule-intake.test.ts`: 14 tests.
- [x] 2.6 Verify: tsc clean; intake/commands/rules/notify-repo/api suites: 40 pass / 0 fail.

## Phase 3 — Message ingest module (candidate #3, Strong)

- [x] 3.1 `src/notify/alert-payload.ts`: `AlertEventPayload` + `buildAlertEventPayload` +
      `parseAlertEventPayload` — the alert_events payload contract in one module.
      (Push-job payload parse stays in delivery.ts — different contract, different consumer.)
- [x] 3.2 SCOPE CORRECTION: `alertEligible: true` for all collector sources is a *deliberate*
      recent decision (commit d0cbd47 — every source enters the outbox, rules filter by
      `ingestSources`), not an accident — so it stays. Instead: documented the policy at the
      persist site + fixed the mangled LIVE_SOURCES comment (liveness signal ≠ alert policy).
- [x] 3.3 `alerts.backfillAlertEventsFromMessages` SQL documented as the mirror of
      `buildAlertEventPayload`, cross-referenced both sides.
- [x] 3.4 CLI persist path (`source:'backfill', alertEligible:false`) verified consistent;
      characterized by messages.test.ts + new non-eligible backfill test.
- [x] 3.5 Tests `src/notify/alert-payload.test.ts`: 5 tests incl. SQL-mirror equivalence
      (runs the real backfill SQL and deep-equals against the TS builder).
- [x] 3.6 Verify: tsc clean; alert-payload/messages/persist suites: 25 pass / 0 fail.

## Phase 4 — Matcher orchestration interface (candidate #4)

- [x] 4.1 `src/notify/match-event.ts`: `processAlertEvent(db, rules, event, log?) →
      { outcome, hitCount, pushJobCount, suppressed }` over `MatchEventDb`
      (Pick<'rules'|'alerts'>); payload parsed via `parseAlertEventPayload`.
- [x] 4.2 `matcher-service.ts` poll loop is claim → `processAlertEvent` → mark done
      (retry-once-on-rule-refresh semantics preserved in the service).
- [x] 4.3 Tests `src/notify/match-event.test.ts`: 8 tests — keyword hit, ingest-source
      filter, disabled rule, sender-only route, throttle-suppress-still-hits, fan-out,
      malformed payload → dead, empty content → dead.
- [x] 4.4 Verify: tsc clean; match-event/rules/matcher suites: 18 pass / 0 fail.

Behavior delta (deliberate): malformed payload JSON now dead-letters immediately
(was: parse-throw → retry once → stuck until the 5-min claim timeout, forever looping).

## Phase 5 — Collapse CLI history crawler onto shared core (candidate #5)

- [x] 5.1 DECISION: no full merge onto `runHistoryJobQuantum` — it is inseparable from job
      rows/leases/cancel/publish, which don't fit an interactive offline CLI (complexity would
      move, not concentrate). Instead the CLI's `persistPage` now goes through
      `persistMessagesAtomically` — same ingest module as every other write path — with the
      CLI's non-alerting policy made an explicit `alertPolicy: 'silent-bulk'` mode
      (rows non-eligible, no outbox rows) instead of a persistBatch bypass.
      `persistBatch` now has exactly one production caller (the ingest module) and its header
      forbids new direct calls.
- [x] 5.2 CLI keeps its pacing/rest loop + gateway wiring; persist + oldest-mid cursor advance
      now happen in ONE transaction (was persist-then-advance non-atomically); cursor value
      comes from the shared persist result.
- [x] 5.3 Verify: tsc clean; history-crawl-core / messages / history.quantum: 18 pass / 0 fail
      (+ new silent-bulk characterization test incl. backfill invisibility).

## Final verification

- [x] `npx tsc --noEmit` clean
- [x] Full `npm test` green — **337 pass / 0 fail** (77 suites; ~40 new tests from
      delivery / rule-intake / alert-payload / match-event / silent-bulk suites)
- [x] `ARCHITECTURE_OPINION.md` updated with implementation-status notes

## Guardrails

- No schema changes (all in-code reshaping).
- No behavior change to job claiming, leases, outbox semantics.
- Every deliberate behavior delta listed in the phase notes.
- Workers' lifecycle code (poller/client fingerprint reconcile) untouched — recently fixed (F9).
