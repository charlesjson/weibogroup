# Go Viewer 3c：入口、验证与切回

## 原评审八项修复（从 b44598f 接续）

本节覆盖初版说明中相应旧行为。修复 base 为 `b44598fbf39e418c2b70c4ccdd34ae5b5df9e207`，行为对照仍是 `4562a69811a357ccfaeed47022d85ceba522f381`，整批应用回退点仍是 `334a6b04846fd13d7e1b17481ac71401f06cd361`。本轮实现树和最终实绩在 task.md 记录，证据为 `/tmp/wg-3c-r1/`。 完整普通/race 契约在 `5f2fbe5` 固定二进制各 18/18；最终实现 `b1f83d6da0ddb8addc129bed93fa028ccf01aaf1` 仅将正则改为直接构造，相关普通/race 对照各 3/3、目标 Go 普通/race/vet 通过。PR2 storage 5/5、PR3a ports 20/20、E2E 40/40。配置入口矩阵超过原父时限，保留失败并用不修改断言/超时的 CLI 尾部补跑覆盖全部 39 场景，详情见 task.md 和 coverage JSON，不声称单轮全文件通过。

1. **不能让第一次带键发送进入无幂等协议的旧写者。** 公开代理先用与 ReverseProxy 相同的 `SetURL` 计算实际转发地址，再判断普通发送路由（包括上游 base path）。所有转发到旧端的带键发送均明确返回 `503 LEGACY_KEYED_SEND_UNAVAILABLE` / `X-Send-State: not-accepted`，不要求回执表已有该键；既无回执，也无上游调用。前端将此情况标为可重试的未受理失败。真实浏览器覆盖 legacy → 同键重试 → 混合模式重启 → 原生 Go 同键成功一次 → 新键的新消息；原有无键旧协议不因此获得幂等保证。
2. **八个 token 入口补齐。** `GET /api/v1/notification-targets`；`GET/POST /api/v1/monitor-rules`；`GET/PATCH/DELETE /api/v1/monitor-rules/{id}`；`GET .../{id}/hits`、`GET .../{id}/push-jobs` 均原生。保留 api:read/api:write、属主 404、分页、201 创建、字段白名单和已有删除/FK结果。详情和分页不泄露 owner/createdBy、原始投递体、错误或 claim token。外部严格规则验证使用固定版本的纯 Go [Goja RegExp 构造器](https://github.com/dop251/goja)，只传入模式值、仅编译不执行匹配，保留 Go 1.25 和无 Node 原生运行边界；测试包含 lookbehind 和 Unicode 分隔符。当前清单为 **55 个 method/path**，测试移开旧上游逐个确认归属。
3. **明确零外发的本地失败不留下 unknown。** Cookie 前置检查在持久受理之前；已受理后但尚未开始任何提供方请求的本地失败记为 `not-sent`。同键、同载荷可用条件更新重新受理，且不进入 handoff 的未结算门槛；任何可能已到达提供方的失败仍保持 unknown。验证缺 Cookie 时计数和未结算回执均为零，补齐后同键只成功一次。
4. **成功回执先于账号当前状态重放。** 先校验请求方身份/范围、键、操作和载荷摘要，读取其自己的成功回执；账号归档后仍返回原响应，既不读新 Cookie，也不外发。不同载荷 409、他人 404；新键发送仍检查账号当前归档状态。
5. **恢复 collector 的外部请求预算。** 每次真正调用提供方前，按账号 `config_id || account_id` 原 worker key 原子增加 `external_requests_pending`，涵盖握手、文本、上传预检、图片、每个 MP4 分片和撤回；重放和本地未受理不增加。真实回环次数与 PG 累计逐项相符；固定旧 collector repo 消费计数后交原 governor，验证 requestsLastMin、预算等待和第二次消费为零。
6. **导出进度增加持久跨进程接口，不迁移执行。** TS `ExportJobs` 在原子写入原 metadata 时保存有界 `realtimeTransitions`，提交后才更新内存轨迹和广播，公开 DTO 不含该字段。原生 `jobs=1` 从共享 metadata 读取已提交 queued/running/ready，按属主及当前账号归属过滤；重连只回放当前状态，旧端清理后不再发送。默认目录同旧服务的 `data/exports`，不同 cwd 使用 `-legacy-export-dir` 指向同一个可信共享目录。完整阶段轨迹要求 TS writer 带本轮这一个持久化适配；未经适配的 4562a69 或历史无轨迹文件只能提供当前状态，不能凭空补历史阶段。测试先以冻结旧端取得真实 CSV/WS 对照，再只为同一旧执行器安装该适配，通过混合入口创建 CSV，核字节、两边帧、双属主、重连和过期清理。Go 不领取或执行导出任务，3d 仍负责执行迁移。
7. **共享缓存写入协议。** 原生读取仍以 PG 为准；刷新/永久化写入先失效原 Redis `proxy_cache:<account>:<url>`，再提交 PG，再写兼容 `{ct,d,p}` 与一小时 TTL。PG 保留永久头像标志。配置共享 Redis 时，不能先失效旧 L1 的写入返回 503 且不改 PG，不能声称刷新成功；Redis 不可用时这一写入可用性边界是明确的。验证旧端缓存红图 → Go 刷新蓝图 → 重启旧端仍读蓝图，另一账号仍读红图，源站总调用三次，PG/Redis 字节均匹配。
8. **0090 断言补齐，不改旧账本。** PR2 storage/config-entry/worker-startup/migrate-signal 和 PR3a ports 更新实际总数为 91。仍独立核前 89 条原冻结摘要和时间，再核第 90 条 0089 的固定哈希/时间，最后单独核第 91 条 0090；没有改历史 SQL 或扩大冻结前缀来掩盖变更。PR2 storage 与 PR3a ports 分别独立执行，并覆盖并发/重复开库和旧端接回。

未来归属明确保留：渠道凭据、白名单、授权码、通知统计/诊断归 Viewer 通知管理补充切片，read-post 归 Viewer 引用读取补充切片，须在退役 TS 前另行排期验收；不由 3d 导出/AI 执行迁移隐式接管，也不计入本批原生清单。

配置矩阵尾部复跑可按已通过名单构造 `--test-skip-pattern`：本轮排除的 26 个场景保存在 `/tmp/wg-3c-r1/config-entry-excluded.json`，对应普通 Node CLI 筛选，不改变测试实现。根 typecheck 仍只有已独立确认的三处 3b ES2023 lib 诊断；兼容 lib 和两份前端 tsconfig 通过。

复跑新增回归：`contracts/pr3c/review-send.test.ts`、`monitor.test.ts`、`cache-handoff.test.ts`、`export-progress.test.ts` 和扩充后的 `media.test.ts`；完整 3c 命令仍适用。缓存测试要求专用 Redis；普通/race 并行时分别使用独立 Redis DB，避免认证限流和缓存夹具互扰。旧冻结二进制上的失败日志为 send-red、monitor-red、cache-red、export-red；最终日志和固定二进制以 task.md 为准。

回退本轮修复时仍应保留新的公开入口拒绝策略，或先关闭所有带键发送，不能直接撤回到 b44598f 的“只拦已存在键”代理。TS metadata 新字段是兼容增量，不删除回执、缓存或任务文件；执行仍归 TS，Go 只观察状态。3d 尚未启动，现有本机部署没有变更。

---

以下保留初次 3c 交付记录，已被上面的修复覆盖之处不再作为当前行为承诺。

本批接续已放行的 3b；固定 base/代码回退点为 `334a6b04846fd13d7e1b17481ac71401f06cd361`，旧端行为对照为 `4562a69811a357ccfaeed47022d85ceba522f381`。只准备供同一 PR 独立评审的切片，没有切换本机部署，也没有开始 3d。

## 实际原生入口

完整的 **47 个 method/path** 见 [native-routes.json](../contracts/pr3c/native-routes.json)。[清单契约](../contracts/pr3c/native-routes.test.ts) 使用真实 Go 进程及返回 418 的旧端边界，逐个证明这些入口由 Go 鉴权，未选入口才到旧端。GET 的普通 HEAD 兼容沿用 Go 路由器；WS 清单表示 GET upgrade。

| 路由组 | 原生范围 | 旧端链与权限/参数 |
| --- | --- | --- |
| `chat-write` | UI/v1 发文本、base64 图片、multipart MP4、撤回，共 8 个 POST | `routes/query-send.ts` → `services/weibo/client.ts`。浏览器 session；v1 要 `api:write`。先核账号属主，跨属主 404；保持图片 25 MiB、视频 100 MiB、视频时长小于 300 秒及原请求 schema。上游接受后，既有 `sync-latest` 命令交 collector 补读。 |
| `read-state` | UI/v1 `POST .../read-position` | `routes/query-accounts.ts` → `GroupsRepo.markRead/readState`。属主与消息可见性在 SQL 内检查；按时间、精确 MID 单调推进；不存在/他人消息 404。 |
| `history-control` | 创建 manual/backfill、pause/resume/cancel/retry、profile-sync，以及管理端历史列表，共 15 个入口 | `routes/history.ts`、`routes/collection.ts`、`HistoryJobService` → `GroupsRepo`。保留 count 1–50、pages 1–5、间隔 1–3600 秒、时长 0–10080 分钟；UI 返回 `ok/job`，v1 返回公开 `job` 投影；属主 404、状态冲突 409。 |
| `notification-rules` | 列表、创建、修改、删除、批量 enable/disable/delete、导入预检/应用、hits | `routes/notify.ts` → `rule-intake` / `rule-import` / `RulesRepo`。`/api/admin` 在这些旧入口中表示用户管理界面，并不额外要求 admin 角色；仍按 session 属主隔离。验证目标平台/渠道与来源账号；保留多目标 ID、模板、策略与排序；导入写入使用一个事务。 |
| `notification-targets` | 列表、upsert、修改、删除、文本目标解析 | `routes/notify.ts` → `TargetsRepo`。核渠道属主；保留 Telegram/Discord 目标解析与可选 Telegram 元数据获取。实际推送仍由原 matcher/通知 worker 的队列承担。 |
| `message-management` | 软删、回收站列表、恢复、永久清理 | `routes/admin.ts` → `MessagesRepo`。保留 keys 与 account scope 的互斥校验；属主条件在更新/删除内，清理资产与消息在一个事务内。 |
| `media` | `GET /api/ui/assets/proxy`、`GET /api/ui/assets/video`、`GET /api/v1/messages/image`、`GET /api/ui/emojis/{filename}` | `routes/assets.ts`、`routes/images.ts`、`routes/emojis.ts` → asset-proxy / asset-cache / video-resolver / amr-transcoder。先核账号属主，再校验上游；媒体代理和解析是原生，音频仅 AMR → MP3。旧端没有通用图片/视频格式转码入口。 |
| `realtime` | 浏览器 `/ws` 与 token `/api/v1/chat/ws` | `ws/routes.ts` / `ws/realtime.ts`。浏览器要求 session 和真实同源 Origin；token 要 `api:read`，收到客户端消息关闭 1008。保留 ready、live、群窗口、历史/任务进度、凭据失效、关闭行为。 |

归属没有覆盖 3b：账号 CRUD、群跟踪/排序、onboarding、修复 FID 命令、crawler status 和 `/api/v1/collection/status` 仍属于 `account-management`；`history` 仍是 3a 的既有只读历史路由。权限/字段按固定旧树读取，可用 `git show 4562a698:<上表 src/viewer/... 路径>` 复核。

渠道凭据管理、白名单/授权码、通知统计/诊断、read-post 等未列入口仍转发旧端，不计为本批原生；这些剩余入口不能因为经过 Go 代理就被视为已完成迁移。3d 的导出、AI、语义调度同样保持旧端；Go WS 读取既有 AI 进度不等于 Go 接管 AI 执行。

## 写入、事件和资源边界

新增兼容迁移 `0090_viewer_send_receipts`，保留 0000–0089 的 SQL、哈希与账本次序。旧 TS 可继续打开升级后的库。回执不依赖账号级联删除，记录属主、请求键、账号/群、操作、请求摘要、状态和响应，不保存上传内容或 Cookie。

- 浏览器发件箱为每个条目生成稳定 `Idempotency-Key`，重试复用原键。相同键、相同内容的成功请求返回保存的响应；不同内容返回 409；`accepted/unknown` 返回 503，绝不再次调用提供方。无键的独立请求仍是独立发送，不能据内容相同推断重复。
- Go 先提交受理记录，再执行原微博握手、上传/发送或撤回。发送执行仍在 Viewer，发送后的读取交既有 collector 队列；没有另起一个竞争微博写者的后台队列。上游失败沿用首次 500 错误体，并保存 unknown；中断/失去回执提交同样不得视为“未投递”。
- 成功回执和 `sync-latest` 入队一起提交；旧的到期命令先按原语义标 expired，再利用原活动命令唯一索引合并。命令 TTL 默认 5 秒，遵从 `CRAWL_COMMAND_WAIT_TIMEOUT_MS`；测试的冷启动竞争 worker 用 30 秒 TTL，并单独验证已到期命令没有上游调用。
- 常规提供方请求默认 30 秒并遵从 `WEIBO_REQUEST_TIMEOUT_MS`；上传请求 60 秒。WebIM 复用已有嵌入 CA，并保持该额外信任只作用于 WebIM 主机。Go 对一个已受理发送另设 3 分钟总生命周期和两个并发槽，这是本批新增资源上限；超出后保留 unknown，不自动重放。
- 已读和历史控制在提交之后通过有界 Redis publisher 发提示，支持“Go 写、旧 WS 读”的分组交接；Go WS 始终做 PG 对账，并比较有限末尾 21 条消息及附件的内容签名，避免同 MID 撤回/附件修复被提示去重误丢。Redis 中断不进入业务事务、不触发业务重试；重复普通提示不重复发送同一 PG 状态。跨进程低延迟提示要求 Redis；原生 WS 在无 Redis 时继续 PG 对账。
- 原生 WS 每连接串行写帧、两秒写截止、30 秒 ping/60 秒读截止；慢消费者终止后释放 writer。停机先关闭 HTTP 准入/监听与 keep-alive，再并行关闭 WS（1001），随后等待已受理 HTTP 完成。`http.Server.Shutdown` 不负责 hijacked WS，故不能省略显式关闭。
- 代理保持允许主机、重定向重验、60 秒读取、200 MiB、10 个 fetch 槽和 30 秒排队期限。PG `proxy_cache` 沿用账号命名空间、图片键、七天 TTL、永久头像与每日清理；原生缓存没有实现 Redis L1，跨服务共享的是原 PG 缓存。冷响应保留 Range/Content-Range；热图片缓存如旧端一样忽略 Range 返回完整 200。
- 外部图片入口只按精确归档键解析来源，拒绝他人/已删除资产和调用方 URL，限制 20 MiB，核 raster magic 与 Content-Type，并保留 selector binding、SHA-256、图片数量与 preview 响应头。表情只访问固定 Sina 表情 CDN，2 MiB/15 秒，按 filename 合并并发请求并写入原持久表。
- AMR 输入 16 MiB、MP3 输出 32 MiB、两个转换槽、30 秒 ffmpeg 截止；先核 magic，再运行无 shell 的子进程。视频缺元数据时使用私有临时文件与有界 ffprobe，结束删除文件；显式合法元数据保留旧快路径。测试提供方没有真实外发。

## 独立复跑

要求 Go、Node/npm、Docker（只用于独立 PG16/pgvector 与 Redis）、ffmpeg/ffprobe、OpenSSL、Chromium。PG 用户须可建库；每个契约自动创建/销毁独立数据库，不能给它生产连接。先自行提供隔离实例的环境变量：

```sh
export WEIBO_CHAT_TEST_DATABASE_URL='postgres://postgres@127.0.0.1:独立端口/postgres'
export WEIBO_CHAT_TEST_REDIS_URL='redis://127.0.0.1:独立端口'
npm run build:viewer:go
node --import tsx --test --test-concurrency=1 'contracts/pr3c/*.test.ts'
go test ./internal/viewer ./internal/realtime ./cmd/weibogroup-viewer
go test -race ./internal/viewer ./internal/realtime ./cmd/weibogroup-viewer
go build -race -trimpath -o /tmp/viewer-3c-race ./cmd/weibogroup-viewer
WEIBO_CHAT_TEST_VIEWER_BIN=/tmp/viewer-3c-race node --import tsx --test --test-concurrency=1 'contracts/pr3c/*.test.ts'
node --import tsx --test --test-concurrency=1 'contracts/*.test.ts'
node --import tsx --test --test-concurrency=1 'contracts/pr3b/*.test.ts'
./node_modules/.bin/playwright test --config playwright.loopback.config.ts frontend/e2e/outbox.spec.ts frontend/e2e/composer.spec.ts frontend/e2e/message-media.spec.ts frontend/e2e/notify-center.spec.ts
```

`media.test.ts` 使用固定旧 TS、真实 Go HTTP、回环 TLS 提供方和真实 MP4/AMR/PNG，覆盖图片冷热/刷新、精确归档图片的属主/软删/绑定头/超限、表情持久缓存及并发合并、视频 Range、视频元数据回退、ffmpeg 音频、发送/撤回、同键重试、客户端断连、SIGTERM、上游受理后 SIGKILL、重启及旧端守卫。两个旧 collector 竞争时断言一 processed/一 idle、一次补读；到期命令两 idle、零补读。实际 Chromium 通过动态 HTTPS 入口加载构建后的页面，完成发件箱发送、合成入库回声的精确 MID 对账、未知发送同键重试不再外发、WSS ready/帧和消息图片加载；没有改写浏览器 Origin。设置 `WEIBO_3C_EVIDENCE_DIR` 可保留截图。

`notify.test.ts` 另行构建并运行当前 matcher 和通知 worker。Go HTTP 建立的规则触发一次合成投递；重新标记同一 alert event 待处理后，仍为一条 push job、一次实际发送。`realtime.test.ts` 用可断开的 TCP relay 切断并恢复 Redis，验证 PG 继续推帧、重新订阅、两个属主、凭据撤销、同端口重连旧 WS，以及 Go 已读/历史控制事件传入旧 WS。

## 交接和回退

本批不改发行默认路由组。已有 `compose.viewer-native.yaml` 仍是 3b 的准备配置；本批没有把它伪称为已部署的 3c 配置。完整浏览器实验使用显式 `-legacy-url`，保证未迁移路由还有唯一旧处理者。新增组由 `-groups` 独立选择，禁止 shadow 选择有副作用的组。

1. 记录当前 binary、路由组、旧端地址、PG/Redis/缓存目录及可见入口。旧端必须私有，不能另开公开写口。3c 组没有与 3b 重复注册同一 method/path。
2. 停新准入与 WS；等待进程的正常 SIGTERM 排空。不得以固定超时后的强杀冒充排空成功。保留 collector/通知 worker，让已经提交的命令/投递按原 claim 与唯一槽结算；逐组切换可以只改变路由选择，数据库和队列继续共用。
3. 核查 `viewer_send_receipts` 的 `accepted/unknown` 和 `crawl_commands` 的 pending/running。请求超时、命令到期或进程重启均不能证明提供方没有接受发送。只读对账示例：

```sql
select owner_user_id, request_key, account_id, group_id, operation,
       state, created_at, updated_at, result
from viewer_send_receipts
where state in ('accepted', 'unknown') order by created_at;
select id, account_id, group_id, kind, status, expires_at
from crawl_commands where status in ('pending', 'running') order by id;
```

4. 对结果未知发送保留回执和原请求键，依据提供方历史与持久结果人工核对；本批没有自动判定“未投递”的工具，也没有将超时重置成可重试的路径。不要删除回执或换新键盲发。
5. 新守卫在 `legacy`/未选 chat-write 时，会阻止任何已由 Go 受理键落入没有幂等协议的旧端。`-handoff-status` 的 `sendUnsettled` 同时计入原 `unsettled`，所以现有 preflight/final 门槛会阻止未结算发送的完整交接。保留该守卫时可验证旧路由和客户端重连；直接把全部二进制替换成 base 会失去新回执保护，不能绕开对账步骤。
6. 0090 是增量，不需要为切回删除表/回滚数据库。3b 的已审 Compose 流程仍要求它自己规定的入口隔离、镜像/数据库终检和原生准备条件；不要把这里的局部分组实验当成 6b 的本机发布许可。

## 本轮实绩与边界

最终实现/验证树为 `13bbb1bd52dc10cd10888b87f22ec76c7fc624f6`，之后仅补交付文档；普通/race 11/11、最终固定二进制 3b 回归 70/70，详细版本与其他验证见 task.md 的 3c 节；证据目录为 `/tmp/wg-3c-evidence/`。常规根 `npm run typecheck` 仍受既有 `contracts/pr3b/docker/handback.test.ts` 三处 `Promise.withResolvers` 与 ES2023 lib 不匹配影响；未偷偷改编译目标。以当前运行时兼容的 `tsc --noEmit --lib ES2024,DOM,DOM.Iterable` 检查整个后端/契约，另独立检查两份前端 tsconfig。

未进行真实微博/Telegram/Discord 外发、生产负载与长时间 soak、真实账号登录/扫码、设备部署或 3d 任务执行。慢消费者与进程资源截止有定向验证，不等同容量测量；媒体测试不宣称覆盖所有 CDN 格式。未知发送只能保守保留，不能提供跨提供方的 exactly-once 保证。
