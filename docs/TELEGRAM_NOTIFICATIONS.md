# Telegram 通知设计

Telegram 通知采用“监控条件”和“投递路由”分离的模型。关键词/发送者只匹配一次，
同一次命中可以通过多个 Bot 投递到多个群组，不需要复制监控条件。

## 领域模型

| 名称 | 含义 |
|---|---|
| Channel / Bot | 一套 Telegram Bot Token、代理、语言和启停状态。凭据不属于群组配置。 |
| Target | 某个 Bot 可投递的私聊、群组或频道，使用稳定的 `chat_id` 标识。 |
| Monitor Rule | 平台内共享的消息匹配条件，包括关键词、微博账号/群组范围和发送者 UID。 |
| Destination | Rule 到 Target 的投递路由；模板、限频、静默时段和每小时上限属于路由。 |
| Grant | Telegram 会话/用户执行 Bot 命令的权限，与 Target 是否接收通知相互独立。 |
| Rule Hit | Rule 对一条微博群消息的唯一命中记录。多路由不会复制命中记录。 |
| Push Job | Destination 对一次命中的持久化投递任务，带重试、claim fence 和 dead-letter 状态。 |
| AI Scope | Telegram 会话当前选择的微博账号/群组，供 `/ask` 和 `/daily` 使用。 |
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
授权码执行 `/bind` 时，系统按授权码级别创建相应 Grant，并登记当前会话 Target。

## 匹配语义

- 关键词列表内部是 OR；支持包含、完全匹配和正则三种方式。
- 发送者 UID/昵称列表内部是 OR。
- 同一条规则同时配置关键词和发送者时，两组条件之间是 AND。
- 只配置发送者是合法的“监控该用户全部发言”规则。
- 如需“命中关键词或指定用户任意一个就通知”，应创建两条规则，避免隐式布尔表达式。
- 发送者身份以稳定的微博 UID 为准；昵称只用于显示或历史数据缺少 UID 时的兼容过滤。
- 账号、群组和 ingest source 都是前置作用域过滤，不满足作用域时不会产生 Rule Hit。

## 数据流与可靠性

```text
messages + alert_events
        │
        ▼
processAlertEvent（每条规则匹配一次）
        │
        ├── rule_hits（按规则/消息/关键词去重）
        │
        └── 每个启用 Destination 生成一个 push_job
                    │
                    ▼
          telegram-worker（短事务领取 → 事务外发送 → 短事务落结果）
```

PostgreSQL 是唯一事实源。Redis 不承载通知队列。`push_jobs` 使用
`(alert_event_id, destination_id)` 去重，同一个 chat 即使通过不同 Bot 投递也不会互相覆盖。
限频、静默时段和每小时上限按 Destination 独立计算，因此一个故障群限流不会压制另一个群。
停用 Bot 会暂停其任务；删除 Bot 会取消其可运行任务并删除其 Target/Destination，仍有其他
Destination 的 Monitor Rule 会被保留。

外部 Telegram/Discord 请求不在 PostgreSQL 事务或 channel advisory lock 内执行。
`sending` 表示已领取但尚未开始外部 I/O，`delivering` 表示已经越过启停栅栏：删除/停用
可以阻止前者，后者允许完成。进程中断后，15 分钟未更新的任务会被重新领取；已删除渠道的
超时任务会被取消。Telegram 请求有 30 秒 deadline，客户端缓存使用有界 LRU。

AI Publication 使用同一栅栏语义，并在每个 Telegram 长文本分段成功后持久化
`next_chunk_index`。后续分段失败时从首个未确认分段恢复，不会重发更早已确认的分段；若
Telegram 已接收当前分段、但进程在写 checkpoint 前中断，则当前分段仍可能按 at-least-once
语义重复一次。

## 管理后台配置顺序

1. 在“通知渠道”创建 Bot，填写 BotFather Token；Token 在读取接口中只返回掩码。
2. 选择 Bot，在“推送目标”添加 `chat_id`、`@username` 或 `t.me` 地址。
3. 在“监控规则”填写关键词和/或发送者 UID，并跨 Bot 多选投递目标。
4. 需要 Bot 命令时，在“白名单”生成一次性授权码，再在目标 Telegram 会话执行 `/bind`。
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

## Telegram Bot 命令

| 权限 | 命令 |
|---|---|
| 未绑定 | `/start`、`/bind <授权码>`、`/help`、`/status` |
| viewer | `/rules`、`/stats [天数]`、`/recent [数量]`、`/groups`、`/usegroup <序号或账号/群ID>`、`/prompts`、`/ask <问题>`、`/daily [YYYY-MM-DD] [配置名称或序号]` |
| admin | `/addrule <关键词>`、`/watchuser <微博UID> [关键词]`、`/useprompt <序号、名称或 off>`；单路由规则可用 `/setrule`、`/mute`、`/unmute`，共享规则只能修改当前路由 `template` |
| owner | `/delrule`、`/grant <userId> <level>`、`/revoke <userId>` |

`/watchuser 1823418263` 监控该 UID 的全部发言；
`/watchuser 1823418263 燃气,通气` 只监控该 UID 命中这些关键词的发言。
共享规则的关键词、发送者、作用域、匹配方式和启停状态会影响所有投递路由，因此只有
owner 可以通过 Bot 命令修改；admin 仍可用 `/setrule <ID> template <模板>` 修改当前会话
所属 Destination 的模板，不会覆盖其他 Bot/群组的模板。
命令 handler 只负责 Telegram 输入/输出适配，权限、规则写入和统计都调用
`src/notify/commands-core.ts` 的同一领域接口。

AI 命令由 `src/services/telegram/ai-commands.ts` 处理。`/groups` 只列当前 Application
User 拥有的微博群；`/usegroup` 将当前 Telegram 会话的默认群保存到
`telegram_ai_scopes`。`/prompts` 列出 owner 的提示词配置，`/useprompt` 为当前会话选择配置；
`/daily` 也可用最后一个参数做单次覆盖。`/ask` 和 `/daily` 创建 `allow_send=0` 的 durable AI Job，并立即
返回任务 ID；完成后 `ai_job_publications` 通过原 Bot 异步回复原消息。定时日报在提交 Job
时为同一 owner 的每个启用、且管理员收件箱对应已登记私聊 Target 的 Bot 建立 publication。日报/答案中的
`[msgid]` 使用配置 `publicBaseUrl` 渲染为 Viewer 链接，长内容按约 3400 字符安全分段。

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
