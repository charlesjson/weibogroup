# Telegram 通知设计

Telegram 通知采用“监控条件”和“投递路由”分离的模型。关键词/发送者只匹配一次，
同一次命中可以通过多个 Bot 投递到多个群组，不需要复制监控条件。

通知投递与 Bot 交互由纯 Go 服务 `telegramworker/` 承载（独立编译为静态二进制，同时负责 Telegram 与 Discord 通知队列及命令交互）。

## 领域模型

| 名称 | 含义 |
|---|---|
| Channel / Bot | 一套 Telegram Bot Token、代理、语言和启停状态。凭据不属于群组配置。 |
| Target | 某个 Bot 可投递的私聊、群组或频道，使用稳定的 `chat_id` 标识。 |
| Monitor Rule | 平台内共享的消息匹配条件，包括关键词、微博账号/群组范围和发送者 UID。 |
| Destination | Rule 到 Target 的投递路由；模板、启停状态（支持按会话独立静音）、限频、静默时段和每小时上限属于路由。 |
| Grant | Telegram 会话/用户执行 Bot 命令的权限，与 Target 是否接收通知相互独立。 |
| Rule Hit | Rule 对一条微博群消息的唯一命中记录。多路由不会复制命中记录。 |
| Push Job | Destination 对一次命中的持久化投递任务，带重试、claim fence 和 dead-letter 状态。 |
| AI Scope | Telegram 会话当前选择的微博账号/群组与提示词配置，供 `/ask` 和 `/daily` 使用。 |
| AI Publication | AI Job 到 Telegram 会话的持久化回复 outbox；模型执行和 Bot 投递分别重试。 |
| Administrator Inbox | 明确配置的管理员私聊；定时日报发送到这里。Bot API 无法查询 BotFather 创建者，因此不做猜测。 |

```mermaid
erDiagram
    BOT ||--o{ TARGET : owns
    MONITOR_RULE ||--o{ DESTINATION : routes
    TARGET ||--o{ DESTINATION : receives
    MONITOR_RULE ||--o{ RULE_HIT : matches
    DESTINATION ||--o{ PUSH_JOB : delivers
    BOT ||--o{ GRANT : authorizes
```

接收通知不等于拥有命令权限：后台手动添加 Target 不会自动创建 Grant；使用一次性
授权码执行 `/bind` 或通过深链接 `https://t.me/<botUsername>?start=<CODE>` 完成绑定时，
系统会**先核验并核销授权码**，通过后再登记当前会话 Target 并按授权码级别创建对应 Grant，
避免未验证会话污染 `push_targets`。

## 匹配语义

- 关键词列表内部是 OR；支持包含（`contains`）、完全匹配（`exact`）和正则（`regex`）三种方式。正则规则在保存前经过 `regexp.Compile` 语法校验与长度校验（≤ 200 UTF-16 字符）。
- 发送者 UID/昵称列表内部是 OR。
- 同一条规则同时配置关键词和发送者时，两组条件之间是 AND。
- 只配置发送者是合法的“监控该用户全部发言”规则；告警标题会自动回退为“发送者匹配 / Sender match”。
- 如需“命中关键词或指定用户任意一个就通知”，应创建两条规则，避免隐式布尔表达式。
- 发送者身份以稳定的微博 UID 为准；昵称只用于显示或历史数据缺少 UID 时的兼容过滤。
- 账号、群组和 ingest source 都是前置作用域过滤，不满足作用域时不会产生 Rule Hit。

## 数据流与可靠性

```text
messages + alert_events
        │
        ▼
matcher（每条规则匹配一次）
        │
        ├── rule_hits（按规则/消息/关键词去重）
        │
        └── 每个启用 Destination 生成一个 push_job
                    │
                    ▼
          telegramworker（短事务领取 → 事务外发送 → 短事务落结果）
```

PostgreSQL 是唯一事实源。Redis 不承载通知队列。`push_jobs` 使用
`(alert_event_id, destination_id)` 去重，同一个 chat 即使通过不同 Bot 投递也不会互相覆盖。
限频、静默时段和每小时上限按 Destination 独立计算，因此一个故障群限流不会压制另一个群。
停用 Bot 会暂停其任务；删除 Bot 会取消其可运行任务并删除其 Target/Destination，仍有其他
Destination 的 Monitor Rule 会被保留。

### 投递与轮询机制（`telegramworker/`）

- **投递栅栏与重试**（`queue.go`）：外部 Telegram/Discord 请求不在 PostgreSQL 事务或 channel advisory lock 内执行。`sending` 表示已领取但尚未开始外部 I/O，`delivering` 表示已经越过启停栅栏：删除/停用可以阻止前者，后者允许完成。进程中断后，15 分钟未更新的任务会被重新领取；已删除渠道的超时任务会被取消。
- **连接复用与元数据节流**（`queue.go`, `api.go`）：Telegram HTTP Client 按 Bot 配置池化复用（配置变更时自动重建），避免每次投递重建连接；投递成功后的 `getChat` 元数据刷新按 24 小时节流（目标已有 `display_name` 且 24 小时内更新过时跳过）。
- **富文本告警与容错降级**（`render.go`, `api.go`）：默认告警截断上限为 900 UTF-16 字符；配置非本机 `publicBaseUrl` 时附带可点击的「🔗 查看原消息」Viewer 链接，并附带快捷按钮（「📋 规则 #ID」、「🔇 静音」）。若自定义模板触发 Telegram HTTP 400 `can't parse entities`，自动降级为纯文本重发，避免永久 dead-letter。
- **轮询与心跳**（`poll.go`）：启动时 `deleteWebhook` 使用 `drop_pending_updates: false`，避免重启期间丢失用户命令；`getMe` 获取到的 `botUsername`（不含 `@`）与 `botId` 以及脱敏后的真实错误信息 `lastError` 会写入 `worker_heartbeats.counters_json` 供管理后台展示和生成一键绑定链接。更新处理使用有界并发信号量并保持同一会话内 FIFO 顺序，防止慢 AI RPC 阻塞其他会话。
- **AI Publication 分段投递**（`publications.go`, `queue.go`）：AI 回复使用同一栅栏语义，在每个分段成功后持久化 `next_chunk_index`。正文先将常见 Markdown（标题、粗体、斜体、列表、行内与围栏代码块）安全转换为 Telegram HTML，再将 `[msgid]` 转为 Viewer 链接，首段附带上下文标题（群名、日期范围与提示词配置），长文本按段落（`\n\n`）→ 换行（`\n`）→ 空格优先切分（每段约 3400 UTF-16 字符，不截断引用与代理对）。

## 管理后台配置顺序

1. 在“通知渠道”创建 Bot，填写 BotFather Token；Token 在读取接口中只返回掩码。
2. 选择 Bot，在“推送目标”添加 `chat_id`、`@username` 或 `t.me` 地址。
3. 在“监控规则”填写关键词和/或发送者 UID，并跨 Bot 多选投递目标。
4. 需要 Bot 命令时，在“白名单”生成一次性授权码，在目标 Telegram 会话执行 `/bind <授权码>`，或直接点击后台生成的 `https://t.me/<botUsername>?start=<授权码>` 一键绑定（私聊未绑定时也可直接发送授权码）。
5. 用 owner 授权码在 Bot 私聊执行 `/bind`，该私聊会在管理员收件箱为空时自动成为日报目标；手工设置时必须先把该私聊登记为启用的“推送目标”，群组/频道不会被当作管理员收件箱。
6. 在“统计与日志”查看命中、投递、失败与 dead-letter；命中数和投递数不是同一指标。

总览中的 Rule 数和 Rule Hit 数按 Rule ID 去重：共享规则即使投递到同一 Bot 的多个群，
或跨多个 Bot 投递，也只计算一次命中。Push Job/成功/失败数仍按 Destination 累加，反映
实际发生的投递尝试。

创建跨 Bot 规则的 REST 请求示例：

```json
{
  "platform": "telegram",
  "name": "重点用户提及燃气",
  "keywords": ["燃气", "通气"],
  "sourceSenderUids": ["7533599423"],
  "targetIds": [11, 27],
  "matchType": "contains",
  "ingestSources": ["realtime", "latest-poll"],
  "pushStrategy": {
    "throttleSec": 60,
    "maxPerHour": 30,
    "silentFrom": "23:00",
    "silentTo": "07:00"
  }
}
```

该例表示“发送者 UID 为 `7533599423`，并且内容包含任意一个关键词”，随后向 Target 11
和 27 分别创建投递任务。高级调用方也可以使用 `destinations` 为每条路由设置独立模板和策略。

## Telegram Bot 命令与交互

命令入口与文案定义位于 `telegramworker/commands.go`、`telegramworker/rule_commands.go`、`telegramworker/ai_commands.go`、`telegramworker/menu.go` 和 `telegramworker/messages.json`（支持中英双语，并统一使用 Telegram HTML 格式化输出）。

| 权限 | 命令 |
|---|---|
| 未绑定 | `/start [授权码]`、`/bind <授权码>`、`/help`、`/status` |
| viewer | `/menu`、`/rules`、`/stats [天数]`、`/recent [数量]`、`/groups`、`/usegroup <序号或账号/群ID>`、`/prompts`、`/ask <问题>`、`/daily [today\|yesterday\|YYYY-MM-DD] [配置名称或序号]` |
| admin | `/addrule <关键词>`、`/watchuser <微博UID> [关键词]`、`/useprompt <序号、名称或 off>`、`/grants`；单路由规则可用 `/setrule`、`/mute`、`/unmute`；共享规则可静音/恢复**当前会话路由**（`monitor_rule_destinations.enabled`）以及修改当前路由 `template` |
| owner | `/delrule <ID>`（及规则卡片两步确认删除）、共享规则全局修改与全局静音、`/grant <userId> <level>`（群内支持回复消息 `/grant <level>`）、`/revoke <userId>`（群内支持回复消息 `/revoke`） |

### 关键交互能力

- **欢迎与主控面板（`/start`、`/menu`）**：已绑定用户发送 `/start` 或 `/menu` 将看到带快捷入口按钮的主面板（规则、选群、提示词、统计、最近推送、状态、帮助）；私聊发送未知 `/命令` 时会给出引导提示。
- **规则列表分页与内联编辑（`/rules`）**：每页展示 8 条规则并提供翻页按钮；规则卡片支持点击按钮直接切换匹配方式（包含/完全匹配/正则），点击其他字段（关键词、名称、账号、群组、发送者、模板）进入 5 分钟有效的交互式编辑会话（直接发新值或 `-` 清空，同时附带可复制的 `/setrule` 兜底命令与取消按钮）。无权限点击回调按钮时通过 `answerCallbackQuery` 弹窗提示，不覆盖原卡片。
- **中文分隔符与多条件**：`/addrule`、`/watchuser`、`/setrule` 及内联编辑均支持英文逗号 `,`、中文逗号 `，`、顿号 `、` 与换行分隔。
- **AI 交互（`telegramworker/ai_commands.go`）**：`/groups` 与 `/prompts` 提供内联按钮一键切换；切换默认群时保留已选提示词配置；`/ask` 查询默认群**今日**消息；`/daily` 默认生成昨日日报，也支持 `today` / `yesterday` / `YYYY-MM-DD` 与单次提示词覆盖；提交 RPC 前自动发送 `typing` 状态提示，结果通过 `ai_job_publications` 异步回复原消息。
- **状态与近期推送（`/status`、`/recent`）**：`/status` 展示绑定状态、角色、可复制的 `Chat ID` / `User ID`、规则数、今日推送数以及当前 AI 群组和提示词；`/recent` 展示每条投递关联的规则/关键词/发送者摘要，失败或终止记录附带 `last_error`。
- **群组授权与安全提示**：在群组执行 `/bind <授权码>` 时会尝试自动删除含授权码的消息，若缺少删除权限会显式提醒用户手动删除；群内可通过回复成员消息直接执行 `/grant <level>` 与 `/revoke`，并用 `/grants` 查看本会话当前权限列表。

## 兼容与迁移

### 开放接口的代码位置

`/api/v1/monitor-rules` 与通知目标接口复用后台规则和通知队列，代码按职责维护：

| 位置 | 职责 |
| --- | --- |
| `src/viewer/contracts/monitor.ts` | 8 个外部操作的契约、权限能力元数据及契约集合 |
| `src/viewer/contracts/monitor/types.ts` | 请求参数和请求体类型 |
| `src/viewer/contracts/monitor/schemas.ts` | 输入校验、响应资源与分页结构 |
| `src/viewer/contracts/monitor/examples.ts` | 契约示例 |
| `src/viewer/routes/monitor.ts` | HTTP 输入输出和当前用户身份适配 |
| `src/viewer/services/monitor.ts` | 按用户隔离的查询和写入、分页、校验及稳定错误码 |

新增接口时在契约声明读写能力，在 MonitorService 复用现有 intake/repository，
然后执行 API/契约测试。插件通过 `sync-api` 同步生成的 OpenAPI；不要直接修改
插件内的协议快照或 vendor 文件。

### 既有数据迁移

迁移 `0053_fat_junta.sql` 将旧 `monitor_rules.target_id/template/push_strategy` 原样复制为
`monitor_rule_destinations`，保留原 Rule ID、Rule Hit 和 Push Job。旧客户端仍可提交单个
`targetId`；新客户端使用 `targetIds` 或 `destinations`。读取结果统一返回 `destinations`，
避免调用方把第一条路由误当成整条规则。

迁移 `0054_condemned_joseph.sql` 增加 AI Job 的 `allow_send`、claim token、持久执行次数、
Telegram AI Scope 和 AI Publication outbox。已有网页 AI Job 默认保持可发送能力，Telegram
新任务显式关闭；只读 worker 不会领取需要微博发送工具的任务。
