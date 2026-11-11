# Changelog

All notable changes to this project are documented here.

## [2026-11-11] — 1.0.27

### Added

- Eight Token API operations for existing keyword/sender monitors: target
  discovery, rule list/detail/create/update/delete, stored hits and delivery
  outcomes. Reuses admin intake, repositories, matcher and push queue.
- Strict write contracts, owner/scope checks, bounded pagination, and a monitor
  capability for Harness. Delivery results exclude provider errors and secrets.
- Shared UI/API and real matcher regressions, permission/ownership checks,
  partial updates, input failures, pagination and notification output checks.

### Changed

- Removed the unused legacy keyword-alert client, mock and translated copy.
- Existing pause/delete semantics remain explicit: the matcher cache refreshes
  within about ten seconds, queued notifications may continue, and deleting a
  rule removes hit records but retains unlinked push jobs and archive messages.

## [2026-11-11] — 1.0.26

### Added

- Token-authenticated message and sender export creation, job listing/status,
  and binary downloads, reusing the admin UI's queue, renderers and admission
  limits. CSV/XLSX/JSON exports now optionally filter by sender UID.
- Persisted row-limit/truncation and asset-result metadata for newly generated
  files. Legacy jobs remain accessible with unknown coverage metadata.

### Changed

- UI and external API exports share one owner-scoped ExportService and queue.
  File creation requires api:write; status/list/download require api:read.
- Expose artifact-generation capability metadata for Harness without enabling
  social message sends/recalls. Binary download stays outside the JSON MCP catalog.

## [2026-11-10] — 1.0.25

### Changed

- Add an exact Unicode-bigram GIN prefilter for two-character content searches;
  retain literal LIKE rechecks, case sensitivity, owner scope and deletion rules.
  The production index is prepared concurrently before startup migration.
- Group bounded word-cloud text samples in PostgreSQL, preserving duplicate
  weights, first occurrence and truncation. Segment text in cooperative batches
  so other Viewer requests can finish during CPU work.
- Support inclusive date ranges for literal keyword statistics and sender
  rankings. Rank the bounded aggregate before joining user profiles; retain
  maintained lifetime counters when dates are omitted.

## [2026-11-10] — 1.0.24

### Changed

- Find groups across owned accounts by literal name and resolve members/profiles
  by nickname or UID before fetching message history. Filtered totals and cursor
  bindings use the same scope as the returned rows.
- Bound automatic MCP pagination to the remaining message budget, stop without
  a discarded lookahead request, and account serialized response bytes once per
  page instead of repeatedly serializing accumulated history.
- Advertise POST batch reads as read-only and idempotent. Keep multipart video
  sending available through REST while excluding it from the JSON-only MCP
  adapter; mark message recall as destructive.

## [2026-11-10] — 1.0.23

### Changed

- Allow external AI clients to access `/api/v1/` and `/api/docs/json` through
  LazyCat ingress without a platform login cookie. The business API still
  requires a valid application Bearer token and enforces read/write scopes.
- Preserve the narrow public-path allowlist when regenerating release manifests.

## [2026-10-12] — 1.0.14

### Fixed

- Mixed Boolean searches use necessary positive keys and evaluate the complete
  predicate in chronological order, stopping when a page is full. Nested NOT
  follows De Morgan semantics without truncating AND operands.
- Sparse media/audio searches resolve encoded messages and attachment keys
  independently; overlapping audio attachments cannot repeat or truncate pages.
- Relevance scoring reads matching keys before joining profiles once, preserving
  exact scores and cursors. Zero-score searches retain chronological paging.
- Covering sender/media indexes avoid wide nickname-only reads. Bounded sender
  indexes retain exact long-value fallback paths, with expression statistics
  preventing empty fallback branches from becoming full archive scans.

### Changed

- Deployed LazyCat 1.0.14 with configuration and archived data retained. Live
  AND/NOT, mixed OR, audio and two-sender searches complete in 684–1866 ms;
  earlier pages retain unique message keys and all background workers recover.

## [2026-10-12] — 1.0.13

### Fixed

- Sender/text OR searches combine matching message keys before chronological
  pagination instead of scanning the archive with separate membership predicates.
- Complete boolean expressions are grouped before applying scope and cursor
  guards, preventing repeated OR pages and preserving account/group/date limits.

### Changed

- Deployed LazyCat 1.0.13. The reported two-sender OR query renders both senders
  and loads earlier pages; live page searches measured 233 ms and 592 ms after
  startup recovery, with configuration and archived data retained.

## [2026-10-11] — 1.0.12

### Added

- Select messages from the right-click menu and export the selection as CSV or
  JSON, including structured quotes and attachment metadata in JSON.
- Resize or collapse the AI sidebar, remember desktop layout preferences, and
  preserve question drafts and results when the panel is hidden.

### Fixed

- Floating message scroll buttons stay inside the scrolling area and cannot
  cover the selection toolbar's export or cancel buttons.
- Chronological single-term searches bound matching message keys before loading
  details. Materialized direct matches preserve substring index use; grouped
  attachment lookups avoid one bitmap scan per message. Boolean expressions,
  relevance sorting, ownership and bidirectional pagination retain their semantics.

### Changed

- Built and deployed LazyCat 1.0.12 with message selection/export, a resizable AI
  sidebar and bounded search queries. Live validation also caught and fixed
  floating scroll controls covering the selection toolbar.

## [2026-10-09]

### Fixed

- Reverse quote lookups only inspect replies that can chronologically reference
  a changed source. Repeated short replies no longer expand into unrelated older
  quote chains and block realtime collection long enough to miss messages
  before recall.
- Duplicate Weibo post attachments prefer structured metadata and saved full
  text over legacy titles or truncated summaries, independently of attachment
  order. Post order remains stable and duplicate cards are consumed together.

### Changed

- Built and deployed LazyCat 1.0.10 with the realtime quote lookup fix. Both
  account subscriptions and collection resumed with runtime configuration and
  archived data retained.
- LazyCat packaging uses locally built embedded runtime images for direct
  installation, retaining the existing database/cache images and persistent
  mounts. It does not require an external Docker Hub image upload.
- Built and deployed LazyCat 1.0.9 with shared-message classification and
  post deduplication fixes. Runtime configuration and persistent data were
  retained without database/configuration backups, migrations or backfills.

## [2026-10-08]

### Fixed

- User-profile shares reusing media type 13 are identified from the linked
  user and matching profile URL. New messages no longer generate false red
  envelope assets; legacy placeholders render as deduplicated profile cards.
- The same shared-code correction covers sparse webpages, videos, groups,
  topics, stickers and posts. Red-envelope search filters and highlights use
  the payload consistently, before ordinary API and AI responses omit raw data.
- Attachment extraction excludes sender/author identities, validates coordinate
  pairs, and uses audio/video context for ambiguous play URLs. Historical
  identity-derived links and locations are hidden without database changes.
- Mixed fid attachments follow their own filenames before envelope media hints;
  signed video filenames work, and nested shared cards/posts render once.

## [2026-10-06]

### Fixed

- Shared Weibo cards show forwarding remarks before the quoted original,
  independently of attachment order. Original posts have a separate quote
  section and full-post link; repost chains retain their reading order.

### Changed

- Expanded message rendering for mobile voice messages, collection stickers,
  location links, rich cards, video posters and media failures. Historical
  assets expose bounded presentation metadata, including post authors, saved
  full text and correctly associated quote media. Multiple shared posts render
  separately. Details are in [the rendering coverage guide](docs/MESSAGE_RENDERING.md).
- Unavailable images offer a manual reload button with loading state and
  repeat retries. Explicit retries bypass image caches and preserve the
  original signed upstream URL; successful retries restore the preview.
- Shared Weibo video short links offer a play button. Clicking resolves the
  video through the owning account's Weibo session and plays it within the
  card; loading, retry and original-page actions are available. Only trusted
  Weibo pages/CDNs are fetched, with video Range support and bounded requests.
- Built and deployed LazyCat 1.0.8 with image retries and on-demand shared
  video playback. Persistent data and runtime configuration are retained;
  no database/configuration backups or database migrations were made.
- Deployed LazyCat 1.0.7 with the expanded renderers and historical-asset
  presentation metadata. Runtime configuration and persistent data are
  retained; no database/configuration backups or database migrations were made.
- Deployed LazyCat 1.0.6 using compiled runtime images. Existing persistent
  data and configuration are retained; no database or configuration backup
  was created. Deployment details are in [the LazyCat guide](docs/LAZYCAT.md).

## [2026-10-04]

### Changed

- **Shared Weibo messages render as a single card.** Post content, author,
  image previews, and forwarding comments now have distinct visual sections.
  Duplicate post URLs collapse into one “View on Weibo” entry, article links
  use compact labels, and `//@name:` chains render as separate rows. Cards
  support mobile layouts, emoji rendering, image enlargement, and unavailable
  image placeholders; user comments and matched source URLs remain visible.
- **LazyCat 1.0.4 is packaged and deployed.** The existing instance was
  upgraded with the new frontend while retaining its PostgreSQL and Redis
  images, persistent data, runtime configuration, OIDC, and migration mode.
  No database migrations were added. Package hashes and deployment checks are
  recorded in [the LazyCat deployment guide](docs/LAZYCAT.md).
- **Historical database and configuration backups were removed on request.**
  Cleaned up local and device backup archives, obsolete installation
  configuration directories, and unused SQLite copies. Active databases,
  runtime configuration, browser login profiles, and readiness markers were
  retained; this upgrade did not create new backups.

### Fixed

- **Long images can be read at a useful scale.** Decoded image dimensions
  determine whether previews are tall, wide, or ordinary. Tall images open at
  viewport width and scroll vertically; wide images open at viewport height
  and scroll horizontally. The shared image viewer shows pixel dimensions,
  supports zoom and actual size, and restores keyboard focus when closed.
- **Shared-post authors retain their profile links.** Author names stored as
  Sina Blog link labels now appear as linked names in the share-card header.
- **Export history dates use the shared frontend formatter.** Creation and
  expiry timestamps now follow the selected locale consistently.

## [2026-08-27]

### Fixed

- **Quotes retain a stable source identity when a profile is missing.** A
  deterministically linked quote now carries the source UID, so the Viewer can
  show `@UID` until a later source/profile refresh supplies the display nickname.

## [2026-08-14]

### Changed

- **DeepSeek V4 Pro uses the Responses API by default.** The model preset and
  transport-facing documentation now route `deepseek-v4-pro` through
  `/responses`, matching the current official DeepSeek API. Explicit protocol
  selections on saved profiles remain supported for compatibility.

## [2026-08-10]

### Changed

- **Frontend navigation and background work are more resilient.** The admin
  mobile sidebar now has an explicit state and localized accessible label;
  history and AI job pages pause polling while the tab is hidden and ignore
  stale filter responses. Viewer message loading and composer member lookups
  also discard results from a previous account/group selection.
- **LLM profile deletion is deliberate.** Removing a saved provider profile now
  asks for confirmation and names the profile being deleted.
- **LLM provider settings migrate safely.** Existing database rows now receive
  defaults for every catalog provider without overwriting operator values, and
  the Admin settings response is generated from the shared provider catalog.
  Deployment examples explicitly set the required transport protocol.

### Fixed

- **Nested Viewer replies preserve Weibo's raw quote content.** Replying to a
  message that already contains a quote now loads that message's raw content,
  keeps the quoted sender and inner reply order intact, normalizes one
  duplicated outer envelope boundary in the preview, and appends only the new
  separator and draft. Plain and media replies retain their existing
  formatting.

## [2026-08-09]

### Added

- **Undated group-topic questions search the owned group archive.** Requests
  such as “summarize the health discussions in this group” must extract a
  concise topic query and search archived messages beyond the Viewer-selected
  day. Owner, account, group, result-count, call-count, and output bounds remain
  server-enforced; relevance results are not presented as complete coverage.

- **Exported AI reports keep clickable message citations.** The Markdown
  export renders `[messageId]` citations as `[[msgid]](viewer URL)` links —
  bracket groups are preserved so rendered ids stay visually separated — and
  the PDF export renders them as clickable annotations, both jumping to the
  source message in the Viewer. Markdown links use the current deployment
  origin; PDF links use the configured `publicBaseUrl`.

- **PDF export polish.** Citation links are drawn in standard hyperlink blue
  with an underline, `◦`/`○`/`●` bullet lines follow the `・` bullet style,
  every page carries a centered `N / M` page number, and the document gets
  Title/Subject/Creator metadata.

### Changed

- **LLM analysis budgets follow model presets.** Configuration ceilings now
  allow 1,050,000 conservative serialized input characters and 384,000 output
  tokens. DeepSeek V4 resolves to 1,000,000/384,000 and GPT-5.6 Luna/Terra/Sol
  resolves to 922,000/128,000; custom or unknown models retain the configured
  values. Preset matching is case-insensitive and accepts the `opencode-go/`
  prefix. Native OpenAI and DeepSeek V4 Flash/Pro models use the Responses
  transport by default. Explicit saved-profile protocol choices remain
  available for compatibility.
  Volcano Engine Ark now defaults to `ark-code-latest`, and the OpenCode Go
  provider accepts both `opencodego` and `opencode-go` names.
- **Scheduled AI digests are managed in Admin.** Their create/edit/toggle/run
  controls moved out of the Viewer AI panel, recent run history loads only when
  expanded, and the desktop admin sidebar scrolls independently when the menu
  exceeds the viewport.
- **LLM profiles no longer overwrite accidentally.** Admin now starts on the
  saved-profile list; each row has an explicit edit action, and a trailing add
  action opens a separate create form without sending the existing profile ID.
- **Deployment builds reuse valid Docker layers.** `build.sh` still rebuilds
  all Compose service images from current source, but no longer discards the
  complete Docker cache on every run.

### Fixed

- **Failed scheduled summaries can be retried manually.** When a same-day
  schedule run points at an AI job that has failed, “立即总结昨天” now
  requeues that durable run and submits a fresh analysis job; active and
  successful runs remain deduplicated.
- **Mapped summary chunks use the model budget.** Removed the hidden 2K/4K
  per-chunk output cap and the 8K digest clipping cap; chunk digests and final
  answers now share the selected model's configured input/output ceilings.
- **Provider length cutoffs no longer become successful partial answers.**
  Chat Completions, Responses, and Anthropic transports surface token-limit
  termination as an error, and DeepSeek tool rounds preserve the required
  `reasoning_content` when continuing after a function call.
- **Large configured evidence budgets are honored end to end.** Removed the
  hidden 60,000-character caps from direct and map/reduce evidence preparation.
- **Truncation errors survive tool-loop degradation.** A final no-tool request
  that reaches the provider length limit now fails the job instead of turning
  into a successful partial-evidence notice.
- **Exhausted tool output cannot overflow the context budget.** Even repeated
  tool calls after exhaustion add no more characters, and map-stage targets
  now come from the shared LLM limits module.

## [2026-08-08]

### Fixed

- **Safari no longer downloads `document.txt`.** `@fastify/static` was
  overriding the HTML `Cache-Control` with `public, max-age=0`, so Safari
  could serve a stale `index.html` that referenced removed asset hashes and
  then save the text/plain 404 as `document.txt`. HTML is now served with
  `no-store` and hashed assets with immutable caching.

### Added

- **Mobile layouts for the chat viewer and admin.** The group chat page
  becomes a fixed-height chat app on phones: account and group lists slide in
  as drawers behind a backdrop, the AI panel opens as a bottom sheet, and
  long-press opens the message context menu. The admin sidebar turns into a
  hamburger drawer below 960px. Both respect iOS safe areas.

- **Official Weibo emoji set (537 images).** Message content, quoted text and
  the composer emoji picker now render real Weibo emoji images downloaded from
  Sina's CDN (localized under `frontend/public/emoji/`); `scripts/fetch-weibo-emojis.mjs`
  regenerates the asset pack and the `[code]` → image mapping.

- **Telegram rules can fan out across multiple Bots and chats.** Monitor
  conditions are stored once and bind to one or more delivery destinations,
  each with durable deduplication, retry state, template and push policy.
- **Telegram `/watchuser` command.** Admins can monitor all messages from a
  stable Weibo sender UID, or require that sender and one of the supplied
  keywords match together.

- **Linked quotes can navigate to their source message.** Deterministically
  resolved text quotes now show a small arrow that loads the existing message
  context, scrolls to the source, and highlights it.
- **Nested quote sources are resolved recursively.** A quote that quotes an
  earlier quote now carries the sender and source ID for each resolvable level,
  including historical messages.

### Changed

- **Notification conditions and delivery routes are separate.** Existing
  single-target rules are migrated without changing rule IDs or hit history;
  old `targetId` writes remain compatible while the admin UI now supports
  cross-Bot multi-selection.
- **Channel deletion preserves shared monitoring rules.** Removing one Bot
  deletes only its delivery routes; a rule continues through any remaining
  Bot/chat destinations.

- **Quoted sender names render inline with quoted text.** Structured sender
  metadata no longer creates a separate header line, so quotes have consistent
  layout whether the sender came from Weibo or deterministic source fallback.
- **Internal quote navigation is smooth.** Source arrows are buttons routed
  through the existing context-window navigation path, including off-screen
  targets.
- **Media quote placeholders remain unresolved.** Images, files, videos,
  links, Weibo status cards, emoticons, and animated emoticons are no longer
  force-matched to nearby media or literal placeholder text. The historical
  quote backfill also removes those inferred links.

## [2026-08-07]

### Added

- **MP4 video sending for browser, REST, and MCP clients.** Video routes are
  contract-owned on both `/api/ui` and `/api/v1`, use multipart streaming, and
  follow Weibo WebChat's multimedia protocol: multimedia init, `X-Up-Auth`, raw
  chunks, whole-file MD5, and per-chunk MD5. Weibo's actual constraints are
  enforced and documented: MP4 only, under 100 MiB, and shorter than 5 minutes.

### Changed

- **Message sends return when Weibo accepts them.** Text, image, and video send
  requests no longer block on the collector's 2-4 second `sync-latest` round
  trip. Archive reconciliation runs through the durable command queue in the
  background, and Viewer broadcasts a refresh only after the message has been
  committed to PostgreSQL. This keeps the composer responsive without exposing
  stale reads or dropping eventual archive synchronization. The remaining
  authenticated WebIM handshake measured about 317 ms in the deployed
  environment; it remains uncached to avoid stale client IDs.

### Fixed

- **Abandoned account logins no longer leave later QR/SMS sessions pending.**
  Starting a login now atomically supersedes the same user's previous active
  onboarding session, including concurrent starts. Closing or leaving the add
  account modal best-effort cancels its session, and collector shutdown of a
  canceled browser flow preserves `canceled` instead of rewriting it as
  `failed`. The collector remains globally serial to avoid competing login
  browsers.
- **Video uploads no longer use the ordinary attachment endpoint.** The prior
  implementation marked files as video while sending them through
  `fileplatform/init.json` and multipart `uploadx.json`, causing Weibo to reject
  both WebM and MP4 uploads. Video now uses the official multimedia endpoints;
  unsupported WebM files are rejected with an explicit MP4-only message.
- **Already-open Viewer tabs can still send MP4 video after deployment.** Older
  frontend bundles omit width, height, and duration multipart fields. Viewer now
  derives those values from the streamed temporary MP4 with `mp4box`, preserving
  the low-memory upload path and avoiding `INVALID_VIDEO_METADATA` responses.

## [2026-08-06]

### Added

- **Copy selected text from the message context menu.** When text in a chat
  message is selected with the mouse, the message right-click menu now shows a
  "复制选中文字" / "Copy selected text" entry that copies the selection to the
  clipboard. The selection is captured when the menu opens (clicking a menu
  item collapses it), and the entry only appears while a selection exists.

## [2026-08-05]

### Added

- **Message sending for MCP and AI conversation tools.** `sendGroupMessage`
  (text) and `sendGroupImage` (base64 image) are now exposed on `/api/v1/*`
  in addition to the browser `/api/ui/*` namespace. External calls require an
  `api:write` API token scope and can only target groups owned by the token
  user. MCP tool annotations mark these as write operations
  (`readOnlyHint=false`, `idempotentHint=false`). The built-in LLM conversation
  set gains a `send_chat_message` tool whose account/group are fixed by the
  server (the group being analyzed); image sends stay out of the conversation
  tools because there is no file-input channel.

## [2026-08-04]

### Added

- **`msgtype:` search filter.** The viewer search box now supports filtering by
  message media type: `msgtype:img`, `msgtype:video`, `msgtype:file`,
  `msgtype:audio`, `msgtype:link`, `msgtype:emoticon`, `msgtype:hongbao`,
  `msgtype:system`, `msgtype:recall`, `msgtype:text`. Can be combined with
  `from:` and text terms (e.g. `msgtype:file 报告` or
  `from:自由的西瓜L msgtype:video`). Uses `WEIBO_MEDIA_TYPES` constants and
  drizzle ORM operators; audio filtering uses an `EXISTS` subquery on
  `message_assets`.
- **Search pagination in search mode.** When a search query is active,
  scrolling up now loads the next page of search results (via `listMessages`
  + cursor) instead of loading unfiltered older messages.

### Fixed

- **User messages no longer misclassified as system notices.** The lifecycle
  notice check previously treated any non-empty `template` field on a type-322
  message as a lifecycle notice. Now it requires lifecycle language in the
  template. Additionally, `classifyMessage` checks for a real `from_user`:
  a type-322 message from a real sender (not the fans-group bot) is classified
  as `user_message` regardless of template content. Migration 0049
  reclassifies existing misclassified records.
- **Video playback in the asset proxy.** The proxy had a 25 MiB size limit
  (videos were rejected), an image-specific `Accept` header (the upstream
  might not return video content), and no Range request support (no seeking).
  Fixed: 200 MiB limit, `Accept: */*`, Range header forwarding with 206
  Partial Content responses, `Accept-Ranges: bytes`, and 60s fetch timeout.
- **Daily report prompt improved.** More detailed structure (1-10 topics,
  2-5 paragraph discussion, inline background explanations, sub-bullet
  evidence, categorized "other shares" section) and higher output token
  budget (16,000 instead of 3,000). Map-reduce chunk digests now preserve
  more detail (quotes, links, sender names, timeline markers).

## [2026-08-04]

### Fixed

- **Expanded Weibo message-type handling.** Shared message/media enums now
  cover the observed chat, lifecycle, recall, text, image, file, video,
  link, red-envelope, Weibo-status, and animated-sticker codes. Voice,
  location, card, forward, and unknown payloads are preserved through typed
  attachment extraction with readable viewer fallbacks; audio/fid video
  attachments now get dedicated players. The observed safety reminder
  `sub_type=101` is also named in the shared subtype enum and API description.
- **Legacy Weibo animated stickers render through the desktop viewer.** Media
  proxy requests for trusted Sina/Weibo CDN URLs that older chat records store
  as `http://` are upgraded to HTTPS before fetching, while untrusted cleartext
  URLs remain rejected. GIF content types are preserved and covered by a
  regression test.
- **MCP chronological summaries now follow message pagination automatically.**
  The stdio adapter aggregates `searchMessages` pages for bounded `raw=0`
  chronological searches and returns explicit `pagination.complete`,
  `pagination.truncated`, and count metadata, so a summary does not silently
  stop at the default 100-message page.

## [2026-08-01]

### Added

- **Durable time-range AI reports and questions.** The Viewer can run persisted
  background analyses with progress, survive page refreshes, consolidate long
  conversations in bounded chunks, and use a scoped read-only message-search
  tool for evidence. Saved OpenAI-compatible provider profiles can be tested,
  activated, and changed without restarting the Viewer.

### Changed

- **Daily-report evidence is now structurally grounded.** Raw chat evidence is
  valid bounded NDJSON; long content is clipped before serialization and marked.
  Mapped digests are escaped as explicitly derived evidence, while report title,
  disclaimer, and known crawl-gap warnings are rendered by the application.
  Prompts require message-ID citations, speaker/time attribution, disagreements,
  explicit decisions and actionable commitments without forcing empty topics.
- **Summary and question search have separate range policy.** Daily summaries
  cannot leave the selected range. Questions can interpret natural-language
  dates such as `昨天` and retrieve same-group history; common relative/explicit
  forms are normalized, server-bounded, and used by default even if the model
  omits date fields. Other clear model-resolved dates must remain paired, while
  ambiguous periods stay in the selected range. At most two tool executions are
  permitted, oversized parallel batches fail before execution, and successful
  or error tool results share one bounded output budget. Results remain valid
  JSON with scope, filter, timezone, and local-time metadata.
- **MCP clients receive operational evidence rules at initialization.** The
  instructions cover untrusted archive data, crawl gaps, cursor termination,
  partial pagination, semantic fallback, citation verification, batch use, and
  conservative raw-payload limits. High-risk output fields now document time
  units and completeness semantics.

### Fixed

- **AI search pagination and completeness metadata are now honest.** Built-in
  semantic/hybrid cursors retain relevance, mode, and embedding-model state;
  keyword results disclose relevance ordering, fallback details, candidate
  limits, and candidate-window truncation instead of implying full archive
  coverage.
- **AI submissions are admitted before expensive work.** Rate limiting and
  per-user queued/running budgets happen before sampling, identical active
  requests are reused atomically, and workers acquire the concurrency slot
  before loading a full conversation.
- **LLM provider calls are bounded.** Chat, model-list, and connection-test
  requests share the HTTP bounded-fetch module with configurable timeouts and
  response-size limits, returning stable timeout/oversize error codes.
- **AI analysis feedback is recoverable.** The Viewer distinguishes submission,
  queued, running, completed, and failed states; reused jobs are identified,
  polling can be retried without resubmitting, and failed jobs expose an
  explicit retry action with localized provider errors.
- **LLM settings are easier to operate.** Fetched models can be selected from
  an explicit list, saved API keys show a masked hint and are reused server-side
  when the field is left blank, and saved-profile deletion now has localized UI text.

- **Discovery cursor examples now match their actual resource envelopes.**
  `listAccounts`, `listGroups`, and `searchMessages` have distinct cursor
  descriptions/examples, and the message example's encoded filter key matches
  its advertised filters in every configured timezone. New message cursors bind
  date filters as timezone-neutral day strings while v1 epoch cursors remain
  accepted, so models no longer pass a message cursor to account or group
  discovery.
- **MCP success payloads cannot drift silently from their advertised schema.**
  The adapter validates `structuredContent` before returning it and maps a
  mismatch to sanitized `UPSTREAM_INVALID_RESPONSE` instead of exposing malformed
  data as evidence.
- **Sender filters match unscripted UIDs directly.** `from:<sender>` can find a
  message by `senderUid` even when no scraped user-profile row exists.
- **Natural-language day windows are server-approved for questions.**
  `N天内` (inclusive window ending at the selected range end) and `N天前` (the
  single calendar day) are now resolved by the application for `N` up to 31 in
  Arabic digits or Chinese numerals (`五天内` → the last five days), so the
  search tool's approved range covers the full window and the model no longer
  loops or falls back to the selected single day. All other natural-language
  time expressions (`最近几天`, `前几天`, `上周`, `上个月`, `今年`, `之前`, `上次`,
  `last week`, …) are left to the model, which must translate a named time range
  into paired `from/to` dates computed from the displayed range end and must ask
  for a concrete date instead of guessing when an expression such as `上次` or
  `那天` depends on unavailable context. Only invalid explicit dates remain
  fail-closed.
- **Reasoning models no longer fail with empty replies on token exhaustion.**
  When a provider returns empty content without tool calls (for example a
  reasoning model spending its whole `max_tokens` budget on `reasoning_content`
  with `finish_reason: length`), the client retries with a doubled budget up to
  three attempts before reporting an error, and the chunk-digest mapping budget
  was raised from 800 to 2000 tokens so intermediate digests complete on the
  first attempt.
- **Noise greetings are excluded from AI evidence.** Standalone greetings such
  as `早`, `早上好`, `早安`, `晚上好`, `hi`/`hello`, `你好`, and pure
  symbol/emoji messages are dropped from the transcript sent to the model, so
  summaries no longer pad with non-substantive chatter; counts and the
  "incomplete evidence" flag are adjusted so dropping noise is not reported as
  data loss.
- **Built-in AI search now supports semantic and hybrid retrieval.** When the
  model supplies a keyword query, the tool routes through the semantic-search
  service with `hybrid` mode and `relevance` sort; sender-only and date-only
  queries stay lexical and chronological.
- **Tool-round exhaustion degrades gracefully.** When the model hits the
  tool-call limit, the client makes one final tool-free completion so the model
  answers with whatever evidence it already gathered, instead of throwing a
  hard error.
- **Simple questions skip map-reduce.** Sender+date lookup questions no longer
  run the per-chunk digest pipeline; the bounded raw transcript is sent
  directly, saving latency and tokens for targeted queries.
- **Citation validation.** After the model produces its answer, `[messageId]`
  citations are checked against the known message IDs from the transcript and
  tool results; unknown citations are replaced with `[引用待核实]`.
- **Reasoning-model-aware budgets.** Models matching the reasoning pattern
  (deepseek-reasoner, o1/o3, qwq, thinking variants) get higher map-phase
  (4000) and final (6000+) token budgets, avoiding empty-reply retries for
  models that spend tokens on `reasoning_content`.
- **Job-level soft retry.** Transient provider errors (`LLM_PROVIDER_ERROR`,
  `AI_RATE_LIMITED`) trigger one automatic retry before the job is marked
  failed.
- **Friendlier AI failure messages.** Server error codes are mapped to
  bilingual i18n messages with a "narrow your question" hint shown alongside
  the error.

## [2026-07-31]

### Added

- **Domain-oriented HTTP Contract layer.** Viewer API methods, paths, request
  types, request/response JSON Schema and AI examples now live under
  `src/viewer/contracts/`; architecture tests prevent route adapters from
  reintroducing inline paths or Schema declarations.
- **Account security controls and audit.** Signed-in users can change their own
  password while preserving the current browser Session and revoking all other
  Sessions. Administrators can inspect recent login, registration, logout,
  password and user-management events from a localized account-security page.
- **Authentication throttling.** Registration, login and current-password
  verification use Redis-backed fixed windows with an in-process fallback;
  unknown usernames still execute a dummy scrypt check to reduce timing
  differences.
- **Database-enforced tenant integrity.** Migration `0033` adds graph-wide
  account/message/job foreign keys, notification-channel ownership parents,
  scoped target/rule/channel constraints, profile/config uniqueness and
  security-audit storage. Migration generation/check scripts now reject stale
  journals, non-monotonic entries and incomplete snapshots.

### Changed

- **OpenAPI is now a thin global adapter.** The 17 AI operationIds, parameter
  examples and success/error examples are colocated with their route contracts;
  `openapi.ts` only applies global Bearer security, common errors and document
  metadata. Password/username limits reference the authentication domain
  constants instead of repeating numeric literals in routes.
- **AI account discovery no longer returns runtime filesystem details.** The
  public `/api/v1` and hidden Viewer account DTO omit `profileDir` and
  `configId`; only the owner-scoped management DTO retains those fields.
- **Browser proxy identity is single-hop.** Viewer trusts exactly the supported
  Nginx hop, so a client-prepended `X-Forwarded-For` value cannot bypass auth
  throttling. WebSocket Sessions additionally require a same-origin `Origin`.
- **Notification channel deletion is transactional.** Telegram/Discord channel
  removal archives a durable parent, cancels runnable push jobs and removes its
  live rules, targets and grants in the same database transaction while
  preserving historical job attribution.

### Fixed

- **Owner attribution can no longer fall back silently.** Accounts, notification
  resources, push jobs and worker state now require an explicit Application
  User owner at every write boundary.
- **Account/profile allocation races fail deterministically.** Canonical profile
  paths are direct children of the configured root and database unique indexes
  resolve concurrent profile/config claims without check-then-write ambiguity.
- **Deleting a notification channel can no longer race an in-flight worker.**
  Migration `0034` adds a per-claim token; completion requires the current
  `sending` claim, while delivery and channel deletion share a database lock.
  Delete-before-send performs no external request, and send-before-delete is
  recorded as sent before the channel is archived.

## [2026-07-30]

### Added

- **Durable code map and AI REST audit.** `docs/CODE_MAP.md` now describes every
  maintained source/config/test file and recommended reading path;
  `docs/REST_API_AUDIT.md` inventories and evaluates all 17 OpenAPI/MCP tools.
- **Registered users and shared Viewer/admin login.** The first registered user
  becomes the administrator and adopts existing data; later users are regular
  users when public registration is enabled. Username/password login creates a
  revocable, database-backed, opaque HttpOnly `wg_session` used by `/api/ui/*`,
  `/api/admin/*`, `/ws`, Viewer media and history requests.
- **Per-user resource ownership.** Each user can manage multiple Weibo accounts,
  AI API Tokens, Telegram/Discord channels, targets, grants and monitoring
  rules. Account-derived messages, users, jobs, analytics, media and realtime
  events are owner-scoped, with two-user IDOR regression coverage.
- **Administrator-managed registered users.** Administrators can list and create
  Application Users, change another user's name, role or active status, reset
  passwords, and revoke all browser Sessions from a localized management form.
  The form exposes only aggregate resource counts and never bypasses per-user
  ownership; disablement preserves data while immediately blocking access.

### Changed

- **External AI and browser traffic have separate auth boundaries.**
  `/api/v1/*` now always requires a `wg_ai_*` Bearer API Token and contains only
  the 17 read operations used by OpenAPI/MCP. The built-in Viewer uses the
  hidden `/api/ui/*` namespace, while history-job operator controls live under
  `/api/admin/history/jobs/*`. Viewer and management pages resolve the same
  registered-user identity, while AI Tokens resolve their owning user. The old `apiTokenRequired` /
  `API_TOKEN_REQUIRED`, `/api/history/*`, and `/api/assets/proxy` boundaries are
  removed.
- **Intranet bootstrap no longer uses `ADMIN_TOKEN`.** The first successful
  username/password registration atomically activates the administrator and
  adopts existing data. `ADMIN_TOKEN`/`adminToken` were removed from the REST
  body, application configuration and Docker Compose. Later intranet
  self-registration is enabled by default and can be closed explicitly with
  `registrationEnabled=false` / `REGISTRATION_ENABLED=false`.

### Fixed

- **Group-member pagination reports a reachable total.**
  `listGroupMembers.total` now counts the same scraped-profile join returned in
  `members`, so an AI client no longer pages forever for raw membership rows
  that the endpoint cannot return.
- **Revoked sessions stop realtime delivery.** WebSocket connections retain the
  authenticated Session hash and revalidate it before private events; logout,
  revocation or expiry closes the connection instead of leaving a stale stream.
- **Large multi-user rule sets are not truncated.** Matcher loading drains all
  5,000-row pages, and rule/profile/history/media mutations carry owner checks
  into the final repository or SQL operation. New-account onboarding also locks
  the UID before replacing its profile directory.
- **Account creation and deletion survive concurrent onboarding and crashes.**
  Manual creation shares the UID lease with onboarding. Permanent deletion uses
  an owner-locked transaction plus a recoverable Profile tombstone; collectors
  restore rolled-back tombstones and a later owner discards committed leftovers
  before using the same path.
- **Registration conflicts return stable errors.** Wrapped PostgreSQL unique
  violations now map to 409 `USERNAME_TAKEN`, expired Sessions return 401, and a
  closed registration endpoint rejects before spending CPU on scrypt.

## [2026-07-19]

### Added

- **Semantic and hybrid message retrieval.** The AI message API now supports
  `searchMode=lexical|semantic|hybrid` with pgvector cosine search, HNSW
  indexing, reciprocal-rank fusion, final/component relevance scores, bounded
  snippets, and exact highlight offsets. Incremental 1536-dimension embedding
  work is leased across instances, retries with bounded backoff, excludes stale
  model/content revisions, and can be inspected, run, or fully rebuilt from the
  localized AI-token admin page.
- **Scale-oriented AI read APIs.** Account and group discovery now use stable
  opaque cursor pagination. New typed batch endpoints read up to 200 messages,
  user profiles, or attachment records and explicitly return missing keys,
  avoiding N+1 tool calls.
- **Complete admin data lifecycle controls.** Operators can archive, restore,
  and permanently delete accounts and associated data/profile files; restore or
  purge trashed messages; pause, resume, and retry history jobs; and manually
  trigger group Profile synchronization. All new UI text is available in
  Simplified Chinese and English.
- **API-token observability and audit.** Token rows now show request/error
  counts, error rate, average duration, last status, and recent use. A paged
  audit log records operation ID, route, account/group scope, status/error code,
  and duration, with localized success/error filtering in the admin UI.
- **OpenAPI-driven MCP adapter.** `npm run mcp` starts a bounded stdio server
  using the stable `@modelcontextprotocol/sdk` 1.x line. It compiles every
  AI-visible OpenAPI `operationId` into a strict MCP tool, merges typed
  path/query/JSON-body inputs, validates locally, injects the Bearer token,
  returns JSON text plus successful structured output, preserves REST error
  codes, avoids forwarding credentials to a cross-origin OpenAPI URL, and
  enforces end-to-end timeout and response-size limits.

### Changed

- **AI API contract version advanced to 1.1.0.** Swagger/README guidance now
  covers all visible operation IDs, batch keys, cursor invariants,
  semantic-fallback metadata, scores/highlights, recommended calling flow, and
  MCP client configuration. Ambiguous OpenAPI operations cause MCP startup to
  fail rather than silently producing an unsafe tool schema.
- **PostgreSQL deployment includes pgvector.** Compose now uses
  `pgvector/pgvector:0.8.5-pg16-bookworm`; migrations `0028`–`0030` add lifecycle
  state, token audit rows, embedding revisions, vector storage, and the HNSW
  index while preserving existing PostgreSQL data volumes.

### Fixed

- **Semantic pagination cannot silently change ranking.** First-page provider
  or index failures disclose lexical fallback metadata, while an existing
  semantic/hybrid cursor returns a stable 503 until its pinned model/mode can be
  resumed.
- **Expanded token controls remain clickable.** The admin token/semantic panels
  no longer collapse into a zero-height CSS grid row after the observability
  panels are added.
- **HTTP/WebSocket client dependencies are current.** `undici` is upgraded to
  6.27 and `discord.js` to 14.27, removing the audited vulnerable Undici range
  from both direct REST/WebSocket use and Discord's transitive client stack.
- **MCP routes cannot escape the AI API namespace.** Unsafe static templates,
  percent/backslash normalization, and dynamic `.` / `..` path identifiers are
  rejected before URL construction; the REST identifier schemas enforce the
  same invariant.
- **MCP failures do not relay upstream diagnostics.** Non-2xx responses retain
  only a validated machine error code plus HTTP status, while REST/OpenAPI
  detail bodies, proxy HTML, stack traces, and connection strings are discarded.
  Untrusted OpenAPI catalog failures are also mapped to stable startup log text.
- **MCP OpenAPI compilation fails closed at every remaining boundary.** Path
  Item references are resolved and validated, duplicate parameters inside one
  declaration scope and unsupported `allowReserved` serialization are rejected,
  valid operation-level parameter overrides remain supported, and empty 2xx
  bodies return `UPSTREAM_INVALID_JSON` instead of a fabricated `{}` success.

## [2026-07-18]

### Added

- **Scoped API tokens for AI clients.** Operators can generate one-time
  `api:read` / `api:write` Bearer tokens with optional expiration, inspect their
  prefix and last-use metadata, revoke them without losing the audit record, or
  permanently delete them. Only SHA-256 hashes are persisted; raw secrets are
  returned once at creation.
- **Localized API-token management in the admin UI.** The new **AI API Tokens**
  page supports creation, copy-once secret handling, status and scope display,
  revocation, and permanent deletion in Simplified Chinese and English.

### Changed

- **OpenAPI is optimized for AI tool discovery.** `/api/docs` now describes a
  bounded, read-only `/api/v1` tool surface with stable operation IDs, strict
  request and response schemas, opaque cursor contracts, relative server
  metadata, Bearer authentication, and machine-readable error responses.
- **AI operations are self-describing.** Every visible operation and parameter
  now documents provenance, defaults, bounds, date/cursor semantics, safe
  non-live request/response examples, and stable response descriptions; empty
  query objects no longer appear as fake Swagger `type`/`additionalProperties`
  parameters. The README now covers the complete read surface and a recommended
  AI calling sequence.
- **API token enforcement is deployment-configurable.** Setting
  `API_TOKEN_REQUIRED=true` requires a valid scoped Bearer token for `/api/v1`;
  invalid supplied tokens are rejected even while development mode leaves the
  requirement disabled.

### Fixed

- **API filters no longer fail open.** Invalid calendar dates, blank or unknown
  filters, ambiguous account/group combinations, and malformed booleans now
  return stable 400 errors instead of silently broadening a query. The users
  endpoint now honors `groupId` within its selected account.
- **AI-facing results are deterministic and bounded.** Message cursors now bind
  every ordering and filter component, nullable timestamps have a canonical
  order, analytics use the configured timezone, exports disclose truncation and
  neutralize CSV formulas, and asset proxy redirects, bodies, and deadlines are
  bounded.
- **API boundary failures are explicit and non-leaking.** Control characters,
  oversized offsets/session IDs, malformed verification coordinates, and path
  identifiers containing percent signs are rejected or handled without SQL
  failures, implicit coercion, double decoding, or internal error disclosure.
  User-profile offset pages now include a stable `uid` tie-breaker.
- **Date-jump failures are no longer reported as empty dates.** The localized
  viewer distinguishes transport/server failures from a successful null result,
  and its tooltip now matches the endpoint's first-message semantics.

## [2026-07-15]

### Fixed

- **Notification configuration now preserves channel identity and scope.**
  Enable/disable PATCHes no longer rename Telegram or Discord channels, monitor
  rules cannot reference targets owned by another platform/channel, and silent
  hours are evaluated in the configured IANA timezone rather than the matcher
  container's local timezone. Admin E2E coverage now follows the consolidated
  notification center.
- **Range inputs reject impossible calendar dates.** Date-only and sub-day
  boundaries now reject normalized values such as February 31 while retaining
  valid leap days.
- **Catch-up gaps are now lease-fenced and continuously recoverable.** Crawl
  sessions use monotonic ID order, every claimed job mutation carries an owner +
  generation fence, and target completion seals its gap in the same transaction.
  Empty or stalled upstream history is reported as `source-exhausted` instead of
  false success; partial cursors are preserved and open gaps are requeued with
  bounded backoff.
- **Profile work can no longer starve collector liveness.** Profile sync is split
  into resumable small batches with fetch/navigation deadlines and cancellation
  checks. Heartbeats, account-lease renewal, clock/duration repair and gap
  reconciliation now run in an independent watchdog, while long polling outages
  create a recovery-session boundary for multi-page catch-up.

## [2026-07-13]

### Fixed

- **Collector recovery after inconclusive auth probes.** A malformed, timed-out,
  or otherwise inconclusive `query_primary_info` probe no longer latches the
  account in `needs-login`. Only an explicit authentication failure does so;
  inconclusive probes now resume acquisition cautiously in degraded/half-open
  mode, allowing latest polling to recover without restarting the collector.
  Explicit risk-control responses remain protected by the circuit breaker.
- **Offline history jobs no longer look actively running.** The admin history-job
  API derives a `paused` runtime state when an account's collector heartbeat is
  stale, while preserving the durable scheduler status. The Jobs table displays
  a localized collector-offline badge and freezes elapsed time at the job's last
  update instead of continuing to count through downtime.

## [2026-07-10]

### Added

- **Viewer context menus.** The message viewer now supports right-click menus on
  group rows and messages. Group rows can be opened, toggled between tracked and
  untracked, and copied by name or ID; messages can copy text, message ID, sender
  ID, or a direct message link.
- **Persisted group ordering.** The viewer's left group list can be reordered by
  dragging rows. The order is saved per account in PostgreSQL via the new
  `groups.display_order` column and `0024_group_display_order.sql` migration, and
  group queries now return saved order before falling back to name order.

## [2026-07-04]

### Added

- **Discord notification worker and shared command parity.** Discord now mirrors the
  Telegram worker structure: shared `src/notify/` command/auth core, slash-command
  registration, scoped permission checks, target metadata backfill, and `push_jobs`
  delivery with the same retry/dead handling.
- **Notification stats + logs center.** The admin notification panel now exposes
  per-channel / per-chat / per-rule / per-keyword stats, success-rate summaries,
  failure lists, whitelist drill-downs, and activity log streams backed by live
  `push_jobs` + `rule_hits` queries.
- **Rule batch operations and import preview.** Admins can batch enable/disable/delete
  rules and preview/apply CSV or JSON imports before rows are created.
- **Cleanup migration `0019_notify_cleanup_phase3.sql`.** The irreversible Phase 3
  migration drops legacy notification tables and deprecated `telegram_bots` columns
  after the new model is fully in use.

### Changed

- **Legacy notification paths removed.** The matcher no longer has a
  `MATCHER_LEGACY_ROUTES` fallback, the Telegram worker no longer drains
  `telegram_jobs`, and the legacy `/api/admin/telegram-*` notification aliases were
  removed in favor of `/api/admin/channels|targets|whitelist|rules|stats|push-jobs`.
- **Keyword trend stats no longer depend on legacy hit tables.** Admin keyword trend
  queries now compute directly from stored messages, so the analytics tab stays intact
  after the legacy notification tables are dropped.

### Notes

- **Phase 3.5 rollup decision:** measured on July 4, 2026 against the local PostgreSQL
  database: `listChatStats=21.80ms`, `listRuleStats=2.06ms`, `listKeywordStats=1.38ms`.
  Because all were well below the 500ms threshold, no `stats_daily` rollup was added.

## [2026-07-01]

### Added

- **History backfill from the UI, with a stop button.** The "任务记录" (Jobs) tab now
  has a start bar to pick an account + group and launch a deep history backfill —
  the same walk-back-to-the-beginning crawl as `npm run history --group …`, but run
  by the collector on the live session. Each active job has a **停止** button that
  gracefully stops it (finishes the current page — no data lost — then seals the job
  as `canceled`), the equivalent of Ctrl+C. Backfill is a new `history_jobs` kind that
  runs unbounded with patient pacing; cancellation is a new `canceling`/`canceled`
  job state the collector checks between pages. Progress is persisted per page, so a
  stopped or crashed backfill resumes exactly where it left off. New routes:
  `POST /api/history/jobs/backfill` and `POST /api/history/jobs/:id/cancel`.
  The launch form also supports per-job batch size, page interval, and maximum
  duration; interval waits remain interruptible from the web stop button.
- **One-click account onboarding.** A new "添加账号" button in the admin UI opens
  a modal that logs into Weibo by **QR scan** or **phone + SMS code** — no more
  hand-run login scripts or pre-baked profile directories. The collector drives a
  headless Chromium login (`src/services/collector/onboarding.ts`), streams the QR
  back to the modal, and on success stores the profile in the `weibo-profiles`
  volume and starts monitoring the account **with no restart**.
- **Runtime account supervisor** (`src/services/collector/supervisor.ts`) that
  keeps one crash-recovery worker per enabled account and reconciles against the
  database, so accounts added via onboarding or toggled in the UI start/stop live.
- **Onboarding REST endpoints** (`/api/admin/onboarding…`) and repo
  (`account_onboarding_sessions` table + `OnboardingRepo`) coordinating the
  viewer↔collector login hand-off.
- **Login recon doc** (`LOGIN_FLOW.md`) capturing the real weibo.com login
  selectors and signals, produced by `scripts/analyze-login.ts`.
- **Richer queries & export.** Message search now accepts a `from`/`to` date range;
  the word cloud and message export accept a `senderUid` filter (per-user analysis);
  and export adds a **JSON** format alongside CSV/XLSX (selectable in the export UI).
- **Flexible push targets.** Route delivery targets now accept t.me links, `@names`,
  numeric chat ids, and annotated forms like `客服群 (from t.me/xxxx)` — resolved to
  deliverable chat_ids at send time via a shared, dependency-free parser
  (`src/services/telegram/targets.ts`). The route editor shows a live preview of what
  each line resolves to and warns about unusable inputs (invite links, user-by-@).
- **Telegram Bot management UI.** The "Telegram 配置" tab now manages bots directly —
  add/edit (token, default chat id, proxy), enable/disable, connectivity **test**, and
  delete — using the existing `/api/admin/telegram-bots` endpoints. Removed the dead
  links to a non-existent standalone "Bot 管理页"; bot management is embedded in the
  viewer alongside routes and the command allowlist (no separate service).
- **Fixed: partial bot PATCH wiped the default chat id.** The bot update route always
  sent `chatId`, so toggling enable/disable or saving the command allowlist blanked the
  stored `chatId`. It's now only written when the client sends it.
- **Telegram-driven config.** Bots now accept commands from an allowlisted chat
  (`telegram_bots.admin_chat_ids`): `/keywords`, `/addkeyword`, `/delkeyword`,
  `/routes`, `/mute`, `/unmute`, plus an open `/status`. The allowlist is editable
  per-bot in the Telegram config UI. Command handlers live in
  `src/services/telegram/commands.ts` and write through the existing repos.
- **Documented REST API.** A versioned, resource-oriented `/api/v1/*` surface
  (accounts, groups, members, messages, analytics, onboarding) with response
  schemas, plus OpenAPI docs via `@fastify/swagger` at `/api/docs`. Existing
  `/api/*` routes are retained as aliases and also appear in the spec.

### Changed

- **Profiles are now dynamic.** The collector uses a named `weibo-profiles`
  Docker volume with one auto-generated profile per account (`/app/profiles/<uid>`)
  instead of host-bound, hard-coded `profileDir`s. Account and group tracking
  state is managed from the database/admin UI; `config.yaml` account blocks are
  no longer supported.

### Fixed

- **Test discovery.** `npm test`'s glob only matched one directory level, silently
  skipping `src/services/collector/*.test.ts`. Switched to Node's recursive glob so
  all suites run (155 → 176 tests).
- **Word-cloud dynamic import.** The admin word-cloud route imported the segmenter
  module on every request; it is now a static top-level import.
- **Admin layout width.** The admin main panel (`.admin-main`) lacked `flex: 1`, so
  every tab's content stopped ~300px short of the right edge, wasting horizontal
  space. It now fills the row; charts, tables and the word cloud use the full width.

## [2026-06-29]

### Changed

- **Docker service entrypoints.** Compose services and Dockerfile defaults now
  launch TypeScript entry points directly with `node --import tsx` instead of
  going through `npm run` wrappers.
- **Realtime long-poll timeout handling.** Bayeux connect requests now wait at
  least the server-provided advice timeout plus a 5-second grace period, while
  still respecting larger configured `realtimeConnectTimeoutMs` values.

### Added

- **History crawl pacing flags.** `npm run history` now accepts
  `--min-delay`, `--max-delay`, `--rest-every`, `--rest-min`, and `--rest-max`
  to tune page-to-page delay and longer rest periods without editing source.
- **Realtime timeout tests.** Added coverage for Bayeux timeout detection and
  connect request timeout computation.

### Fixed

- **Realtime timeout classification.** Client-side Bayeux request aborts now
  throw a clear timeout error and are treated as transient realtime failures.
- **Redis shutdown noise.** Event publisher/subscriber error callbacks are
  suppressed after shutdown starts, avoiding misleading status messages during
  normal close or disabled Redis fallback.

## [2026-06-11]

### Changed

- **SQLite → PostgreSQL.** Replaced better-sqlite3 with pg + Drizzle node-postgres.
  All tables, indexes, and queries migrated. Tests run against real PostgreSQL with
  isolated temporary schemas.
- **Configuration.** Removed `databasePath` and `sqliteImportPath` fields. Added
  `redisConnectTimeoutMs`. All config examples updated.
- **Database layer split.** Single 1600-line `src/db.ts` split into
  `src/db/schema.ts`, `src/db/base.ts`, `src/db/accounts.ts`, `src/db/users.ts`,
  `src/db/records.ts`, `src/db/types.ts`, `src/db/shared.ts`, `src/db/testing.ts`,
  `src/db/index.ts`.
- **File structure reorganized.** Moved files into domain-grouped directories:
  - `src/app/` — entry points (collector.ts, viewer.ts)
  - `src/weibo/` — all Weibo domain logic (api, urls, normalizer, persist,
    classifier, realtime, browser)
  - `src/services/` — long-running services (collector, viewer, profile-scraper,
    group-tracking)
  - `src/tools/` — one-shot CLI scripts (history-crawl, history-crawler,
    probe-history, research)
  - `src/utils/` — pure utilities (helpers, message-id, navigation)
- **Logger.** All `console.log`/`warn`/`error` replaced with pino structured
  logger across the entire codebase.
- **Utility deduplication.** `isRecord`, `asStr`, `asInt`, `asString`, `parseLimit`
  extracted to `src/utils/helpers.ts`. All modules now import from a single source.
- **Realtime module.** `onStatus`/`onError` string callbacks replaced with pino
  Logger instance for structured logging.
- **Docker improvements.** Removed better-sqlite3 build dependencies (python3,
  make, g++) and old `drizzle/` directory from Dockerfiles. PostgreSQL port
  exposed on `127.0.0.1:5432`.

### Added

- **Profile scraper rewrite.** Replaced IM-web API calls (`users/show.json` 403,
  `career.json` 502) with weibo.com internal AJAX endpoints
  (`/ajax/profile/info` + `/ajax/profile/detail`). Banned/deleted accounts are
  now marked with a sentinel value instead of being retried forever.
- **Slow history crawl script.** `npm run history` walks backwards from the oldest
  known message (currently 2026-05-29 23:53 UTC) with random pacing. Ctrl+C safe
  — cursor is persisted after every page.
- **Redis timeout configurable.** `redisConnectTimeoutMs` in config files, used
  by both event-bus and asset-cache.
- **Shared utility functions.** `src/utils/helpers.ts` — `isRecord`, `asStr`,
  `asInt`, `asString`, `parseLimit`.

### Fixed

- **`upsertAsset` no-op updates.** Added `setWhere` change detection — assets
  with identical data are no longer unnecessarily UPDATE'd.
- **`createSession` double query.** INSERT now uses `.returning()` instead of a
  follow-up SELECT.
- **`assetsForRows` query optimization.** Chained `OR` conditions replaced with
  `(a, g, m) IN (...)` tuples for better PostgreSQL query plans.
- **Fetch semaphore timeout.** `acquireFetchSlot` in weibo-client.ts now has a
  15-second timeout to prevent deadlocks.
- **`listUidsNeedingProfileScrape`** now catches legacy empty-user `rawJson`
  so previously-failed profiles are re-scraped.
- **`updateState` dead parameter.** Removed unused `newestMid` (sessionNewest
  is intentionally immutable).
- **Testing schema leak.** `db.close()` failure no longer skips test schema
  cleanup.
- **Duplicate `isRecord` definitions.** Removed local copies from classifier.ts
  and api.ts.
- **Dead code removal.** Removed `maxMessageId`, `sortMessageIds` (unused).
  Deleted `pg-mem` dependency and old `drizzle/` migration directory.
- **`@types/pg` moved** from dependencies to devDependencies.
- **`messageKey` separator** changed from `:` to `\0` to prevent collision.
- **API schema** for `/api/messages/window` now declares all query parameters.
- **Drizzle config** schema path updated to `src/db/schema.ts`.

## [2026-06-06]

### Added

- **Admin dashboard overview.** The admin page now opens with a stats bar
  summarizing tracked groups, total messages, member records, and scraped users,
  giving an at-a-glance picture of ingestion across all accounts.
- **User database view.** A dedicated "用户数据库" tab lists every Weibo user
  captured from `from_user` metadata, with profile details surfaced from the
  `users` table.
- **Account cards with group drill-down.** Logged-in Weibo accounts are rendered
  as cards. Each card shows the account's groups together with their
  message-scraping status, and a 查看成员 action expands the group inline to page
  through every member captured in that group, opening a profile modal on click.

### Fixed

- Resolved errors in the user database view that prevented user records from
  loading correctly.

### Changed

- Reorganized the admin page into tabbed sections (账号管理 / 用户数据库) so account
  management and the user database are accessible from a single dashboard.
