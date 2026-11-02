# 代码地图（未来阅读入口）

> 最后更新：2026-08-12，基于当前工作树源码。
>
> 本文的目标不是替代源码，而是让下一次接手的人先用 5～10 分钟确定入口、边界和文件职责，再进入具体实现。

## 1. 阅读范围与使用方法

本文覆盖仓库中需要维护的源码、测试、构建配置、Docker/Nginx 配置和数据库迁移。
以下内容不按文件逐个解释：`node_modules/`、`public/` 构建产物、`data/` 数据库文件、`logs/`、`captures/`、`profiles/`、`.weibo-profile/`、`backups/`、`test-results/`、Playwright 临时记录以及 `verify-range-*.json` 等运行产物。

开始任何任务时建议按下面顺序阅读：

1. `CLAUDE.md`：仓库工作约定；新任务必须先更新 `task.md`，然后执行。
2. 本文：定位服务入口、模块边界和相关测试。
3. `README.md`：部署、配置、REST/MCP 使用方式。
4. 与任务直接相关的入口文件和同名测试；例如 REST API 从 `src/services/viewer-service.ts` → `src/viewer/routes/api.ts` → 具体 route。
5. 如果涉及历史问题，再看 `task.md`、`CHANGELOG.md` 和 `docs/bug-*.md`，不要先读这些大文档。

## 2. 系统总览

系统以 PostgreSQL 为事实源，Redis 只承担可重建的事件通知和媒体缓存辅助：

```text
Weibo Web/API/Bayeux
        │
        ▼
collector ── messages/users/groups/jobs/sessions/heartbeats ──► PostgreSQL
        │                                                        │
        └──────────── Redis realtime hint ───────────────┐       │
                                                         ▼       ▼
                                                      viewer / REST / WebSocket
                                                         │
                                                         ├── Vue viewer/admin UI
                                                         └── OpenAPI ─► MCP stdio adapter ─► LLM

PostgreSQL alert_events ─► matcher ─► rule_hits/push_jobs
                                      ├── telegram-worker ─► Telegram
                                      └── discord-worker  ─► Discord
```

### 服务入口

| 文件 | 作用 |
|---|---|
| `src/app/collector.ts` | `collector` 进程的极薄入口，调用 `startCollector()`，统一记录致命错误。 |
| `src/app/viewer.ts` | `viewer` 进程入口，启动 Fastify、REST、静态页面和 WebSocket。 |
| `src/app/matcher.ts` | 规则匹配进程入口，消费告警事件并生成推送任务。 |
| `src/app/telegram-worker.ts` | Telegram 命令、绑定和消息投递 worker 入口。 |
| `src/app/discord-worker.ts` | Discord gateway、命令和投递 worker 入口。 |
| `src/app/mcp.ts` | MCP stdio 入口；stdout 只保留协议帧，启动错误写 stderr。 |

## 3. 后端基础文件

| 文件 | 作用 |
|---|---|
| `src/config.ts` | 从 YAML/JSON 和环境变量加载、合并、校验 `AppConfig`；包含抓取、Redis、鉴权、时区、限速、语义搜索和市场数据配置。LLM provider preset、模型预算、协议元数据和运行时配置类型集中维护在 `src/llm/config.ts`。 |
| `src/config.test.ts` | 覆盖环境变量优先级、布尔值解析、废弃静态账户配置、语义搜索/市场数据边界、LLM provider preset/effort、抓取 page size 和联系人同步周期。 |
| `src/logger.ts` | Pino 风格结构化日志封装，提供 root/child logger，并控制服务名和日志目标。 |
| `src/event-bus.ts` | Redis publisher/subscriber 封装；发布和订阅实时事件，允许 Redis 缺失时由上层降级。 |
| `src/http/bounded-fetch.ts` | OpenAI-compatible/MCP 出站请求共用的深模块：统一 header/body deadline、流式响应字节上限和稳定传输错误分类。 |
| `src/api-token.ts` | AI API Token 的格式、生成、哈希、前缀、scope/status 解析及状态计算。 |
| `src/auth/password.ts` | Application User 用户名 normalize/校验以及异步 scrypt 密码 hash/校验。 |
| `src/auth/password.test.ts` | 用户名规则、随机 salt、密码验证和长度边界。 |
| `src/auth/session.ts` | 生成随机 opaque browser session Token、SHA-256 存储 hash、Cookie 读取/序列化和过期 Cookie。 |
| `src/auth/session.test.ts` | session Token/hash 稳定性、Cookie 属性、过期和非法 Cookie 解析。 |
| `src/auth/rate-limiter.ts` | 登录、注册和改密端点共用的固定窗口限速器；优先使用 Redis，连接失败时退回进程内实现，Redis key 只保存输入 key 的 SHA-256。 |
| `src/auth/rate-limiter.test.ts` | 进程内限速窗口、重置和过期行为。 |
| `src/time.ts` | IANA 时区下的日期/时间格式化和日边界计算，是 REST 日期过滤与通知时间显示的共同基础。 |
| `src/time.test.ts` | 日期、闰日、HH:mm/HH:mm:ss、时区日边界和非法输入测试。 |
| `src/types.ts` | 后端与前端共享的无依赖 wire types：实时事件、消息、账户、群、任务、用户和统计响应。 |
| `src/types/segmentit.d.ts` | 为没有完整 TypeScript 类型的 `segmentit` 包补声明。 |

## 4. 数据库层 `src/db/`

### 4.1 组合、schema 与查询公共件

| 文件 | 作用 |
|---|---|
| `src/db/index.ts` | `ChatDatabase` 数据层组合根；创建 pg Pool/Drizzle、串行执行迁移、装配各 repo、提供事务和健康检查。 |
| `src/db/schema.ts` | PostgreSQL 全部 Drizzle 表、约束和索引定义；包含 Application User/Session、资源 `owner_user_id` 以及按账号/群/发送者持久化的 `user_message_stats`，是数据库结构的代码真相。 |
| `src/db/types.ts` | 数据库存储记录、查询参数、分页 cursor、任务记录及公共 select 字段类型。 |
| `src/db/utils.ts` | 消息查询公共 SQL：搜索词解析、LIKE 转义、超长 message ID 排序、批量 hydrate 消息与附件。 |
| `src/db/shared.ts` | 数据库当前 epoch 的共享 SQL 表达式。 |
| `src/db/ownership.ts` | `legacy-owner` 引导 owner 常量；所有后台、测试和请求写入都必须显式传 owner，数据库 owner 列本身无默认值。 |
| `src/db/time-bucket.ts` | daily/weekly/monthly 的 PostgreSQL 时区分桶表达式。 |
| `src/db/testing.ts` | 为测试创建隔离 PostgreSQL schema、运行迁移并返回临时 `ChatDatabase`。 |
| `src/db.test.ts` | 数据层主回归集：账户/群/消息、排序、分页、搜索、历史任务、session gap 和 fencing 等。 |
| `src/db-admin.test.ts` | 管理查询、导出、统计、用户资料和关键词等数据库行为。 |
| `src/db/management.test.ts` | 账户归档/恢复/永久删除、消息回收站、历史任务控制和手工资料同步。 |
| `src/db/schema-cleanup.test.ts` | 在临时 schema 中验证通知模型清理迁移确实删除旧表/旧列。 |
| `src/db/migration-metadata.test.ts` | 验证迁移 journal 连续/单调、最新 snapshot 完整且不存在临时 journal。 |
| `src/db/query-performance.test.ts` | 验证消息 ID 极值查询的扫描量，以及账号/概览计数不依赖消息明细表的锁。 |

### 4.2 Repository

| 文件 | 作用 |
|---|---|
| `src/db/repo/accounts.ts` | 账户 CRUD、管理列表和 keyset 分页、归档/恢复/清理、session 状态、账户 lease、cookie/profile 元数据。 |
| `src/db/repo/groups.ts` | 群、crawl state/session/gap、历史任务队列、租约 fencing、暂停/恢复/重试、profile-sync/catch-up 调度；数据层最复杂的控制面文件。 |
| `src/db/repo/messages.ts` | 用户/消息/附件 upsert，消息过滤/搜索/分页/context/window/batch，确定性文本引用链接与 sender 回填，导出/抽样/回收站、媒体缓存和统计；用户统计读取 `user_message_stats`，账号级结果按 UID 聚合，`userMessageStatsSenderNames()` 只在当前账号/群作用域内一次聚合缺失资料的消息 sender，昵称优先取 `users`；repository 仍支持分页，管理端 route 不传 limit 以返回全部用户；媒体占位引用保持未解析。 |
| `src/db/repo/users.ts` | 抓取用户资料、按 UID 批量读取、账户/群成员作用域列表与计数、成员关系和待抓取 UID。 |
| `src/db/repo/message-embeddings.ts` | embedding 工作队列、重试状态、批量完成/失败、pgvector 候选检索和索引统计。 |
| `src/db/repo/api-tokens.ts` | API Token 生命周期、哈希查找、聚合使用指标和逐请求审计日志。 |
| `src/db/repo/auth.ts` | Application User 首次管理员激活、后续注册、原子登录发 Session、自助改密、Session/prune 和安全审计；还提供 admin 管理用户、统计资源、重置密码和停用撤销。首注册、登录/改密及管理员互相变更都有事务锁保护。 |
| `src/db/repo/onboarding.ts` | QR/SMS 登录 onboarding session 的创建、领取、code/resend/人工验证 relay、取消与过期；同 owner 创建由事务锁串行化，并原子取消旧活跃 session，避免废弃登录阻塞新请求。 |
| `src/db/repo/commands.ts` | viewer → collector 的 durable crawl command 队列：去重、领取、完成、失败和过期。 |
| `src/db/repo/heartbeats.ts` | collector worker heartbeat、session 状态辅助和外部请求计数。 |
| `src/db/repo/alerts.ts` | `alert_events` outbox 插入、补偿回填、领取、完成和 dead-letter。 |
| `src/db/repo/rules.ts` | 平台级监控规则与多 Destination CRUD、Target/owner 作用域校验、rule hit/push job、路由级推送策略计数及统计查询；`sending → delivering` 短事务栅栏确保外部 I/O 不占数据库事务；旧单 `targetId` 写入在此兼容。 |
| `src/db/repo/targets.ts` | Telegram/Discord 推送目标 CRUD 和远端元数据回填。 |
| `src/db/repo/whitelist.ts` | 聊天/用户授权 grant、权限查询、一次性绑定 auth code。 |
| `src/db/repo/telegram.ts` | Telegram bot/channel 配置的读取、写入、启停和删除；owner 私聊可原子填充空管理员收件箱，删除时清理 AI Scope 并终止未发送 publication。 |
| `src/db/repo/discord.ts` | Discord bot/application 配置的公开/秘密字段读取、写入和删除。 |
| `src/db/repo/channel-lifecycle.ts` | Telegram/Discord 共用 channel parent 注册、启停与归档；与 delivery-start 共享短 advisory lock，取消尚未发送的 Job，允许已进入 `delivering` 的外部请求完成。 |
| `src/db/repo/activity.ts` | 管理活动日志写入、过滤列表和保留期清理。 |
| `src/db/repo/keywords.ts` | 对消息内容做字面量关键词时序统计。 |
| `src/db/repo/ai-analysis-jobs.ts` | AI 分析任务持久化、读写能力位、owner-scoped 状态迁移、活动任务去重/每用户队列上限，以及 PostgreSQL 锁串行化的集群级并发 claim；持久 claim token/run attempts 防止 stale worker 覆盖新执行者，并让只读 worker 跳过写能力任务。 |
| `src/db/repo/ai-summary-schedules.ts` | owner-scoped 每日总结定义与 logical run/retry 状态；事务锁和 `(schedule_id, run_date)` 约束保证多 Viewer 实例只创建一次日报。 |
| `src/db/repo/ai-publications.ts` | Telegram 会话默认微博群与 AI publication outbox：owner/channel 原子订阅、仅选择已登记私聊的管理员收件箱、`sending→delivering` 渠道栅栏、分段游标和 retry/sent/dead 状态。 |
| `src/db/repo/market-data-settings.ts` | 单例市场数据配置的初始化、事务锁更新、Provider/API Key 持久化和 fallback 合并。 |

对应测试：

| 文件 | 重点 |
|---|---|
| `src/db/repo/api-tokens.test.ts` | Token 聚合指标、审计过滤/分页和级联删除。 |
| `src/db/repo/auth.test.ts` | 首位用户成为 admin、并发首注册、注册开关、重名、Session 清理、旧密码并发登录防护，以及 admin 管理他人和互相降级时至少保留一个 active admin。 |
| `src/db/repo/commands.test.ts` | FIFO、活跃命令去重、stale pending/running 过期。 |
| `src/db/repo/heartbeats.test.ts` | session 状态、heartbeat、realtime 时间和外部请求计数。 |
| `src/db/repo/notify.test.ts` | Discord/target/rule/whitelist/push job/activity repo 的集成行为。 |
| `src/db/repo/onboarding.test.ts` | onboarding 状态机、同 owner 顺序/并发 session supersede、code/resend/人工验证和终态。 |

### 4.3 Market data domain `src/market-data/`

| 文件 | 作用 |
|---|---|
| `src/market-data/types.ts` | 资产类别、兼容 Provider 路由、统一 quote/freshness 类型和后台配置 patch 类型。 |
| `src/market-data/request.ts` | REST 与 LLM `market_quote` 共用的请求 schema、字段校验和输入解析 seam。 |
| `src/market-data/config.ts` | 环境/YAML 配置解析、Base URL 校验、兼容路由合并和存储配置的密钥清除语义。 |
| `src/market-data/service.ts` | Twelve Data/Massive/Binance 只读报价适配、统一字段映射、Bearer/header 认证、bounded fetch、缓存和 single-flight。 |
| `src/market-data/service.test.ts` | 股票、XAU/USD 现货、期货合约、加密货币、字段/认证、缓存和 fail-closed 回归。 |

## 5. Weibo 领域与传输 `src/weibo/`

| 文件 | 作用 |
|---|---|
| `src/weibo/urls.ts` | 所有 Weibo API URL 构造；集中约束 `query_messages` 最大 count。 |
| `src/weibo/api.ts` | 页面内 fetch、联系人/群消息/群成员/用户资料/fid meta 请求，响应断言和统一错误分类。 |
| `src/weibo/gateway.ts` | 为 collector 提供窄 `WeiboGateway` 接口；可由 Playwright page 或 cookie HTTP 实现。 |
| `src/weibo/browser.ts` | Chromium persistent context 启动、profile lock 识别与安全恢复。 |
| `src/weibo/cookies.ts` | 生成指定 URL 可用的 Cookie header，判断关键 Weibo cookie 是否存在。 |
| `src/weibo/webim.ts` | WebIM handshake URL 和请求 payload 的纯构造函数。 |
| `src/weibo/history-walk.ts` | 单页向后抓取的共享 helper，统一 cursor、exhausted 和目标边界语义。 |
| `src/weibo/classifier.ts` | 把原始消息分为用户消息、系统消息和细分类别。 |
| `src/weibo/normalizer.ts` | 原始 Weibo 消息标准化；抽取 sender、类型、撤回状态和顶层 fid 附件。 |
| `src/weibo/persist.ts` | 批量落库用户/群/消息/附件，控制 ingest policy、幂等写入和错误边界。 |
| `src/weibo/quote-tree.ts` | 递归解析和解析引用树；对嵌套引用按发送者、时间和确定文本匹配来源，媒体占位符保持不可导航；源昵称缺失时保留精确 sender UID 供 Viewer 回退显示。 |
| `src/weibo/realtime.ts` | Bayeux 长轮询监听、握手、网络故障分类、退避与 page 恢复。 |
| `src/weibo/certs/geotrust-g2-tls-cn-rsa4096-sha256-2022-ca1.pem` | Weibo 相关 HTTPS 链使用的 CA 证书素材。 |

同名测试验证：

- `src/weibo/urls.test.ts`：URL 参数和 count 上限。
- `src/weibo/api.test.ts`：auth/rate-limit/risk/malformed 分类及敏感上游错误隔离。
- `src/weibo/gateway.test.ts`：cookie gateway 与 typed auth error。
- `src/weibo/browser.test.ts`：Chrome `Singleton*` 锁恢复，不误杀活进程。
- `src/weibo/normalizer.test.ts`：附件抽取不把嵌套微博 fid 当上传附件。
- `src/weibo/persist.test.ts`：幂等、volatile metadata 去噪、撤回、附件和错误限长；用户统计的增量、系统/删除过滤、恢复、跨群聚合、昵称作用域和分页。
- `src/weibo/realtime.test.ts`：网络错误识别、退避、governor 汇报和 listener 恢复。

## 6. Collector 服务

### 6.1 总编排

| 文件 | 作用 |
|---|---|
| `src/services/collector-service.ts` | collector composition root：加载账户、supervisor、浏览器/session、公平 acquisition tick、独立 watchdog、一次性模式和优雅退出；持有账户 lease 后恢复中断 purge 留下的 Profile tombstone。 |
| `src/services/account-profile.ts` | 账户 Profile 路径安全、永久删除 tombstone 的 stage/restore/discard，以及进程崩溃后的旧 owner 清理/回滚恢复。 |
| `src/services/account-profile.test.ts` | Profile root 越界防护、tombstone 原子切换、精确回滚与 crash-recovery 清理。 |
| `src/services/collector-service.test.ts` | `--once`、fair scheduling、needs-login、取消优先、主机 suspend 和 watchdog 隔离。 |
| `src/services/collector/types.ts` | collector 内部的运行账户和已解析群类型。 |
| `src/services/collector/supervisor.ts` | 动态增删账户 worker，保证每个启用账户最多一个 runtime。 |

### 6.2 `src/services/collector/`

| 文件 | 作用 |
|---|---|
| `accounts.ts` | 从数据库加载 runtime accounts、同步联系人/群列表、筛选 tracked groups。 |
| `session.ts` | 登录检测、primary info 摘要、cookie/profile 同步和 session 刷新。 |
| `governor.ts` | 每账户限速、请求优先级、circuit breaker、session degraded/needs-login 状态机。 |
| `messages.ts` | latest poll、原子消息+alert+cursor 持久化以及实时更新发布。 |
| `latest-scheduler.ts` | 合并重复 latest trigger，启动/恢复/长中断时建立抓取 session 和 gap。 |
| `history.ts` | 历史任务 quantum、lease/fence、catch-up、backfill、profile sync、重试、时钟修复和 gap reconciler。 |
| `commands.ts` | 执行 viewer 发来的 sync-latest/fetch-older/repair-fids command quantum。 |
| `fid-queue.ts` | 缺失附件 fid 元数据的有界去重队列与 deadline drain。 |
| `realtime-worker.ts` | 启动单账户 realtime listener，将认证/网络结果反馈给 governor。 |
| `onboarding.ts` | 串行驱动 QR/SMS 登录 session；取消的浏览器流程 unwind 时保留 `canceled`。对新/旧 UID 都先取 account lease、锁内重查 owner，清理已提交 purge 的旧 tombstone，再交换 profile 目录并创建正式账户。 |

对应测试：

- `commands.test.ts`：命令执行、count clamp、cursor 前进和 fid 修复。
- `fid-queue.test.ts`：去重、容量淘汰和 deadline。
- `governor.test.ts`：令牌桶、优先级、breaker、risk/auth 状态。
- `history.test.ts`：纯边界函数；`history.quantum.test.ts`：任务完整状态机、fence、stall、gap 和 profile batch。
- `latest-scheduler.test.ts`：single-flight、恢复 session 和 outage gap。
- `messages.test.ts`：ingest policy 与事务回滚。
- `onboarding.test.ts`：profile swap lease 安全。
- `realtime-worker.test.ts`：认证失败和普通网络失败的不同处理。
- `session.test.ts`：登录页面识别、敏感信息摘要和 cookie diff。

### 6.3 资料抓取

| 文件 | 作用 |
|---|---|
| `src/services/profile-scraper.ts` | 拉取群成员、抓用户 show/career 资料、限速、超时、批次续跑和失败哨兵。 |
| `src/services/profile-scraper.test.ts` | transient/auth/risk/not-found、deadline、批次续跑与 degraded pacing。 |

## 7. 通知与规则系统

### 7.1 纯领域层 `src/notify/`

| 文件 | 作用 |
|---|---|
| `provider.ts` | 平台无关的 NotificationProvider/target/message 接口。 |
| `alert-payload.ts` | collector/matcher 之间的 alert event payload 构建和严格解析。 |
| `ingest-sources.ts` | 允许触发规则的来源枚举和默认值。 |
| `rule-intake.ts` | 管理 API/机器人规则输入的拆分、校验、normalize 和 patch 解析。 |
| `rules.ts` | contains/exact/regex 与作用域匹配；发送者有 UID 时只认 UID、无 UID 时才回退昵称；同时负责静默时段/throttle/max-per-hour 决策。 |
| `match-event.ts` | 单个 `alert_event` 的完整规则匹配：每条 Monitor Rule 只匹配/记 hit 一次，再按启用 Destination 跨 Bot 扇出 push jobs。 |
| `delivery.ts` | 平台无关 push job pump、payload 解析和投递状态流转。 |
| `push-worker.ts` | 重试延迟、永久错误识别和 sent/failed/dead 状态应用。 |
| `render.ts` | Telegram HTML / Discord 文本模板渲染、转义、截断和时区格式化。 |
| `auth.ts` | 一次性 auth code、grant 级别比较及 canRead/canWrite/canOwn。 |
| `commands-core.ts` | Telegram/Discord 共用的 help/status/rules/stats/grant 等命令业务，以及 sender-only / sender+keyword 的 `watchuser` 规则创建；共享规则的全局字段由 owner 管理，当前路由模板可由 admin 独立编辑。 |
| `bot-i18n.ts` | 机器人 locale 兼容门面；实际服务端文案集中在 `src/i18n/server.ts`。 |
| `src/i18n/locale.ts` | 服务端支持的 locale 集合与输入归一化。 |
| `src/i18n/server.ts` | Bot、通知默认模板和导出表头的中英文服务端文案目录。 |
| `proxy.ts` | HTTP/SOCKS 代理配置归一化和 undici agent 创建。 |
| `stats.ts` | 推送成功率、平台/频道聚合和 overview 构造；共享规则的 Rule/Hit 按 Rule ID 去重，投递指标按 Destination 累加。 |

每个主要纯模块都有同名 `.test.ts`；重点分别是 payload 镜像、权限矩阵、规则输入、规则策略、投递状态、渲染时区和统计聚合。

| 测试文件 | 重点 |
|---|---|
| `src/notify/alert-payload.test.ts` | payload build/parse 与 SQL backfill 生成的结构一致。 |
| `src/notify/auth.test.ts` | 一次性 code、grant 创建和默认权限。 |
| `src/notify/bot-i18n.test.ts` | 机器人 locale 选择和文案插值。 |
| `src/i18n/i18n-contract.test.ts` | Web 语言包键一致性、格式化/错误 locale 和硬编码护栏。 |
| `src/db/repo/notification-locale.test.ts` | 通知频道 locale 的持久化与更新。 |
| `src/notify/commands-core.test.ts` | owner/admin/viewer/unauthorized 命令权限矩阵、共享规则全局修改限制和当前路由模板编辑。 |
| `src/notify/delivery.test.ts` | sent/retry/dead 状态机和 push pump。 |
| `src/notify/match-event.test.ts` | 规则 fan-out、跨 Bot 多 Destination、单次 hit、来源过滤、路由级 throttle 和 dead-letter。 |
| `src/notify/render.test.ts` | Telegram/Discord 模板与时区格式。 |
| `src/notify/rule-intake.test.ts` | 规则 draft/patch 的 normalize 与校验。 |
| `src/notify/rules.test.ts` | 三种匹配模式、UID 优先/昵称 fallback、静默时段、限频和作用域。 |
| `src/notify/stats.test.ts` | 成功率、channel 汇总、overview 和多 Destination 去重。 |

### 7.2 Matcher、Telegram 与 Discord

| 文件 | 作用 |
|---|---|
| `src/services/matcher-service.ts` | 领取 alert event、缓存启用规则、执行 `processAlertEvent`、周期补偿和 single-flight；matcher repo 会分页读完全部 enabled rules，不在 5000 条截断。 |
| `src/services/matcher-service.test.ts` | 规则缓存 TTL/时钟回拨、single-flight、启动断连恢复和慢速补查不阻塞实时匹配。 |
| `src/services/child-supervisor.ts` | 懒猫业务子进程崩溃后的有界退避重启、停止信号转发及取消重启。 |
| `src/services/child-supervisor.test.ts` | 真实子进程崩溃、启动失败、退避上限及关闭期间取消重试。 |
| `src/services/telegram-worker-service.ts` | Telegram poller/配置生命周期的 composition root；装配绑定、监控命令、AI Runtime、AI publication pump 和普通 push job pump。 |
| `src/services/telegram-worker-service.test.ts` | shutdown 时对 stalled promise 的有界等待。 |
| `src/services/telegram-notifier.ts` | Telegram Bot API token 验证、10 秒 getChat 元数据、30 秒验证/HTML 消息 deadline，以及包含完整代理凭据身份、延迟销毁 Agent 的 64 项 LRU。 |
| `src/services/telegram/ai-commands.ts` | `/groups`、`/usegroup`、`/ask`、`/daily` 的无 Telegraf 领域适配：owner scope、默认群选择、只读 AI Job 提交和 publication 订阅。 |
| `src/services/ai-publication-service.ts` | AI terminal job → Telegram 的持久 outbox pump；安全分段、逐段 checkpoint、`[msgid]` 公网链接、原消息回复、渠道 fence 和重试/dead-letter。 |
| `src/services/telegram/targets.ts` | 解析 `@username`、t.me 链接、数字 chat ID，去重并返回 warning。 |
| `src/services/telegram/binding.ts` | 使用一次性 code 把私聊/群聊绑定为 grant 和推送 target。 |
| `src/services/telegram/admin-override.ts` | 环境配置的 Telegram admin ID/username override。 |
| `src/services/telegram/proxy.ts` | 重新导出共享通知代理实现，保持 Telegram 目录边界。 |
| `src/services/telegram/targets.test.ts` | Telegram target 解析。 |
| `src/services/telegram/binding.test.ts` | 私聊/群聊绑定、code 单次使用和元数据 normalize。 |
| `src/services/telegram/admin-override.test.ts` | admin override 解析与匹配。 |
| `src/services/discord-worker-service.ts` | Discord client 生命周期、slash command、绑定/权限和 push job 消费。 |
| `src/services/discord/provider.ts` | Discord channel resolution、发送、命令注册和永久错误分类。 |
| `src/services/discord/proxy.ts` | 根据代理配置创建 Discord REST/WebSocket dispatcher。 |
| `src/services/discord/targets.ts` | Discord channel ID/URL 解析、去重和预览。 |
| `src/services/discord/targets.test.ts` | Discord target 解析和 warning。 |

## 8. 语义搜索 `src/semantic-search/`

| 文件 | 作用 |
|---|---|
| `embedding-client.ts` | OpenAI-compatible `/embeddings` 客户端；校验顺序、维度、零向量并限制错误文本。 |
| `embedding-client.test.ts` | 请求/响应 shape、索引顺序、错误响应和无 API key provider。 |
| `service.ts` | 后台 embedding reconciliation/index worker；lexical/semantic/hybrid 查询、RRF/分数、cursor 模式固定和显式降级元数据。 |
| `service.test.ts` | 向量建索引、概念检索、stale vector 排除和失败重试。 |

## 9. Viewer、REST、OpenAPI 与 WebSocket

### 9.1 服务组装

| 文件 | 作用 |
|---|---|
| `src/services/viewer-service.ts` | 创建 Fastify、数据库、semantic worker、owner-aware asset cache、auth rate limiter、Swagger、静态资源和 WebSocket；按单层 Nginx 信任代理地址，定期清理旧 Session 并负责优雅关闭。 |
| `src/viewer/context.ts` | route/service 共享的 ViewerContext。 |
| `src/viewer/fastify.d.ts` | 扩展 Fastify request/route config，承载统一 user principal、API Token audit 和自定义 scope。 |
| `src/viewer/user-auth.ts` | 对 `/api/ui/*`、`/api/admin/*`、`/ws`、me/logout/change-password 解析 `wg_session`，建立带 userId/role 的 session principal，并校验 WebSocket 同源 Origin。 |
| `src/viewer/api-token-auth.ts` | 对 `/api/v1/*` 无条件执行 Bearer API Token 校验，建立 Token owner principal，执行 read/write scope 判断和每请求审计。 |
| `src/viewer/auth-boundaries.test.ts` | 外部 AI Token、注册用户 Session、UI/admin/WS、旧 namespace 移除及 OpenAPI 隔离的跨边界契约测试。 |
| `src/viewer/tenant-isolation.test.ts` | 两用户集成回归：Token、账户/消息/用户、history/onboarding、通知数字 ID、rule sourceAccounts、matcher 与 WebSocket IDOR 隔离。 |
| `src/viewer/openapi.ts` | AI 专用 OpenAPI 适配器：只保留全局 Bearer security、通用错误响应和 Swagger 元数据；operation/path/request/response/示例从 Contract 层读取。 |
| `src/viewer/ws/realtime.ts` | Redis subscriber + DB polling reconcile，管理带 owner/session hash 的 WS clients；每次私有事件投递前批量复验 Session，关闭已退出/过期连接，并只投递给账户 owner。 |

### 9.2 HTTP Contract 层 `src/viewer/contracts/`

以后修改 API 时先找这里，再看同名 route。Contract 是 HTTP 声明的唯一入口，集中维护：

- method/path；
- params/query/body JSON Schema；
- response JSON Schema；
- Fastify/OpenAPI metadata；
- AI operationId 和参数/成功响应示例；
- 对应的 request wire type。

领域组合规则仍留在领域层，例如通知规则的 normalize/校验由 `src/notify/rule-intake.ts` 负责；FK、unique、check、cascade 仍由 `src/db/schema.ts` 和迁移负责。不要把领域/数据库不变量复制到 HTTP Schema。

| 文件 | 作用 |
|---|---|
| `common.ts` | Contract 基础类型、factory 和 `registerContractRoute()`；运行时 method/path/schema 全部从 Contract 注册。另含错误/空对象/nullable/整数 ID 等公共 Schema；PostgreSQL signed-integer bounds 从中立的 `src/utils/pg-integer.ts` re-export，用户名和密码长度直接引用 `src/auth/password.ts` 的领域常量。 |
| `index.ts` | 所有 Viewer Contract 和实际 external/browser 注册路径的 registry，用于唯一性与架构测试。 |
| `auth.ts` | 注册、登录、当前用户、退出和自助改密 Contract。 |
| `application-users.ts` | admin 管理注册用户和安全审计 Contract。 |
| `api-tokens.ts` | AI API Token 生命周期和审计 Contract。 |
| `accounts.ts` | 管理账户、归档/恢复/永久删除和群设置 Contract。 |
| `admin.ts` | 管理统计、导出、历史任务列表和消息回收站 Contract。 |
| `history.ts` | Viewer 历史页任务及 admin backfill/pause/resume/retry/profile-sync Contract。 |
| `onboarding.ts` | QR/SMS onboarding 状态机的 HTTP Contract。 |
| `semantic-search.ts` | 语义索引状态/run/reindex Contract。 |
| `ai.ts` | Viewer 时段 AI context、日报/问答 Job 和持久化每日总结任务/运行记录 Contract；执行委托给独立 Runtime，不进入外部 OpenAPI/MCP。 |
| `llm-settings.ts` | 管理端 LLM provider、模型列表和连接测试 Contract；provider 选择必须随请求传到后端。 |
| `notify.ts` | channel、target、grant/auth-code、rule、统计、push job 和 activity log Contract；通知领域解析不放在这里。 |
| `assets.ts` | UI 媒体代理 Contract。 |
| `crawler-status.ts` | live/ready 和 crawler 状态 Contract。 |
| `v1/resources.ts` | AI v1 公开资源、复合 key、分页 envelope 的严格 response JSON Schema。 |
| `v1/routes.ts` | 22 个 AI 操作（18 个查询 + `sendGroupMessage`/`sendGroupImage`/`sendGroupVideo`/`recallGroupMessage` 写操作）的完整 Contract、request types、operationId 与 OpenAPI 示例。 |
| `market-data.ts` | 市场行情 query、统一 quote response、管理员 Provider 配置和 `marketQuote` OpenAPI/MCP Contract。 |
| `contracts.test.ts` | 架构护栏：method/path 和 operationId 唯一、AI 请求严格、成功 Schema/示例完整、密码常量单一来源，以及 route adapter 不再内联 path/Schema。 |

### 9.3 Route Adapter `src/viewer/routes/`

Route 文件只负责通过 `registerContractRoute()` 连接 handler、身份上下文、领域调用、错误映射和 response 组装。不得直接调用 `app.get/post/...`，也不得新增 URL 字面量、request wire type、顶层 `*Schema` 或 `schema` option；新增/修改接口先改同名 Contract。

| 文件 | 作用 |
|---|---|
| `api.ts` | 所有 route 的注册中心；安装稳定 error handler、外部 Token hook、统一用户 Session hook；将同一只读 handler 注册到 `/api/v1` 与隐藏的 `/api/ui`。 |
| `auth.ts` | `/api/auth/status|register|login|me|logout|change-password`；首注册原子激活 admin，注册/登录限速，登录使用 dummy hash 降低用户名时序差异，并在签发 Session 前事务性复核 password hash。 |
| `application-users.ts` | admin-only 注册用户管理：列表/创建、用户名/角色/状态修改、密码重置、全 Session 撤销和安全审计；事务内复核 active admin，禁止自我变更和零管理员状态。 |
| `v1.ts` | 以 `external`/`browser` 边界模式注册查询 handler：账户、群、成员、用户、消息搜索/batch/context/window/timeline 和分析；声明来自 `contracts/v1/routes.ts`。 |
| `market-data.ts` | 管理员市场 Provider 配置及 `/api/v1`、隐藏 `/api/ui` 的只读 `marketQuote` handler；领域合并和校验委托给 `src/market-data/config.ts`，REST/LLM 请求均经过 `src/market-data/request.ts`。 |
| `api-tokens.ts` | 管理端创建、列出、审计、撤销和销毁 AI API Token。 |
| `accounts.ts` | 管理端账户新增/更新/归档/恢复/永久删除、群 tracked 状态和显示顺序；创建与 onboarding 共用 UID lease，删除使用 owner row lock + 可恢复 Profile tombstone。 |
| `admin.ts` | 管理统计、导出、历史任务列表、消息回收站和批量消息删除；`/api/admin/stats/users` 读取持久化用户计数，账号/群筛选通过 scope 校验，管理端不传分页参数。 |
| `history.ts` | `/api/ui/history/jobs` 的有界 Viewer 历史页请求，以及 `/api/admin/history/jobs/*` 的 backfill/cancel/pause/resume/retry 和手工 profile sync。 |
| `onboarding.ts` | 管理端登录 session、验证码、SMS resend、人工验证和取消。 |
| `semantic-search.ts` | 管理端语义索引状态、运行和全量 reindex。 |
| `ai.ts` | owner-scoped AI HTTP adapter：时段 context、Job submit/poll、每日总结配置与结果；不再拥有 LLM 执行循环。 |
| `llm-settings.ts` | 管理端 LLM 配置读取、provider/model/protocol/effort 合并、模型列表和连接测试；credential helper 保持 provider 一致。 |
| `notify.ts` | 通知中心完整 REST：channel、target、grant/auth-code、rule、hit、push job、统计和 activity log。 |
| `assets.ts` | 受浏览器 session 保护的 `/api/ui/assets/proxy` Weibo 媒体反向代理入口。 |
| `crawler-status.ts` | `/health/live`、`/health/ready` 和 admin crawler/lease/job/heartbeat 状态。 |
| `static.ts` | SPA fallback、admin 路由映射、静态文件路径穿越防护、HTML cache control，以及未认证页面的 `/login?callback=` 302 和登录后安全回跳。 |
| `api.test.ts` | route/OpenAPI 主契约测试：18 个 AI tools、市场行情/Provider 密钥脱敏、鉴权、分页、搜索、batch、错误封装、管理 API、onboarding 及手工账户创建/UID lease/tombstone recovery。 |
| `auth.test.ts` | 首位 admin setup、后续注册开关、登录/me/logout/改密、Session 过期、限速、单层代理 IP 防伪和 Cookie 契约。 |
| `application-users.test.ts` | 普通用户 403，admin 创建/修改/停用/重置/撤销用户，重名/自我变更，以及 admin-only 安全审计。 |
| `crawler-status.test.ts` | liveness/readiness、admin auth 和 stale heartbeat。 |
| `ai.test.ts` | 日报固定日期范围、问题显式/相对日期与无日期群内主题的历史检索、工具 schema/结果和后台 job 轮询。 |
| `services/market-data-tool.test.ts` | `market_quote` 严格输入、统一 quote 输出和结构化错误。 |
| `services/common.test.ts` | account/group scope 的跨字段校验和稳定错误码。 |

### 9.4 Viewer 服务辅助

| 文件 | 作用 |
|---|---|
| `src/viewer/services/common.ts` | 日期范围严格解析、active 群判断，并重导出通用解析/compact helper。 |
| `src/viewer/services/cursors.ts` | account/group/message opaque keyset cursor 的 typed encode/decode、filter binding、message legacy v1 compatibility 与 PostgreSQL integer bounds 校验。 |
| `src/viewer/services/crawler-health.ts` | 根据 heartbeat、lease 和账户信息构造 worker online/health。 |
| `src/viewer/services/asset-cache.ts` | PostgreSQL 或 Redis-backed 代理媒体缓存；cache key 包含 account namespace，防止用户间资产命中，并负责过期清理。 |
| `src/viewer/services/export.ts` | CSV/XLSX/JSON 构建、公式注入防护、文件名清洗和 Fastify reply。 |
| `src/viewer/services/pdf-export.ts` | 服务端 AI 日报/问答 PDF 导出：pdfkit + Noto Sans SC 子集字体，内容解析器区分标题/章节/话题/列表等样式，自动分页和页码；配置 `publicBaseUrl` 时消息引用 `[msgid]` 渲染为可点击的 PDF 超链接。 |
| `src/viewer/services/search-presentation.ts` | 将内部 lexical/semantic 分数转成纯文本 snippet、highlight offset 和公开 search 字段。 |
| `src/viewer/services/ai-question-range.ts` | 将 `昨天/前天` 与常见显式日期写法按所选范围末日解析成稳定的服务端批准范围；另识别无日期但明确要求分析/总结群内主题的全群归档意图，模糊/无效表达仍保持 fail-closed 或交给受限模型换算。 |
| `src/viewer/services/ai-search-tool.ts` | 内置 AI 的 MCP-equivalent 群内证据检索工具；日报固定范围，问答允许有界同群历史，已解析日期继续强制批准范围；全群主题模式强制精简 `query`，省略日期时只扩大到当前 owner/account/group 的完整归档；绑定 cursor/filter 并返回本地时间和实际筛选元数据。 |
| `src/viewer/services/ai-send-tool.ts` | 内置 AI 对话的 `send_chat_message` 工具：向当前分析群发送文本（账号/群由服务端固定，仅限 owner 名下 account）。 |
| `src/viewer/services/ai-analysis-conversation.ts` | AI 会话范围校验、owner-scoped 轻量消息计数，以及取得并发槽后的 gap 查询和有界抽样；由 context、summary 和 ask 共用。 |
| `src/viewer/services/ai-analysis-submission.ts` | summary/ask 共用的 AI 任务 admission 模块：校验 owner scope、限流、去重、活动队列快速预检和原子上限，以及轻量消息计数；完整会话抽样留给取得并发槽的 worker。 |
| `src/viewer/services/ai-analysis-context.ts` | HTTP/定时任务/Telegram 共用的最小 AI Runtime 依赖端口，避免后台 worker 构造 Fastify 假对象。 |
| `src/viewer/services/ai-analysis-runtime.ts` | 深 AI 执行模块：动态 LLM 配置（合并活动 saved profile 后解析模型预算）、集群 claim、heartbeat/recovery、按服务端问题范围策略装配搜索工具、provider retry、progress 和 terminal 状态；只有带 Viewer context 且 Job 允许时才加入微博发送工具。 |
| `src/viewer/services/ai-summary-scheduler.ts` | Viewer 内的 durable daily-summary scheduler：按 PostgreSQL 时钟和任务 IANA 时区创建前一天 summary job，持久化 retry/skip，并安全恢复中断运行。 |
| `src/viewer/services/market-data-tool.ts` | 内置群聊 AI 的只读 `market_quote` 函数工具；拒绝未知/非法输入并把 Provider 错误转成稳定结构化结果。 |
| `src/viewer/services/weibo/client.ts` | viewer 通过 durable command 调 collector 做同步/旧消息抓取；文本/图片/视频发送走受控直连，微博接受后立即返回，后台 `sync-latest` 持久化完成后再触发 realtime refresh；视频使用 multimedia 分片协议并可从 MP4 回退解析 metadata。 |
| `src/viewer/services/weibo/asset-proxy.ts` | HTTPS host allowlist、redirect 重验、大小/类型限制和缓存接入。 |
| `src/viewer/services/weibo/cookies.ts` | 重新导出共享 cookie helper，避免 route 深入 Weibo 目录。 |
| `src/viewer/services/weibo/webimTransport.ts` | 发送消息所需 WebIM handshake transport。 |
| `src/services/verification-action.ts` | 解析 onboarding 人工验证的 click/drag 坐标动作，拒绝隐式数值转换。 |
| `src/services/wordcloud.ts` | 对有界消息样本分词、停用词过滤、计数和 truncation metadata。 |

对应测试：共享的 `src/services/account-profile.test.ts`、`src/market-data/request.test.ts`，以及本目录的
`export.test.ts`、`search-presentation.test.ts`、`weibo/asset-proxy.test.ts`、
`weibo/client.test.ts`，分别验证文件边界/崩溃恢复、导出安全、搜索展示、
代理 SSRF/大小限制、viewer→collector command 行为，以及发送快路径不等待后台同步但在持久化后通知刷新。

## 10. LLM/MCP 适配层 `src/llm/`、`src/mcp/`

| 文件 | 作用 |
|---|---|
| `src/llm/config.ts` | LLM 唯一配置目录：provider bootstrap preset/API key 环境变量、运行时配置类型、输入字符/输出 token 限额、DeepSeek V4 Flash/Pro 与 GPT-5.6 Luna/Terra/Sol 模型协议预设、模型 ID 规范化/匹配和 custom/unknown explicit fallback。输入预算按序列化字符数保守计量。 |
| `src/llm/conversation.ts` | 把聊天记录构造成合法、有界、抗注入的 NDJSON 证据；按转义后的完整 envelope 限制派生摘要；分段 map/reduce；服务端日报头/gap 警告；总结/问答提示和严格累计的工具成功/错误输出预算，耗尽后不再追加字符。 |
| `src/llm/chat-client.ts` | LLM client orchestration 与模型列表：从 provider profile 接收显式 protocol，保留重试、超时、工具循环和统一错误边界；`src/llm/chat-transport.ts` 负责三种协议的 endpoint/header/body/parser，Responses 工具轮次保留兼容的输出项，三种协议的长度截断都不会作为成功回答。 |
| `src/llm/conversation.test.ts` | 超长消息合法截断、派生 envelope/引用边界、二阶注入、日报结构/gap、问答 grounding 和工具预算。 |
| `src/llm/chat-client.test.ts` | 三类 provider 请求/响应、Bearer 与 Anthropic credential header、模型路由、effort、tool-call continuation、错误响应和超额并行 batch 拒绝。 |
| `src/mcp/openapi-tools.ts` | 读取 OpenAPI，只编译 `/api/v1/*` 操作；解析 `$ref`/参数/body/response，扁平化并编译严格 MCP input/output validator。 |
| `src/mcp/http-tools.ts` | 把 MCP 参数安全映射到 path/query/body，带 Bearer token 调 REST，验证成功 payload，并为 chronological `searchMessages` 自动聚合受限分页，生成 structuredContent 或稳定 MCP error。 |
| `src/mcp/bounded-fetch.ts` | 兼容转出层；实际 header + streamed body deadline 和 Content-Length/实际字节限制位于 `src/http/bounded-fetch.ts`，供 MCP 与 LLM 共用。 |
| `src/mcp/server.ts` | MCP 配置解析（含自动分页消息上限）、同源 OpenAPI Token 策略、catalog/工具注册、证据与完整性 instructions 和 stdio 生命周期。 |
| `src/mcp/openapi-tools.test.ts` | `$ref`、参数 override、碰撞、非法序列化和危险 route template。 |
| `src/mcp/http-tools.test.ts` | 参数映射、Bearer、body、错误码、output schema drift、dot segment、自动跨页、分页上限、超时和响应大小。 |
| `src/mcp/server.test.ts` | URL/整数配置、跨源 Token 不泄露、启动错误净化。 |
| `src/mcp/stdio.test.ts` | 用官方 MCP client 启动真实 stdio 子进程，验证 initialization instructions 与 list/call tool。 |

## 11. 通用工具和测试素材

| 文件 | 作用 |
|---|---|
| `src/utils/helpers.ts` | `isRecord`、安全数字/字符串解析、limit 和公开消息 compact。 |
| `src/utils/pg-integer.ts` | PostgreSQL signed `integer` 的最小/最大边界中立共享常量，供 HTTP contract、cursor 和 AI search 使用。 |
| `src/utils/message-id.ts` | 用 BigInt-safe 语义比较超长 message ID。 |
| `src/utils/message-links.ts` | 解析单个/成组 `[msgid]` citation、构造 `publicBaseUrl` Viewer URL，并为 Telegram 输出转义后的 HTML anchor；也支持经 `buildHref` 回调输出 Markdown 链接 `[msgid](url)` 供导出复用。 |
| `src/auth/continuation.ts` | 浏览器页面认证 continuation：只接受同源绝对路径，拒绝协议相对地址、反斜杠、控制字符和 login loop。 |
| `src/utils/backoff.ts` | 指数/线性退避纯函数。 |
| `src/utils/navigation.ts` | Playwright `goto` 重试和可中断 sleep。 |
| `src/utils/random.ts` | 小型随机整数 helper。 |
| `src/utils/connection-string.ts` | 日志中的数据库/连接 URL 去凭据和 query。 |
| `src/utils/error-summary.ts` | 抽取最深层数据库错误、结构化日志字段和持久化错误长度上限。 |
| `src/utils/account-group-scope.ts` | 账户/群组跨字段作用域不变量的无 HTTP 依赖解析器。 |
| `src/testing/fake-weibo.ts` | scripted gateway、原始消息 fixture、deferred、publisher/logger stub。 |

测试文件：`connection-string.test.ts`、`error-summary.test.ts`、`message-id.test.ts`、`navigation.test.ts` 覆盖对应边界。

## 12. 一次性工具与运维脚本

### `src/tools/`

| 文件 | 作用 |
|---|---|
| `history-crawl-core.ts` | 独立全量历史 crawler 核心，领取账户 lease 后按页回溯。 |
| `history-crawl.ts` | `npm run history` CLI 参数解析和核心调用。 |
| `probe-history.ts` | 小型历史 API 探针，用于观察分页响应。 |
| `research.ts` | Playwright 网络研究/抓包辅助。 |
| `verify-range-cookies.ts` | 使用数据库 cookie + account lease 验证指定时间范围完整性，生成 fail-closed 报告。 |
| `verify-range.ts` | 旧版/页面式范围验证工具，保留作兼容与对照。 |
| `history-crawl-core.test.ts` | 独立 crawler page size 和 lease 安全。 |
| `verify-range-cookies.test.ts` | 起始 cursor、lease、重试、停止原因和退出码。 |

### `scripts/` 与 `tests/`

| 文件 | 作用 |
|---|---|
| `scripts/weibo-login.ts` | 手工启动浏览器完成 Weibo 登录并保存 profile。 |
| `scripts/analyze-login.ts` | 分析登录相关抓包/页面数据。 |
| `scripts/smoke-onboarding.ts` | 对 onboarding REST 做人工 smoke 流程。 |
| `scripts/verify-matcher-parity.ts` | 检查 matcher/规则结果与数据库数据一致性。 |
| `scripts/backfill-quotes.ts` | 对历史消息按同账号/群、发送者、时间和确定文本规则回填引用来源；清理媒体占位符的错误导航 ID。 |
| `scripts/dump-db.sh` | 使用 `pg_dump` 生成数据库备份。 |
| `scripts/export-latest-schema.sh` | 在临时数据库重放完整迁移链，导出不含业务数据、带 Drizzle 最新标记的可恢复 schema SQL。 |
| `scripts/clean-workspace.mjs` / `scripts/clean-workspace.test.mjs` | 固定生成目录 allowlist 的 workspace cleanup；默认 dry-run、显式 `--apply`，收集时跳过 symlink 并在 apply 前逐段复查，不遍历/删除 `logs/` 或业务数据。 |
| `tests/search-from-filter.mjs` | 针对 `from:` 搜索过滤的独立浏览器/接口验证脚本。 |

## 13. 前端 `frontend/`

### 13.1 入口、类型、样式和国际化

| 文件 | 作用 |
|---|---|
| `frontend/index.html` | 普通消息查看器 Vite HTML 入口。 |
| `frontend/admin.html` | 管理后台 Vite HTML 入口。 |
| `frontend/src/main.ts` | 挂载包含共享 AuthGate 的 `ViewerRoot`、i18n 和全局 viewer 样式。 |
| `frontend/src/admin.ts` | 挂载包含共享 AuthGate 的 `AdminRoot`、i18n 和管理样式。 |
| `frontend/src/types.ts` | 重导出后端共享 wire types，并补前端 search/scroll 类型。 |
| `frontend/src/env.d.ts` | Vue/Vite 模块类型声明。 |
| `frontend/src/style.css` | viewer 全局布局、主题和响应式样式。 |
| `docs/archive/frontend-designs/design-preview.css` | 历史设计预览/实验样式归档，不是生产核心业务状态；同目录 HTML 通过相对路径引用。 |
| `frontend/src/i18n/index.ts` | Vue I18n 实例、locale 切换、持久化和非组件翻译 helper。 |
| `frontend/src/i18n/locales/zh-CN.ts` | 简体中文全部 UI 文案。 |
| `frontend/src/i18n/locales/en.ts` | 英文全部 UI 文案；新增 key 必须与中文同步。 |
| `frontend/src/utils/format.ts` | 跟随当前 locale 的日期和数字格式化。 |
| `frontend/src/utils/api.ts` | HTTP 错误类型、认证事件、固定携带 `wg_session` 的 API 请求，以及不暴露后端原文的本地化错误展示。 |
| `frontend/src/components/LocaleSwitcher.vue` | 中英文切换控件。 |
| `frontend/src/auth/AuthGate.vue` | Viewer/Admin 共用的认证门：首次 admin setup、登录、开放注册、Session 恢复、401 返回登录及退出。 |

### 13.2 HTTP API clients `frontend/src/api/`

| 文件 | 作用 |
|---|---|
| `auth.ts` | 注册状态、注册、登录、当前用户、退出和自助改密调用；只使用 same-origin HttpOnly Cookie，不保存密码/Session Token。 |
| `security.ts` | 管理后台读取身份/权限安全审计事件的 HTTP client 与类型。 |
| `application-users.ts` | admin 注册用户列表、创建、修改、密码重置和 Session 撤销的 HTTP client 及类型。 |
| `accounts.ts` | 通过 `/api/ui` 读取账户/群/成员/用户，通过 `/api/admin` 执行统计、归档和群管理。 |
| `messages.ts` | 通过 `/api/ui` 调消息列表/search/context/window/jump/send。 |
| `jobs.ts` | `/api/ui` 有界历史页请求、既有 `/api/admin/history-jobs` 列表，以及 `/api/admin/history/jobs/*` 的 backfill/cancel/pause/resume/retry。 |
| `admin.ts` | 管理分析、导出、旧关键词提醒兼容接口和 onboarding；用户发言 client 调用 `/api/admin/stats/users`。 |
| `llmSettings.ts` | 管理端 LLM provider、模型列表、连接测试和 effort 配置的 typed HTTP client。 |
| `notify.ts` | 通知中心 channel/target/grant/rule/stats/import 的 typed HTTP adapter；页面不直接拼通知 endpoint。 |
| `notify-types.ts` | 通知 API 的平台、实体和写入 payload wire types；与 Telegram 页面模型解耦，避免 API 层反向依赖 UI。 |
| `apiTokens.ts` | API Token 管理和审计类型/调用。 |
| `semanticSearch.ts` | 语义索引状态、run/reindex。 |
| `marketData.ts` | 市场数据设置读取/保存、兼容资产路由和 Provider/API Key hint 类型。 |
| `trash.ts` | 消息回收站列表、恢复和永久删除。 |

### 13.3 Composables

| 文件 | 作用 |
|---|---|
| `frontend/src/auth/useAuthSession.ts` | Viewer/Admin 共享的 module-level Session 状态；恢复 me、登录、注册、退出和 401 失效处理。 |
| `useAccounts.ts` | 加载账户并应用 WebSocket account-status。 |
| `useGroups.ts` | 群加载、tracked toggle 和拖动排序持久化。 |
| `useMessages.ts` | 消息分页、context/window、历史 job 联动、切组 generation 防竞态；切组时立即清理旧请求的 loading/hint 状态，并阻止旧请求清理新选择的状态。 |
| `useSearch.ts` | 搜索请求、结果状态和 debounce/cancel。 |
| `useComposer.ts` | 发送消息、长度限制、错误/倒计时状态。 |
| `useWebSocket.ts` | 对受 `wg_session` 保护的 `/ws` 建连、重连和 owner-filtered 实时事件分发。 |
| `useUrlState.ts` | URL 中的 account/group/message 深链读写。 |
| `useLightbox.ts` | 全局媒体 lightbox 状态。 |

### 13.4 Viewer 组件

| 文件 | 作用 |
|---|---|
| `ViewerRoot.vue` | 在 Viewer 外层挂载共享 `AuthGate`，只向已登录用户渲染 `ViewerApp`。 |
| `ViewerApp.vue` | viewer 顶层业务状态机；组合当前 owner 的账户、群、消息、搜索、发送、WS、URL 和右键菜单。 |
| `AccountRail.vue` | 左侧账户选择栏和在线/头像展示。 |
| `GroupColumn.vue` | 群列表、tracked/active 状态和选择。 |
| `TopBar.vue` | 当前群标题、搜索、语言等顶部操作。 |
| `SearchBox.vue` | 搜索输入、结果下拉和结果定位。 |
| `MessageList.vue` | 消息虚拟/滚动容器、加载旧消息和 scroll snapshot。 |
| `MessageItem.vue` | 普通消息气泡、头像、链接、搜索高亮和附件；把已解析引用的来源跳转复用到现有消息导航链路。 |
| `QuoteBlock.vue` | 递归引用展示、引用昵称同行布局、URL linkify，以及仅对确定 `messageId` 显示的小箭头。 |
| `SystemMessage.vue` | 系统消息独立展示；标签、时间和正文压缩到一行，附件保持在文本行之外。 |
| `AssetRenderer.vue` | 图片/视频/fid/链接附件渲染、代理 URL、失败占位和 lightbox。 |
| `Composer.vue` | 文本发送、reply quote、长度显示和快捷键；@成员候选按账号/群缓存，并在切换选择或慢请求返回时丢弃旧群结果。 |
| `ContextMenu.vue` | 原生定位的消息右键菜单及关闭行为。 |
| `AiPanel.vue` | 当前群的时段总结与问答；定时日报配置已移至管理后台，避免挤占消息阅读侧栏。 |

### 13.5 Admin 组件

| 文件 | 作用 |
|---|---|
| `AdminRoot.vue` | 在管理后台外层挂载与 Viewer 相同的 `AuthGate`，并把当前 Application User 传给后台路由。 |
| `AdminApp.vue` | 当前用户的管理后台路由和数据编排；桌面侧栏独立纵向滚动，移动端侧栏使用可访问的 hamburger drawer，浏览器历史切换时自动关闭；按页面需要延迟加载全量群组，不再为通知/用户/任务页预取每个账号的群。 |
| `navigation.ts` | 后台“采集/数据/自动化/系统”信息架构、路由、角色可见性、图标和数据加载元数据。 |
| `AdminIcon.vue` | 后台统一的 16px 线性 SVG 图标库。 |
| `AiSummarySchedules.vue` | 后台 owner-scoped 定时群聊日报管理：选择账号/群，创建、编辑、启停、删除、立即触发任务；仅在展开任务行时延迟读取最近运行记录。 |
| `ApplicationUserManager.vue` | admin 的双语注册用户管理表单：列表/资源计数、创建、角色/状态编辑、密码重置和 Session 撤销；当前 admin 行只读。 |
| `AccountSecurity.vue` | 所有注册用户的自助改密页面；admin 额外查看最近身份/权限安全审计。 |
| `AccountCard.vue` | 单账户卡片、状态、头像和账户操作入口。 |
| `AccountGroupList.vue` | 账户下群列表、资料同步和成员面板入口。 |
| `AddAccountModal.vue` | QR/SMS onboarding UI、轮询、验证码和人工验证交互；显式关闭、间接关闭和组件卸载都会 best-effort 取消未完成 session。 |
| `UsersView.vue` | 用户数据库的账户/群过滤、分页和详情。 |
| `GroupMembersPanel.vue` | 单群成员资料分页。 |
| `UserProfileModal.vue` | 用户详细资料弹窗。 |
| `StatsChart.vue` | 消息时间序列图表和过滤器。 |
| `KeywordStats.vue` | 关键词时序统计。 |
| `UserStats.vue` | 按用户消息量统计；监听匹配的 `group-updated`，合并短时间内的刷新请求，并丢弃筛选条件变化后的过期响应。 |
| `LlmSettings.vue` | 管理 LLM provider/model/protocol/effort；默认展示已保存配置，编辑与新增使用独立表单，模型列表和连接测试显式携带 provider/protocol，删除保存配置前要求确认。 |
| `WordCloud.vue` | 词云过滤、快捷日期和展示。 |
| `ExportPanel.vue` | 选择账户/群/日期/格式并下载导出。 |
| `JobsLog.vue` | 历史任务过滤、分页和操作编排；仅在页面可见且存在活动任务时轮询，并丢弃过期筛选响应。 |
| `AiJobsLog.vue` | AI 分析任务过滤、分页、结果导出和详情展示；页面隐藏时暂停活动任务轮询，重新可见时按需刷新；PDF 导出请求携带浏览器会话。 |
| `jobs/BackfillForm.vue` | 创建 backfill job 的表单。 |
| `jobs/JobsTable.vue` | 历史任务表格与动作按钮。 |
| `jobs/model.ts` | 任务状态 label、active 集合和时间/时长格式化。 |
| `TrashManager.vue` | 软删除消息筛选、选择、恢复和永久删除。 |
| `ApiTokenManager.vue` | Token 创建/一次性 secret 展示、撤销/销毁、审计和语义索引管理。 |
| `MarketDataSettings.vue` | 管理员市场数据开关、资产路由、Provider Base URL、API Key 复用/清除和脱敏状态。 |
| `NotificationCenter.vue` | 通知中心薄壳，挂载统一 Telegram/Discord 工作区与全局样式。 |
| `telegram/NotifyPhase1.vue` | 通知中心容器：按当前平台/渠道装载状态、编排 mutation 和 modal；渠道、目标、权限、规则与统计视图均下沉。 |
| `telegram/ChannelSection.vue` | Telegram/Discord 渠道卡片、管理员收件箱和渠道动作。 |
| `telegram/TargetSection.vue` | 私聊/群组/频道会话展示和启停/删除动作；识别后端统一的 `user` 私聊类型。 |
| `telegram/AccessSection.vue` | 授权码、访问授权和授权作用域详情；只通过 typed events 请求容器执行 mutation。 |
| `telegram/RuleSection.vue` | 多 Destination 监控规则卡、选择和批量动作。 |
| `telegram/StatsSection.vue` | 渠道/会话/规则/关键词统计、失败队列和活动流水。 |
| `telegram/labels.ts` | 通知领域状态、来源、平台、权限和统计的共享中文/英文展示映射。 |
| `telegram/model.ts` | 通知中心实体类型、解析/格式化和默认模板纯函数。 |
| `telegram/telegram.css` | 通知中心专用样式。 |
| `ModalDialog.vue` | 基于原生 `<dialog>` 的可复用确认/表单弹窗。 |

### 13.6 前端工具

| 文件 | 作用 |
|---|---|
| `frontend/src/utils/api.ts` | `fetchJson`/`fetchBlob`/`fetchVoid` 与带结构化 status/code 的 `HttpError`，统一非 2xx 错误处理并固定 `credentials: include`。 |
| `frontend/src/utils/assets.ts` | 决定附件/头像是否走受 session 保护的 `/api/ui/assets/proxy`，并构建 fid/proxy URL。 |
| `frontend/src/utils/format.ts` | 时间和头像 fallback 格式化。 |
| `frontend/src/utils/messageReply.ts` | 从消息生成回复目标、引用前缀和剩余草稿长度。 |
| `frontend/src/utils/auth-continuation.ts` | Vite fallback 登录完成后的 same-origin callback 回跳。 |
| `frontend/src/utils/message-links.ts` | 复用后端 citation parser 的浏览器边界重导出。 |
| `frontend/src/components/AiAnswer.vue` | 不使用 `v-html`，按 segment 将 AI `[msgid]` 渲染为 Viewer 消息链接。 |
| `frontend/src/utils/telegram.ts` | 前端唯一允许导入后端 Telegram target resolver 的边界重导出。 |

### 13.7 E2E

| 文件 | 作用 |
|---|---|
| `frontend/e2e/support/mock-api.ts` | 拦截 REST/WS、提供 fixture 和挂载/导航 helper；包含公开/管理账户 DTO、Application User、安全审计、改密和可变用户统计 mock 状态。 |
| `frontend/e2e/viewer.spec.ts` | viewer 主流程：列表、搜索、跳转、发送、回复、引用同行布局/来源跳转、错误和移动端。 |
| `frontend/e2e/admin-core.spec.ts` | 管理核心页面：账户/注册用户/账户安全与改密/微博用户数据库/统计/导出/i18n/Token/语义搜索/市场数据/回收站；包含用户统计实时刷新回归。 |
| `frontend/e2e/admin-operations.spec.ts` | 真实操作流：backfill、规则、频道、账户归档、profile sync、任务暂停。 |
| `frontend/e2e/notify-center.spec.ts` | 通知中心各 section、modal、CRUD 和统计交互。 |
| `frontend/e2e/models.spec.ts` | 通知模型、任务格式化、asset URL 和 reply 纯函数。 |
| `frontend/e2e/exploratory.spec.ts` | 随机交互 smoke，确认 viewer/admin 不崩溃。 |
| `frontend/e2e/tsconfig.json` | E2E 的 Node 类型配置。 |

## 14. 构建、部署和仓库配置

| 文件 | 作用 |
|---|---|
| `package.json` | 服务、测试、typecheck、Vite、历史工具等 npm scripts 和依赖版本。 |
| `package-lock.json` | 锁定依赖树。 |
| `tsconfig.json` | 后端 NodeNext/strict TypeScript 配置。 |
| `frontend/tsconfig.json` | Vue/bundler/DOM 类型和共享后端边界 alias。 |
| `vite.config.ts` | 双 HTML 入口、Vue/Tailwind、`@backend` alias、输出 `public/`、dev proxy 和 HTML cache-busting。 |
| `playwright.config.ts` | Chromium E2E、Vite webServer、trace/retry 和本地 proxy bypass。 |
| `drizzle.config.ts` | Drizzle schema/migration 生成配置；只 generate，不对 live DB 使用 push。 |
| `scripts/db-generate.mjs` | 包装 `drizzle-kit generate`，修复新 journal 的非单调时间戳并在结束后执行迁移元数据检查。 |
| `scripts/check-migrations.mjs` | CI/本地检查 migration idx/tag/时间戳、SQL 文件、最新 snapshot 链和临时 journal。 |
| `build.sh` | 构建前端、复用有效 Docker layer 重建全部 Compose 服务，并重启 Nginx 的便捷脚本。 |
| `docker-compose.yml` | PostgreSQL/Redis/collector/viewer/matcher/Telegram/Discord/Nginx 服务、volume、healthcheck 和环境变量。 |
| `docker/collector.Dockerfile` | 使用 Node slim 构建 bundle，运行时安装 Chrome stable，打包 collector entry 和 migration。 |
| `docker/viewer.Dockerfile` | 构建 Vue 后只打包 viewer entry、migration 和 `public/`。 |
| `docker/telegram.Dockerfile` | worker 共用镜像；构建 server bundles，不携带 viewer 前端资源。 |
| `nginx/nginx.conf` | HTTPS 终止、安全头、gzip、静态 cache、WebSocket 和 viewer reverse proxy。 |
| `nginx/gen-cert.sh` | 生成本地自签名 TLS 证书。 |
| `.dockerignore` | 缩小 Docker build context，排除运行数据、测试、工具和本地报告。 |
| `.gitignore` | 排除依赖、构建和运行产物。 |
| `config.example.yaml` / `config.example.json` | 本地配置模板。 |
| `config.docker.example.yaml` / `config.docker.example.json` | Docker 配置模板。 |
| `config/config.yaml` | 当前 Docker 运行配置；可能包含环境专用值，不应复制进公开文档。 |
| `config/.gitkeep` / `profiles/.gitkeep` | 保留空运行目录。 |

## 15. PostgreSQL 迁移 `drizzle-pg/`

| 文件 | 作用 |
|---|---|
| `0000_dizzy_sprite.sql` | 初始账户、群、用户、消息、附件、历史任务、crawl state/cache 表。 |
| `0001_pretty_shriek.sql` | 旧关键词提醒模型。 |
| `0002_nappy_amazoness.sql` | 短期 settings 表。 |
| `0003_tearful_frog.sql` | 初始 Telegram bot/job 模型并移除 settings。 |
| `0004_slim_phantom.sql` | Telegram 账户/群过滤字段。 |
| `0005_nimble_orchid.sql` | Telegram 多 target、关键词和模板。 |
| `0006_amber_keyword_hits.sql` | 旧 keyword hit/delivery 表。 |
| `0007_solid_keyword_fks.sql` | 旧关键词表与消息的复合外键。 |
| `0008_handy_route_split.sql` | 引入 alert event outbox，拆分匹配与投递。 |
| `0009_tidy_indexes_fks.sql` | pg_trgm、消息搜索索引和外键/索引整理。 |
| `0010_fine_recalled_flag.sql` | 消息 `is_recalled` 及历史数据回填。 |
| `0011_jsonb_raw_json.sql` | raw JSON 从 text 转 jsonb。 |
| `0012_repair_message_search_index.sql` | 修复部署中错误的 message search index。 |
| `0013_account_onboarding_sessions.sql` | 账户 onboarding session。 |
| `0014_telegram_admin_chat_ids.sql` | Telegram admin chat IDs。 |
| `0015_history_job_schedule.sql` | 历史任务间隔和持续时间。 |
| `0016_ingest_policy_job_leases.sql` | 消息来源/告警资格、历史任务 lease 和账户 lease。 |
| `0017_notify_model_phase1.sql` | 新通知模型第一阶段：channel/target/grant/rule/job/activity。 |
| `0018_discord_configs.sql` | Discord 配置。 |
| `0019_notify_cleanup_phase3.sql` | 删除旧关键词/Telegram 通知模型和废弃列。 |
| `0020_crawler_governor.sql` | worker heartbeat、crawl command、session/governor/job payload 基础。 |
| `0021_onboarding_sms_resend.sql` | SMS resend relay。 |
| `0022_onboarding_manual_verification.sql` | 人工验证码图片/提示/输入 relay。 |
| `0035_hot_mentallo.sql` | 为统一通知频道增加 `locale`，驱动 Bot 和默认推送文案语言。 |
| `0023_rule_ingest_sources.sql` | 规则可选 ingest source。 |
| `0024_group_display_order.sql` | 群显示顺序。 |
| `0025_remove_nested_fid_assets.sql` | 清理错误保存的嵌套微博 fid 附件。 |
| `0026_catchup_integrity.sql` | history claim generation fencing、session 顺序和 gap 完整性。 |
| `0027_api_tokens.sql` | AI API Token 存储。 |
| `0028_management_lifecycle.sql` | 账户归档、消息软删除和管理生命周期。 |
| `0029_api_token_audit.sql` | Token 聚合使用指标和请求审计日志。 |
| `0030_semantic_search.sql` | pgvector、message embedding 表和 revision。 |
| `0031_drop_unused_message_search.sql` | 删除不服务实际查询形状的旧 B-tree。 |
| `0032_registered_users.sql` | 新增 Application User 与可撤销 Session，创建 pending `legacy-owner`，用临时 default 一次性回填历史资源后立即删除 default，并加入 owner 外键与索引。 |
| `0033_registered_user_integrity.sql` | 注册用户完整性加固：安全审计、通知 channel parent、owner/channel 复合约束、账户图级联外键、profile/config 唯一索引和历史孤儿修复。 |
| `0034_push_job_claim_fence.sql` | 为 push job 增加随机 claim token；投递完成必须匹配当前 claim，并与频道停用/删除共用事务 advisory lock，防止 cancelled job 被在途 worker 复活或删后外发。 |
| `bootstrap_telegram.sql` | 早期 Telegram/关键词环境的手工 bootstrap，主要用于历史兼容，不是新部署首选。 |
| `meta/_journal.json` | Drizzle 迁移顺序真相。 |
| `meta/0000_snapshot.json`、`0001_snapshot.json`、`0002_snapshot.json` | 早期 Drizzle schema snapshots。 |
| `meta/0033_snapshot.json` | 注册用户完整性迁移后的完整 schema snapshot。 |
| `0042_brave_nightmare.sql` | 新增 `market_data_settings` 单例表，持久化市场数据 Provider 路由和 API Key 配置。 |
| `meta/0042_snapshot.json` | 当前完整 Drizzle schema snapshot；在既有 schema 基础上增加市场数据配置表。 |
| `meta/0034_snapshot.json` | 注册用户完整性之后的历史 schema snapshot；市场数据表见 `meta/0042_snapshot.json`。 |
| `0048_familiar_vivisector.sql` | 为 `accounts` 增加 `display_order` 字段和索引，支持账号拖放排序。 |
| `0049_reclassify_misclassified_messages.sql` | 将有真实 `from_user` 但被误标记为 `is_system=1` 的消息重新分类为 `user_message`。 |
| `0052_ambiguous_steve_rogers.sql` | 新增 `user_message_stats` 持久化用户发言计数，回填历史有效用户消息，并以 `messages` 触发器维护新增、更新、软删除、恢复、发送者/时间变更。 |
| `meta/0052_snapshot.json` | `user_message_stats` 迁移后的完整 schema snapshot。 |
| `0053_fat_junta.sql` | 拆分 Monitor Rule 与 Delivery Destination；自动迁移旧单目标规则并为 Push Job 增加 Destination 去重键，支持一条规则跨 Bot/群组扇出。 |
| `0054_condemned_joseph.sql` | 增加 AI Job `allow_send`、持久执行租约/次数、Telegram 会话 AI Scope，以及带渠道 fence 与分段 checkpoint 的 AI Publication outbox。 |
| `meta/0054_snapshot.json` | AI Runtime/Telegram publication 迁移后的完整 schema snapshot。 |
| `meta/0053_snapshot.json` | 多 Destination 通知模型迁移后的完整 schema snapshot。 |
| `0073_nappy_monster_badoon.sql` | 增加可见消息的账号/群/ID 排序表达式索引，加速爬虫最大/最小 ID 查询；支持上线前并发预建索引。 |
| `meta/0073_snapshot.json` | 消息 ID 排序索引加入后的完整 schema snapshot。 |

## 16. 文档文件

| 文件 | 作用 |
|---|---|
| `docs/TELEGRAM_NOTIFICATIONS.md` | Telegram 通知领域模型、匹配布尔语义、多 Bot/群组路由、权限、可靠性、REST 示例和 Bot 命令。 |
| `README.md` | 用户/开发者主说明、架构、配置、部署、REST 和 MCP。 |
| `CONTEXT.md` | 本次多用户改造的领域词汇与不变量：Application User、Browser Session、Weibo Account、Notification Channel/Target/Rule 和 Bootstrap Administrator。 |
| `docs/adr/0001-registered-users-and-resource-ownership.md` | 记录统一注册用户认证、直接 owner 归属、首位 admin 与历史数据接管的架构决策。 |
| `task.md` | 按时间追加的工作计划、设计决策和验证结果；很长，只按相关标题搜索。 |
| `CHANGELOG.md` | 已完成变更的用户可见记录。 |
| `CLAUDE.md` | 本仓库 agent 工作约定。 |
| `design.md` | UI/产品历史设计说明。 |
| `ARCHITECTURE_OPINION.md` | 架构评审意见。 |
| `CRAWLER_ARCHITECTURE_REVIEW.md` | crawler 专项评审。 |
| `REFACTOR_PLAN.md` | 历史重构计划。 |
| `BUGS.md` | 历史问题清单。 |
| `HISTORY_CRAWLER.md` | 历史抓取工具/流程说明。 |
| `LOGIN_FLOW.md` | Weibo 登录流程说明。 |
| `task.crawler.md` / `task.crawler-governor.md` | crawler 与 governor 的历史专项任务文档。 |
| `docs/bug-2026-07-10-clock-skew-timezone-catchup.md` | 时钟偏差、时区和 catch-up 缺陷说明。 |
| `docs/bug-2026-07-15-catchup-integrity-defects.md` | catch-up 完整性缺陷和修复要求。 |
| `docs/bug-2026-07-15-rtc-clock-rollback-stale-jobs.md` | RTC 回拨导致 stale job 的缺陷说明。 |
| `docs/archive/frontend-designs/*` | 已归档的前端设计候选，只作视觉历史参考，不是当前实现。 |

## 17. REST/API 修改时的固定检查路径

1. HTTP 声明：`src/viewer/contracts/` 下的同名领域文件；AI API 看 `v1/routes.ts` 和 `v1/resources.ts`。
2. route handler：`src/viewer/routes/` 下的同名 adapter；这里不再定义 URL/Schema。
3. auth/audit：`src/viewer/user-auth.ts`、`src/viewer/api-token-auth.ts`。
4. OpenAPI 全局适配：`src/viewer/openapi.ts`；operation 示例留在对应 Contract。
5. MCP 编译/执行：`src/mcp/openapi-tools.ts`、`src/mcp/http-tools.ts`。
6. 领域输入规则：例如 `src/notify/rule-intake.ts`；不要复制到 Contract。
7. 数据查询/完整性：相关 `src/db/repo/*.ts`、`src/db/schema.ts` 和迁移。
8. 契约测试：`src/viewer/contracts/contracts.test.ts`、`src/viewer/routes/api.test.ts`、市场/AI tool 测试和 `src/mcp/*.test.ts`。
9. 用户文档：`README.md`，审查记录见 `docs/REST_API_AUDIT.md`。

新增 AI 可见 operation 时必须同时满足：稳定且唯一的 `operationId`、严格 `additionalProperties: false`、明确 limit/default、结构化错误、只读语义或明确隐藏、响应对象可被 MCP structured output 表达、同一分页 cursor 不允许跨 filter 使用。

## 18. 保持本文不过期

- 新增/删除/改名维护文件时，同一提交更新本文对应表格。
- 改服务入口或跨模块数据流时，先改第 2 节架构图。
- 改 `/api/v1`、OpenAPI 或 MCP 时，更新第 17 节和 `docs/REST_API_AUDIT.md`；新增维护文件/迁移时同步更新对应表格。
- 不要把运行产物、个人 Token、cookie、数据库连接凭据或真实 profile 路径写进本文。
