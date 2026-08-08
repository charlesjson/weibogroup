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
          telegram-worker（领取、发送、重试、dead-letter）
```

PostgreSQL 是唯一事实源。Redis 不承载通知队列。`push_jobs` 使用
`(alert_event_id, destination_id)` 去重，同一个 chat 即使通过不同 Bot 投递也不会互相覆盖。
限频、静默时段和每小时上限按 Destination 独立计算，因此一个故障群限流不会压制另一个群。
停用 Bot 会暂停其任务；删除 Bot 会取消其可运行任务并删除其 Target/Destination，仍有其他
Destination 的 Monitor Rule 会被保留。

## 管理后台配置顺序

1. 在“通知渠道”创建 Bot，填写 BotFather Token；Token 在读取接口中只返回掩码。
2. 选择 Bot，在“推送目标”添加 `chat_id`、`@username` 或 `t.me` 地址。
3. 在“监控规则”填写关键词和/或发送者 UID，并跨 Bot 多选投递目标。
4. 需要 Bot 命令时，在“白名单”生成一次性授权码，再在目标 Telegram 会话执行 `/bind`。
5. 在“统计与日志”查看命中、投递、失败与 dead-letter；命中数和投递数不是同一指标。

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
| viewer | `/rules`、`/stats [天数]`、`/recent [数量]` |
| admin | `/addrule <关键词>`、`/watchuser <微博UID> [关键词]`；单路由规则可用 `/setrule`、`/mute`、`/unmute`，共享规则只能修改当前路由 `template` |
| owner | `/delrule`、`/grant <userId> <level>`、`/revoke <userId>` |

`/watchuser 1823418263` 监控该 UID 的全部发言；
`/watchuser 1823418263 燃气,通气` 只监控该 UID 命中这些关键词的发言。
共享规则的关键词、发送者、作用域、匹配方式和启停状态会影响所有投递路由，因此只有
owner 可以通过 Bot 命令修改；admin 仍可用 `/setrule <ID> template <模板>` 修改当前会话
所属 Destination 的模板，不会覆盖其他 Bot/群组的模板。
命令 handler 只负责 Telegram 输入/输出适配，权限、规则写入和统计都调用
`src/notify/commands-core.ts` 的同一领域接口。

## 兼容与迁移

迁移 `0053_fat_junta.sql` 将旧 `monitor_rules.target_id/template/push_strategy` 原样复制为
`monitor_rule_destinations`，保留原 Rule ID、Rule Hit 和 Push Job。旧客户端仍可提交单个
`targetId`；新客户端使用 `targetIds` 或 `destinations`。读取结果统一返回 `destinations`，
避免调用方把第一条路由误当成整条规则。
