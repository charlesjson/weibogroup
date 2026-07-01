# 错误审查报告 / Bug Audit Log

> 状态更新 2026-07-01：下方原始审查中的多数问题已在 `773efd0` 架构解耦重构中修复。
> 本文件保留审计轨迹，并标注每项的当前状态。

## Open Findings From the 2026-07-01 Refactor

Validation completed during this review: TypeScript checks passed, the production frontend build passed, all 187 tests passed, and `git diff --check` reported no formatting errors. The findings below concern runtime behavior, concurrency, authorization, and upgrade paths that the current automated tests do not cover.

### Critical

1. **The HTTP API has no authentication or authorization boundary.**
   Nginx exposes the viewer API, but neither Nginx nor Fastify authenticates callers. Any network client that can reach the service can send Weibo messages, delete archived messages, change Telegram configuration, or create onboarding sessions. Relevant locations: `nginx/nginx.conf`, `src/services/viewer-service.ts`, `src/viewer/routes/admin.ts`, and `src/viewer/routes/v1.ts`.

2. **The v1 onboarding endpoint exposes sensitive session fields.**
   `GET /api/v1/onboarding/:id` returns the raw database object, including `phone`, `codeInput`, `profileDir`, and claim metadata. Session IDs are sequential and therefore enumerable. The admin endpoint already has a safer DTO that omits these fields, but the v1 endpoint does not use it. See `src/viewer/routes/v1.ts:271` and `src/viewer/routes/onboarding.ts:6`.

3. **The Docker profile-volume change loses existing browser login state during upgrade.**
   `docker-compose.yml` replaces the `./profiles:/app/profiles` bind mount with a new `weibo-profiles` named volume without migrating existing data. Existing installations therefore start with an empty Chromium profile and lose their authenticated Weibo session. This has already occurred in the current environment. See `docker-compose.yml:47`.

### High

4. **The account supervisor can start two workers for one account.**
   The supervisor stores a worker under the original `account.id`, while `runAccountWorker` later mutates that same object after resolving the authoritative UID. Cleanup then looks up the handle using the new ID and cannot remove the old entry. The next reconciliation starts another worker for the new ID, causing two Chromium processes to contend for one profile directory. See `src/services/collector/supervisor.ts:36` and `src/services/collector-service.ts:41`.

5. **Re-onboarding an existing UID destructively replaces its live profile.**
   A successful onboarding session recursively deletes `/app/profiles/<uid>` before renaming the temporary profile. If that UID already has a running collector, its Chromium profile can be corrupted or its login state can be lost. Filesystem replacement is also not transactional with the later database update. See `src/services/collector/onboarding.ts:112`.

6. **Supervisor reconciliation runs an expensive aggregate query every 15 seconds.**
   `loadRuntimeAccounts()` calls `listAccounts()`, which joins accounts, groups, and all non-deleted messages and calculates distinct counts. The supervisor invokes this path every 15 seconds even though it only needs lightweight account configuration. This creates sustained database load on large message archives. See `src/services/collector/accounts.ts:37`, `src/db/repo/accounts.ts:60`, and `src/services/collector-service.ts:210`.

7. **Repeated config seeding overwrites runtime account state.**
   Every reconciliation re-runs `seedConfigAccounts()`. Its upsert overwrites `enabled`, `profileDir`, and the label from the YAML configuration, so database-side disable or profile changes cannot remain effective for config-defined accounts. See `src/services/collector/accounts.ts:14` and `src/db/repo/accounts.ts:35`.

8. **Telegram command pollers do not reconcile changed bot configuration.**
   Existing pollers are kept solely by bot ID, so changes to `adminChatIds`, the token, or proxy settings do not rebuild the poller. Disabling a bot first replaces `botCache`, after which `stopPolling()` can no longer find the old token to remove it from `tokenOwners`; re-enabling the same bot can then be rejected as a duplicate until the worker process restarts. A failed `bot.launch()` is also left in the `pollers` map and is never retried. See `src/services/telegram-worker-service.ts:110` and `src/services/telegram-worker-service.ts:122`.

### Medium

9. **Editing a Telegram bot clears an existing proxy password.**
   The UI states that an empty password preserves the stored value, but `saveBot()` always includes `proxyPassword`, even when it is empty. The backend therefore writes an empty password. See `frontend/src/admin/TelegramConfig.vue:342`.

10. **The Telegram client cache ignores proxy-password changes.**
    The cache key contains the proxy type, host, port, and username, but not the password. After a password change, message delivery and bot tests can continue using a cached agent with the old credentials. See `src/services/telegram-notifier.ts:86`.

11. **Onboarding terminal states can overwrite each other.**
    Cancellation is detected inside the browser driver, but the outer catch unconditionally writes `failed`. A cancellation concurrent with successful authentication can also be overwritten by `success`. Terminal updates need compare-and-set conditions based on the current status. See `src/services/collector/onboarding.ts:65` and `src/db/repo/onboarding.ts:112`.

12. **SMS onboarding reports that a code was requested even when the send action failed.**
    Failure to locate or click the send-code control is only logged; the session is still changed to `awaiting_code`. Because the browser is headless, the operator cannot manually trigger the missing action. The login submit click is also silently ignored on failure. See `src/services/collector/onboarding.ts:173`.

13. **Message export silently truncates results at 100,000 rows.**
    The limit protects memory, but neither the API nor the UI reports truncation. Users receive an apparently successful CSV, XLSX, or JSON export containing only the earliest 100,000 matching messages. The export path should stream or paginate, or explicitly return a truncation indicator and total count. See `src/db/repo/messages.ts:491` and `src/viewer/routes/admin.ts:101`.

14. **CSV export is vulnerable to spreadsheet formula injection.**
    Chat content beginning with `=`, `+`, `-`, or `@` is exported unchanged. Opening the CSV in Excel or similar software can interpret untrusted message content as a formula. See `src/viewer/services/export.ts:31`.

15. **Allowlisting a Telegram group grants command access to every group member.**
    Authorization compares only `ctx.chat.id`; it does not validate `ctx.from.id` or the sender's administrator status. If a group chat ID is allowlisted, any member can run `/addkeyword`, `/delkeyword`, `/mute`, and `/unmute`. See `src/services/telegram/commands.ts:105`.

16. **The Telegram "Default Chat ID" field has no effect.**
    The UI stores `telegram_bots.chat_id`, but delivery is generated exclusively from each route's `targetChats`. No current sending path consumes the bot-level default Chat ID. See `frontend/src/admin/TelegramConfig.vue:483` and `src/services/telegram-routing.ts:101`.

### Low / Documentation

17. **The Docker documentation contradicts the current Compose configuration.**
    `README.md` still documents `./profiles -> /app/profiles`, while Compose now uses the `weibo-profiles` named volume. The documented test count is also stale. This makes profile backup and migration behavior unclear.

## 已解决 / Resolved

- **✅ UserStats.vue try/finally 缺少 catch** — 现已包含 `catch` 分支并设置 `errorMsg`（见 `frontend/src/admin/UserStats.vue:38`）。
- **✅ KeywordAlertForm.vue 过时的环境变量说明** — 代码库中已无 `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` 引用，Telegram 配置全部走数据库。
- **✅ exportMessages 无 LIMIT（OOM 风险）** — `exportMessages` 现接受 `limit` / `order` 参数并强制 `EXPORT_MAX_ROWS = 100_000` 上限（`src/db/repo/messages.ts`）。词云路径改为取最近 `20_000` 条采样（`order: 'desc'`，`src/services/wordcloud.ts`）。
- **✅ collector-service 热路径阻塞 / “发射后不管”误导注释** — 该段已随 collector 服务模块拆分重写（`src/services/collector/*`），旧逻辑不复存在。
- **✅ api.ts 每请求动态导入词云** — 现为文件顶部静态导入。
- **✅ persistMessages 未使用的 config 参数** — 随重构移除。

## 已加固 / Hardened

- **syncAccountCookies 中仅用于日志的 JSON.parse** — cookies 已先行持久化后才解析旧值以计算差异；若数据库中旧值损坏，解析抛错会中断函数。现已改为 best-effort（解析失败退回空基线），见 `src/services/collector/session.ts`。

## 观察项 / Watch list（非缺陷，记录以备）

- **matcher `setInterval(runOnce, 5000)` 可能重叠执行** — 若单次 `runOnce` 超过 5s，定时器仍会触发。因 `claimPendingAlertEvents` 原子领取事件，重叠不会造成重复处理，仅增加并发 DB 负载。当前规模无需处理。
