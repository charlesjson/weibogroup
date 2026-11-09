# Acquisition latency and stale management status — 2026-11-03

## Evidence (Asia/Shanghai)

The account `8014516591` remained authenticated and its worker heartbeats were
live. A `tt` poll began at 17:06:20 and logged completion at 17:12:17. A database
snapshot showed a reverse quote lookup waiting on `DataFileRead` for over six
minutes and missing-outbox reconciliation reading for over seventeen minutes.
Other connections waited on `WALSync`/`WALWrite`.

The management badge considers a tracked group active when `lastPollAt` is
within `max(60 seconds, 3 × pollInterval)`. The deployed interval was 15 seconds.
PostgreSQL `now()` represents the transaction start, so the old activity stamp
could already be stale when a long transaction committed. The management page
also cached its initial group response indefinitely.

These observations establish expensive application paths and database I/O
waiting; they do not establish a physical disk fault.

## Changes in 1.0.20

- Acquisition commits messages, crawl coverage, alert events and durable quote
  repair requests in one transaction. It no longer performs quote lookups before
  committing. Matcher drains the derived work independently every five seconds.
- A repair transaction has a 1500 ms statement budget and checks elapsed work
  between expansion/resolution steps. A failed batch backs off for sixty seconds
  and is retried as individual messages. Each pass takes at most twenty requests
  and stops starting groups after five seconds. A single pathological repair can
  continue to defer without rolling back acquired messages.
- Queue revisions preserve concurrent re-enqueues. Successful changes increment
  a durable group quote revision. Viewer's existing database reconciliation emits
  `quote-repair` events even without Redis; the frontend refreshes quotes on
  already-loaded messages without replacing history or search metadata.
- Missing-outbox reconciliation takes at most 2000 primary-key candidates every
  five seconds **before** checking for missing events. Only missing keys load
  payload data. The cursor wraps, including old eligibility upgrades and late
  commits. It is process-local: restart repeats from the beginning, with the
  existing unique event key preventing duplicates. A complete 520k-row sweep
  needs roughly 22 minutes at this rate, excluding query time and failures;
  ordinary newly acquired messages still enter the outbox in their commit.
- Asset upserts compare the effective retained values, avoiding row versions and
  WAL for incoming null metadata that changes nothing.
- A latest-message scheduling turn allows one coalesced rerun, then yields to
  other groups. Deferred session-capture intent survives into the next turn.
- Successful poll timestamps use the current database clock at the status write,
  rather than the start of the acquisition transaction. Database connections have
  service-specific `application_name` values for future diagnosis.
- The visible account-management page refreshes group status every fifteen
  seconds and coalesces WebSocket refresh requests. Hidden pages and other tabs
  do not poll. Failed reads retain the last successful state, and refreshes do
  not replace the account settings draft.

Migration `0075_bounded_ingestion_work` adds a small repair queue and a defaulted
quote revision on groups. It does not rewrite the message archive or rebuild its
indexes. Application rollback to 1.0.19 is structurally compatible, but that
version will not drain pending quote repair requests.

## Validation

- `src/db/ingestion-performance.test.ts` drives the real reconciliation SQL with
  `EXPLAIN ANALYZE`: a requested 50-row pass inspected 5000 archived rows before
  the change. It now satisfies the bounded-input assertion. The test also checks
  no-op asset MVCC versions, cursor wrap/eligibility upgrades, and activity clock
  semantics.
- `src/db/repo/quote-repairs.test.ts` injects a real PostgreSQL statement timeout,
  verifies acquired messages/outbox/progress remain committed, restarts the
  repair adapter and verifies recovery. It also covers concurrent re-enqueues
  and splitting failed batches.
- The scheduler fairness regression failed with consecutive `group-1` requests
  before the fix; it now reaches `group-2` after one coalesced rerun.
- 258 backend tests passed, covering ingestion, history/coverage, session
  recovery, matcher retry, account lifecycle, tenant isolation, contracts and
  migration metadata. The separate persistence/quote suite also passed.
- 28 management browser tests passed. The quote-repair browser regression checks
  that an already visible reply gains its link without a new message and keeps
  the composer draft. Typecheck, migration metadata and runtime image checks pass.

## Architecture and RPC

Keep PostgreSQL as the durable handoff for acquisition, notifications and repair
requests. Redis/WebSocket remains a refresh mechanism, not the source of truth.
Wrapping these repository calls in RPC would retain the same SQL scans and WAL
writes while adding a network hop and retry semantics. Replacing the transactional
outbox with a synchronous RPC would introduce a double-write failure window.

RPC becomes useful for a separate control plane when collectors actually run on
multiple machines or need account sharding and centralized browser capacity.
Task identities, leases, cancellation and idempotency would still be durable.
The next performance work should follow observed queue age, query duration and
storage waits, rather than expanding connection pools or adding a query RPC tier.

## Additional database indexes found during rollout

Cold-start verification exposed `listBrokenFidAssets` scanning the entire asset
heap for missing file URLs. A partial index on account/message for `fid` rows
with null/empty URLs makes this a targeted lookup. A covering primary-key-order
index includes alert eligibility/deletion flags so the bounded outbox page can
use an index-only scan instead of fetching archived message heap pages.

These definitions are in idempotent migration `0076_ingestion_lookup_indexes`.
They are installed online with `CREATE INDEX CONCURRENTLY`, separately from the
already-built 1.0.20 application package (which contains migration 0075). The next
source-based deployment can apply 0076 normally and record its journal entry;
`IF NOT EXISTS` preserves the online indexes. No second application restart is
needed to use the indexes.

The added regression assertion runs the actual outbox statement after vacuuming
its fixture and verifies an `Index Only Scan` on messages. Eight focused index,
migration and ingestion tests pass after this schema addition.

## Online acceptance

Installed 1.0.20 on `chestnut`; all five business containers run the verified
image with zero restarts. Their compiled bundle hashes match the packaged OCI
layers. The index-only follow-up was created concurrently and both indexes are
valid/ready. At 18:36:09 Asia/Shanghai, all four groups had successful activity
6–9 seconds earlier; `8014516591` was at 7 seconds / 9 seconds. Health was 200,
users/accounts/groups remained 1/2/4, and visible messages grew from 522495 before
installation to 522521. Eight ordinary quote tasks were pending with zero
retrying tasks, down from eleven retries during cold startup/index creation.

The 2000-key candidate read used `idx_messages_outbox_scan` with only eight heap
fetches and 0.423 ms execution time (2.093 ms planning). The missing-FID lookup
used its partial index with 0.013 ms execution (175.915 ms cold planning). These
are individual read plans, not timings for the entire reconciliation pass. The
last snapshot still had a 6.686-second matcher read and subsecond WAL waits; the
change does not claim to eliminate storage latency.

Deployment evidence is in `release/weibogroup-1.0.20-deployment.json`, snapshots
and `release/weibogroup-1.0.20-index-plans.txt`. The old application's long outbox
scan ended before a guarded cancellation attempt, which canceled zero queries.
