# 2026-07-15 RTC/UTC Mismatch, Eight-Hour Clock Rollback, and Stale Crawl Jobs

## Status

- Confirmed on 2026-07-15. **Resolved the same day** — see [Resolution](#resolution-2026-07-15).
- The host clock is currently synchronized.
- No production data or job state was modified during this investigation.
- Jobs `415`, `418`, and `419` retained inconsistent timestamps or stale running state after the clock correction.

## Summary

At boot, the host's hardware clock (RTC) contained Taipei local wall time, while Linux was configured to interpret the RTC as UTC. Linux therefore initialized the system clock eight hours ahead. The host and all Docker containers ran with this incorrect time for approximately six and a half minutes.

When `systemd-timesyncd` finally contacted an NTP server, the system clock stepped backward by exactly eight hours. Crawl jobs created or updated before that correction retained future Unix timestamps. This caused incorrect dates in the viewer, zero or inconsistent elapsed times, future retry schedules, expired or future leases, and stale `running` jobs.

This was not only a frontend timezone-rendering problem. The persisted integer timestamps in PostgreSQL were themselves ahead of the corrected system time.

## User-Visible Symptoms

The task list showed:

```text
419  筰也的大哥哥  要开心鸭14群      profile-sync  running  2026-07-16 00:06  2m32s  0 / 0
418  陈陈想吃西瓜  茧房建筑师协会  catch-up      running  2026-07-16 00:02  0s     180 / 180
```

At the same time, the correct Taipei wall time was still `2026-07-15 16:xx`. The displayed task creation times were therefore almost eight hours in the future.

Specific inconsistencies included:

- Job `418` displayed an elapsed time of `0s` because its persisted `started_at` was later than the corrected current time.
- Job `418` had already fetched and saved 180 messages over nine pages, despite appearing to have run for zero seconds.
- Job `419` had a future `created_at`, but a correct `started_at` written after NTP synchronization. Its displayed creation time and elapsed time therefore came from different clock regimes.
- Job `419` remained `running` after its lease expired and stopped updating.
- Job `415`, which was not in the original two-row report, was affected by the same clock rollback and also remained active with future timestamps.

## Confirmed Timeline

All times below are Asia/Taipei unless explicitly marked as UTC.

### 1. Boot initialized the system from an incorrect RTC interpretation

The kernel log recorded:

```text
PM: RTC time: 16:01:16, date: 2026-07-15
rtc_cmos: setting system clock to 2026-07-15T16:01:17 UTC (1784131277)
```

The RTC value `16:01` was local Taipei time, but the kernel interpreted it as `16:01 UTC`. With the host timezone set to `Asia/Taipei`, the host consequently believed the local time was `2026-07-16 00:01`, eight hours ahead.

Docker recorded container start times in this incorrect clock regime, for example:

```text
/weibogroup-viewer-1    started=2026-07-15T16:01:54Z
/weibogroup-collector-1 started=2026-07-15T16:01:54Z
/weibogroup-postgres-1  started=2026-07-15T16:01:54Z
```

### 2. NTP synchronization was delayed

`systemd-timesyncd` repeatedly timed out while contacting the configured Arch pool servers from approximately `00:02` through `00:07` on the incorrect clock.

### 3. The clock stepped backward by eight hours

At the first successful synchronization, the journal recorded:

```text
2026-07-15T16:07:51+08:00 systemd-timesyncd: Contacted time server 122.117.253.246:123
2026-07-15T16:07:51+08:00 systemd-timesyncd: Initial clock synchronization to Wed 2026-07-15 16:07:51 CST
```

The collector log shows the discontinuity directly. Consecutive log entries changed from:

```text
2026-07-15T16:07:50Z
```

to:

```text
2026-07-15T08:07:51Z
```

This is an eight-hour backward step between consecutive seconds.

### 4. Current clock state became correct

After synchronization:

```text
Local time:                 2026-07-15 16:16 CST
Universal time:             2026-07-15 08:16 UTC
RTC time:                   2026-07-15 08:16
Time zone:                  Asia/Taipei (CST, +0800)
System clock synchronized:  yes
NTP service:                active
RTC in local TZ:            no
```

The current RTC and UTC time agree. The unresolved question is what wrote Taipei local time into the RTC before this boot. A dual-boot operating system, firmware setting, or previous host configuration is the likely source, but that origin was not proven during this investigation.

## Affected Database Records

### Job 418: catch-up

```text
id                 418
status             running
created_at         1784131329
started_at         1784131329
updated_at         1784131631
next_run_at        1784131651
attempts           2
pages_done         9
fetched_count      180
saved_count        180
lease_owner        NULL
lease_expires_at   NULL
```

At diagnosis time, `created_at` and `started_at` were roughly 7 hours 49 minutes ahead of PostgreSQL's corrected `now()`. The job had completed nine pages and then hit request timeouts. Its retry timestamp was written before the clock rollback, leaving the next retry in the apparent future.

The task was actually created and started at approximately `2026-07-15 16:02:09` Taipei time, not `2026-07-16 00:02:09`.

### Job 419: profile-sync

```text
id                 419
status             running
created_at         1784131603
started_at         1784102875
updated_at         1784102875
next_run_at        1784218003
lease_owner        2ca25902c464#1
lease_expires_at   1784102995
```

The job was created before synchronization but claimed after synchronization:

- Inferred real creation time: approximately `2026-07-15 16:06:43` Taipei.
- Actual start time: `2026-07-15 16:07:55` Taipei.
- Lease expiry: `2026-07-15 16:09:55` Taipei.

The lease expired, but the row remained `running` and did not receive further updates during the investigation.

### Job 415: profile-sync

Job `415` was also active with a future `started_at`, `updated_at`, and `next_run_at`. It was affected by the same incident and may have prevented job `418` from progressing normally in the same account worker.

## Root Cause

The confirmed proximate cause was an RTC/UTC configuration mismatch at boot:

1. Linux was configured with `RTC in local TZ: no`, meaning the hardware clock must contain UTC.
2. `/etc/adjtime` also declared `UTC`.
3. The RTC nevertheless contained Taipei local time (`16:01`) at boot.
4. The kernel interpreted that value as UTC, making local time eight hours ahead.
5. PostgreSQL and the application containers share the host kernel clock, so both application time and database `now()` were wrong during this window.
6. NTP corrected the clock only after jobs, leases, heartbeats, and retry timestamps had already been persisted.

## Why Existing Clock-Skew Defenses Were Insufficient

The earlier fix documented in [bug-2026-07-10-clock-skew-timezone-catchup.md](./bug-2026-07-10-clock-skew-timezone-catchup.md) moved durable scheduler timestamps from Node.js `Date.now()` to PostgreSQL `now()` and added suspicious-future reclaim logic.

Those changes protect against a skewed application process when PostgreSQL has a correct clock. They cannot prevent bad timestamps when PostgreSQL and the application run on the same host and the entire host clock is wrong.

The suspicious-future reclaim logic did help job `419` become claimable after the rollback, despite its future schedule. However, it did not fully recover all in-flight account work. Account leases, worker heartbeats, job leases, and active browser operations crossed the backward time step, leaving the affected workers and jobs in inconsistent states.

## Operational Impact

- Task creation and start times could appear on the following calendar day.
- Elapsed-time calculations could become negative and be displayed as zero.
- Retry and periodic schedules could be delayed by approximately eight hours.
- Job and account leases could remain apparently valid far into the future or become stale after the rollback.
- Worker heartbeat timestamps could remain in the future.
- A job could remain `running` even though its lease had expired and no progress was being recorded.
- Catch-up processing could be delayed, increasing the risk that a downtime gap remains unsealed.

No evidence from this investigation proves that messages were permanently lost. The durable catch-up state still existed, including job `418`'s cursor and 180 persisted messages, but the affected jobs required recovery before normal guarantees could be trusted again.

## Recommended Remediation

### Host-level prevention

1. Keep the RTC in UTC on every operating system that can boot this machine.
2. If the machine dual-boots Windows, configure Windows to use UTC for the hardware clock rather than writing local time.
3. Verify the RTC before and after reboot with `timedatectl status` and `hwclock --show`.
4. Provide reliable, reachable NTP sources during early boot. The incorrect clock persisted for several minutes because the initial NTP requests timed out.
5. Delay Docker and the Weibogroup services until initial time synchronization completes, for example by ordering their systemd unit after `systemd-time-wait-sync.service` or an equivalent synchronization gate.

### Application-level resilience

1. Add a startup guard that refuses to claim or create durable jobs until the host reports synchronized time, where the deployment environment supports that signal.
2. Detect large backward wall-clock jumps and temporarily pause durable scheduling, lease renewal, and job creation until the clock stabilizes.
3. Add an operational audit for active rows whose `created_at`, `started_at`, `updated_at`, `next_run_at`, or lease timestamps are implausibly far in the future.
4. Add a controlled recovery path that clears stale leases and re-evaluates future schedules after a confirmed backward clock step.
5. Make the viewer distinguish `created_at` from `started_at` and display an explicit clock-anomaly warning instead of silently clamping a negative elapsed time to zero.
6. Add an integration test where the database and collector experience the same simulated eight-hour host clock rollback. Existing tests primarily cover application-clock skew relative to database time.

## Incident Recovery Recommendation

After confirming that the host clock is synchronized:

1. Restart the collector so in-flight browser operations, maintenance loops, account leases, and heartbeat state are rebuilt under the corrected clock.
2. Reconcile active jobs `415`, `418`, and `419` rather than waiting for contaminated future timestamps.
3. Confirm that catch-up job `418` resumes from its stored cursor or is safely re-created without losing the already persisted 180 messages.
4. Verify that the associated crawl session is eventually sealed with `gap_filled_at`.
5. Re-run the active-future-timestamp audit and confirm that no active job or lease remains ahead of current time beyond its legitimate scheduling interval.

These recovery steps were recommendations only and were not executed as part of this diagnosis.

## Useful Verification Queries

Find active jobs containing future timestamps:

```sql
WITH clock AS (
  SELECT extract(epoch FROM now())::bigint AS now_epoch
)
SELECT
  id,
  account_id,
  job_kind,
  status,
  created_at - now_epoch AS created_delta_seconds,
  started_at - now_epoch AS started_delta_seconds,
  updated_at - now_epoch AS updated_delta_seconds,
  next_run_at - now_epoch AS next_run_delta_seconds,
  lease_expires_at - now_epoch AS lease_delta_seconds
FROM history_jobs
CROSS JOIN clock
WHERE status IN ('queued', 'running', 'canceling')
ORDER BY id;
```

Check host synchronization and RTC interpretation:

```bash
timedatectl status
sed -n '1,3p' /etc/adjtime
sed -n '1,20p' /proc/driver/rtc
```

Find the boot-time correction in the journal:

```bash
journalctl -b --no-pager -o short-iso \
  -g '(?i)(system clock|time.*sync|clock.*step|ntp|rtc|synchroniz)'
```

## Resolution (2026-07-15)

Follow-up diagnosis against the still-running stack found a fourth, live failure
this report had not identified: **both account workers were completely wedged**
from the moment of the rollback (worker heartbeats and account-lease renewals
stopped at 08:07 UTC; only browser-push realtime events kept flowing).

### Root cause of the wedge

`AccountSessionGovernor` clocked itself with `Date.now()`. Its token-bucket
`refill()` clamped negative elapsed time to zero **without re-anchoring
`lastRefillAt`**, so after the −8h step the bucket refilled nothing until the
wall clock caught back up (~8 hours). `acquire()` spun in short sleeps waiting
for tokens that never came, blocking the entire account-worker loop — job
quanta, heartbeats, lease renewal, fallback polls.

### Fixes shipped

1. **Governor rides a monotonic clock** (`performance.now()`); all its state is
   in-memory relative time, so wall-clock steps in either direction can no
   longer affect pacing. `refill()` additionally re-anchors and caps cooldown
   windows if an injected clock ever steps backward.
2. **`claimDueHistoryJob` suspicious-future reclaim widened** to running jobs
   whose lease has *expired* (previously required `lease_owner IS NULL`), which
   was exactly job `419`'s unreclaimable shape.
3. **New clock-skew sweep** (`reconcileClockSkewedHistoryJobs`, run on the
   breaker-independent 30s maintenance cadence): clamps impossible-future
   `created_at`/`started_at`/`updated_at` on active jobs, clamps `next_run_at`
   for contaminated rows or rows beyond the kind-specific legitimate horizon,
   and clears far-future leases. This is the durable "controlled recovery path"
   recommended above, and it runs automatically — no operator action needed
   after a future clock incident.
4. **Backward wall-clock steps are now logged** by the account maintenance pass
   (mirror of the suspend/resume detector).

Regression tests cover the governor rollback starvation (red against the old
code), the expired-lease reclaim shape, and the sweep's repair/no-touch
boundaries. Full suite: 425 passed.

### Recovery outcome

After rebuilding and restarting the collector, the new workers stole the stale
future account leases, the sweep repaired jobs `415`, `418`, and `419` within
one maintenance cadence, catch-up `418` resumed from its stored cursor with all
180 previously persisted messages intact, and a new startup catch-up (`420`)
sealed the gap opened while the workers were wedged.

Host-level prevention (RTC kept in UTC, reachable early-boot NTP, delaying the
stack behind time synchronization) remains recommended operations work and was
not changed by this fix.

## Conclusion

Jobs `418` and `419` were genuinely affected by an eight-hour host clock error. The incident originated below the application layer: the hardware clock contained local time while Linux expected UTC, and NTP corrected the resulting system time only after the application stack had started processing work.

The current database-time and suspicious-future safeguards reduce damage from process-local clock skew, but they do not fully protect a single-host deployment when the host, PostgreSQL, Docker, and all workers share the same incorrect clock. Preventing recurrence requires both correct RTC/NTP boot behavior and an application startup/recovery strategy for large wall-clock discontinuities.
