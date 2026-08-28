# REST API / LLM 工具接口审查

> 审查日期：2026-07-31；2026-08-01、2026-08-04、2026-08-05 完成 MCP/内置 AI 证据链复核
>
> 范围：当前 `dev` 分支的 Fastify REST、OpenAPI、API Token 和 MCP stdio 适配层。
> 结论：**AI 可见的 22 个操作（18 个查询 + 4 个写操作）总体设计成熟；`/api/v1` 无条件要求归属于注册用户的 API Token，Viewer 与管理后台共用可撤销的数据库 Session。所有账户、消息、任务、Token 和通知资源均按 owner 查询，双用户回归覆盖了猜测 ID、全局查询和 WebSocket 事件隔离。市场行情工具只读、带来源/时间/新鲜度并受 Provider 配置和 bounded fetch 约束。消息写操作包括发送文本/图片/视频以及撤回（`sendGroupMessage`/`sendGroupImage`/`sendGroupVideo`/`recallGroupMessage`），均要求 `api:write` scope 且只能作用于 Token owner 名下的群。发送或撤回响应表示微博已接受，归档同步随后由 collector 后台完成。剩余问题主要是分页和查询成本等中优先级改进。**

## 2026-08-01 / 2026-08-04 follow-up

- 查询 scope 公共 parser 的错误结果现在统一映射为 `{code,error}`；不会把内部的
  `ok:false` 判别字段泄漏到声明为 `additionalProperties:false` 的 REST error
  envelope。REST 行情 handler 也复用 `market-data/request.ts` 的 canonical parser，
  与内置 `market_quote` 工具保持同一输入边界。
- 通知中心 API 的写入/import payload 类型移入 `frontend/src/api/notify-types.ts`；
  `notify.ts` 不再依赖 `admin/telegram/model.ts`，页面模型只 re-export 兼容类型。
- `listAccounts`、`listGroups`、`searchMessages` 不再复用错误的 message
  cursor 说明/示例；三者的 opaque envelope、来源工具和终止语义分别声明。
- MCP initialize instructions 现在把消息、群名和工具结果定义为不可信证据，并
  直接提供 gap、分页、fallback、引用核验和 `raw` 限额规则，不再依赖模型另读
  README。
- stdio MCP 对 `searchMessages` 的 chronological `raw=0` 调用现在在适配器内自动
  跟随不透明 `nextCursor`，默认最多聚合 2000 条、最多 256 页，并受单次响应字节
  上限与整个工具调用 deadline 约束；`pagination.complete/truncated` 和
  `returnedMessageCount` 明确告诉模型是否仍有未读页。直接 REST 调用仍保留原有
  单页语义，必须自行继续 cursor。
- 生成的 MCP operation 同时编译 input 与 output validator。REST 2xx body 若
  不符合 advertised output schema，会变成净化后的
  `UPSTREAM_INVALID_RESPONSE`，不会作为成功证据进入模型。
- 高风险 response 字段补齐 Unix 秒、crawl gap、semantic fallback、word-cloud
  sampling/truncation 和 `nextCursor=null` 语义；工具描述也明确了保守 limit、
  `raw` 类型差异、relevance 排序及 message ID/window 与 pagination cursor 的区别。
- 内置 Viewer AI 仍是隐藏的 `/api/ui` 能力，不进入 MCP tools；对话工具
  `send_chat_message` 可直接向当前分析群发送文本（账号/群由服务端固定）。
  市场报价也有同样的 session-protected `/api/ui/market/quote` 适配器，而群聊 AI 直接在
  服务端注册 `market_quote`。它现在将
  日报检索锁在选定范围；提问可按自然语言时间要求调用 Viewer 内部的
  MCP-equivalent 同群历史搜索。`昨天/前天` 和常见显式日期会先归一化为批准范围，
  且模型省略日期参数时仍默认使用该范围；模糊表达锁回选定范围，其他明确的
  模型解析日期仍须成对且受 owner/group、调用数和页大小限制。它用合法
  NDJSON、按完整转义 envelope 计量的派生摘要、固定日报头和 crawl-gap
  警告约束证据链。

## 1. 接口边界

代码里存在四类不同边界，不能混为一个“REST API”：

| 边界 | 路径 | 鉴权 | 是否进入 AI OpenAPI/MCP |
|---|---|---|---|
| AI/query API | `/api/v1/*` | 始终强制 Bearer API Token | 22 个未 `hide` 的操作进入：18 个查询（`api:read`）+ 4 个写操作（`api:write`） |
| 注册/登录 API | `/api/auth/*` | status/login/register 公开；me/logout/change-password 要求 `wg_session` | 否 |
| 浏览器 Viewer API | `/api/ui/*` | 注册用户的 opaque HttpOnly `wg_session` | 否；整个 namespace 隐藏 |
| 管理 API | `/api/admin/*` | 与 Viewer 相同的注册用户 Session；业务资源按当前用户隔离，`/application-users*` 额外要求 admin 角色 | 否 |
| 健康与文档 | `/health/*`、`/api/docs*` | liveness/readiness 和文档按用途开放；详细 crawler 状态在 admin | 否 |
| Viewer 实时与媒体 | `/ws`、`/api/ui/assets/proxy` | 同一用户 Session；事件/账户按 owner，媒体另有 URL/host/大小限制 | 否 |

AI 操作声明、Schema 与示例来自 `src/viewer/contracts/v1/routes.ts` 和
`resources.ts`，`src/viewer/openapi.ts` 只施加全局安全/错误/document metadata；
MCP 只读取生成文档中的 `/api/v1/*` operation。因此 onboarding 和导出 route
不会意外变成模型工具；发送操作是显式声明的写工具。

内网环境中，首个 `POST /api/auth/register` 只提交用户名/密码，由数据库行锁原子地激活首个 `admin` 并接管迁移前数据；`ADMIN_TOKEN`/`adminToken` 已从路由、配置和 Compose 删除。后续内网自助注册默认开启，可通过 `registrationEnabled=false` 关闭。服务端返回随机 opaque、`HttpOnly`、`SameSite=Lax`、`Path=/` 的 `wg_session` Cookie（HTTPS 时追加 `Secure`），数据库只保存 SHA-256 hash、过期时间和撤销状态。Viewer 不接触 `wg_ai_*` Token；AI Token 仍只在创建时显示一次。

admin 角色可通过隐藏的 `/api/admin/application-users` 管理其他
Application User：列表和创建、修改 username/role/status、重置密码、撤销全部
Browser Session。列表只暴露用户基本信息和账户/Token/规则/Session 数量，不返回
密码 hash、Session 或 AI Token secret。停用会立即撤销 Session，且 Token 认证查询要求
owner 为 active；管理员权限不会绕过 `owner_user_id` 读取该用户的私有数据。

身份入口还使用 Redis/进程内固定窗口限速：注册按 IP，登录同时按 IP 与
IP+username，改密按当前 Browser Session。未知用户名仍执行同参数的 dummy
scrypt 验证，降低用户名存在性的时序差异；登录、注册、退出、改密和管理员
用户操作写入独立安全审计。Nginx 部署只信任一层转发地址，客户端预置的
`X-Forwarded-For` 不能改写限速所见 IP；WebSocket 还要求 Origin 与代理后的
请求 origin 一致。

## 2. AI 可见的 22 个操作

| operationId | HTTP | 用途 | 分页/上限 |
|---|---|---|---|
| `listAccounts` | `GET /api/v1/accounts` | 发现账户及群/消息总数 | keyset cursor，最大 500 |
| `listGroups` | `GET /api/v1/groups` | 发现群及抓取覆盖/gap 状态 | keyset cursor，最大 1000 |
| `listGroupMembers` | `GET /api/v1/accounts/:accountId/groups/:groupId/members` | 群内已抓取用户资料 | offset，最大 2000 |
| `listUsers` | `GET /api/v1/users` | Token owner 可见域或账户/群作用域用户资料 | offset，最大 2000 |
| `getUsersBatch` | `POST /api/v1/users/batch` | 批量读取用户资料 | 1～200 个唯一 UID |
| `getUserProfile` | `GET /api/v1/users/:uid` | 单用户详情 | 单对象/404 |
| `searchMessages` | `GET /api/v1/messages` | 时间、发送者、关键词、lexical/semantic/hybrid 搜索 | REST cursor，单页最大 1000；stdio MCP chronological `raw=0` 自动聚合但受 2000 条/256 页/响应大小预算 |
| `getMessagesBatch` | `POST /api/v1/messages/batch` | 批量按复合 key 读消息 | 1～200 keys |
| `getAssetsBatch` | `POST /api/v1/assets/batch` | 批量读附件元数据 | 1～200 keys |
| `getMessageContext` | `GET /api/v1/messages/context` | 目标消息前后上下文，适合引用核验 | before/after 各最大 200 |
| `getMessageWindow` | `GET /api/v1/messages/window` | 以 message ID 向前/后取窗口 | 最大 200 |
| `findFirstMessageInRange` | `GET /api/v1/messages/jump` | 找日期范围内第一条消息 | 单 ID/null |
| `getMessageTimeline` | `GET /api/v1/messages/timeline` | 与搜索过滤一致的时间分桶 | daily/weekly/monthly |
| `getPlatformStats` | `GET /api/v1/analytics/stats` | Token owner 的归档总数 | 单对象 |
| `listUserMessageStats` | `GET /api/v1/analytics/user-messages` | 按用户消息量排名 | offset + `nextOffset`，最大 500 |
| `getKeywordStats` | `GET /api/v1/analytics/keyword-stats` | 字面量、大小写敏感关键词时序 | daily/weekly/monthly |
| `getWordCloud` | `GET /api/v1/analytics/wordcloud` | 有界词频样本 | 最多 200 词、20,000 条消息样本 |
| `marketQuote` | `GET /api/v1/market/quote` | 单个股票、XAU/USD 现货、期货合约或加密货币报价 | 单一 symbol；只读 `api:read` |
| `sendGroupMessage` | `POST /api/v1/accounts/:accountId/groups/:groupId/messages` | 向 Token owner 名下的群发送文本消息 | 写操作，需 `api:write` |
| `sendGroupImage` | `POST /api/v1/accounts/:accountId/groups/:groupId/messages/image` | 上传 base64 图片并发送到 Token owner 名下的群 | 写操作，需 `api:write`；图片 ≤ 25 MiB |
| `sendGroupVideo` | `POST /api/v1/accounts/:accountId/groups/:groupId/messages/video` | 上传 MP4 并发送到 Token owner 名下的群 | 写操作，需 `api:write`；视频 < 100 MiB 且 < 5 分钟 |
| `recallGroupMessage` | `POST /api/v1/accounts/:accountId/groups/:groupId/messages/:messageId/recall` | 撤回当前账号发送的群消息 | 写操作，需 `api:write`；微博接受后异步归档同步 |

推荐模型调用顺序仍然合理：

```text
listAccounts
  → listGroups
  → 检查 hasOpenGap/openGapCount
  → searchMessages（保持相同 filter + cursor）
  → getMessageContext（核验准备引用的消息）
  → batch tools（补用户/消息/附件，避免 N+1）
```

## 3. 设计良好的部分

### 3.1 工具发现和输入契约清晰

- 每个 AI operation 有稳定且唯一的 `operationId`，直接作为 MCP tool name。
- 所有可见操作有 summary、description、tag、参数说明和非真实示例。
- query/path/body 均使用严格 JSON Schema，`additionalProperties: false`；未知字段不会被静默忽略并扩大查询。
- `src/viewer/contracts/contracts.test.ts` 固定检查 22 个 operation、method/path
  和 operationId 唯一、成功 Schema/示例完整，并禁止 route adapter 重新内联
  URL 或 Schema。
- MCP 在本地再次用相同 schema 验证参数（`src/mcp/openapi-tools.ts:336-408`），不是把任意模型输入直接拼到 URL。
- 路径 placeholder、`$ref`、参数覆盖、扁平字段碰撞和危险 dot segment 都在 catalog 构建或执行前拒绝。
- `marketQuote` 只接受一个有界 symbol；gold 只归一到 XAU/USD 现货，future 要求带月份和到期年份的合约符号；Provider/API Key 管理由隐藏 admin API 负责，响应仅返回脱敏 hint。
- Twelve Data 使用 `Authorization: apikey`，Massive 使用 `Authorization: Bearer`，Binance 只读 ticker 不要求 key；上游错误不会把原文或 key 回显给浏览器/模型。

### 3.2 分页和作用域基本正确

- account/group/message 使用 opaque keyset cursor；cursor 带 filter key，改变账户、群、日期、搜索模式、排序后继续使用会返回 `INVALID_CURSOR`，不会静默返回错误页面。
- message cursor 包含时间、完整 message ID、accountId、groupId 和 relevance/embedding model 信息，处理了跨账户/群重复 ID、前导零和超长数值 ID；v2 filter key 直接绑定 `YYYY-MM-DD`，示例不依赖部署时区，同时兼容既有 v1 epoch filter key。
- `groupId` 需要与 `accountId` 配对；所有 account-scoped AI 查询都拒绝单独的 `groupId`。
- batch 输入使用复合 key，并显式返回 `missing`/`missingUids`，适合模型可靠地判断缺失而不是从数组长度猜测。

### 3.3 搜索和数据完整性元数据适合模型

- 日期按配置 IANA 时区解释，非法日期和反向范围显式返回 `INVALID_DATE`/`INVALID_RANGE`。
- lexical/semantic/hybrid 组合有严格参数关系；relevance 必须带 `q`，semantic/hybrid 必须 `sort=relevance`。
- `q` 使用共享的布尔表达式解析器，支持普通词、引号短语、`from:`/`msgtype:`、
  `AND`/`OR`/`NOT`（或 `&&`/`||`/`!`）、括号和隐式 AND；`\"` 是短语内字面引号
  的唯一转义。完整语法和 Viewer 高亮投影规则见
  [消息搜索语法](SEARCH_SYNTAX.md)。
- 搜索响应的 `search.highlights` 只返回 `content`、`senderName`、`senderUid` 的
  原始 UTF-16 偏移；负向分支不高亮，OR 只高亮命中分支，`msgtype:` 名称不会被
  当作正文词高亮。前端据此安全渲染 `<mark>`，不接受后端 HTML。
- 语义服务第一次失败会明确返回 lexical fallback metadata；已有 semantic cursor 时不会偷偷换排序，而是 503 `SEMANTIC_SEARCH_UNAVAILABLE`。
- 群响应暴露 `hasOpenGap`/`openGapCount`，模型在汇总前可以判断归档是否完整。
- word cloud 明确返回 sample size、limit 和 `truncated`，不会把抽样误报为全量。

### 3.4 错误和执行边界可靠

- AI route 由 OpenAPI 全局适配器自动补齐 400/401/403/500 Schema 和示例；
  operation-specific 404/成功示例与对应 Contract 放在一起。
- 未处理的服务端错误统一为 `INTERNAL_ERROR`，不把 SQL、连接串或 stack 返回给客户端。
- MCP 只保留合法机器错误码，丢弃代理 HTML/上游详情（`src/mcp/http-tools.ts:136-150`）。
- MCP 对每个完整响应流维持 deadline，并对自动分页的整次工具调用维持端到端
  deadline；同时按声明和实际字节数限制响应（`src/mcp/bounded-fetch.ts:37-120`、
  `src/mcp/http-tools.ts`）。
- `api:read` 与 `api:write` 分开；三个批量读取虽使用 POST，但显式配置为 read scope。
- Token 只存 hash，raw secret 只显示一次；请求状态、耗时、operationId、account/group 和 error code 有审计。
- 运行服务使用结构化 Pino 日志；搜索校验只记录 endpoint、查询长度和失败类别，
  语义/行情/轮询失败只记录资源标识、错误类型和计数，不记录查询正文、消息内容、
  Token、Cookie 或 Provider 密钥。字段和排查入口见 [运行日志与可观测性](OBSERVABILITY.md)。

## 4. 本次确认并修复的功能缺陷

### 已修复：`listGroupMembers.total` 与实际可返回集合不一致

**原行为**：成员数组来自 `listUserProfiles()`，它只返回已经存在 `user_profiles` 的成员；`total` 却来自 `getGroupMemberCount()`，统计所有 `group_members`，包括尚未抓到 profile 的 UID。模型按 `total` 翻页时会等待永远不可能出现在该接口中的行。

- 列表的真实集合：`src/db/repo/users.ts:125-145`，`group_members INNER JOIN user_profiles`。
- 旧计数集合：`src/db/repo/users.ts:159-165`，只计 `group_members`。
- 修复：`src/viewer/routes/v1.ts:592-600` 改用 `countUserProfiles({ accountId, groupId })`，使 `members` 和 `total` 处于同一结果域。
- 回归测试：`src/viewer/routes/api.test.ts` 新增“一个有 profile、一个未抓 profile”的用例，确认返回一行且 `total=1`。

该修改不改变 response shape，只修正计数语义。

### 已修复：AI 账户 DTO 不再暴露 worker/profile 内部字段

`listAccounts` 的公开 schema、运行响应和 OpenAPI 示例现在只返回模型发现与
选择账户需要的字段；`configId` 和容器内 `profileDir` 只保留在隐藏的管理
`ManagedApiAccount` DTO。Viewer 的 `/api/ui/accounts` 同样使用公开 DTO，管理
后台的 `/api/admin/accounts` 使用管理 DTO，因此没有把内部路径重新带回 AI
OpenAPI/MCP。

## 5. 已解决的高优先级鉴权问题

### 已解决：外部 AI 凭据与统一注册用户 Session 各司其职

- `src/viewer/api-token-auth.ts` 删除 `required` 旁路；所有 `/api/v1/*` 请求即使 route 不存在，也先要求 Bearer API Token，避免部署配置误把 AI 数据公开。
- 删除 `apiTokenRequired`/`API_TOKEN_REQUIRED` 配置、示例和 Compose 注入，运行时不再有“声明了 Bearer、实际匿名放行”的模式。
- `src/viewer/routes/v1.ts` 只保留一套查询实现，由 `src/viewer/routes/api.ts` 注册到两个 namespace：外部 `/api/v1` 与隐藏的 `/api/ui`。消息写操作（文本 `sendGroupMessage`、图片 `sendGroupImage`、视频 `sendGroupVideo`、撤回 `recallGroupMessage`）注册在两个 namespace，外部调用要求 Token 具备 `api:write` scope 且目标 account 属于 Token 所有者。微博接受发送或撤回后 HTTP 请求立即完成；后台 `sync-latest` 持久化后再广播刷新事件。
- 新增 `app_users`、`user_sessions`、异步 scrypt 密码 hash 和 opaque Session；`/api/ui/*`、`/api/admin/*` 与 `/ws` 解析同一 Application User。
- 首个注册用户固定为 `admin`，接管迁移前数据；后续注册默认 `user`，由 `registrationEnabled` 控制。
- Viewer/Admin 共享 AuthGate，支持 setup、注册、登录、退出和 Session 恢复；密码与 Session token 均不进入 localStorage。
- admin-only 注册用户路由在 Session 身份之上再校验角色；管理员可停用/恢复、重置密码或撤销他人 Session，但不能通过此表单修改自己。
- 用户可在账户安全页验证当前密码后自助改密；当前 Session 保留，其他 Session 原子撤销。admin 可查看最近安全审计，历史过期/撤销 Session 每日清理。

AI Token 与 browser session 仍然是两种凭据，但都映射到同一个 owner identity：前者用于模型调用和逐请求审计，后者用于 Viewer/管理操作。`/api/v1` 不接受浏览器 Cookie，`/api/ui` 不要求前端持有 `wg_ai_*`。

### 已解决：多用户数据隔离不是 route-only 检查

- `accounts.owner_user_id` 是消息、群、用户资料、history job 和 crawler 状态的根作用域；无 `accountId` 的全局搜索/统计也通过 owned-account 子查询过滤。
- API Token、onboarding、Telegram/Discord channel、target、grant、auth code、rule、push job 和 activity log 直接带 owner。
- 数字 ID 的 get/update/delete 在 repository WHERE 中同时匹配 owner；批量 message/asset keys 和 user UID 也按 owner 可见域过滤。
- matcher 分页读完全部 enabled rules，再按 alert account owner 匹配；push job/activity 继承 rule owner，不会因 5000 条全局上限使较旧 owner 规则永久失效。
- WebSocket 广播在发送前解析 account owner，并批量复验连接对应的 Session hash；已退出/过期连接会被关闭。asset cache key 加入 account namespace。
- `src/viewer/tenant-isolation.test.ts` 用两个真实用户、两个 Session 和两个 API Token 验证账户、消息、用户、任务、onboarding、Token、通知资源、matcher 与 WebSocket 隔离。

### 已解决：历史任务与媒体不再留在匿名 namespace

- Viewer 的有界一页历史请求迁到 `POST /api/ui/history/jobs`，active/detail 同样位于 `/api/ui/history/jobs/*`。
- deep backfill、cancel、pause、resume、retry 迁到 `/api/admin/history/jobs/*`。
- 旧 `/api/history/*` 路径全部移除并由契约测试确认返回 404。
- 媒体代理从 `/api/assets/proxy` 迁到 `/api/ui/assets/proxy`，旧路径返回 404。
- onboarding 与 export 的隐藏 `/api/v1` mirrors 被删除，只保留 `/api/admin` 实现；外部 v1 namespace 注册 18 个只读查询 + 4 个显式写操作（发送文本/图片/视频和撤回，均需 `api:write`）。

## 6. 中优先级改进建议

### P2：成员/用户 offset 分页缺少明确 `nextOffset`，且排序字段会变化

`listGroupMembers` 和 `listUsers` 返回 `{rows,total}`，要求模型自己计算 `offset + rows.length`。底层按 membership lastSeen/profile updatedAt 排序（`src/db/repo/users.ts:125-145`）；同步资料时排序可能改变，offset 页可能重复或跳过。

建议：

- 短期给两者增加 `nextOffset`；
- v2 改为 keyset cursor，并把账户/群 filter 固定进 cursor；
- 若继续 offset，文档说明它是“当前数据快照下的确定顺序”，不要称为跨更新稳定。

### P2：部分 analytics 请求在计算成本上不是严格有界

OpenAPI tag 把 analytics 描述为 bounded，但：

- timeline 可不带账户、群和日期，对全部消息分桶（`src/db/repo/messages.ts:1014-1038`）；
- keyword stats 没有 from/to，可能对全部消息执行 leading-wildcard `LIKE`（`src/db/repo/keywords.ts:10-35`）；
- API 层没有 per-token rate limit、并发上限或 query cost budget。

结果数组有自然边界，但数据库扫描成本没有严格边界。建议至少增加可选/推荐日期范围、最大跨度、per-token rate limit 和慢查询指标；大库环境可要求 accountId 或时间窗口。

### P2（已缓解）：高上限 + `raw` 可能超过 MCP 默认 4 MiB

`searchMessages` 最多 1000 条且可 `raw=1`；message batch 最多 200 条且可带 raw。MCP 会安全地返回 `UPSTREAM_RESPONSE_TOO_LARGE`，不会内存失控，但模型可能在合法参数下稳定失败。

tool description 和 MCP initialize instructions 已推荐 search limit 不超过 100、
默认 `raw=0`，并只对少量已知 key 使用 raw；适配器仍以
`UPSTREAM_RESPONSE_TOO_LARGE` fail closed。硬 schema maximum 未降低，因此这项
仍保留为部署容量风险，而不再是缺少调用指引的问题。

## 7. HTTP/REST 语义评价

总体合理：

- 资源读取用 GET；复杂复合 key batch 用 POST，但明确 read scope，避免超长 query string。
- 查询操作只读；四个显式写操作（`sendGroupMessage`/`sendGroupImage`/`sendGroupVideo`/`recallGroupMessage`）要求 `api:write`，MCP annotations 对写操作声明 `readOnlyHint=false`/`idempotentHint=false`。
- 404 用于单资源不存在；列表不存在返回空列表，语义一致。
- 日期是明确的 inclusive calendar day；排序、fallback、truncation、missing keys 都在 envelope 中，不依赖 HTTP header 猜测。
- error envelope `{code,error}` 适合模型分支。

可改进之处：成员/用户 keyset、内部 DTO 字段和 analytics cost，均更适合放到 v2。

## 8. 功能验证结果

### 8.1 源码/契约测试

本次鉴权拆分已执行 focused REST/OpenAPI/MCP suite：

- viewer API/OpenAPI：通过（含成员 total、UID lease 与 purge tombstone 回归）；
- auth/session/tenant 聚焦套件：通过（首位管理员、后续注册、重名 409、
  Session 过期/撤销、crawler status 和两用户隔离）；
- session/auth boundary：覆盖 v1/UI/admin/WS、旧 namespace 和 OpenAPI 隔离；
- two-user tenant isolation：覆盖 AI Token、账户/消息/用户、history/onboarding、通知资源、rule source account、matcher 和 WebSocket；
- MCP HTTP/catalog/server/stdio：通过。
- 自动 chronological `searchMessages` 跨 100 条边界聚合、消息预算 partial 状态和
  relevance page-only 分支：通过；分页聚合共享端到端 deadline。

覆盖内容包括 22 tools 编译、strict input/output schema、Token 生命周期、稳定错误、
resource-specific cursor、搜索、semantic fallback、batch、日期/时区、word cloud、
OpenAPI `$ref`、URL 安全、response deadline/size、initialize instructions 和真实
stdio MCP 调用。

多用户改造全量验证：

- `npm run typecheck`：通过；
- `npm test`：655 passed；
- `npm run build`：通过；
- `npm run test:frontend`：60 passed；
- `npm run db:check`：通过，共 41 个迁移，最新为 `0040_robust_magik`；
- `git diff --check`：通过。

### 8.2 当前运行探针

2026-07-31 经 Nginx HTTPS 入口对当前 Compose 服务执行只读检查：

- `/api/docs/json`：HTTP 200；该次 2026-07-31 探针记录了当时的 18 个 operation，
  随后的行情、视频发送和撤回能力已纳入当前 22 个 operation 契约；
- `/api/v1/accounts` 无 Token：HTTP 401 `API_TOKEN_REQUIRED`；
- `/health/ready`：HTTP 200 `{"ok":true}`；
- Viewer `/` 与管理后台 `/admin.html`：HTTP 200。

这与 Fastify injection、OpenAPI/MCP 编译和双用户隔离测试的边界一致：内置
Viewer 不再调用外部 AI namespace，外部 AI namespace 也不存在匿名旁路。

## 9. 最终建议优先级

1. 成员/用户改为 cursor pagination，并补明确 `nextOffset` 过渡字段。
2. 给 analytics 增加 query cost/per-token rate limits 和更明确的模型推荐 limit。
3. 在现有显式 logout、改密撤销和数据库 Session 撤销基础上，增加会话列表与“退出所有设备”。
