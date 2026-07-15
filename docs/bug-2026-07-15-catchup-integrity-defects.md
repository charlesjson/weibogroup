# 2026-07-15 Catch-Up Integrity and Recovery Defects

## Status

- Confirmed through production read-only inspection and isolated database reproductions.
- No production jobs, crawl sessions, or messages were modified during this investigation.
- This report is related to, but separate from, [the RTC clock-rollback incident](./bug-2026-07-15-rtc-clock-rollback-stale-jobs.md).
- Fixed on branch `dev` on 2026-07-15; migration `0026_catchup_integrity.sql`
  and a collector restart still need to be deployed before production uses the
  new fencing/profile/watchdog behavior.

## Resolution

- Crawl-session topology now uses monotonic IDs, and session cursors can only
  advance toward older MIDs. Pruning retains the predecessor of every open gap.
- Every claimed job mutation is fenced by owner, claim generation, unexpired
  lease and active status; the generation is returned atomically by the claim.
  Catch-up completion and gap sealing commit atomically.
- Empty or stalled catch-up sources retry, terminate visibly as
  `failed/source-exhausted`, preserve partial progress, and are requeued by a
  continuous open-gap reconciler with bounded backoff.
- Profile sync runs as resumable, deadline-bounded batches with in-page aborts
  and prompt cancellation checks.
- Heartbeats, account-lease renewal, duration/clock repair and gap reconciliation
  run in an independent watchdog; long live-poll outages capture a recovery
  session boundary.
- Regression coverage includes stale-owner races, an eight-hour full-host clock
  rollback, partial/empty history, hung profile operations, watchdog isolation,
  multi-page outage recovery, and an API-visible-to-database `missing=0` check.

## Summary

The catch-up system has a sound durable foundation: messages are inserted idempotently, progress is persisted after each page, and an interrupted job can normally resume from its stored cursor. However, the current implementation does not provide a reliable end-to-end guarantee that every detected gap will eventually be filled.

The 2026-07-15 clock-rollback incident exposed several independent defects in job ownership, crawl-session ordering, retry semantics, scheduler isolation, and recovery triggering. Three defects can directly corrupt or misrepresent durable catch-up state:

1. Crawl sessions are ordered by wall-clock timestamps and can be misordered after a clock rollback.
2. Job completion and failure are not fenced by lease ownership, allowing a stale worker to overwrite a new owner.
3. A catch-up job can be marked `succeeded` after empty API pages while its database gap remains open and no replacement job is queued.

Additional defects allow profile synchronization or another stalled acquisition operation to block catch-up, latest polling, heartbeat renewal, and clock-repair maintenance for an entire account.

## Incident Evidence

An API-to-database verification for `2026-07-15` found:

```text
要开心鸭14群:
  missing: 0

茧房建筑师协会:
  API-visible messages missing from DB: 153
```

The missing messages formed two distinct ranges:

| Range (Asia/Taipei) | Missing messages | Cause indicated by runtime state |
|---|---:|---|
| `10:49:05`–`12:39:06` | 106 | Unfinished durable catch-up gap |
| `16:08:22`–`16:27:52` | 47 | Latest collection stopped after the clock rollback |

The first database message after the historical gap was:

```text
2026-07-15 12:40:32  mid=5320923285815782  source=catchup
```

The last database message before that gap was:

```text
2026-07-15 10:46:06  mid=5320894488512687  source=realtime
```

The latest message in the database remained:

```text
2026-07-15 16:07:51  mid=5320975458765638  source=latest-poll
```

The corresponding durable records were still open:

```text
crawl_sessions.id = 372
gap_filled_at      = NULL

history_jobs.id    = 418
status             = running
cursor_mid         = 5320923285815782
target_mid         = 5320891555648931
pages_done         = 9
fetched_count      = 180
saved_count        = 180
```

The stored cursor is valid and should be preserved. Job `418` had already saved 180 messages and was positioned to continue through the remaining historical gap.

## Confirmed Defect 1: Crawl Sessions Are Ordered by Wall-Clock Time

### Severity

Critical — incorrect gap topology and recovery targeting after a backward clock step.

### Implementation

`src/db/repo/groups.ts` uses `created_at` as the primary ordering key for both:

- `latestSession()` — descending `created_at`, then descending `id`.
- `listSessions()` — ascending `created_at`, then ascending `id`.

`findGaps()` assumes this list is chronological and pairs every session with the previous item in that order.

### Why this is unsafe

`created_at` is a wall-clock timestamp. During the RTC incident, session `372` was written approximately eight hours in the future. If a new session is inserted after NTP corrects the clock, it receives a smaller `created_at` even though its auto-incrementing ID is newer.

The system can then:

- return an older session from `latestSession()`;
- pair non-adjacent sessions in `findGaps()`;
- generate a catch-up job with the wrong target;
- prune sessions in the wrong chronological order;
- continue treating a future-stamped session as the latest until wall time catches up.

### Isolated reproduction

Three sessions were inserted in ID order `1, 2, 3`. Session `2` was then given a timestamp eight hours in the future before session `3` was created under the corrected clock.

Observed result:

```json
{
  "insertedIds": [1, 2, 3],
  "latestId": 2,
  "listOrder": [1, 3, 2]
}
```

The insertion sequence is unambiguous, but the repository reports session `2` as latest and places session `3` before it.

### Required fix

- Use the monotonic database sequence (`id`) as the authoritative session order.
- Treat `created_at` as display/audit metadata only.
- Add a migration or reconciliation step for future-stamped existing sessions where useful for display.
- Add tests covering session creation before and after an eight-hour backward step.

## Confirmed Defect 2: Completion and Failure Are Not Lease-Fenced

### Severity

Critical — stale workers can overwrite the state owned by a replacement worker.

### Implementation

`releaseHistoryJob()` correctly checks:

```text
id = job ID
lease_owner = expected owner
status IN ('running', 'canceling')
```

In contrast, `completeHistoryJob()` and `failHistoryJob()` update a row using only its job ID. They do not require:

- the expected `lease_owner`;
- an unexpired lease;
- an allowed source status;
- a fencing token or lease generation.

### Failure scenario

1. Worker A claims a job.
2. Worker A stalls longer than the lease TTL.
3. Worker B reclaims the job and becomes its new owner.
4. Worker A eventually returns from its stale API or browser operation.
5. Worker A calls `completeHistoryJob()` or `failHistoryJob()`.
6. The stale update clears Worker B's lease and overwrites its state.

This can also undo an operator cancellation because completion does not require `status = 'running'` or ownership by the completing worker.

### Isolated reproduction

Observed result:

```json
{
  "firstOwner": "worker-old",
  "secondOwner": "worker-new",
  "afterStaleCompletion": {
    "status": "succeeded",
    "completionReason": "page-limit"
  }
}
```

The old worker successfully completed the job after the new worker had already reclaimed it.

### Required fix

- Pass the expected owner into every terminal job transition.
- Require `lease_owner = expected owner` and an allowed active status.
- Prefer a monotonically increasing fencing token or claim generation in addition to owner identity.
- Make completion/failure return a boolean or explicit lost-lease result.
- Never seal a crawl-session gap when the terminal job update lost its lease.
- Add stale-completion, stale-failure, cancellation-race, and multi-worker tests.

## Confirmed Defect 3: Empty Pages Can Produce a False Successful Job

### Severity

Critical — the task reports success while the durable gap remains unfilled and unattended.

### Implementation

`fetchHistoryPage()` retries one empty response with a different count. If both requests return no messages, `runHistoryJobQuantum()` completes the job with:

```text
status            = succeeded
completion_reason = exhausted
```

For a catch-up job, only `completion_reason = target-reached` seals `gap_filled_at`. An exhausted catch-up therefore leaves the gap open. However, the completed job is no longer active, and the normal account loop does not continuously call `findGaps()` to enqueue a replacement.

### Isolated reproduction

Two empty API responses were returned for an open catch-up gap.

Observed result:

```json
{
  "jobStatus": "succeeded",
  "completionReason": "exhausted",
  "openGapCount": 1,
  "activeCatchupId": null,
  "apiRequests": 2
}
```

The task is green, the gap is still open, and no worker is assigned to it.

### Required fix

- A catch-up that has not reached its target must not be represented as successfully complete.
- Introduce an explicit terminal state/reason such as `incomplete`, `source-exhausted`, or `history-unavailable`.
- Keep the gap visibly open.
- Add a periodic reconciler that enqueues a catch-up job for every open gap that has no active job.
- Apply bounded retries and an alert/escalation policy instead of silently waiting for another startup.
- Test empty responses, partial API history, repeated transient empties, and source-retention exhaustion.

## Confirmed Defect 4: Profile Sync Is a Monolithic, Unbounded History Quantum

### Severity

High — one unrelated profile operation can stop message acquisition for an account.

### Implementation

`profile-sync` is stored in `history_jobs` and dispatched by `runHistoryJobQuantum()`, but one profile-sync quantum runs the entire group operation:

```text
await ctx.profileSync(group)
```

`runGroupProfileSync()` then:

1. loads the member list;
2. opens a new page;
3. iterates every profile requiring refresh;
4. performs two browser `fetch()` calls per user;
5. sleeps between users;
6. closes the page only when the full list completes or throws.

The browser-side profile requests have no explicit abort timeout. The job lease is not renewed during the loop.

### Scheduler impact

The account loop performs:

```text
acquisition quantum -> maintenance -> sleep
```

Maintenance does not run until the acquisition quantum returns. A stalled profile-sync therefore blocks:

- catch-up pages;
- manual/backfill pages;
- fallback latest polling;
- account lease renewal;
- worker heartbeat updates;
- duration sweeps;
- clock-skew repair sweeps;
- graceful cancellation checks.

During the incident, profile-sync job `419` remained `running` after its lease expired, while the latest stored message stopped at `16:07:51`.

### Required fix

- Split profile synchronization into bounded per-user or small-batch quanta.
- Persist its cursor/progress after each batch.
- Add an `AbortSignal` and hard deadline to all browser-side fetches and navigation.
- Renew the lease during legitimate long work, or keep every quantum comfortably below the lease TTL.
- Move heartbeat/account-lease renewal to an independent watchdog that cannot be blocked by acquisition work.
- Make profile-sync promptly cancelable.

## Confirmed Defect 5: Gap Discovery Is Event-Driven, Not Continuously Reconciled

### Severity

High — missed live messages may remain invisible until a restart or explicit recovery snapshot.

### Implementation

Normal latest polling calls:

```text
queryMessages(groupId, '0', queryCount)
```

and saves only one page, normally 20 messages. It does not create a new crawl-session boundary.

Gap discovery runs when `initSessionAndQueueGapFills()` captures a session, primarily during startup and selected resume-recovery paths. There is no continuous invariant of:

```text
every open gap has an active catch-up job
```

### Consequences

- If acquisition stalls while the process remains alive, more than one page can be missed.
- A later one-page latest poll can save the newest messages but skip older messages from the stall window.
- If a catch-up fails or exhausts, the gap may remain open with no replacement job.
- Heartbeat health may report the worker offline, but that does not itself create a recovery session or restart the worker.

### Required fix

- Periodically reconcile open gaps and active catch-up jobs.
- Capture a recovery session whenever a worker transitions from stale/offline to healthy, not only after a recognized host suspend.
- Capture a session after any acquisition outage longer than the safe one-page message window.
- Consider adaptive latest pagination when the newest stored MID is not found in the first page.
- Add a background integrity metric: open gaps without active jobs.

## Confirmed Defect 6: Clock Repair Shares the Blocked Account Loop and Does Not Repair Sessions

### Severity

High — the repair mechanism may be unable to run precisely when it is needed.

### Existing protection

The repository includes defenses for suspicious future `history_jobs` timestamps and leases, including `reconcileClockSkewedHistoryJobs()`.

### Remaining defects

- The sweep is invoked from account maintenance, which runs only after the current acquisition quantum returns.
- A blocked profile-sync prevents the sweep from executing.
- The history-job reconciler does not repair `crawl_sessions.created_at` ordering.
- Database time is not an independent source when PostgreSQL and the collector share the same incorrect host clock.
- Backward-clock detection alone does not create a recovery session for messages missed while the account worker remains stalled afterward.

### Required fix

- Run critical lease/clock reconciliation from an independent supervisor loop.
- Repair or stop relying on wall-clock ordering for crawl sessions.
- Gate acquisition startup on synchronized host time where the deployment permits it.
- Pause durable job creation during a detected large backward wall-clock step until time stabilizes.
- Add an integration test where PostgreSQL and the collector experience the same eight-hour rollback.

## Design Risk: Gap Sealing Has No End-to-End Completeness Check

### Severity

Medium — dependent on the completeness and stability of API cursor pagination.

A catch-up gap is sealed when the oldest MID in a returned page reaches or passes the target MID. The system does not automatically compare API-visible message IDs with database message IDs before writing `gap_filled_at`.

This is generally efficient and may be sufficient if the upstream cursor contract is reliable. It does not detect:

- an upstream page that silently omits messages;
- cursor instability during concurrent traffic;
- partial or malformed successful responses;
- an internal hole between page boundaries.

Recommended improvements:

- distinguish `cursor-reached` from `verified-complete` in operational state;
- perform a bounded overlap check at page boundaries;
- provide an optional post-catch-up verifier for high-value gaps;
- alert when API-to-DB verification finds missing IDs after a gap was sealed.

## Operational Defect: Stalled Jobs Remain Displayed as Running

The viewer reports persisted task status directly. It can therefore show `running` even when:

- the lease expired minutes ago;
- the heartbeat is stale;
- no progress has occurred;
- `started_at` is in the future;
- elapsed time is negative and rendered as zero.

The admin crawler-health endpoint can classify a stale heartbeat as offline, but there is no unified job-level state such as `stalled`, `orphaned`, or `clock-anomaly`, and no automatic recovery action is attached to that status.

Recommended improvements:

- derive and display stalled/orphaned state from lease and heartbeat data;
- show `created_at`, `started_at`, last progress time, lease owner, and lease expiry separately;
- alert on open gaps without active catch-up work;
- expose a safe reconcile/reclaim action rather than requiring direct database intervention.

## What Is Working Correctly

The catch-up implementation should be repaired rather than replaced. Its useful properties include:

- message inserts are idempotent by `(account_id, group_id, message_id)`;
- page persistence and session-cursor advancement are atomic;
- progress is saved after each successful page;
- catch-up work is normally processed in bounded message-page quanta;
- retry backoff and durable scheduling exist;
- release updates are owner-checked;
- open gaps are represented durably by `gap_filled_at IS NULL`;
- job `418` retained a valid cursor and 180 already-saved messages after the incident.

## Recommended Fix Order

### P0 — Data correctness

1. Order crawl sessions by `id`, not `created_at`.
2. Fence complete/fail/cancel/seal transitions by owner and claim generation.
3. Prevent false-success exhausted catch-ups; automatically reconcile open gaps without active jobs.

### P1 — Liveness and isolation

4. Break profile-sync into bounded, cancelable quanta with timeouts.
5. Move heartbeat, account-lease renewal, and repair sweeps outside the acquisition critical path.
6. Capture recovery sessions after stale-worker recovery and other long acquisition outages.

### P2 — Verification and operations

7. Add optional post-gap API-to-database verification.
8. Add stalled/orphaned task states and recovery controls to the viewer.
9. Add metrics and alerts for open gaps, orphaned jobs, stale heartbeats, and future timestamps.

## Required Regression Tests

At minimum, add tests for:

1. session ordering across a backward eight-hour clock step;
2. stale completion after another worker reclaims the lease;
3. stale failure after another worker reclaims the lease;
4. cancellation racing with a stale completing worker;
5. two empty catch-up pages leaving an open, automatically requeued gap;
6. a profile-sync operation exceeding the lease TTL;
7. a profile-sync operation that never resolves until aborted;
8. maintenance and heartbeat execution while profile work is slow;
9. more than one page of messages arriving during a live worker stall;
10. worker recovery creating a new crawl-session boundary;
11. full-host clock rollback affecting PostgreSQL, jobs, sessions, and leases together;
12. API-to-database verification reaching `missing=0` after recovery.

## Recovery Implication for the Current Incident

A collector restart is useful for terminating stuck browser operations and rebuilding account workers, but restart alone is not a complete or fully safe recovery guarantee while crawl-session ordering still depends on future-stamped `created_at` values.

The safe recovery sequence is:

1. Preserve job `418` and its cursor; do not delete the 180 saved messages.
2. Correct the session-ordering defect or perform a controlled reconciliation of the affected future-stamped session.
3. Ensure terminal job transitions are lease-fenced before allowing competing workers.
4. Restart or replace the stalled collector worker.
5. Reconcile every open gap with an active catch-up job.
6. Run catch-up until all targets are reached or explicitly reported as unavailable.
7. Re-run the API-to-database verifier and require `missing=0` for currently API-visible messages.

## Conclusion

The catch-up feature preserves useful durable state, but its current liveness and ownership guarantees are incomplete. The most urgent problems are not the message insert path; they are the control-plane invariants around session ordering, worker ownership, terminal transitions, and automatic requeueing.

Until these defects are fixed, an open gap cannot be assumed to heal automatically, and a green or `succeeded` job cannot by itself prove that the database is complete.
