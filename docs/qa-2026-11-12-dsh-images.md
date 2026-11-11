# DSH image and archive acceptance — 2026-11-12

Released backend 1.0.30 (implementation `2e4ec909`) and Harness plugin
[`v0.6.0`](https://github.com/charlesjson/dsh-weibogroup/tree/v0.6.0)
(`522268e`). OpenAPI 1.6.0 has 50 operations; the plugin exposes 44 JSON tools
plus export download and native image reading. No database migration was needed.

## Fixes

- Added owner-bound `GET /api/v1/messages/image` and `weibo_readMessageImage`.
  Selectors come from archived message assets. Resource binding, SHA-256, raster
  type, response completeness and the 20 MiB limit are checked before Harness
  admits the image. The active route must support image input.
- Prevented partial upstream image responses from becoming complete cache entries.
- Made date-filtered user rankings exclude system messages, matching all-date
  counters. Raw message timelines and exports still have their original scope.
- Made read-only-token denial probes opt-in in the QA script; an authorized write
  token must not be diagnosed as a read-only authorization regression.

## Verification

- Backend full suite: 1,150 passed. Backend and frontend type checks passed.
  A subsequent correction to test fixture message-kind literals passed the three
  affected PostgreSQL regression tests and type checking again.
- Plugin: 24 tests passed, including actual ToolRuntime image projection,
  unsupported-model handling, cancellation and binary integrity checks.
- Real DSH baseline: 28 native calls, no API errors. A bounded archive was read
  across five pages (10/10/10/10/3); 43 records matched its raw timeline.
- Production HTTP read workload: 91 requests across 17 query operations,
  five rounds at concurrency four, no failures. Per-operation medians ranged
  from 99 to 590 ms; the maximum was 736 ms. This is a small workload check,
  not a sustained capacity measurement.
- Real DSH production workflow: 55 native calls, 53 successful and two expected
  state-conflict responses after a short collection task had already finished.
  Covered reads, disabled temporary monitor CRUD and cleanup, and all five export
  formats. The JSON attachment was actually parsed: 43 records, 43 unique IDs.
  PDF/ZIP exported 39 reading-version messages and 13 assets without asset
  failures. Their API does not offer a message-count limit.
- Real DSH against an isolated PostgreSQL fixture: 20 successful lifecycle calls
  covering retry, manual tasks, backfill, pause/resume/cancel and profile sync.
  All temporary jobs were canceled; no collector ran against this fixture.
- GPT-6.1-Sol was selected with a per-invocation model patch. A blind synthetic
  image test correctly identified its four colored quadrants without file or
  source reads. The production image test then read one real archived picture
  four times and described its layout consistently with private visual
  inspection. DSH issued these four calls sequentially. A separate four-way
  concurrent binary-client test succeeded with identical digests (2.12–2.24 s).
- After installing the GitHub tag, a fresh DSH run read the production image
  successfully again through the installed plugin, using GPT-6.1-Sol.
- Production full-range and all-date user rankings now agree; raw timeline
  totals include system records and must not be compared without aligned filters.

## Deployment and client installation

Runtime image:
`sha256:310cb3c3a1d5e4c1ec46b631e76241a10f28280a8b5e46c5883d16e5b6e85235`.
The image check passed for compiled bundles, source/map exclusion, fonts,
certificate, XLSX/PDF workers and Chromium. The target upgrade package contained
only icon, manifest and package metadata, without deployment parameters.

Before/after snapshots confirmed unchanged configuration hashes, persistent
mounts, PostgreSQL/Redis images and user/account/group/migration counts. Archived
message count was unchanged during the upgrade. All seven containers were running
with zero restarts; root, login and readiness checks returned 200. These checks
are not a full historical-content hash audit.

Web, headless and desktop profiles now pin the GitHub `v0.6.0` tag. Desktop
runtime 0.2.2-rc.1 loaded the plugin, registered the image tool and queried the
live API successfully in a fresh runtime process. Already-running application
instances need to reload to use the new installed module; the user's desktop
was not closed. Existing Web scheduling configuration was preserved. Backend
daily-summary scheduling remains outside the plugin.

The existing degraded Telegram command poller was not changed or claimed fixed.
No provider delivery tests, outgoing messages, archive deletions or notification
target changes were made. Only disabled temporary monitor rules and isolated or
bounded collection test tasks were used.

Private selectors, model events, timing results and deployment snapshots are in
ignored `release/qa-20261112/` and release snapshot files. Public plugin examples
contain placeholders rather than user/group identifiers or live instance data.

## Full archive retrieval for summaries

The existing OpenAPI supports this indirectly: continue `searchMessages` with
identical filters and its explicit cursor, or export JSON/CSV, check truncation,
download and read the attachment in chunks. The export cap is 100,000 messages;
split larger ranges. Downloading a file does not prove the model read all of it,
and pagination during active collection is not a frozen snapshot. The internal
daily-summary context is scoped to selected account/group/date, with message and
text budgets and possible sampling; it is not an unbounded global message feed.
