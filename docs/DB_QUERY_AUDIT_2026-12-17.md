# 数据库全量查询与 ORM 审计报告（2026-12-17）

## 1. 审计范围与总体结论

本次覆盖代码库中全部直接读写 PostgreSQL 的非测试源码与脚本：
- `internal/viewer/`（56 个 Go 文件）
- `internal/collector/`（18 个 Go 文件，含 `store.go`、`store_jobs.go`、`store_quotes.go`、`direct_messages.go` 等）
- `internal/exporter/`（`messages.go`、`user.go`、`xlsx.go`）
- `internal/semantic/`（`semantic.go`）
- `internal/models/`（`models.go`、`archive_models.go`、`direct_messages.go`、`gorm_helpers.go`、`message_order.go`）
- `internal/pgnotify/`（`listener.go`）
- `analysisworker/`、`matcher/`、`telegramworker/`、`drizzle-pg/`、`scripts/`

**结论概览：**
- **SQL 注入**：未发现可利用的 SQL 注入；用户输入均通过参数占位符 `?` / `$N` 或 `clause.*` 绑定，标识符拼接均来自封闭白名单或内部常量（仅有 1 个未调用的原始拼接锁函数 `models.AdvisoryXactLockShared` 需移除）。
- **核心问题**：共发现 **1 处跨租户权限隔离绕过**、**多处 GORM `Create(&struct)` 零值/NULL 写入缺陷**、**1 处嵌套 `NOT` 三值逻辑漏数 Bug**、**多处索引失效/全表扫描（与此前 `msgtype:red_envelope` 慢查询同类）**，以及 **多处 `message_types` 一致性与旧分类逻辑残留**。

---

## 2. 问题清单与修复计划

### P0：安全隔离、写入正确性与查询逻辑 Bug

| # | 位置 | 问题描述与根因 | 修复方案 | 状态 |
| --- | --- | --- | --- | --- |
| P0-1 | `internal/viewer/message_management.go:72-85, 116-118, 129, 145` | `/restore` 与 `/purge` 调用 `applyScope(..., "")` 传入未限定 `"account_id"`，导致 `ownerAccountExistsSubq` 内 PG 将其解析为内层 `accounts.account_id = accounts.account_id`（跨租户隔离绕过）；同时 `GET /trash` 响应未删除 `_messageTypes` | `prefix == ""` 时改传 `"messages.account_id"`；`GET /trash` 删除 `_messageTypes`；补充 GORM `DryRun` 单测 | DONE（含 `TestP0TrashOwnershipAndGormZeroValuesDryRun`） |
| P0-2 | `internal/viewer/collection_write.go:259-282, 361-384`; `internal/viewer/accounts_write.go:479-511`; `internal/models/archive_models.go:127-137` | `HistoryJob.DurationSeconds *int` 无默认值 tag 而 PG DDL 为 `NOT NULL DEFAULT 0`，传 `nil` 直接触发 `23502`；`RequestCount`(`default:20`) 与 `RequestedPages`(`default:1`) 传零值 `0` 会被 GORM `Create` 静默篡改为默认非零值（即便 `.Select(...)` 也无效） | 移除零值合法字段的 `default:20`/`default:1` 标签、为 `DurationSeconds` 补 `default:0`，并新增 `gorm_audit_test.go` 自动化门禁与绑定 `Vars` 断言 | DONE（含 `Vars` 校验与 CI 门禁） |
| P0-3 | `internal/viewer/special_follows.go:232-245`; `internal/models/archive_models.go:302` | `SpecialFollow.Enabled`（及同类 `Enabled`/`Tracked` 标志位）带非零 `default:true`/`default:1`，GORM `Create(&struct)` 即使 `.Select(...)` 也会将 `false`/`0` 覆盖为默认值 | 移除非指针零值合法字段的非零 `default:` 标签（`SpecialFollow.Enabled`、`Account.Enabled`、`Group.Tracked`、`MonitorRule.Enabled` 等），补齐调用方显式赋值与 `Vars` DryRun 断言 | DONE（含 `Vars` 校验与 CI 门禁） |
| P0-4 | `analysisworker/expression.go:118-121, 166-170` | 嵌套 `!` 翻转 `neg` 后，如 `NOT (a AND NOT b)` 内层 `b` 为 `neg=false`，生成裸 `f LIKE ?` 未包 `coalesce(..., false)`，NULL 行会导致 `UNKNOWN` 漏数 | 将 `!` 状态拆分为 `(neg, inNeg)`：任意 `!` 祖先下 `inNeg=true` 一律包裹 `coalesce(..., false)`，保留纯正向顶层索引可用性 | DONE（含 `TestNestedNotNullSafety`） |
| P0-5 | `internal/collector/store_jobs.go:61-65` | `GetActiveCatchupJobForSession` 仅查 `('queued','running','canceling')`，漏掉唯一索引 `uq_history_jobs_active_catchup` 包含的 `'paused'` | 在状态集合补齐 `'paused'` | DONE |
| P0-6 | `internal/viewer/onboarding.go:109-245`; `internal/viewer/notify.go:129-169, 510-538, 679` | 未校验路径参数 `id` / 查询参数 `channelId` / `targetId` 即直接绑定到 PG `integer` 列，非法数字触发 `22P02` 返回 HTTP 500 | 入口统一解析正 `int32`，`channelId`/`targetId` 非法返回 `400`，路径 `id` 非法返回 `404` | DONE |
| P0-7 | `internal/models/gorm_helpers.go:51-54` | 未被调用的 `AdvisoryXactLockShared(tx, keyExpr)` 直接拼接 SQL 字符串，存在误用注入隐患 | 删除未使用的 `AdvisoryXactLockShared` | DONE |

### P1：迁移 `0100` 补齐缺失索引与查询计划 / 性能修复

| # | 位置 | 问题描述与根因 | 修复方案 | 状态 |
| --- | --- | --- | --- | --- |
| P1-1 | `drizzle-pg/0100_db_query_audit_indexes.sql` 等 | 多个高频条件/排序缺少对应索引或表达式索引 | 新增迁移 `0100`（11 个索引），涵盖 `push_jobs`、`alert_events`、DM、`activity_logs`、`rule_hits`、`history_jobs`、`messages`、`message_assets` | DONE（`npm run db:check` 101 迁移通过） |
| P1-2 | `internal/semantic/semantic.go:475-484, 529-540` | `reconcilePending` 按 `m.updated_at DESC` 全表扫 `messages`；`claimBatch` 跨表按 `m.updated_at DESC` 排序且 `coalesce(me.claimed_at, 0)` 破坏 `idx_message_embeddings_work` 早停 | 迁移 `0100` 增加 `idx_messages_visible_updated_at`；`claimBatch` 改用 `(me.claimed_at IS NULL OR ...)` 并按 `me.next_retry_at ASC, me.updated_at ASC, me.message_id ASC` 排序 | DONE |
| P1-3 | `matcher/events.go:112-129`; `matcher/rules.go:65-83` | 每条告警事件在 `FOR SHARE` 中无条件拉取并 detoast `m.raw_json`；兜底分支未传 `p.Content` | `FOR SHARE` 仅取 `is_deleted, recall_placeholder, message_types`，仅 `len(MessageTypes)==0` 回查 `raw_json` 并传入 `p.Content` | DONE |
| P1-4 | `matcher/main.go:51-81` | 稳态下 `backfillStep` 每 60s 从头全扫 `idx_messages_outbox_scan` + `NOT EXISTS alert_events` | 首轮全量扫完后稳态仅扫最近 1 小时（命中 `idx_messages_alert_eligible`），每 24h 重置做一次全量兜底 | DONE |
| P1-5 | `telegramworker/queue.go:468, 518` | `coalesce(next_retry_at, 0) <= ...` 包裹索引列，阻止 `idx_push_jobs_platform_status_retry` / `idx_ai_job_publications_claim` 范围裁剪 | 改为 `(next_retry_at IS NULL OR next_retry_at <= extract(epoch from now())::int)` | DONE |
| P1-6 | `analysisworker/evidence.go:28-34`; `analysisworker/expression.go:156-183`; `analysisworker/tools.go:283-289, 344-346, 399` | `orderBy` 用裸 `m.message_time` 错失 `idx_messages_visible_order`；2 字检索未用 bigram；`applySenderFilter` 用 `strpos`；`semQ` 含恒真 `(scoreExpr) >= 0`；RRF tie-breaker 为字典序 | 对齐 `COALESCE(m.message_time, 0)`；2 字检索增加 `weibogroup_text_bigrams` 谓词；`applySenderFilter` 改用 `LIKE`+2字 bigram；移除恒真 `scoreExpr >= 0`；使用 `models.MessageIDOrderKey` | DONE（含 `worker_test.go` 验证） |
| P1-7 | `internal/viewer/messages.go:614`; `internal/viewer/semantic_search.go:1087`; `special_follows.go:412,492`; `realtime.go:401-415`; `analytics.go:112`; `ai.go:419-429` | 红包/链接检索仍无谓拉整块 `raw_json`；`special_follows` 缺 `char_length(sender_uid) <= 128`；`realtime` 每连接每 350ms–2s 跑 2 条关联子查询；`analytics` 未传 `f.users`；`aiContext` 漏过滤规则 | 去掉 `hasPacketMedia()` 拉 `raw_json`；补 `char_length(m.sender_uid) <= 128`；`realtime` 合并为单次 `LEFT JOIN LATERAL`；`analytics` 改用 `usesUsersTableWithLookup`；`aiContext` 应用 `applyMessageFilterToGorm` | DONE |

### P2：`message_types` 一致性、导出器与 ORM 细节清理

| # | 位置 | 问题描述与根因 | 修复方案 | 状态 |
| --- | --- | --- | --- | --- |
| P2-1 | `internal/viewer/webim_extras.go:703-754` | `fetchGroupMessagesLive` 更新时不维护 `message_types`/`media_type`，插入缺字段且逐条静音失败 | 补齐类型字段并刷新 `message_types`/`media_type` | DONE |
| P2-2 | `scripts/backfill-system-notices.ts:38-63` | 更新 `is_system=1` 时未同步更新 `message_types`，预览 SQL 无 `LIMIT` 全量拉回与排序 | 改为 `COUNT(*)` + `LIMIT 20` 预览，并在 `UPDATE` 中同步向 `message_types` 写入 `'system'` | DONE |
| P2-3 | `internal/collector/store.go:931-938, 1031-1081`; `store_jobs.go:73-80`; `exporter/messages.go:312-322` | 无效的 `.Limit(1).Count`；`UpsertMessage` 在 `FOR UPDATE` 锁后未重检 `message_recalls` 存在并发竞态；`COALESCE(..., '__null__')` 魔法哨兵比较 | 改为 `Select("1").Limit(1).Take`；锁后复核 `MessageRecall`；改用 `content IS DISTINCT FROM ?::text` | DONE |
| P2-4 | `internal/collector/direct_messages.go:260-355` | `ON CONFLICT DO UPDATE` 批写入前未按主键去重；查最新消息未限制选择列 | 写入前按主键去重；`newest` 查询仅 `Select("message_id", "content", "message_time")` | DONE |
| P2-5 | `internal/collector/store_quotes.go:1217-1221` | `legacyTailExpr` 将常量分隔符参数化为 `?`，在 generic plan 下无法匹配 `idx_messages_legacy_quote_tail_search` | 将常量分隔符表达式内联匹配索引定义 | DONE |
| P2-6 | `internal/exporter/messages.go:527-532`; `internal/exporter/user.go:441-451` | 导出按裸 `m.message_time` 过滤错失 `idx_messages_visible_order`；`EstimateUser` 的 `msgIDsSub` 缺 `ORDER BY` 且吞错 | `FromTs`/`ToTs` 增加 `COALESCE(m.message_time, 0)` + `IS NOT NULL`；`EstimateUser` 补齐一致排序与错误返回 | DONE |
| P2-7 | `internal/models/models.go:427` | `Message.EmbeddingRevision` tag `default:0` 与 DDL `DEFAULT 1 NOT NULL` 不一致 | 改为 `default:1`（已通过 `internal/collector` 单测验证） | DONE |

### 后续优化与死代码清理收口

- 已完成原计划后续收口：`internal/exporter/user.go` 已移除 `userSystemNoticeExclusion` 正则，切至 `message_types` 并合并 `EstimateUser` 双次扫描；`internal/viewer/search.go` 已清理旧版 raw-SQL 搜索构造器与死函数；`internal/collector/store.go` `ListBrokenFIDAssets` 已补齐 `idx_message_assets_broken_fid` 与 `Limit(500)`；`internal/semantic/semantic.go` `reconcilePending` 已补充稳态水位线；`analysisworker` 已去除跨表 `OR u.screen_name`；`internal/realtime/watch.go`、`rpc/analysis_test.go:TestProtoCopiesAreIdentical` 等无引用死代码已删除。
- `internal/semantic/semantic.go` `completeBatch`/`failBatch` 批量 `unnest` 更新、以及 `internal/viewer/directory.go` 成员搜索三元组索引保留作为后续优化备忘。
