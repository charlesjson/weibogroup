# Bug Report

Reviewed 2026-06-07. All findings are concrete runtime bugs; style issues and hypothetical improvements are excluded.

---

## Critical

### 1. No authentication on admin/write endpoints
**File:** `src/viewer/routes/api.ts` — all routes

The server binds to `0.0.0.0` with no `preHandler` auth hook, no token check, and no IP restriction. Every destructive endpoint is fully public: `POST /api/admin/accounts`, `PATCH /api/admin/accounts/:accountId/groups/:groupId`, `POST /api/messages/send`, `DELETE /api/admin/messages`, `POST /api/admin/refetch-fid-meta`.

Anyone on the same network (or internet if the port is exposed) can send real Weibo messages through a stored account, delete all archived history, and create or modify accounts.

---

### 2. `DELETE /api/admin/messages` silently wipes an entire account's history
**File:** `src/viewer/routes/api.ts` ~line 220

`groupId` is optional. A request with only `accountId` executes `DELETE FROM messages WHERE account_id = ?`, destroying every archived message, asset, and crawl state for that account in a single request with no confirmation and no recovery path.

---

### 3. `catchUpGap` accumulates all pages in memory before writing any
**File:** `src/services/collector-service.ts` ~line 313

Up to 50 pages × N messages are buffered in `allFetched` before the first `persistMessages` call. A process kill or OOM during catch-up loses all data fetched in that run. Because no cursor is advanced until the write, the same pages are re-fetched from scratch on the next startup. `crawlHistory` correctly persists page-by-page; `catchUpGap` should too.

---

## High

### 4. `shouldStop()` early-return orphans history job in `running` state forever
**File:** `src/services/collector-service.ts` ~line 405

When the collector shuts down mid-job, the `try` block returns via `if (shouldStop()) return` without calling `completeHistoryJob` or `failHistoryJob`. `claimNextHistoryJob` only picks up `status = 'queued'` rows, so the orphaned job is permanently stuck and never retried or reported as failed.

---

### 5. Application errors in `onGroupEvent` trigger a full browser session reload
**File:** `src/realtime.ts` ~line 190

If `options.onGroupEvent` throws or rejects, the error falls into the Bayeux network-error handler, increments `consecutiveFailures`, and after 3 such failures calls `page.reload()` — destroying and recreating the entire Playwright browser session. A bug in message-processing code should not cause a session reload. The event-processing loop needs its own `try/catch` separate from the network error handler.

---

### 6. `setCachedAsset` double-converts `expiresAt` from milliseconds to seconds
**File:** `src/db.ts` ~line 551

`getCachedAsset` returns `expiresAt` as Unix seconds. If a caller reads a cached asset and passes `row.expiresAt` back to `setCachedAsset`, the value is divided by 1000 again, producing an expiry timestamp in 1970. Cached assets expire immediately on their second write.

---

### 7. `enqueueHistoryJob` has a TOCTOU race that creates duplicate jobs
**File:** `src/db.ts` ~line 816

`getActiveHistoryJob` (a read) and the subsequent `db.insert(historyJobs)` are separate statements with no surrounding transaction. There is also no unique constraint on `(accountId, groupId)` for active statuses at the DB level. Two concurrent requests can both see no active job and both insert one, creating duplicate crawl jobs for the same group.

---

## Medium

### 8. `NaN` query parameters crash SQLite with `datatype mismatch`
**File:** `src/viewer/routes/api.ts` ~lines 103, 192, 213

`Number("abc")` = `NaN`; `Math.max(0, NaN)` = `NaN`. Passing `NaN` as a `LIMIT` or `OFFSET` bind parameter to `better-sqlite3` throws `datatype mismatch`, returning a 500. Affected endpoints:
- `GET /api/users?offset=abc`
- `GET /api/groups/:groupId/members?offset=abc`
- `GET /api/message-context?before=abc`

---

### 9. `renameAccount` uses raw `BEGIN TRANSACTION` instead of better-sqlite3's `.transaction()` API
**File:** `src/db.ts` ~line 341

`this.sqlite.exec('BEGIN TRANSACTION')` throws `cannot start a transaction within a transaction` if a caller is already inside a transaction. The `catch` block then attempts `ROLLBACK`, which may also fail if no transaction was actually opened, leaving database state uncertain. Replace with `this.sqlite.transaction(() => { ... })()`.

---

### 10. `completeHistoryJob` always writes `status = 'succeeded'` even when `error` is non-null
**File:** `src/db.ts` ~lines 898–919

The `patch` parameter accepts an optional `error` string, but `completeHistoryJob` unconditionally writes `status = 'succeeded'`. A job can end up with both a success status and a non-empty error message, making job history misleading and masking failures from callers.

---

### 11. `publishGroupUpdated` after a history job sends a stale `newestMessageId`
**File:** `src/services/collector-service.ts` ~line 444

`maxMid(lastBatch)` is the highest message ID in the last *backward-crawled* page, which is older than messages already stored in the DB. Frontend listeners that use `newestMessageId` to decide what to fetch next will be pointed at an older message than what already exists, causing redundant re-fetches or incorrect UI state. The correct value is `newestMid` from `crawl_state`.

---

### 12. `refreshHistoryJobs` re-broadcasts all historical jobs when polling restarts
**File:** `src/viewer/ws/realtime.ts` ~line 56

`lastHistoryJobUpdatedAt` is initialised to `0`. If the Redis subscriber drops and `startPollingFallback()` is called again, `listRecentHistoryJobs(0)` returns every job ever stored. All connected clients receive them as if they were fresh updates, corrupting the client's view of job state.

---

### 13. Race condition on rapid account switch
**File:** `frontend/src/viewer/ViewerApp.vue` ~line 61

Two quick account clicks interleave two `await loadGroups()` calls on shared reactive state. The second call's result can overwrite the first before `activeGroupId` is set from `groups.value[0]`, leaving the UI showing one account's groups while loading another account's messages.

---

### 14. `onNavigateSearch` can overwrite the intended `activeGroupId`
**File:** `frontend/src/viewer/ViewerApp.vue` ~line 119

After setting `activeGroupId = result.groupId`, `refreshAccounts()` runs and may reset `activeGroupId = groups.value[0]` if the target group is not found in the freshly-loaded group list. `focusMessageId` still points into the original group but the wrong conversation is displayed, and the focus scroll finds nothing.

---

### 15. `hasMoreHistory` never set to `false` when a crawl-job event is missed
**File:** `frontend/src/composables/useMessages.ts` ~line 79

`hasMoreHistory` is only set to `false` inside `handleHistoryJobUpdate` when `event.exhausted`. If the WebSocket connection is down and the job-completion event is missed, `hasMoreHistory` stays `true` forever. Each subsequent "load older" click submits a new crawl job indefinitely.

---

### 16. One `window` keydown listener registered per `AssetRenderer` instance (lightbox)
**File:** `frontend/src/viewer/AssetRenderer.vue` (recent change)

Each `AssetRenderer` (one per message with assets) registers its own `keydown` listener on `window`. With 100 messages in the list, 100 listeners fire on every keystroke. Additionally, two rapid image clicks can open two stacked lightbox overlays, and Esc only closes one non-deterministically because each instance has its own `lightboxUrl` ref and listener.

---

## Low

### 17. `connectWithTimeout` leaks the timeout handle on fast connect
**File:** `src/event-bus.ts` ~line 50

The `setTimeout` inside `connectWithTimeout` is never `clearTimeout`'d when `client.connect()` wins the race. The dangling timer reference accumulates over many reconnect cycles.

---

### 18. Redis `publish` errors silently swallowed
**File:** `src/event-bus.ts` ~lines 88–95

`await client.publish(...)` can throw if the connection drops between the `isOpen` guard and the actual call (TOCTOU). No `try/catch` means the rejected promise propagates unexpectedly to the caller.

---

### 19. WebSocket `error` event not handled — socket can die silently
**File:** `frontend/src/composables/useWebSocket.ts`

Reconnect logic is wired only to the `close` event. In some environments (e.g. server returns HTTP 4xx on upgrade), `error` fires without a subsequent `close`, leaving the socket silently dead with no reconnect attempt.

---

### 20. LIKE wildcards in search terms not escaped
**File:** `src/db.ts` ~line 1024

User-supplied search terms are wrapped with `%…%` without escaping `%` or `_`. A search for `100%` matches every message. Not a security issue (queries are parameterised) but produces wrong results for any term containing those characters. Requires escaping and an `ESCAPE '\'` clause.

---

### 21. `searchTimer` not cleared on component unmount
**File:** `frontend/src/viewer/ViewerApp.vue` ~line 24

A pending 250 ms debounce timer is never cancelled in `onUnmounted`. If the component is destroyed while a debounce is in flight, the timer fires and calls `loadMessages()` on detached reactive refs, sending a spurious network request.
