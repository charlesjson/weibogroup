# Crawler System Architecture Review and Improvement Recommendations

Review date: 2026-07-01  
Review baseline: commit `4fd1c38` plus uncommitted changes in the current working tree  
Review scope: Docker Compose, Nginx, four Node.js services, the Playwright collection pipeline, PostgreSQL/Redis, history jobs, account onboarding, Telegram alerts, HTTP/WebSocket, database models, function declarations, types and interfaces, migrations, testing, and operations.

> This report is a static code and configuration review. Type checking, the production frontend build, and 202 automated tests passed in this working tree; no real Weibo/Telegram external calls, load tests, or long-running fault injection were performed. The current environment cannot access the Docker daemon, so the state of running containers was not used as a basis for the conclusions.

## 1. Summary

The current system has established a sound foundational architecture based on “the database as the source of truth, with processes separated by responsibility”: collection, rule matching, Telegram delivery, and the web service are independent; message primary keys provide idempotency; the alert pipeline uses PostgreSQL queues and `SKIP LOCKED`; Redis carries only disposable real-time notifications; and accounts use isolated browser contexts. These are the right design choices.

However, the system is not yet suitable for direct exposure to an untrusted network or for horizontal scaling of the collector. The highest-priority work is not further file splitting, but addressing these four system boundaries:

1. The Web API has no authentication or authorization. External callers can read messages, send Weibo group messages, delete data, modify Telegram configuration, and initiate login flows.
2. Long-running historical backfills execute inside the account main loop, blocking fallback polling, heartbeats, session refreshes, and profile synchronization; this is especially likely to create collection gaps when the real-time pipeline fails.
3. The collector has no account-level distributed lease, and account IDs are modified while workers are running. Duplicate workers can compete for the same Chromium profile and may reset each other’s history job state.
4. Standard Weibo API requests have no unified timeout or application-level response validation. Authentication failures, rate limits, or malformed HTTP 200 responses may be interpreted as “history collection is complete.”

Complete the P0/P1 items before undertaking large-scale module refactoring. Merely rearranging directories or adding interface names will not solve scheduling, fairness, or ownership problems.

## 2. Current Container and Data Topology

```mermaid
flowchart LR
    Browser[Browser] --> Nginx[nginx :8080/:8443]
    Nginx --> Viewer[viewer / Fastify]
    Viewer --> PG[(PostgreSQL)]
    Viewer <--> Redis[(Redis Pub/Sub + L1 cache)]

    Collector[collector / Playwright] --> Weibo[Weibo Web/API/Bayeux]
    Collector --> PG
    Collector --> Redis

    Matcher[matcher] --> PG
    TelegramWorker[telegram-worker] --> PG
    TelegramWorker --> Telegram[Telegram Bot API]

    PG -->|alert_events| Matcher
    Matcher -->|telegram_jobs| PG
```

### 2.1 Container Responsibilities and Ownership

| Container         | Primary responsibilities                                                   | Persistent state             | Main dependencies  | Review comments                                                                                                      |
| ----------------- | -------------------------------------------------------------------------- | ---------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `postgres`        | All business facts, jobs, and outboxes                                      | `postgres-data`              | Local disk         | Correct choice as the source of truth; requires backups, resource limits, and a single migration owner.             |
| `redis`           | collector→viewer real-time events and media L1 cache                        | None                         | Memory             | Appropriate for reconstructible state; failover behavior after disconnection is incomplete.                         |
| `collector`       | Login, real-time listening, latest/history messages, members/profiles, FID metadata, onboarding | `weibo-profiles`, PG | Weibo, PG, Redis | Too many responsibilities share the account main loop/pages; long jobs starve maintenance tasks.                    |
| `viewer`          | HTTP, WebSocket, admin UI, media proxy, direct Weibo message sending        | PG, Redis cache              | PG, Redis, Weibo   | Combines read APIs, an administrative control plane, and a Weibo client with account cookies; security boundary is too broad. |
| `matcher`         | Consume `alert_events`, match rules, generate `telegram_jobs`               | PG                           | PG                 | Durable queue design is sound; semantics whereby rule changes affect only future events need clarification.         |
| `telegram-worker` | Alert delivery and Bot command long polling                                 | PG                           | PG, Telegram       | Delivery queue is recoverable; Bot configuration hot reload is incomplete, and delivery is at-least-once.          |
| `nginx`           | TLS, static files, reverse proxy                                             | Host `public/`, certs, logs  | viewer             | Static artifact source is disconnected from the Docker build; no authentication layer; CSP variable is not applied. |

### 2.2 Persistence Boundaries

- PostgreSQL is the only durable source of truth. `messages`, `history_jobs`, `crawl_sessions`, `alert_events`, and `telegram_jobs` must all recover after a process restart.
- Redis is configured without RDB/AOF (`docker-compose.yml:22`), so it may only carry advisory events and caches; it must not become the sole source of any state.
- Chromium profiles exist only in the `weibo-profiles` named volume (`docker-compose.yml:50`). They must remain consistent with `profile_dir` in the database and be included in the backup strategy.
- Nginx uses the host’s `./public` directory (`docker-compose.yml:120`), while the frontend is built inside the viewer/telegram image builders. These artifacts are not copied into the same immutable image used by Nginx.

## 3. Current Runtime Flows

### 3.1 Account Collection

1. The supervisor loads enabled accounts every 15 seconds.
2. Each account starts a persistent Chromium context.
3. It verifies login, saves cookies, and synchronizes the account UID, contacts, and tracked groups.
4. It fetches the latest page for each group, creates `crawl_sessions`, and creates gap-fill jobs.
5. It starts the Bayeux real-time page.
6. The account main loop processes all history jobs before fallback polling, heartbeats, session refreshes, and profile synchronization.

Step 6 is the most significant scheduling defect. `processHistoryJobs()` runs continuously until its queue is empty, while a single backfill can itself run for hours. The relevant code is in `src/services/collector-service.ts:93-133` and `src/services/collector/history.ts:145-338`.

### 3.2 Message Persistence and Alerts

```mermaid
sequenceDiagram
    participant W as Weibo API
    participant C as collector
    participant P as PostgreSQL
    participant M as matcher
    participant T as telegram-worker
    participant TG as Telegram

    C->>W: query_messages
    W-->>C: raw messages
    C->>P: users/messages/assets upsert
    C->>P: insert alert_events
    M->>P: claim alert_events
    M->>P: insert keyword_hits + telegram_jobs
    T->>P: claim telegram_jobs
    T->>TG: sendMessage
    T->>P: sent / failed / dead
```

The idempotency keys and database claim mechanism in this pipeline are sound. However, message upserts and `alert_events` insertion are not performed in the same transaction and rely on the matcher’s compensating scan. Historical and real-time messages also share `persistMessages()` without an explicit “whether notifications are allowed” policy.

### 3.3 Viewer Real-Time Updates

- Normal path: collector→Redis Pub/Sub→viewer→WebSocket.
- If Redis is unavailable when the viewer starts: the viewer polls PostgreSQL every two seconds.
- If Redis is available at startup but disconnects later: DB polling fallback is not currently enabled.
- Account offline detection also runs only inside the polling fallback interval (`src/viewer/ws/realtime.ts:87-107`). In normal Redis mode, a collector that dies abruptly may not generate an offline event.

## 4. What Is Done Well

1. **The service decomposition is directionally correct.** The collector, matcher, Telegram delivery, and viewer do not run in one process, giving them relatively clear failure domains.
2. **PostgreSQL queues provide basic recovery.** `alert_events` and `telegram_jobs` use atomic UPDATE operations, `FOR UPDATE SKIP LOCKED`, and stale claims, allowing multiple consumers to work without claiming the same row.
3. **Message writes are idempotent.** The `(account_id, group_id, message_id)` primary key, upserts, and recalled-content protection tolerate repeated collection.
4. **Message IDs are not converted to JavaScript Number.** `compareMessageId` and SQL ordering expressions avoid cursor errors beyond `Number.MAX_SAFE_INTEGER`.
5. **Redis is treated as an optional acceleration layer.** Core data does not exist only in Redis.
6. **Account browsers are isolated.** One persistent context per account helps isolate cookies and session failures.
7. **Some local interfaces already exist.** `EventPublisher`, `LatestScheduler`, `FidWorkQueue`, and `AccountSupervisor` establish several collaboration boundaries.
8. **Test database isolation is good.** Each database test creates an independent schema, allowing migration and repository behavior to be tested in parallel.

## 5. Findings

### P0: Address Immediately

#### P0-2 Historical Backfills Starve Account Maintenance and Fallback Collection

The account loop executes `await processHistoryJobs(...)` before heartbeats, fallback polling, and session refreshes (`src/services/collector-service.ts:93-119`). A backfill is an unbounded job; as long as it has not finished, later tasks receive no scheduling opportunity.

Practical consequences:

- Redis account heartbeats stop;
- fallback polling does not run when the real-time listener fails;
- cookie/session refresh does not run;
- contacts and tracked groups are not refreshed;
- profile synchronization does not run;
- newly created high-priority catchup jobs cannot preempt a running backfill.

Convert history jobs into “single-page time slices”: claim/lease job→fetch one page→persist→set `next_run_at`→return to the scheduler. The account scheduler should use weighted fair scheduling across latest, catchup, backfill, and maintenance work instead of allowing one function to monopolize the main loop.

#### P0-3 Account Worker Ownership Is Unstable

The supervisor uses `account.id` as a Map key (`src/services/collector/supervisor.ts:36-39`), but `runAccountWorker` mutates `account.id` in place after login (`src/services/collector-service.ts:40-45`). The `finally` block then removes the Map entry using the modified ID (`src/services/collector/supervisor.ts:56-60`). The old key may therefore remain permanently, and the next reconciliation may start another worker for the new ID.

Duplicate workers can:

- open the same persistent profile simultaneously;
- issue concurrent requests for the same account and groups;
- execute `resetRunningJobs(accountId)` at startup, requeuing work currently executed by another worker;
- generate duplicate heartbeats, sessions, and profile synchronizations.

Recommendations:

- make `RuntimeAccount` immutable and use an immutable internal account key as the supervisor key;
- return a new object when resolving the UID and perform migration through an explicit supervisor `rekey(oldKey,newKey)`;
- add a PostgreSQL account lease table or advisory lock; the collector must hold the lease before opening a profile;
- add `lease_owner` and `lease_expires_at` to history jobs, and prohibit unconditional bulk `resetRunningJobs` operations without ownership checks.

#### P0-4 Weibo API Failures May Be Treated as “History Fully Collected”

The standard `fetchJsonInPage()` checks only the HTTP status and has neither a timeout nor validation of application-level JSON fields (`src/weibo/api.ts:54-68`). The history logic treats `result.messages || []` as the result and, after one retry, marks an empty array as exhausted.

Weibo authentication expiry, rate limiting, risk controls, or format changes may return HTTP 200 without `messages`. The CLI crawler already treats a missing `messages` array as a session/throttling error, but the online collector does not provide the same protection.

Introduce a unified `WeiboGateway`:

- every request uses an AbortController timeout;
- responses are checked with a runtime schema;
- explicitly distinguish `PageResult.empty`, `AuthExpired`, `RateLimited`, `MalformedResponse`, and `TransientNetworkError`;
- set `exhausted=true` only for a validated empty page;
- cancellation and duration limits must abort an in-flight request, rather than being checked only between pages.

#### P0-5 Historical Messages Enter the Real-Time Telegram Alert Pipeline

`persistMessages()` does not distinguish `realtime`, `startup`, `catchup`, and `backfill`; every newly inserted message creates an `alert_events` row (`src/services/collector/messages.ts:31-65`). A deep historical backfill can therefore send a large volume of old messages to Telegram.

Make collection source and notification policy explicit parameters:

```ts
type IngestSource =
  | "realtime"
  | "latest-poll"
  | "catchup"
  | "backfill"
  | "viewer-send";
type NotificationPolicy = "enqueue" | "index-only";
```

By default, only realtime/latest-poll should use `enqueue`. If historical jobs require historical keyword statistics, write a separate keyword indexing job instead of reusing the real-time notification outbox.

### P1: High Priority

#### P1-1 The FID Queue Is Effectively Unbounded

The comment calls it a bounded queue, but the implementation limits only `active=2`; the `pending` array has no upper bound (`src/services/collector/fid-queue.ts:17-19,61-69`). A long backfill can continuously produce FIDs, causing memory growth and an indefinite drain during shutdown.

Set a queue capacity, deduplicate by FID, make `enqueue` return a Promise and provide backpressure, support AbortSignal, and record pending/active/dropped metrics. A more robust approach is to implement FID enrichment as a durable PostgreSQL job.

#### P1-2 Account Startup and Profile Synchronization Cannot Be Canceled Promptly

Before checking `shouldStop`, the collector performs login, contact synchronization, session initialization for every group, and a full profile sync (`src/services/collector-service.ts:33-76`). The profile scraper may fetch many users sequentially and has no AbortSignal internally. It may continue running for a long time after an account is disabled or the container is stopped.

In addition, Docker Compose’s default stop grace period is usually shorter than the 25-second shutdown timer in the code (`src/services/collector-service.ts:167-170`), so Docker may send SIGKILL before the intended drain completes.

Pass the same AbortSignal to all long-running loops; configure `stop_grace_period` for the collector; paginate and cap profile synchronization, with durable checkpoints.

#### P1-3 The Collector Cannot Be Safely Scaled Horizontally

Compose currently has only one collector, but the code does not prevent a second instance from starting. Account profiles are exclusive resources, the supervisor has no database lease, and `resetRunningJobs` has no owner condition. Scaling or rolling deployments can cause profile locks, duplicate collection, and job-state contention.

Choose explicitly:

- short term: enforce collector `replicas=1` and deploy stop-old-before-start-new;
- long term: use account leases plus fencing tokens, and validate the token on all worker writes and job claims.

#### P1-4 The Nginx Static Asset Build Chain Is Broken

The viewer/telegram Dockerfile runs the Vite build inside its image, but Nginx does not use `/app/public` from those images. It mounts the host’s `./public` (`docker-compose.yml:117-121`), while `public/` is excluded by `.dockerignore`/`.gitignore`. Running `docker compose up --build` from a clean checkout may serve a blank or stale UI.

Use a dedicated frontend build stage/image, then have Nginx run `COPY --from=frontend-builder /app/public /app/public`; alternatively, serve all static requests through the viewer and avoid maintaining two static-file sources.

#### P1-5 Redis Failover Is Decided Only at Startup

The viewer starts polling fallback only if the initial subscriber is unavailable. If Redis connects successfully at startup and disconnects later, the viewer does not switch automatically. The account offline watchdog also lives inside the fallback timer, so normal Redis mode has no timeout detection.

Run low-frequency DB reconciliation continuously (for example, every 10–30 seconds), using Redis only to reduce latency. The subscriber should expose its connection state and increase the DB polling frequency during a disconnection. Events should carry a monotonic sequence, or use an `(updated_at,id)` watermark rather than only second-resolution `updated_at > last`.

#### P1-6 Migrations Have No Single Owner, and Metadata Has Drifted

Every Node service runs migrations in `ChatDatabase.open()` (`src/db/index.ts:73-93`), while Compose starts collector, viewer, matcher, and telegram-worker concurrently. There is no explicit advisory lock or dedicated migration service.

Meanwhile, `drizzle-pg/meta` contains snapshots only for 0000–0002; later migrations 0003–0015 are mostly handwritten, and a `_journal.json.tmp` exists. The README still instructs users to run `npm run db:generate`, which may produce unreliable diffs from the stale snapshot.

Create a one-shot `migrate` container and make other services depend on its success; repair the snapshot/journal history; in CI, run migrations once against an empty database and once against a database from the previous release.

#### P1-7 History Job Deduplication Has a Race Condition

`enqueueBackfillJob` selects an active job before inserting, and the database has no partial unique constraint. Two concurrent HTTP requests can insert active jobs for the same account/group. Catchup jobs have the same issue.

Use a database constraint or a separate active-job key table, and atomically return the existing job through `INSERT ... ON CONFLICT`.

#### P1-8 The Viewer Media Proxy Can Cause Memory and Database Bloat

Although media requests are limited to three concurrent operations, upstream fetches have no timeout, and each response is fully loaded into memory with `arrayBuffer()` (`src/viewer/services/weibo/asset-proxy.ts:75-86,146-148`). It may then be written in full to PostgreSQL bytea and as base64 to Redis. There are no per-object or total cache-size limits.

Use streaming forwarding, Content-Length/actual-byte limits, and an AbortSignal timeout. Do not store large files in PostgreSQL; use a size-limited disk/object-storage cache.

#### P1-9 Telegram Bot Hot Reload Is Incomplete

The poller is rebuilt only when the bot ID changes (`src/services/telegram-worker-service.ts:135-143`). Changes to the token, proxy, or `adminChatIds` leave the old poller running. If `bot.launch()` fails, the poller is still immediately written to the pollers Map (`src/services/telegram-worker-service.ts:110-119`), preventing subsequent retries.

Compute a fingerprint for each bot configuration. When it changes, successfully start the new poller before replacing the old one; a failed launch must not be registered as running. Token ownership should be stored in the poller handle rather than looked up from an already refreshed cache.

#### P1-10 The Supervisor Hot Path Uses Heavy Queries and Repeatedly Overwrites the Database with Configuration

Every 15 seconds, `loadRuntimeAccounts()` calls `seedConfigAccounts()` and then the management-page-oriented `listAccounts()` (`src/services/collector/accounts.ts:37-55`). The latter joins groups and messages by account and performs distinct counts (`src/db/repo/accounts.ts:60-79`), creating a group×message intermediate result.

In addition, each reconciliation lets YAML accounts overwrite DB values for enabled/profileDir/label, so disabling an account in the administration page may not persist.

Add a lightweight, strongly typed `listEnabledRuntimeAccounts()`; run configuration seeding only at startup or during explicit synchronization; define a clear precedence between YAML and the database.

#### P1-11 Onboarding Profile Replacement and State Updates Are Unsafe

After a successful login, onboarding recursively deletes the existing `/profiles/<uid>` before renaming the new profile (`src/services/collector/onboarding.ts:112-126`). If a worker is already running for the same UID, this corrupts its profile. Filesystem replacement and database updates are also not transactional.

Canceled/expired/succeeded/failed updates use no compare-and-set; the outer catch can overwrite canceled with failed (`src/services/collector/onboarding.ts:65-69`, `src/db/repo/onboarding.ts:112-123`).

Before onboarding the same UID, stop and lease-lock its account; use staging→backup→atomic rename; require an allowed previous state for terminal-state updates.

#### P1-12 Database Integrity Depends on Application Conventions

Core tables lack several foreign keys: groups→accounts, messages→groups, message_assets→messages, history_jobs/crawl_sessions→groups, and group_members→groups. `renameAccount()` must update multiple tables manually, but currently omits `group_members` and `alert_events` (`src/db/repo/accounts.ts:110-121`).

Add foreign keys/cascades, or use an immutable internal account primary key and treat the Weibo UID as an updatable business field to avoid renaming primary keys across tables.

#### P1-13 Credentials and Runtime Configuration Are Insufficiently Protected

- Weibo cookies, Telegram bot tokens, and proxy passwords are stored in plaintext in the database;
- Compose uses the default PostgreSQL password;
- a `.gitignore` comment says runtime configuration contains credentials, but it ignores only `config/config.json`, while the current `config/config.yaml` is tracked by Git;
- backup and permission policies for logs and profiles are undocumented.

Use Docker secrets/environment injection for the database password; use application-level envelope encryption for sensitive columns; ignore all runtime configuration variants and provide an example; establish profile/database backup and recovery procedures.

#### P1-14 Collection Writes Follow Two Inconsistent Paths

The collector uses `persistMessages()`, which updates crawl state, queues FID work, and creates the alert outbox. The viewer’s Weibo client uses the lower-level `persistBatch()` (`src/viewer/services/weibo/client.ts:48-71`), so none of those side effects occur there. The CLI uses a third combination.

Create a single `MessageIngestor`, with callers explicitly passing source/policy; all paths should share transaction, crawl-state, enrichment, and outbox rules.

#### P1-15 Application Health Checks and Resource Boundaries Are Missing

Only PostgreSQL and Redis have health checks. The collector, viewer, matcher, telegram-worker, and Nginx have no liveness/readiness checks; no CPU or memory limits exist; pino writes both to stdout and to unrotated files; and the repository contains no PostgreSQL backup job.

Provide `/health/live`, `/health/ready`, and a worker heartbeat table; configure log rotation, resource limits, and a backup/restore smoke test.

#### P1-16 The Profile Volume Upgrade and Backup Path Is Unclear

Compose currently uses the `weibo-profiles` named volume, while the README still documents the `./profiles` bind mount. When an existing deployment moves from the bind mount to the named volume without a one-time copy step, the collector sees an empty profile and loses the login session.

Standardize on one storage model, provide explicit `profile-migrate`/backup/restore commands, and verify before upgrade that database `profile_dir` values point to directories that actually exist in the current container.

#### P1-17 The Telegram Command Allowlist Checks Only the Chat, Not the Sender

If the allowlist contains a group chat ID, any member of that group can execute configuration commands because authorization is based on `ctx.chat.id`, not `ctx.from.id` or Telegram administrator status (`src/services/telegram/commands.ts:105-126`). This mistakes a “group where the Bot may operate” for “a group whose every member is a system administrator.”

Configure `allowedChatIds` and `adminUserIds` separately. Write operations in groups should also require the sender UID to appear in the administrator list, or dynamically verify Telegram chat administrator status.

### P2: Medium Priority and Maintainability

#### P2-1 Declared Abstractions Do Not Match Actual Dependencies

The `ChatDatabase` comment says callers depend on narrow repositories, but most service functions still receive the entire `ChatDatabase`. For example, `processHistoryJobs`, the profile scraper, Telegram commands, and message persistence all have more capabilities than they need.

Use capability interfaces, such as `Pick<ChatDatabase, 'messages' | 'groups'>` as a transition, and eventually define domain interfaces. This lets unit tests avoid a real PostgreSQL database and prevents modules from acquiring excessive dependencies.

#### P2-2 The Repository Layer Leaks `Record<string, unknown>`

`AccountsRepo.listAccounts/getAccount`, `GroupsRepo.listGroups`, and several MessagesRepo queries return `Record<string, unknown>`, after which callers use `String()`, `Number()`, or casts. Strict TypeScript therefore does not truly cover the database→HTTP boundary.

Define explicit row/DTO types for every query; prohibit public repository methods from returning unknown records; map database rows, domain models, and API DTOs in separate layers.

#### P2-3 The Frontend Imports Backend Source Directly Across Directories

`frontend/src/types.ts` imports `src/types.ts`, and `TelegramConfig.vue` directly imports `src/services/telegram/targets.ts`. This has already caused Docker builds to omit `src/` and forces the frontend tsconfig/Dockerfile to know about backend directories.

Create `src/shared/` or a workspace package such as `packages/contracts` containing only DTOs, schemas, and pure functions with no Node/DB dependencies. Both frontend and backend should import from that public entry point.

#### P2-4 Function Parameters and Responsibilities Are Too Broad

`processHistoryJobs` has eight parameters and handles claims, Weibo requests, persistence, cursors, cancellation, duration, events, and failure state. `runAccountWorker` is simultaneously a composition root, state machine, and scheduler.

Group dependencies into an object:

```ts
interface AccountWorkerDeps {
  weibo: WeiboGateway;
  jobs: HistoryJobStore;
  ingestor: MessageIngestor;
  events: EventPublisher;
  clock: Clock;
  log: Logger;
}
```

Functions should receive command/context objects and an AbortSignal, rather than continuing to add positional parameters and boolean switches.

#### P2-5 State and Time Lack Strong Constraints

Job status, job kind, and onboarding status are stored as arbitrary text without CHECK constraints. Time is represented inconsistently as epoch seconds, epoch milliseconds, and `Date.now()`, while some type names omit the unit.

Add DB CHECK/domain enums for state; standardize fields and types on `...AtEpochSec` or database `timestamptz`; standardize durations on milliseconds or a Temporal/Duration value object.

#### P2-6 The Redis Polling Watermark Can Miss Updates Within the Same Second

History job fallback uses second-resolution `updatedAt` and `WHERE updated_at > lastUpdatedAt`. An update in the same second after the watermark is read may be skipped permanently.

Use a composite `(updated_at, id)` cursor, or poll active jobs directly and compare version numbers.

#### P2-7 History Job Completion Reasons Are Ambiguous

`succeeded + exhausted=false` can mean that the page limit, duration limit, or some other normal early-exit condition was reached. The UI cannot explain why the job stopped.

Add `completion_reason: exhausted|duration|page_limit|operator|error` and expose it through events/APIs.

#### P2-8 Telegram Delivery Semantics Need to Be Explicit

If the worker crashes after Telegram succeeds but before the DB marks the job as sent, it sends the message again after a stale claim. This is standard at-least-once delivery, not exactly-once delivery.

Document this behavior in the UI and documentation; where possible, include the message/job ID in the message content or audit log to support manual deduplication. Do not claim exactly-once semantics.

#### P2-9 Large Files Are Becoming New Module Hubs

`TelegramConfig.vue` exceeds 1,000 lines, while `AdminApp.vue`, `AssetRenderer.vue`, `MessagesRepo`, and `GroupsRepo` each exceed 500 lines. File size alone is not a defect, but these files combine state, validation, I/O, and presentation, making changes prone to cross-feature regressions.

Split them by stable business capability rather than “one file per 200 lines”: Bot editor, route editor, delivery log; message writes/queries/analytics; history jobs/sessions/group tracking.

#### P2-10 Documentation and Deployment Configuration Have Drifted

The README still describes `./profiles:/app/profiles`, while the implementation uses a named volume; the listed source structure includes files that no longer exist; test counts and scripts are stale; and the Docker collector forces `--no-history`, which does not fully match the general configuration documentation.

Validate Compose configuration, CLI help, OpenAPI, and test commands as executable documentation in CI.

#### P2-11 Nginx Defines a CSP but Does Not Send It

`nginx/nginx.conf:8-11` defines `$csp_header`, but the server contains no `add_header Content-Security-Policy ...`. The policy also includes `unsafe-inline`, so even if sent, it provides only limited protection.

#### P2-12 Configuration Loading Lacks a Complete Runtime Schema

`loadConfig()` validates only some fields. Accounts, profileDir, targetGroups, Redis URL, historyScrollPages, and other values have no unified runtime schema, so YAML errors may surface only after a service has been running for a long time.

Parse once with TypeBox/Zod/Valibot and produce explicit errors; HTTP contracts can reuse the same kind of schema.

#### P2-13 The Telegram Configuration Model Contains Obsolete Fields and Cache-Boundary Problems

The bot-level `chat_id` no longer participates in actual delivery because routing reads only `targetChats`; the UI and repository disagree on whether an empty proxy password preserves the old value; and the Telegram client cache key does not include the proxy password. Remove obsolete fields or define fallback semantics, and ensure sensitive configuration updates trigger a complete client/poller rebuild.

## 6. Module-Level Coverage and Comments

| Module                                                                | Current responsibilities                              | Assessment and recommendations                                                                                                  |
| --------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `src/app/*`                                                           | Four process entry points                             | Thin enough; keep them. Exit codes and signal lifecycles should be unified in a service runner.                                |
| `src/services/collector-service.ts`                                   | Collector composition root + account runtime          | Currently the scheduling hub and too broad; split into process bootstrap, account runtime, and fair scheduler.                 |
| `src/services/collector/accounts.ts`                                  | Config seed, runtime accounts, contacts, and groups   | Separate configuration synchronization from remote contact synchronization; use lightweight, strongly typed runtime DTOs.     |
| `src/services/collector/history.ts`                                   | Session gaps, startup history, durable history jobs   | Core logic is centralized and readable, but execution is too long; convert it to a one-page command handler.                   |
| `src/services/collector/latest-scheduler.ts`                          | Merge real-time/fallback refreshes                    | Per-group coalescing is useful; add an account-wide concurrency/rate limiter, not only a per-group running set.                |
| `src/services/collector/realtime-worker.ts` + `src/weibo/realtime.ts` | Bayeux lifecycle                                      | Timeout/backoff/recovery are fairly complete; in-flight handlers and downstream schedulers still need a shared concurrency budget. |
| `src/services/collector/fid-queue.ts`                                 | FID enrichment                                        | Make it truly bounded, deduplicated, and cancelable; preferably durable.                                                       |
| `src/services/collector/onboarding.ts`                                | Browser login state machine                           | Tightly coupled to profile file ownership; add account leases, CAS state updates, and atomic profile swaps.                   |
| `src/services/profile-scraper.ts`                                     | Group members and user profiles                       | Clear functional boundary; needs batch checkpoints, cancellation, and a separate rate limit.                                 |
| `src/weibo/api.ts`/`urls.ts`                                          | In-page API transport and URLs                        | Pure URL functions are well separated; transport must add timeouts, runtime validation, and domain errors.                    |
| `src/weibo/normalizer.ts`/`classifier.ts`/`persist.ts`                | Domain transformation and basic writes               | A good reusable core; add a unified MessageIngestor transaction/policy above it.                                               |
| `src/db/index.ts` + `src/db/repo/*`                                   | Pool, migrations, repositories                        | Repository partitioning is reasonable; move migrations out of `open`, return strong types from public queries, and add constraints. |
| `src/event-bus.ts`                                                    | Redis publisher/subscriber                            | No-op fallback prevents service crashes; add runtime connection state and always-on reconciliation.                           |
| `src/services/matcher-service.ts`                                     | Outbox→route jobs                                     | Durable claims are correct; clarify historical/real-time policy, rule versions, and replay semantics.                         |
| `src/services/telegram-worker-service.ts`                             | Delivery + command pollers                            | Both lifecycles can share a process, but each needs its own handle/fingerprint and health status.                              |
| `src/services/viewer-service.ts` + `src/viewer/routes/*`              | API/control plane                                     | Routes are well divided by domain; authentication, authorization, and DTO contracts should become global hooks.               |
| `src/viewer/services/weibo/*`                                         | Viewer-to-Weibo connections                           | Reuses cookies but bypasses collector ingestion policy; long term, account writes should be executed by the collector through commands/jobs. |
| `src/viewer/ws/realtime.ts`                                           | Redis/DB→WebSocket                                    | Simple API; Redis and DB should not be mutually exclusive, and the watermark must be reliable.                                |
| `frontend/src/*`                                                      | Viewer/admin SPA                                      | Shared wire types are a good direction; package contracts separately and split oversized configuration components.           |
| `src/tools/*`                                                         | Debugging and history CLI                             | Valuable for diagnosis; reuse WeiboGateway/MessageIngestor to avoid a third error-handling path.                              |
| `docker/*`, Compose, Nginx                                            | Build and deployment                                  | Needs immutable frontend artifacts, a migration job, health checks, grace periods, secrets, and backups.                      |

## 7. Recommended Target Architecture

```mermaid
flowchart LR
    API[Authenticated API] --> Commands[(PostgreSQL command/jobs)]
    Migrate[one-shot migrate] --> PG[(PostgreSQL)]

    Coordinator[collector coordinator] --> Lease[account lease + fencing token]
    Lease --> Runtime[Account Runtime]
    Runtime --> Gateway[WeiboGateway]
    Runtime --> Fair[Fair Scheduler]
    Fair --> Latest[latest quantum]
    Fair --> History[history one-page quantum]
    Fair --> Profile[profile batch quantum]
    Gateway --> Weibo[Weibo]

    Latest --> Ingestor[MessageIngestor]
    History --> Ingestor
    Ingestor --> PG
    Ingestor --> Outbox[(alert outbox by policy)]

    Outbox --> Matcher[matcher]
    Matcher --> Delivery[(telegram_jobs)]
    Delivery --> Worker[telegram-worker]

    PG --> Reconcile[always-on low-rate reconciliation]
    Redis[(Redis hints)] --> WS[WebSocket broadcaster]
    Reconcile --> WS
```

### 6.1 Recommended Key Interfaces

```ts
export interface WeiboGateway {
  queryMessages(
    input: { groupId: string; beforeMid: string; count: number },
    signal: AbortSignal,
  ): Promise<{ kind: "page"; messages: WeiboMessage[] } | { kind: "end" }>;

  listContacts(signal: AbortSignal): Promise<Contact[]>;
  getPrimaryProfile(signal: AbortSignal): Promise<AccountProfile>;
}

export interface MessageIngestor {
  ingest(input: {
    accountId: string;
    group: ResolvedGroup;
    messages: WeiboMessage[];
    source: IngestSource;
    notificationPolicy: NotificationPolicy;
  }): Promise<IngestResult>;
}

export interface HistoryJobStore {
  claimNext(input: {
    accountId: string;
    owner: string;
    leaseSeconds: number;
  }): Promise<HistoryJob | undefined>;
  checkpoint(input: HistoryCheckpoint): Promise<void>;
  release(input: { id: number; nextRunAt: number }): Promise<void>;
  finish(input: { id: number; reason: CompletionReason }): Promise<void>;
}

export interface AccountLease {
  acquire(
    accountKey: string,
    owner: string,
    ttlSeconds: number,
  ): Promise<FencingToken | undefined>;
  renew(token: FencingToken): Promise<boolean>;
  release(token: FencingToken): Promise<void>;
}
```

The point of these interfaces is not that “more interfaces are better,” but to define four boundaries explicitly: remote Weibo access, message transactions, job leases, and exclusive account ownership.

### 6.2 History Job State Model

Recommended fields:

- `status`: queued/running/waiting/canceling/succeeded/failed/canceled;
- `lease_owner`, `lease_expires_at`, `heartbeat_at`;
- `next_run_at`: enforce frequency without making a worker sleep;
- `attempts`, `max_attempts`, `last_error_code`;
- `completion_reason`;
- `cursor_mid`, `fetched_count`, `saved_count`;
- `started_at`, `deadline_at`.

Process only one page at a time. Implement configured collection intervals through `next_run_at`, not by sleeping inside the account main loop. Stopping from the web UI only needs an atomic cancel-request update; either the next claim or the current request’s AbortSignal can respond.

### 6.3 Transaction Recommendations

The core transaction for each message page should include:

1. upsert users/messages/basic assets;
2. insert into the outbox according to source/policy;
3. update the crawl cursor/history checkpoint;
4. send the Redis hint after commit.

FID metadata, Telegram delivery, and media caching should not be part of this transaction; they are retryable asynchronous enrichment/delivery work.

## 8. Testing and Observability Gaps

Current tests are strongest around repositories, pure functions, normalization, URLs, real-time helpers, and some API schemas. The following tests are missing:

1. collector orchestration: whether latest polling and heartbeats continue on schedule during a backfill;
2. supervisor: account ID changes, disable/re-enable, and two-instance leases;
3. history: cancellation during fetch, duration expiry during fetch, malformed HTTP 200, expired authentication, and rate limiting;
4. Redis: post-startup disconnection and recovery, DB reconciliation, and the offline watchdog;
5. Telegram poller: hot reload of token/proxy/admin allowlist and retry after launch failure;
6. Docker: homepage/API/WS smoke tests after `docker compose up --build` from a clean checkout;
7. migration: upgrading the previous release database to the current version and concurrent service startup;
8. fault injection: PostgreSQL restart, Redis restart, Chromium crash, and SIGTERM;
9. queue/load: long-running history jobs, large volumes of FID work, message bursts, and Telegram 429 responses;
10. security: unauthenticated/unauthorized tests for every write API and sensitive-field tests for onboarding DTOs.

Recommended metrics:

- last successful poll/real-time event/session refresh per account;
- history queue depth, job lag, page latency, and cursor age;
- FID pending/active/dropped;
- count and oldest age by state for `alert_events`/`telegram_jobs`;
- Weibo HTTP error categories, including 429/auth expired;
- Redis subscriber state and WebSocket clients;
- DB pool used/waiting;
- profile scrape backlog.

## 9. Implementation Order

### Phase 1: Block High-Risk Behavior

1. Add authentication and authorization to Nginx/Fastify.
2. Repair the static artifact build chain.
3. Add timeouts, response validation, and size limits to Weibo/media fetches.
4. Do not create real-time Telegram notifications for historical collection by default.
5. Fix the supervisor’s immutable key and explicitly restrict the collector to one instance.

### Phase 2: Refactor Account Scheduling

1. Convert history jobs to a single-page quantum plus `next_run_at`.
2. Introduce AbortSignal and a fair scheduler.
3. Add capacity, deduplication, and backpressure to the FID queue.
4. Make profile synchronization batched and cancelable.
5. Add account/job leases and fencing tokens.

### Phase 3: Tighten Data and Interface Boundaries

1. Unify `WeiboGateway` and `MessageIngestor`.
2. Return strongly typed DTOs from repositories and reduce `Record<string, unknown>`.
3. Move shared contracts into an independent module/package.
4. Add foreign keys, CHECK constraints, completion reasons, and a migration owner.
5. Fix onboarding, Telegram pollers, and configuration precedence.

### Phase 4: Production Operations

1. health/readiness, metrics, alerts, and dashboards;
2. DB/profile backup and recovery drills;
3. Compose resource limits, stop grace periods, and log rotation;
4. CI type checking, tests, migration upgrades, Docker smoke tests, and security tests.

## 10. Final Assessment

The current code does not need to be rewritten from scratch. The message model, database queues, process separation, idempotent primary keys, and overall real-time/fallback design can all be retained. The priorities for replacement are the runtime model in which “the account main loop executes everything sequentially” and the dependency model in which “every module receives the entire ChatDatabase/Page.”

A sound target is: **PostgreSQL owns durable commands and state, while Redis provides only low-latency hints; only one browser runtime holding a lease may operate an account at any time; every remote request can time out and be canceled; long-running work is divided into short time slices; and all message writes pass through one ingestor with explicit source/policy.**

Once these boundaries are established, the existing four-service architecture can continue to scale without immediately introducing Kafka, Kubernetes, or a complex microservice framework.
