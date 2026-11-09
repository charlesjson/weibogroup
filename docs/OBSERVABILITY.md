# 运行日志与可观测性

运行服务使用 `src/logger.ts` 提供的 Pino 结构化日志。每条记录带 ISO 时间戳，
同时写入标准输出和日志文件；文件目标不可用时会向 stderr 报告原因，并继续以
标准输出作为唯一输出，不因日志挂载失败而终止服务。

## 配置

| 环境变量 | 默认值 | 作用 |
|---|---|---|
| `LOG_LEVEL` | `info` | Pino 日志级别；排查查询降级等预期事件时可临时使用 `debug`。 |
| `LOG_DIR` | `./logs` | 日志目录；文件名为 `<SERVICE_NAME>.log`。 |
| `SERVICE_NAME` | `default` | 服务名，同时决定日志文件名和常用的 child logger 标签。 |

Docker Compose 为 `collector`、`viewer`、`matcher`、`telegram-worker` 和
`discord-worker` 设置独立的 `SERVICE_NAME`，并将各自的宿主机 `./logs/<service>`
目录挂载到容器的 `/app/logs`。本地运行时可以直接读取 `LOG_DIR` 下的文件，或
使用 `docker compose logs -f <service>` 查看标准输出。

MCP stdio 适配器的 stdout 保留给 MCP framing，不应向 stdout 写普通日志；排查
适配器时使用 stderr 或其宿主进程的日志采集。日志目录不是 `npm run clean` 的
清理目标。

## 重要事件和字段

日志字段应描述边界、资源和失败类别，而不是复制业务载荷。常见事件包括：

| 类别 | 典型事件/字段 | 用途 |
|---|---|---|
| 服务生命周期 | `service starting/listening/shutting down`、端口、`headless`、`realtime`、脱敏后的数据库目标 | 判断进程是否启动、监听或优雅退出 |
| REST/API 错误 | requestId、method、route、HTTP 状态、耗时、`errorType`、`errorCategory`、安全的 `errorCode` | 区分普通未处理错误、数据库查询错误和连接不可用；客户端仍只收到稳定的 `INTERNAL_ERROR` |
| 浏览器会话认证 | method、endpoint、`sessionCookiePresent`、`reason`（`missing`/`invalid_or_expired`） | 区分复制请求使用 `credentials: omit`、Cookie 过期和正常登录；绝不记录 Cookie 值 |
| API Token 审计 | `tokenId`、`requestId`、method、route、`operationId`、account/group、状态、耗时、`errorCode` | 在 `api_token_audit_logs` 中追踪每次 `/api/v1` 调用；只保存 Token 标识，不保存 secret |
| 搜索校验 | endpoint（`messages`/`timeline`）、`queryLength`、`reason`（`blank`/`syntax`） | 统计非法搜索，不记录 `q` 本身 |
| 语义搜索 | `requestedMode`、`fallbackReason`、`errorType`、批次数量 | 区分未配置、Provider、索引、复杂表达式和空索引降级 |
| 搜索 cursor | endpoint、requested mode、`invalid_cursor`/`unavailable` | 识别过期或不兼容 cursor，不记录搜索正文 |
| 发送/撤回 | account/group、正文长度或上传字节数、文件名、messageId | 追踪写操作边界；不记录文本正文、图片/视频内容 |
| 轮询/注册 | poller/bot 标识、连续失败次数、`errorType`、重试时间 | 判断 Telegram 轮询或命令注册是否进入退避 |
| Profile 抓取 | UID、Weibo failure code、`errorType`、失败计数 | 区分单个资料失败与整批失败 |
| WebSocket/事件总线 | 客户端数量、账户/群作用域、连接或刷新失败类别 | 判断实时推送和轮询回退是否正常 |
| 行情工具 | `reason`、`errorType`、稳定的 `MARKET_DATA_*` code、参数长度 | 定位 JSON/参数/Provider 错误，不把完整行情参数写入日志 |

预期的配置或能力降级使用 `debug`；Provider、索引和后台任务失败使用
`warn`；服务无法继续启动或崩溃使用 `fatal`。日志级别不是业务授权边界，
仍应按下面的敏感信息规则过滤字段。

## 禁止记录的内容

以下敏感载荷不得进入结构化日志字段，也不得返回给 REST 客户端或 MCP：

- API Token secret、浏览器 Cookie、Authorization header、密码、Session token、
  Provider/API key；
- 完整搜索表达式、消息正文、引用正文、`rawJson`、embedding 向量或完整行情
  Provider payload；
- 带 query string 的完整 URL，或能重建私有数据范围的批量载荷；
- 上游 HTML、数据库连接密码或未清洗的第三方错误正文；内部错误堆栈即使只在
  服务端日志中保留，也不得返回给浏览器、REST 客户端或 MCP。

搜索失败只保留 endpoint、查询长度和稳定原因；语义、行情、轮询和资料抓取
失败只保留资源标识、失败类别、计数和退避信息。新增日志字段前应先确认不会
扩大这些边界；需要临时调试时优先使用脱敏后的 `errorType`，并在问题关闭后
移除临时日志。

API 错误处理只记录 `errorType`、稳定的 `errorCategory`、安全的错误码和请求
耗时，不会序列化 ORM 错误对象；数据库连接失败时会沿有限的 `cause` 链识别，
但不会把 SQL、参数、搜索词或消息内容写入日志。

## 排查建议

### 补抓慢、资料同步与调度等待

每次领取任务后，`collector quantum started` 和 `collector quantum timing`
使用 `accountId`、`groupId`、`jobId`、`claimGeneration` 关联同一次执行。
领取序号随分页、重试递增，不能只按 `jobId` 把不同轮次的耗时相加后当成单页耗时。

| 字段 | 含义 |
|---|---|
| `claimMs` | 领取任务的数据库往返耗时 |
| `scheduledAt` / `queueWaitMs` | 数据库计划执行时间，以及领取时超过计划的时间；后者为秒级精度，包含调度、暂停或离线等待，不等同于微博限流 |
| `requestMs` | 本页全部请求时间，包含限流等待及空页备用请求 |
| `governorWaitMs` / `upstreamMs` / `requestAttempts` | 生产限流网关分别报告等待许可、上游调用及请求次数；未接入此观察器的测试/其他网关不提供这三个字段 |
| `persistMs` | 消息持久化路径，包括头像原值读取、事务获取/提交及入库后排队；并非单条 SQL 时间 |
| `releaseMs` / `completeMs` / `publishMs` | 分页续跑调度、终态落库与通知、续跑事件发布 |
| `profileSyncMs` / `profilePhase` / `profileIndex` / `profileNextIndex` | 群成员列表或资料批次耗时及进度，定位是谁占用了账号执行循环 |
| `nextRunDelaySeconds` | 本次实际安排的下一页等待，包含随机间隔和 governor 倍率 |
| `elapsedMs` | 领取任务后的本轮执行时间；不含 `claimMs` 和 `queueWaitMs`，子阶段彼此可能有包含关系，不应盲目求和 |
| `failedPhase` / `errorType` | 报错阶段及类型；不记录错误正文或业务载荷 |

`outcome=returned` 只说明本轮函数正常返回，可能已安排重试；任务是否完成仍看
`history job finished` 和数据库状态。进程崩溃可能只有 started 没有 timing。
阶段超过 5 秒，会提前输出一次 `collector phase still running`，附带
`phase` 和 `phaseElapsedMs`。账号维护超过 5 秒也输出同类记录，使用
`workKind=maintenance`，正常短维护不逐轮刷屏。领取任务的数据库查询卡住时，以 `workKind=claim`
输出慢阶段告警，此时尚无可关联的任务 ID。耗时使用单调时钟，不受 NTP 校时影响。

例如读取容器日志并筛选一个任务：

```bash
docker logs --since 30m YOUR_COLLECTOR_CONTAINER 2>&1 |
  jq -R 'fromjson? | select(.jobId == 1504)'
```

先看 `queueWaitMs`：很大时，按相同 `accountId` 查看两轮之间的资料同步或维护；
再看 `governorWaitMs`、`upstreamMs` 和 `persistMs`，区分限流、网络和数据库路径。
数据库慢还需结合 `pg_stat_activity` 的等待事件及设备磁盘压力确认，日志本身
不能证明物理磁盘故障。

调度器在同账号有未来一个租约窗口内到期的补抓时，暂不领取资料同步；默认窗口
120 秒。资料任务取消仍优先处理，补抓完成、暂停或进入较长退避后资料同步恢复。
已经执行中的资料批次不会被强行中断。此规则不修改微博限流额度，也不跳过限流。
补抓配置栏显示“自动调度”，实际分页间隔以 `nextRunDelaySeconds` 为准。

### 其他请求

1. 先按 `SERVICE_NAME`、事件名和 `requestId` 缩小范围，再按 account/group 或
   poller 标识关联同一条流程。
2. 搜索问题先查看 `search query rejected`、`semantic search falling back to lexical`
   和 `semantic search unavailable`，把日志中的 `fallbackReason` 与 API 响应的
   `search.requestedMode`、`appliedMode` 对照。
3. Token 请求先查看数据库审计中的 status、duration 和 error code；不要要求或
   导出原始 Token 来复现问题。
4. 日志文件需要长期保存时由部署环境配置轮转和访问权限；应用只负责追加写入，
   不负责替代集中式采集或备份。

## 懒猫升级后的服务验收

外部地址返回登录网关 307，或 viewer 的 `/health/ready` 返回 200，均不能
证明后台匹配服务正常。升级或数据库恢复后还要检查：

```sh
lzc-cli docker -- ps -a --filter name=chestnutappweibogroup --format '{{.Names}} {{.Status}}'
lzc-cli docker -- logs --since 2m --tail 100 chestnutappweibogroup-matcher-1
```

确认五个业务服务运行、PostgreSQL/Redis 健康，且 matcher 持续产生新的
`matcher rule cache refreshed` 或事件处理记录。只有 `matcher starting`
不足以证明它已开始处理任务；规则缓存通常每 10 秒刷新一次。

1.0.19 起，懒猫初始化进程在子服务崩溃后以 2–30 秒退避重启，输出
`[服务名] Application exited unexpectedly; restarting in ...ms`。这种恢复
不会增加 Docker 的容器重启计数，因此还需查看日志是否反复报错，以及恢复后
是否确实出现成功处理记录。正常 SIGTERM/SIGINT 停止会取消重试。

数据库短暂中断时 matcher 会保留周期任务并在后续轮次重试；后台补查失败
不阻塞实时匹配。若持续出现 `matcher loop failed` 或重启记录，应检查数据库
和主机日志，不能仅凭容器为 `Up` 判断故障已经消失。
