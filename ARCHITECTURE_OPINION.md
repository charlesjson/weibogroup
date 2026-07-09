# Architecture Opinion — Crawler / Notification / Keyword Reminders

> **Implementation status (2026-07-09, same day):** candidates #1–#5 are implemented on `dev`
> (#6 skipped as recommended). See `task.md` for the phase-by-phase record, decisions and
> deliberate behavior deltas. Highlights vs. this document:
> - #1: the delivery seam is `AlertDeliveryAdapter` + `createPushJobPump` in
>   `src/notify/delivery.ts` (NotificationProvider never actually carried `sendAlert`, so the
>   seam was created fresh rather than reusing provider.ts). Both workers are thin adapters.
> - #3 scope correction: `alertEligible: true` for all collector sources is a *deliberate*
>   design (rules filter by `ingestSources`) — kept. The consolidation shipped as
>   `src/notify/alert-payload.ts` (one payload builder/parser + SQL-mirror test).
> - #4: `processAlertEvent` lives in `src/notify/match-event.ts`.
> - #5: no merge onto the quantum (job/lease semantics don't fit the CLI); the CLI now persists
>   through the shared ingest module with an explicit `alertPolicy: 'silent-bulk'` mode, and
>   `persistBatch` has exactly one production caller.
> Full suite after all phases: 337 pass / 0 fail.

**Date:** 2026-07-09 · **Branch:** `dev` · **Author:** Claude (architecture review pass)
**Scope:** deepening opportunities in the crawler, notification, and keyword-reminder areas.
**Method:** full static walk of `src/` (collector, weibo, notify, matcher, workers, viewer routes),
read against the decision records in `CRAWLER_ARCHITECTURE_REVIEW.md` and `REFACTOR_PLAN.md`.

This is an opinion document, not a task list. Nothing here is implemented; the companion HTML
report (same date) has the before/after diagrams. Vocabulary follows the deep-module glossary:
*module, interface, seam, adapter, depth, leverage, locality*.

---

## 1. Overall opinion

The 2026-07-02 refactor fixed the right things. The spine is genuinely good now: Postgres
outboxes with `SKIP LOCKED` claims, single-page history quanta with leases, the `WeiboGateway`
seam with a scripted fake, ingest sources threaded through persist. I would not touch the
process topology, the job model, or the outbox design — they are deep where it matters.

The remaining friction is of a different kind: **concepts that exist in one place conceptually
but are enforced in several places mechanically.** Alert eligibility is decided in three layers.
The alert payload has ~4 hand-maintained representations. Delivery-result semantics exist twice.
Rule validation exists three times. None of these are bugs today; all of them are the *shape*
that produces bugs later, because a change in one copy doesn't propagate to the others.

The fix pattern is the same everywhere: pick the one module that should own the concept, make
its interface the only way to touch it, and demote the other copies to thin adapters.

## 2. The six candidates, ranked

### #1 — Put Telegram behind the `NotificationProvider` seam (top pick)

`src/notify/provider.ts` defines the seam; only Discord implements it. Telegram uses free
functions (`telegram-notifier.ts`) plus an inline re-implementation of the sent/failed/dead
state machine that `notify/push-worker.ts:applyPushDeliveryResult` already provides
(`telegram-worker-service.ts` ~:468–500). The permanent-error codes (400/401/403) live in two
divergent copies.

**Opinion:** this is the cheapest, highest-leverage move in the codebase. The seam exists, the
second adapter exists — it just walks around the seam. One delivery module (claim loop, single
payload parse, render, dispatch, one state machine) with Telegram/Discord/in-memory-fake
adapters makes the 558-line untested Telegram worker testable without monkeypatching Telegraf,
and deletes a live source of drift. Two adapters make a seam real; today it's half-real.

### #2 — One rule-intake module for keyword rules

A keyword rule can be created from three surfaces, each with its own parser and
overlapping-but-unequal validation:

- viewer routes: `normalizeStringArray`, the 80-line `validateImportRows`, ajv schema
  (`src/viewer/routes/notify.ts`)
- bot commands: `splitList` + `FIELD_MAP` (`src/notify/commands-core.ts`)
- repo asserts: `assertRuleKeywords` / `assertRuleHasCondition` (`src/db/repo/rules.ts`)

They already disagree: import requires ≥1 keyword; `createRule` allows keyword-empty
sender-only rules.

**Opinion:** classic smeared-validation shape. One intake module —
`parseRule(raw) → RuleInput | RuleError` — with the three surfaces as thin wire-format
adapters. This is the highest-value item for the *keyword reminder* area specifically, and it's
low-risk because the pure rule engine (`notify/rules.ts`) is already deep and well tested; only
the intake is smeared.

### #3 — Deepen message ingest into one module

`persistMessages` (`src/services/collector/messages.ts`) hardcodes `alertEligible: true` and
hand-builds the alert payload; `alerts.backfillAlertEventsFromMessages` rebuilds the same
payload in SQL and *does* honor `alert_eligible`; the standalone CLI crawler bypasses the glue
entirely with `alertEligible: false`. "Which sources may alert" is enforced at persist time, in
the event source string, and again in rule `ingestSources` filtering.

**Opinion:** the review's own §7 `MessageIngestor` sketch is right and should be finished. One
ingest module owning source→eligibility and the single alert-payload shape, as the only writer
of `alert_events`. I rank it #3 not because it's less important than #2 but because it touches
the hot write path and deserves a careful design pass (it should not reopen the Phase B policy
decision — only consolidate where it's enforced).

### #4 — Give the matcher's per-event orchestration an interface

`runRuleEvent` — the actual match → rule_hits → push strategy → push_jobs wiring — is a closure
inside `startMatcher` (`src/services/matcher-service.ts:39`), reachable only through a
never-resolving poll loop. The pure engine is tested; the orchestration is not, and that's
where throttle/silent-hours/max-per-hour bugs would live.

**Opinion:** small, worthwhile, and pairs naturally with #3. Lift `processAlertEvent(event,
rules) → { hits, pushJobs }` to the module interface; the poll loop becomes claim + call +
mark. The interface is the test surface.

### #5 — Collapse the standalone history crawler into the quantum pipeline

`src/tools/history-crawl-core.ts` (427 lines) re-implements fetch → persist → cursor with its
own pacing, and diverges from `runHistoryJobQuantum` on alert eligibility and cursor
management.

**Opinion:** worth doing, but *after* #3, because the right shared core is "both drivers call
the ingest module," not "extract a third thing." The CLI staying a separate binary is fine —
only the page-processing implementation should be shared. If the CLI's independence is
deliberate (offline bulk crawls), record that; the divergence on eligibility still isn't.

### #6 — One cookie-bearing Weibo HTTP caller (speculative)

Three near-identical cookie-based Weibo callers: `gateway.createCookieWeiboGateway` (the good
one — timeout + error classification), viewer `client.ts` (`fetchWeiboJson`, direct send), and
viewer `fid-repair.ts`.

**Opinion:** real duplication, but I'm deliberately not pushing it. Widening `WeiboGateway` to
cover send + fid-meta risks making a deep seam shallow. Do it only with a design pass, and only
if viewer-side Weibo calls grow.

## 3. Suggested sequencing

1. **#1 delivery seam** — self-contained, deletes a divergent copy, unlocks worker tests.
2. **#2 rule intake** — self-contained, fixes the keyword area's smear.
3. **#3 ingest module → #4 matcher interface** — one arc: after these, the whole
   persist → alert_events → match → push_jobs pipeline is testable end-to-end through
   interfaces, with the payload parsed and built exactly once.
4. **#5 CLI collapse** — falls out cheaply once #3 exists.
5. **#6** — only on demonstrated need.

## 4. What I would explicitly not do

- **No process-topology changes.** Five processes over two Postgres outboxes is the right
  shape for this system's scale.
- **No re-litigation of settled decisions:** single-page quantum, leases, `alert_eligible`
  column, seed-once reconcile, deferred viewer auth (F0), `WeiboGateway`.
- **No mock-heavy test layer.** The `createTestDatabase` real-Postgres pattern is a strength;
  the candidates above make things testable *through interfaces*, which is better than
  introducing repo mocks.
- **No breaking up `runAccountWorker` for its own sake.** It's a god-orchestrator, but it's a
  *composition root* — the pieces it wires (governor, scheduler, gateway, quanta) are already
  deep. Splitting it would move complexity, not concentrate it (fails the deletion test).

## 5. Standing observations (not candidates)

- The repo lacks `CONTEXT.md` (domain glossary) and `docs/adr/`. The two big review/plan
  markdown files are serving as de-facto ADRs and working well — but pulling their *decisions*
  (not their narratives) into short ADRs would stop future reviews from re-deriving them.
- Three unrelated concepts all named "keyword": rule keywords (`monitor_rules.keywords`),
  rule-hit stats (`rule_hits.matched_keyword`), and the ad-hoc `content LIKE` analytics
  (`KeywordRepo.getKeywordTimeSeries`). Naming them distinctly (e.g. *rule keyword* vs
  *content search term*) in code and UI would prevent a future developer from "unifying" things
  that are correctly separate.
