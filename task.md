# Feature: Integrate 7 Weibo WebChat Capabilities (2026-12-07)

## Goal

Add DM recall, DM MP4 video sending, bilateral friends & user lookup for new DMs, conversation pinning & group notification muting, unfollowed DM block/cleanup, live single/batch message refetch & short-URL resolution, and official Weibo emoji manifest sync.

## Implementation Steps

1. [x] Add 16 `v1Contracts` and `getWeiboEmojiManifestContract` + TS route stubs in `src/viewer/contracts/v1/routes.ts`, `emojis.ts`, `contracts.test.ts`, `query-send.ts`, and `routes/emojis.ts`.
2. [x] Implement DM recall & DM MP4 video upload/send in `internal/viewer/chat_write.go` and `internal/viewer/direct_messages.go`.
3. [x] Implement `internal/viewer/webim_extras.go` and register routes in `internal/viewer/server.go` for bilateral friends, user lookup, pin/unpin, group mute get/set, DM block/unblock/public-block-all, DM destroy/public-destroy-all, live message refetch, `t.cn` short-URL resolution, and emoji sync/manifest.
4. [x] Add unit tests in `internal/viewer/chat_write_test.go` and `internal/viewer/webim_extras_test.go`; regenerate viewer docs & schema digest.
5. [x] Update `frontend/src/utils/clipboard.ts`, `weibo-emoji.ts`, `api/messages.ts`, `WeiboContentSegments.vue`, and `zh-CN.ts`/`en.ts` i18n.
6. [x] Update `Composer.vue`, `DirectMessageThread.vue`, `GroupColumn.vue`, and `ViewerApp.vue`.
7. [x] Update `frontend/e2e/support/mock-api.ts` and `frontend/e2e/composer.spec.ts`.
8. [x] Verify typecheck, `npm run build:viewer:go`, `go test ./internal/viewer/...`, `contracts.test.ts`, and Playwright E2E tests.

---

# Feature: Add File Sending (Group Chat + DM) and Clipboard File Paste Support (2026-12-07)

## Goal

Add generic file attachment sending (`media_type=5`) for both group chat (`Composer.vue`) and 1v1 direct messages (`DirectMessageThread.vue`), plus OS clipboard file paste support (pasting a copied file into the chat box attaches it for preview/sending without pasting its filename text).

## Background

- `frontend/src/viewer/Composer.vue` only supports text, images (`media_type=1`), and MP4 videos (`media_type=10`); `onPaste` only checks `image/*` and `onDrop` rejects non-image/non-MP4 files.
- `frontend/src/viewer/DirectMessageThread.vue` only supports text and images (`media_type=1`); no file upload or drag-and-drop.
- `internal/viewer/chat_write.go` handles `/messages`, `/messages/image`, `/messages/video`, `/direct-messages`, `/direct-messages/image`.
- `src/viewer/contracts/v1/routes.ts`, `src/viewer/routes/query-send.ts`, and `src/viewer/services/weibo/client.ts` define contracts and TS fallback routes.
- Weibo WebChat protocol (`dm_attachment_default` on `/webim/fileplatform/init.json`, chunked multipart upload to `/webim/uploadx.json?source=209678993&is_chunk=1`, send with `media_type=5` and `content`/`text` = filename).

## Implementation Steps

1. [x] Add `sendGroupFileContract` and `sendDirectMessageFileContract` to `src/viewer/contracts/v1/routes.ts` and update `src/viewer/contracts/contracts.test.ts`.
2. [x] Implement `uploadGroupFile`, `sendGroupFileMessage`, and routes in `src/viewer/services/weibo/client.ts` and `src/viewer/routes/query-send.ts`, plus unit tests in `src/viewer/services/weibo/client.test.ts`.
3. [x] Implement Go Viewer `/messages/file` and `/direct-messages/file` in `internal/viewer/chat_write.go` and `internal/viewer/direct_messages.go`, plus unit tests in `internal/viewer/chat_write_test.go`.
4. [x] Regenerate viewer docs and schema digest (`scripts/build-viewer-docs.cjs`).
5. [x] Update `frontend/src/utils/clipboard.ts`, `frontend/src/api/messages.ts`, `frontend/src/types.ts`, `frontend/src/composables/useOutbox.ts`, `frontend/src/viewer/MessageItem.vue`, and `zh-CN.ts`/`en.ts` i18n.
6. [x] Update `frontend/src/viewer/Composer.vue` and `frontend/src/viewer/DirectMessageThread.vue` with file picking, drag-and-drop, clipboard file paste, preview, and sending.
7. [x] Update `frontend/e2e/support/mock-api.ts`, `frontend/e2e/composer.spec.ts`, and `frontend/e2e/outbox.spec.ts`.
8. [x] Verify `npm run typecheck`, `npm run build:viewer:go`, `go test ./internal/viewer/...`, `contracts.test.ts`, `client.test.ts`, and Playwright E2E tests.

## Guardrails

- Preserve existing `input[type="file"][accept="image/*"]` and `.composer-image-preview img` selectors used by existing E2E tests.
- Reject empty (0-byte) files and directories; keep 100 MiB max file limit.
- Always call `event.preventDefault()` on paste when a file is present in `clipboardData` so dual text+file clipboard items do not leak filenames into the textarea.
- Keep `dist/viewer-docs/requests.json` and `internal/viewer/requests_digest.go` synchronized via `scripts/build-viewer-docs.cjs`.

---

# 当前计划｜除前端外，将 TypeScript 后端迁至 Go（2026-12-03）

**交付目标**　现有用户可继续登录、查询和收发消息，两个微博账号可分别续采，已排队的任务和投递可接续处理。服务端、后台维护命令和发行镜像最终均可在无 Node 环境中运行。保留 Vue/Vite 网页、桌面客户端壳和浏览器测试。下文保留获批计划及其逐批实绩。下方既有记录仍对应各自的历史版本。



## 3d Go Viewer 管理任务与分析执行迁入（2026-12-05，分支 `admin/go-backend-3d`）

固定 base `f84ed94`（来自 `admin/go-backend`）。本轮完成 PR 3d Go Viewer 管理任务、分析执行接入与共享包抽取；`read-post` 与通知管理补片按 `docs/go-viewer-3c.md` 边界未混入，历史 `drizzle-pg/` SQL 迁移未改。

- [x] 提取共享导出包 `internal/exporter`（`xlsx.go`、`messages.go`、`user.go`）与共享语义索引包 `internal/semantic`（`semantic.go`），替换 `analysisworker/` 重复实现为薄封装并移除 `analysisworker/export_xlsx.go`。
- [x] 扩展 `internal/workerconfig/application.go`（`AnalysisSocket`、`LLMConfig`、`SemanticSearchConfig`、`LLMProviderPresets`）及配置测试。
- [x] 新增 `internal/viewer/worker_rpc.go`：支持 `worker.sock` HTTP RPC（`/exports/messages`、`/exports/user`、`/semantic/*`）及 `AI_ANALYSIS_SOCKET` gRPC `Analysis.Submit` 客户端（含断线/不可用重连保护与 `503 AI_SERVICE_UNAVAILABLE` 映射），无 socket 时透明回落本地 Go 实现。
- [x] 新增 `exports`、`semantic-search`、`ai` opt-in 路由组（`internal/viewer/exports.go`、`semantic_search.go`、`llm_settings.go`、`ai.go`、`ai_scheduler.go`），覆盖异步/直出导出队列与 7 天保留期、`hnsw.iterative_scan` + RRF 混合语义检索（保留仅无 `workerRPC` 且非 `shadow` 时启动本地索引循环的单调度守卫）、管理员 LLM 设置/模型探测/连接测试与安全审计、AI 上下文/摘要/问答/Prompt 模板/定时摘要调度（30s ticker）/未读摘要与引用解析。
- [x] 更新 `scripts/build-viewer-docs.cjs`、`internal/viewer/contract.go`（支持联合类型 `type: ["string", "null"]`、`format: "uuid"`、`null`、`anyOf`）并重新生成 `dist/viewer-docs/requests.json` 与 `internal/viewer/requests_digest.go`。

验证与环境边界：
- 本机无 `psql`、`redis-server` 与 Docker 守护进程且未设置 `WEIBO_CHAT_TEST_DATABASE_URL`，涉及真实 PostgreSQL 数据库查询/CRUD/pgvector HNSW/AISummaryScheduler 事务及 Docker Compose/Playwright 浏览器 E2E 未在本轮执行，相关集成用例按 `WEIBO_CHAT_TEST_DATABASE_URL` 条件跳过。
- 已在本轮通过（`exit 0`）：`go build ./...`、`go vet ./...`、`npm run build:viewer:go`（生成 `dist/viewer-docs` 与 `dist/bin/weibogroup-viewer`）、`npx tsc -p frontend/tsconfig.json --noEmit`、`go test -count=1 ./internal/... ./analysisworker/... ./collectorapi/... ./cmd/...`（含新建单测：`internal/exporter/export_test.go`、`internal/viewer/exports_test.go`、`internal/viewer/semantic_search_test.go`、`internal/viewer/llm_settings_test.go`、`internal/viewer/ai_test.go`，覆盖真实 Unix socket `worker.sock` / gRPC `AnalysisServer`、`httptest` 三协议模型/超时模拟、`exportJobManager` 队列恢复与清理、单调度守卫、合同校验与路由全量注册）以及 `go test -race -count=1 ./internal/... ./analysisworker/... ./cmd/...`。

---

## 3c 事项 42：五项中断恢复反例（2026-12-05，待同一评审）

固定 base `a100d98df523f3ddc5a3d652831f19f6f948d4dc`，实现从 d2215c9、fb20fef 到 d9cac9d，3f88225/a25132e 为回归断言补充；送审HEAD在回执核验。冻结业务仍为4562a69，阶段回退点334a6b0，原评审 `/var/tmp/wg-review-a100-joyCCx` 保持原样，3d未开始。

- [x] 业务Redis同连接上的临时INFO验证失败后保持拒绝，100ms至1秒有界退避只重试身份校验；业务命令在实际入队及回复时验证连接代次，不重试可能已执行的写入。
- [x] 探针创建前同步私有身份记录，绑定项目/原操作/独立探针，正式重跑只回收已停止且身份匹配的one-off；选择实际服务时排除one-off，失败收尾核对真实服务退出。合成凭据仅私有传输，未知/活跃/其他项目对象不误删。
- [x] 同一pending操作的退休分页保留带事务号的同代fence及原始L1值；新代际和外部迟到命令隔离保持。
- [x] accepted历史记录在确认无容器/挂载引用后不再依赖已归档资源，可建立下一操作；pending及仍引用的资源继续保护。扫描期间其他容器消失，必须二次确认不存在才可忽略。
- [x] 是否使用缓存按已有PG记录和源站实际响应判断；仅业务缓存Redis离线时，未入缓存的视频Range仍为206、正确范围和字节，图片写入继续受准入、事务及条件发布约束。

证据 `/var/tmp/wg-3c-r7`。本轮专用PG/Redis、正式handback.sh/overlay、冻结业务进程、临时PNG/视频响应和合成账号，无真实外发或本机部署切换；deployment-before/after中现有Viewer/nginx/PG/Redis的ID、镜像、启动时间完全一致；复跑命令见3c文档和证据replay.txt。候选普通/race元信息及构建时唯一未提交文件（说明文档）见binaries-fixed.log、build-modified-files.txt。

| 批次 | 实际结果 |
| --- | --- |
| 原反例 | `revalidation-red.log` 在a100实现上失败：同连接等待7秒仍无法恢复，未进行第二次断连。 |
| 同连接复验/视频 | `cache-final.log` fb20fef **2/2**：复验待确认时读/刷新503且零新增源站调用，恢复后同Redis客户端ID读/刷新200；业务缓存离线前/中/后视频均206、bytes 1-3/8、112233，PG/L1无视频缓存体，图片在途断连503。 |
| 最终缓存/私密性增强 | `cache-fixed.log` d9cac9d **3/3**，含同连接复验、离线视频206及在途图片发布已执行/回复丢失：HTTP503但PG/L1绿，恢复GET200无额外源站调用；合成标记、标记Base64及整份配置Base64均未进入探针输出或Docker日志。 |
| 旧连接生命周期与私密性 | `prior-final.log` fb20fef **4/4**：首次接管/重启瞬断/在线断连各验证PG/L1/GET及另一账号，原会话保留；私有通道成功/失败、协调器中断后的同步资源恢复通过。 |
| 大归档与迟到命令 | `bulk-final.log` **1/1**（3201条、12ms、迟到初始化、同操作恢复）；`fence-final.log` **1/1**（noeviction预检、旧Go退出后迟到蓝图不能覆盖TS绿图），fb20fef，均为选中场景，未冒称全文件运行。 |
| 最终探针/同代缓存恢复 | `recovery-fixed.log` d9cac9d **2/3**，其中探针中断/真实服务失败收尾、同代token重跑均通过：私有结果消失，活跃及其他项目对象保留，真实服务退出0，原会话恢复；fence/L1原值不变、首读200绿、源站4次。归档业务操作已成功，但“容器枚举后删除”故障夹具因短ID匹配未触发而失败。 |
| 归档独立复跑 | 1391f59仅修复故障夹具的Docker短ID匹配，运行仍为d9cac9d；`archive-confirmed.log` **1/1**，确认故障触发/容器消失、旧快照仍归档、journal保留、新操作与新快照不同、原会话200；pending及已引用资源保护另有Go测试。未把2/3与1/1拼成一次全批成功。 |
| 最终完整3c独立复跑 | `3c-stable.log` **18/18**、`3c-race-stable.log` **18/18**，d9cac9d同一固定普通/race二进制，原文件不改；待Compose网络变更结束后执行，包含Chromium发件箱/媒体、双类导出、通知、WS、单/双写者及超时缓存。之前网络变化失败另记，不拼接。 |
| 最终旧套件 | `old-fixed.log` d9cac9d **87/87**，零失败/取消/跳过（3b70、根冻结7、迁移信号4、worker启动1、ExportJobs5）；之前fb20fef的old-final.log也为87/87，分列版本不拼接。 |
| Go/类型 | d9cac9d目标workerconfig/viewer/realtime/cmd普通/race count=1及vet通过；兼容ES2024 lib及两份前端tsconfig通过。根typecheck仍只有既有三处Promise.withResolvers/ES2023诊断；Linux arm64交叉构建通过，未声称在arm64运行Compose或改变amd64发行范围。 |

失败与复跑分开保留：`recovery-first.log` d2215c9为0/3，包含旧夹具按名称观察rm而漏掉按ID删除后的日志审计、新增原操作绑定断言，以及同代token/L1已保留但公开首读一次503；日志审计改为经label核实身份，操作绑定在fb20fef修正。该首读503未留下响应体，不能断言其确切原因；固定fb20fef的完整恢复批与独立 `token-diagnostic.log` 首读均通过，fence/L1原始字符串相同、PG/HTTP绿、源站4次，不删除失败记录。`recovery-final.log` fb20fef **2/3**，剩余失败为归档检查遇其他项目容器在枚举后删除，d9cac9d加入确认消失的处理与受控回归。`3c-fixed.log`、`3c-race-fixed.log` 各16/18（失败2为同一媒体父/Go子项），均在 Chromium 首次导航发生 `ERR_NETWORK_CHANGED`，保留原文件及独立复跑，不降低断言或放宽业务超时。

回退继续使用正式守卫、批准资源及原journal；不得通过删除pending记录/回执、重建fence或直接恢复裸334a6b0旧写口绕开对账。旧版本未登记身份的残留探针不被新规则仅按名字删除；升级前仍须完成旧控制器队列排空和归属核实，不能并行启动第二个部署控制器。完成快照由操作者确认所有引用（包括已停容器）移除后归档，本轮不会自动删除快照。隔离Compose和专用PG/Redis已清理。物理断电、生产负载、多主拓扑和真实提供方仍不在验证范围。

---

## 3c 事项 42：业务连接、私有快照及同步发布补修（2026-12-05，待同一评审）

固定 base `a7ee72c9d46d00d438575e6fac4516920aabef3e`，运行实现候选 `b7f21bdbf8c49b0fe5cb1be735c4cc7f24e5c3eb`（76bd711 主修复，b7f21bd 保持非缓存路径及安全恢复），bbb9561 仅补强双写者 HTTP 断言；随后仅更新交付文档。冻结业务仍为 4562a69，阶段业务回退点仍为 334a6b0，原评审目录 `/var/tmp/wg-review-a7-bP58T8` 未改动；3d 未开始。

- [x] 冻结 TS 的实际业务 Redis 客户端在首次连接、重连和重启核验批准实例/DB；缓存不可确认则暂停图片刷新，不永久降级为 PG-only。PG 键锁、先失效后持久提交和带事务令牌的发布保持 PG/L1 顺序，公开读取按 PG 核对缓存。
- [x] Go 与 TS 探针均走私有文件传输；禁止配置或可逆编码进入探针输出与 Docker 日志。成功/失败分支使用合成标记，未采集真实凭据。原 YAML 字节保留，含无关 `.nan` 的正常配置可交接。
- [x] 停接门槛查询运行中 Viewer 当前未结算数，恢复原生仍保留原操作身份；同代原生初始化排队，不与真正退休的独占租约混淆。
- [x] 完整资源逐文件同步、目录/祖先同步、manifest 核对完成后才同步并原子发布 journal；重试核对资源摘要，保留引用中的快照。受控同步错误、引用损坏和协调器终止有回归，未冒称真实断电测试。

证据 `/var/tmp/wg-3c-r6`。普通/race 固定二进制元信息均为 b7f21bd、modified=false，见 binaries-final.log；以下测试仅专用 PG/Redis、合成账号/图片和回环提供方，生产容器未替换；deployment-before/after.log 中现有 Viewer/nginx/PG/Redis 的 ID、镜像、启动时间完全一致，隔离服务已清理。

| 验证 | 实绩与边界 |
| --- | --- |
| 业务连接/当前回执/并发写者 | `lifecycle-final.log` **5/5**，零失败/取消/跳过：实际具名媒体连接首次接管、重启瞬断、在线断连各通过，源站每场景5次；在线故障时零新增调用、PG/L1不变，恢复/重启均绿图、另一账号红。当前未结算1/原记录0在停接前拒绝，HTTPS200、unknown与operation保留；两个原生写者无需失败重启即共同HTTP200。 |
| 私有通道/同步发布 | `publication-dev.log` **1/1**：私有复制失败在停接前拒绝；journal 发布后协调器被杀；原命令恢复同 operation/资源目录、原会话 200，合成标记及整份编码未进入探针输出/Docker 日志；原 `.nan` YAML 字节一致。 |
| 完整退休状态机 | `retirement-final.log` **5/5**，零失败/取消/跳过：迟到初始化、3201条/12ms退休与同操作恢复、TS改PG终检拒绝、BEGIN响应扣留（11170ms退出并释放后端/租约）及超过30秒长批次重试、探测后退休/启动两个配置变更窗口；HTTP/PG/L1、其他账号/应用、真实CSV worker兼容对照保留。 |
| 正式干净检出 | `clean-final.log` **3/3**（一个父用例和两个子用例），npm ci/静态构建固定 b7f21bd，资源缺失/权限/无效/版本不符在停接前拒绝，原 HTTPS 会话与正常写入保留，两向恢复、动态同源 WSS101/跨源403；未运行 handback.test.ts 的所有其他父用例。 |
| 迟到发布/noeviction | `fence-final.log` **1/1**，正式旧 Go 超时蓝图、正常排空后交接冻结 TS 刷绿，再放行旧命令，PG/L1/HTTP 仍绿、另一账号红、无关键保留；不兼容逐出策略在停接前拒绝。 |
| 完整 3c | `3c-final.log` **18/18**、`3c-race-final.log` **18/18**，零失败/取消/跳过；包含真实 Chromium 发件箱/媒体、两类导出、WS、单/双 Go 及超时缓存回归。 |
| 受影响旧套件 | `old-final.log` **87/87**（3b70、根冻结7、迁移信号4、worker启动1、ExportJobs5），零失败/取消/跳过。 |
| Go/类型 | workerconfig/viewer/realtime/cmd 普通/race count=1 及 vet 通过；兼容 ES2024 lib 和两份前端 tsconfig 通过；根 typecheck 仅既有 handback.test.ts:198/216/1130 三处 Promise.withResolvers/ES2023 诊断。 |

首次开发用例 `cache-lifecycle-dev.log` 为 **2/3**：重启和在线断连通过，首次接管连接失败后的夹具直接重跑被既有“私有 TS 非零退出不得视为排空”门槛拒绝。未放松排空规则；夹具改为正式 native overlay 恢复受保护原生后再交接，完整最终批另记。`cache-dev.log` **1/1** 为早期普通媒体交接对照，不与最终批拼接。文件同步故障由 cmd 单元测试执行（资源、资源目录、journal文件、发布目录四个阶段），进程测试验证的是已发布记录完整性及恢复，不能证明硬件断电行为。

复跑入口见 `docs/go-viewer-3c.md` 本轮节。回退仍使用正式 handback.sh、两份 overlay、批准的私有资源及原 journal；不能只把二进制回到334a6b0后开放裸旧写口。实际业务 Redis 初次失败时保持关闭，恢复原生并复用 pending 操作；存在 unknown/accepted 回执则先对账，禁止换键重发。旧版无 manifest 的 pending 记录不自动升级，须保留原工具完成或按安全恢复步骤处理；不删除记录、仍被挂载的快照或历史 fence。此前旧控制器队列排空、noeviction、单主拓扑、PG快照恢复和资源回收边界保持，真实外发/生产切换/物理断电及3d均未执行。

---

## 3c 事项 42：交接状态机闭环（2026-12-05，待同一评审）

固定 base `acf29cdb5c35624b00adc908dfd1484485f7193b`，冻结业务端仍为 4562a69，阶段业务回退点仍为 334a6b0。原评审反例 `/var/tmp/wg-review-acf-KAGbFP/init.log`、`final-pg.log`、`completed-retry.log` 保持原样。最终代码候选 c85f54d（Go状态机最后修改于8987b3a，冻结启动适配最后修改于5e4ebde），各验证版本见下表；其后仅更新说明文档，最终送审SHA在交付回执核验；没有开始3d。

- [x] 退休初始化按调用时一次 MGET 观察到的 master/检查点对 CAS，迟到初始化不根据较新的完成状态重新开启退休；原生 cohort 开代同样用观察值条件更新，首次写者建新代、同 cohort 其余写者加入。
- [x] PG 身份/schema 与 Redis 实例/逻辑库三方都校验，终检不丢弃 TS PG 身份；批准配置保存为私有只读快照。Go 退休的实际 PG 连接与 Redis OnConnect 核验，冻结 TS 的实际池客户端在业务查询前核验；源码发现的“探测后改挂载”窗口用实际进程测试覆盖。
- [x] 原写者最终证明、原操作 ID、最近排空证明、批准启动快照和接管状态持久保存，直到私有 TS 确认接管才标记 accepted。守卫替换/重启和受保护原生恢复后重跑都沿用未完成操作、目标 fence 和有效回填 L1。
- [x] BEGIN 本身使用独立步骤期限，传输看护在取消后最多再给 CancelRequest 500ms，然后关闭未响应连接；不让 BEGIN 的 context 约束整个长事务。真实已执行 BEGIN 的回包被扣留后，超时退出、PG 后端/租约释放和重试完成均有运行证据。

实现提交 `135a1b6`、`d4e66f4`、`8987b3a`；`5e4ebde` 补冻结导出 worker 的批准 PG 兼容性，`c85f54d` 修正该新增回归使用的旧端 job 集合查询。原生入口仍55项，SQL账本未改，导出执行仍归 TS。持久目录、批准快照的凭据保护/回收及支持边界见 [3c 说明当前节](docs/go-viewer-3c.md)。

### 实际执行与证据

新证据 `/var/tmp/wg-3c-r5/`。所有服务均隔离，账号/PNG/数据库副本为合成数据，提供方在本机；未访问真实微博或切换现部署。每条选中场景与首次失败、重跑分列，不把不同版本拼成一次全文件成功。

| 检查 | 结果 / 范围 |
| --- | --- |
| 迟到初始化 | `init-execution.log` **1/1**（d4e66f4）：3201/12ms 正常退休完成，PG/L1绿后释放最初初始化并等 Redis 回应；master/checkpoint 不变，公开 GET 连续200绿、会话200、另一账号红、源站4次。 |
| 最终 PG 变更及原操作恢复 | `journal-persistent.log` **1/1**（8987b3a）：分批时仅把 TS 改到PG副本，终检拒绝且未启TS；替换守卫重启后，再恢复/排空受保护原生，重跑仍保留原操作/fence及回填L1，HTTP原库标签、两库数据符合预期。 |
| 探测与执行窗口 | `journal-snapshots-execution.log` 中对应两个场景通过（d4e66f4；该命令共3/3）：Docker调用包装器在退休执行、实际TS启动的最后时刻改挂载，退休仍处理批准原库、复制库不变；最终HTTP只返回原库标签。 |
| BEGIN 与长事务 | `begin-execution.log` **1/1**（d4e66f4）：BEGIN已经执行，PG为idle in transaction但回应被扣留；约11313ms内退出，后端/租约释放；保留3201行，随后每EVAL700ms、累计超过30秒的退休成功。规定12ms的大归档条件在其余退休场景继续验证。 |
| 最后原生恢复改动后的完整3c | `3c-persistent.log` **18/18**、`3c-persistent-race.log` **18/18**（8987b3a），零失败/取消/跳过；之后只修改冻结Node启动适配及其CSV回归，没有改变Go业务实现。 |
| 受影响旧套件 | `old-persistent.log` **87/87**（3b70、根冻结7、迁移信号4、worker启动1、ExportJobs5），8987b3a，零失败/取消/跳过。 |
| 干净检出/浏览器/schema | `clean-persistent.log` **3/3**，8987b3a原干净检出用例父项及动态/固定8443均通过，真实构建、预检失败保持服务、会话/WS、恢复原生均保留。 |
| 冻结TS实际CSV导出 | `writer-export-rerun.log` **1/1**：5e4ebde二进制、c85f54d回归；正常POST创建、集合查询至ready、实际CSV下载含原库记录，同时公开HTTP仍指向原库、副本不变。 |
| Go/类型 | workerconfig/viewer/realtime/cmd普通/race count=1、vet通过；兼容ES2024 lib类型检查通过。根typecheck仍是已知三处Promise.withResolvers/ES2023 lib诊断，不声称根脚本通过。 |

首次/探索结果：`state-dev.log` 初始化场景通过，第二场景因夹具用 Compose start 触发尚未启用的 TS 依赖而失败；改用实际容器异步启动、异步控制查询后 `journal-dev.log` 1/1。`begin-dev.log` 扣留BEGIN发送前的运行通过；改为已执行回复扣留后，`begin-final.log` 首次因夹具 unpipe 后暂停读取而未报告门闩，原失败保留，修正 resume 后 `begin-response-rerun.log` 1/1，再由 `begin-execution.log` 固定提交复验。`writer-export.log` 首次误查询旧端不存在的 job 详情路径；改查真实 job 集合后单列复跑结果，不降低业务断言。

本轮未重跑完整37项Compose故障集合、独立前端44项、配置矩阵全文件或真实物理快照恢复；先前实绩仍只属于当时版本。部署前后容器ID/镜像/StartedAt只读快照一致，测试项目及专用PG/Redis已回收；主仓库分支指针在交付回执核验。回退须保留已批准配置、持久原证明和屏障；不能删日志/快照或改用裸旧写者强行通过。旧版本已发送的无条件控制脚本不在新CAS的追溯保护范围，升级前须处置；新候选较早调用的迟到行为已按评审时序验证。


## 3c 事项 42：Redis 绑定与批量退休补修（2026-12-05，待同一评审）

固定 base `ed6f0c2aa80ad3f90f9289a0c39af824aec23c29`；冻结 TS 行为基准 4562a69，阶段回退点 334a6b0。最终验证候选 `af5f3708c048fd9d745fa402dd5f4418530cc6a6`，运行时代码最后修改于 `08433e0`，之后仅完善回归诊断；最终送审 HEAD 和 `/opt/code/weibogroup` 指针另在交付回执核验。事项 42 的三个原始证据文件保持原样：`/var/tmp/wg-review-ed6-6AmkdD/binding.log`、`recovery-2.log`、`snapshot-3.log`；不将原评审控制组当成本轮执行。

- [x] P1：原进程保存启动时有效 Redis 配置与实际实例/DB 身份；候选使用正式命令/挂载/环境，冻结 TS 使用其真实 loader 返回值。比较同连接 INFO run_id 与 CLIENT INFO DB，识别别名而拒绝错实例/错逻辑库；停接前、排空后、开放旧 TS 前重复证明。缺少运行期绑定的旧原生进程须先排空、保持配置原位升级，不能从可变磁盘文件猜测旧进程配置。
- [x] P1 回归：同实例 DB0/DB1、不同实例同 DB，分别改守卫/TS、同时改两者、改原生启动后的磁盘文件均拒绝；前置拒绝保留原容器、HTTPS 会话及 PG/两个 Redis 库业务数据。排空中 TS 改库被后置检查拦截，旧 TS 不启动，受保护原生可恢复。别名、显式 DB0 和不生效的 REDIS_URL 环境值按实际行为处理；一致时仍保住迟到蓝图/绿图及其他应用键。
- [x] P2：移除整库 30 秒截止；每页最多 128 键、每步 10 秒，Lua 原子封存并保存游标/计数/阶段/尝试 nonce。正常 handback 可复用原停止容器的 final drain proof 与操作 ID，不重启、不降延迟、不手工修键地恢复。完成前 master 保持 retiring；最终核验全部目标键后才开放 legacy。
- [x] P2 稳定性：保留 Go 媒体租约，另用 proxy_cache SHARE 锁覆盖 collector 头像预取等 PG-only 写者；恢复后完整核验稳定归档，覆盖暂停期间出现在游标之前的键。批次回复和最终完成回复丢失均可恢复；尝试 nonce 防止旧脚本重新获得资格，已封存后回填的 L1 不被重删。PG 数据、其他账号/应用数据、noeviction、schema 预检及原生恢复回归保留。

实现提交 `402ed6a`、`08433e0`，回归提交 `1074f44`、`70a7359`、`417bdf9`、`af5f370`；3c 原生清单仍 55 项，迁移账本无差异。没有切换本机部署，没有进入 3d。详细操作和兼容边界见 [3c 当前说明](docs/go-viewer-3c.md)。

### 本轮实跑

证据 `/var/tmp/wg-3c-r4/`，均为隔离 PG/Redis、临时 Compose 项目、合成账号/图片和本机提供方。各独立命令分列，不拼成一轮全文件通过。

| 检查 | 结果与版本 |
| --- | --- |
| 最终三方 Redis 比对 | `binding-proof.log` **1/1**，af5f370 固定二进制；六种前置拒绝和一次排空中变更，随后一致/别名正常交接。原 ad5cc97 蓝图生产者先退出 0，再原位升级为可报告绑定的原生；其旧命令继续保留，TS 绿图后才放行。 |
| 3201 条、12ms EVAL，批次拒绝 | `bulk-final.log` **1/1**，1074f44：768 条后失败、原两入口停止且私有 TS 未启；同延迟、同代际续跑，3201/3201 fence 与 PG 摘要一致；随后同延迟 fresh 交接也完成。它早于最后的 PG 稳定核验改动，保留为明确版本的对照。 |
| 最终批次已提交但回复丢失 | `bulk-stable.log` **1/1**，417bdf9（与最终候选运行时代码相同）：896 条检查点；暂停期间将一个未处理键移到游标之前，仍为3201条；恢复核验全部 fence，PG 仅含夹具明确变动，已封存后回填值不被删除。 |
| 最终完成回复丢失 | `finish-stable.log` **1/1**，417bdf9：完成标记与 3201 条已落定而调用方失败；正常 handback 重新核验，目标 fence 代际不变、尝试 nonce 更新、缓存回填保留；仍保持 12ms 延迟。 |
| 最终完整 3c | `3c-proof.log` **18/18**，`3c-proof-race.log` **18/18**，af5f370 普通/race；零失败/取消/跳过，保留发送、已读、媒体、租约、通知、双类导出与 Redis/PG 实时回归。 |
| 最终受影响旧套件 | `old-proof.log` **87/87**：3b 70、根冻结契约 7、迁移信号 4、worker 启动 1、ExportJobs 5；零失败/取消/跳过。 |
| 最终干净检出与 schema 预检 | `clean-proof.log` **3/3**，af5f370 的原干净检出用例完整重跑（父项+动态/固定8443）；schema 缺失/权限/无效/摘要错误保持原服务，真实同源 WS、原会话和原生恢复通过。 |
| Go / 类型 | 目标 viewer/realtime/cmd 普通/race count=1 与 vet 通过（go-proof、go-proof-race、vet-proof）；兼容 ES2024 lib 类型检查通过。根 typecheck 仍有既有三处 Promise.withResolvers / ES2023 lib 诊断，不称根脚本通过。 |

探索/失败记录保留：`compose-reviewed.log` 的原地场景通过，但动态浏览器注册等待超时，连带父项使该组合为 2/4；未改其断言/时限，`compose-clean-rerun.log` 在 70a7359 单独重跑3/3、最终 `clean-proof.log` 再跑3/3，分别记录。`binding-stable.log` 的一次并行探索在后置配置检查前失败，旧夹具未完整输出异常且遗留请求；af5f370 只补早退诊断和 finally 请求清理，没有降低要求，`binding-proof.log` 原条件独立通过；不推断该不完整日志的产品根因。

本轮没有重跑 Compose 全文件全部故障注入、前端独立44项、PR2 storage/PR3a ports全文件、配置矩阵或物理快照恢复；前轮/事项42对应实绩仍只属于其版本。实际业务断言：一致目标时旧 Go 蓝图503/退出0，冻结 TS 绿图200，迟到 Redis 回应后 PG/Redis/旧 GET 仍绿、另一账号红；源站4次，原生恢复显式刷新后5次，同账号其他应用键保留。最终生产容器前后只读快照一致（deployment-before/after.log），测试项目与专用 PG/Redis 已回收。

恢复未完成退休时保持原停止容器与证明，直接重跑相同正式 handback；若 Redis 实例/逻辑库、PG 身份改变或原生重启，则不能沿用旧证明，需要恢复受保护原生并重新取得绑定。checkpoint/master/fence 仍不靠 TTL 或账号前缀清理；每应用仅一个检查点覆盖后续操作。阶段业务回退仍为334a6b0，但公开入口必须保留本轮绑定、完整 schema 和代际屏障；3d 等待原评审放行。


## 3c 交接资源与缓存代际补修（2026-12-05，待同一评审复核）

固定 base 为 `ad5cc9750f407b0b7a289700441d0fc91a84c171`，冻结旧业务基准 `4562a69811a357ccfaeed47022d85ceba522f381`，阶段业务回退点 `334a6b04846fd13d7e1b17481ac71401f06cd361`。最终实现树为 `e86832378bcdae26702b1eaa3809606e0d4688d6`，其后只更新交付文档；最终 HEAD 与 `/opt/code/weibogroup` 的同名分支指针在交付回执核对。上轮已确认的发件箱与两类导出回归保留；3d 未开始。

- [x] 正式 handback overlay 交付与候选构建一致的 requests.json；解析器、编译期摘要、实际执行文件摘要在停接前按同镜像/UID/环境/命令/挂载验证，排空后再验证，正常启动继续校验。一次性检查容器只用临时网络地址，避免占用正在服务的固定 IP。干净检出路径不靠夹具补加关键挂载，资源缺失、权限、内容和版本错误均不能停掉原 HTTPS/写者。
- [x] 正常 handback 在全部受保护 Go 媒体写者与事务退出后取得独占屏障，退休随机代际并封存原数字 fence，然后才启动冻结 TS。进程租约、事务锁、Go Lua 代际校验、旧入口逐键封存共同覆盖迟到发布/失效，以及交接时尚无 PG/fence 的第一次失效。旧入口缺少有效屏障时只拒绝媒体请求，不开放未保护的刷新。
- [x] 清理只针对本库 PG 中精确缓存键；未知首次键在实际旧请求授权之后封存，不按账号前缀误动另一应用。测试保留同账号另一应用 fence 和普通无关键。Redis 要求可验证且持续保持 noeviction；master/fence 无 TTL，本轮无自动回收，不增加 SQL 迁移。
- [x] 网络验证不把 IPv6 DNS 观察当作私有写者可达性：核真实网络成员关系、实际守卫 TCP 连接、公开 HTTPS 响应、私有地址不可达、PG/文件结果。最终候选在正式 overlay 的另一组合法子网变量下同样执行，避免并行隔离项目的默认子网冲突。

实现提交为 `94334f3`（schema 交付/预检）、`67c46f8`（代际与正常交接）、`fea7a1a`（固定正在执行的候选摘要）、`e868323`（精确键范围和真实上游连接断言）。实际原生 method/path 仍为 55，导出执行仍归 TS；0089 前冻结前缀、0090 与原账本未更改。详细操作、持久元数据范围、PG/Redis 恢复和两向交接边界见 [3c 说明本轮节](docs/go-viewer-3c.md)。

### 本轮实际验证

Orca/宿主重启保留了提交但清空 `/tmp/wg-3c-r3`、终止旧测试；那些中断运行和早先手工挂载诊断不计入下面的最终结果。恢复后固定二进制与日志保存在 `/var/tmp/wg-3c-r3`，两套最后候选为 `viewer-scoped` / `viewer-scoped-race`，构建元信息在 `binaries-scoped.log`、源码 SHA 在 `validated-source-scoped.txt`。测试只用专用 PG/Redis、临时 Compose 项目、合成身份、临时 PNG 和本机提供方；正式 schema/命令/路径来自仓库 overlay。

| 检查 | 实测 / 范围 |
| --- | --- |
| 最终 e868323 的 3c 普通/race | `3c-scoped.log` **18/18**、`3c-scoped-race.log` **18/18**，各零失败/取消/跳过；包含上轮发送/归档/预算/八个 token 入口/两类导出，以及单/双 Go 刷新、发布/失效超时和仍有媒体写者时拒绝退休。 |
| 最终候选正式 Compose 全文件 | 最终 e868323 的 `compose-scoped.log` **37/37**，零失败/取消/跳过；包含干净检出真实静态构建、缺失/权限/无效/不匹配 schema、动态与固定 8443、完整正常交接/恢复及旧 Go 发布跨冻结 TS 时序。该轮采用正式变量配置隔离子网 10.213.9.0/24；全文件内部串行，没有夹具补 schema 挂载。 |
| 单独补跑首次失效跨旧 TS | 最终 e868323 的 `compose-scoped-invalidation.log` **1/1**，仅该选中场景，零失败/取消/跳过；没有计作全文件。 |
| 较早候选的较广 Compose | `compose-final.log` 使用较早的 fea7a1a 固定二进制（其中干净检出子项构建当时 HEAD e868323），**35/37**，固定 8443 首次 Chromium 导航 `ERR_NETWORK_CHANGED` 导致子项及父项失败；其余场景通过，原失败保留，不记成最终全量成功。 |
| 最终候选受影响旧套件 | `3b-scoped.log` **70/70**；`old-scoped.log` **17/17**（根冻结契约 7、migration-signal 4、worker-startup 1、ExportJobs 5），零失败/取消/跳过。 |
| Go 检查 | `go-scoped.log`、`go-scoped-race.log`：viewer/realtime/cmd 目标普通/race count=1 通过；cmd 无单元测试但由真实进程契约覆盖；`vet-scoped.log` 通过。 |
| 浏览器 | `e2e.log` **44/44**（outbox/composer/message-media/notify-center），本轮没有改前端；真实 Chromium+Go/旧进程+动态 HTTPS 另在最终 3c 和 Compose 内验证。 |
| 类型/构建 | 静态候选、race 候选、正常资源构建通过；兼容 ES2024 lib 与前端两份 tsconfig 通过。根 typecheck 仍只有原 handback 测试三处 Promise.withResolvers/ES2023 lib 诊断（行号因测试增加而移动），未改目标规避，也不宣称根脚本通过。 |

两个跨交接时序都要求：旧 Go 蓝图 HTTP 503、退出 0；冻结 TS 绿图 HTTP 200，PG/Redis 确认绿后才放行旧 Redis 命令并等待其真实回复；最终 PG/Redis/旧 GET 绿、另一账号红，源站 4 次，恢复原生显式刷新后 5 次。重复交接生成不同 legacy UUID；代际被删除时旧刷新 503，正常重跑重建新代际；另一应用数据不变。单独补跑与全文件计数分列，未将它们拼成一轮。

未跑真实微博外发、本机切流、生产负载/长时间 soak、真实 PG/Redis 快照故障恢复或新的配置矩阵；前轮 storage/ports 实绩保留为其当时版本，不挪作本轮执行。恢复后的生产容器 ID/镜像/StartedAt 在本轮前后只读对照一致（deployment-before/after.log）；测试项目与专用 PG/Redis 已回收。宿主重启本身不被描述为“启动时间未变”。

回退须保留这版完整 schema 与代际屏障的公开守卫；先停准入/WS/刷新并排空全部写者，再按正常 handback 退休代际，才放开冻结 TS。无法确认就保持旧媒体口关闭并恢复受保护原生入口。不得单独删除 fence、恢复旧 xid 后复用旧代际，或留下项目外未升级的旧 Go 写者；PG 恢复前先按原数据库/schema 退休，Redis/命名空间恢复后重新确认屏障。涉及私有 TS 的再次交接或反向恢复原生时，必须先排空私有 TS 并确认其裸 Redis 写入完成；本轮未把冻结 TS 的未知异步 SET 变成带代际的命令。元数据回收只允许在旧客户端/连接/转发队列彻底退役且相关写者停止后按精确应用键进行，不按账号前缀或整库清空。


## 3c 第二轮独立评审三项修复（2026-12-04，待原评审复核）

本轮固定 base 为 `8bb53987f9fd33cfda3543a91afa826309bf3835`，旧端行为基准 `4562a69811a357ccfaeed47022d85ceba522f381`，整批应用回退点 `334a6b04846fd13d7e1b17481ac71401f06cd361`。3b 已放行及浏览器注册偶发超时的历史记录不变；上轮 token 接口、本地零外发失败、归档回执、预算和 0090 账本已获独立确认，本轮继续保留并复跑相应断言。3d 未开始，现部署未切换。

最终实现树为 `a59078332a9ebc1ed265ba218ca0ca152555885d`，之后仅更新本文件和配套说明。实现小提交：`cd56d68` 回执切回/发件箱；`9b456e7` 无轨迹导出状态；`a590783` 跨进程媒体发布顺序。最终交付文档 HEAD 另在 worker_done 回传并从 `/opt/code/weibogroup` 核同名分支指针。

- [x] P1：回执守卫使用最终实际转发路由和相同请求校验，已有同属主/同载荷成功回执兑现原响应，unknown/accepted 保留原状态；只拒绝未受理的新键，不外发。浏览器不把拒绝本次重试解释为原消息失败。真实 HTTPS Chromium 覆盖提供方接受且 succeeded 已提交、仅网关丢成功回包（504）的两条消息，经全旧和混合入口恢复 sent、两次总投递与两条精确 MID 回声；另一个真实 unknown 经切回/重启/恢复原生仍 unknown、零新增投递。跨属主 404、载荷冲突 409、只读 token 403、base path 和首次新键拒绝保持验证。
- [x] P2：没有轨迹字段的冻结旧 TS metadata 按实际状态值变化发帧，重复轮询不重发。用文件系统 I/O 门闩保持真实 CSV queued，解除后持续订阅见终态、下载字节相同；不编造可能未观察到的 running。带既有持久化适配的旧 TS 仍与 Go 收到完整三阶段，保留双属主、重连、清理。执行器仍为 TS。
- [x] P2：PG per-key 事务锁与 xid8 顺序号排序多个 Go 写者；Redis 失效/发布均用独立 fence 条件执行，兼容旧 `{ct,d,p}` 与读取顺序。同进程、双进程、发布超时、失效超时各控制蓝图命令迟于绿图，到 Redis 已实际答复后，PG/Redis 和重启旧 TS 都是最终绿图，另一账号仍红图。每场景两次源站调用；正常 200/200，故障 503/200；旧 L1 不被迟到命令重新覆盖。

详情、独立复跑和回退步骤见 [3c 说明本轮节](docs/go-viewer-3c.md)。原生清单仍为 55 项，渠道凭据/白名单/授权码/通知诊断和 read-post 的后续归属沿用前轮；没有把代理、导出执行或 AI 宣称为本轮原生。

### 最终实现树验证

证据目录 `/tmp/wg-3c-r2/`。固定普通/race 二进制的构建记录均为 `vcs.revision=a59078332a9ebc1ed265ba218ca0ca152555885d`、`vcs.modified=false`；`validated-source.txt`、`binary-final.log` 保留元信息。每个数据库契约独立建库，普通/race 使用专用 Redis 的不同 DB；测试仅合成身份、临时文件、回环 TLS 提供方。

| 检查 | 实际结果 / 证据 |
| --- | --- |
| 三项反例 | `send-export-red.log` 的发送反例命中错误 legacy 错误码；修正仅阻塞测试 I/O 的导出夹具后，`export-red.log` 命中 queued 后无法看到终态；`cache-red.log`、`cache-two-red.log` 分别命中单/双 Go 的旧 Redis 图。用上一轮 `viewer-b1` 固定二进制，b1→8bb 只含文档（`red-baseline-source-scope.log`），不是把新实现改坏来造红。 |
| 3c 普通 / race 完整契约 | `3c-final.log` **18/18**、`3c-race-final.log` **18/18**，各零失败/取消/跳过；均为同一最终实现树、完整文件集合，未拼接定向运行。 |
| Go 单测 / race / vet | 目标 `internal/viewer`、`internal/realtime`、`cmd/weibogroup-viewer` 普通/race count=1 通过，cmd 无单元测试但实际进程契约覆盖；`go-final.log`、`go-race-final.log`、`vet-final.log`。 |
| 浏览器 | `e2e-final.log` **44/44**：outbox、composer、message-media、notify-center；真实 Go+冻结旧端+HTTPS 网关的 Chromium 链另包含在两套 3c media 对照内。 |
| PR2 storage | `storage-final.log` **5/5**，前 90 条冻结哈希/时间加第 91 条 0090、并发/重复开库与旧端接回；本轮 drizzle-pg 无差异。 |
| PR3a ports | `ports-final.log` **20/20**，Go 91 条、固定旧 TS 89 条，启动失败/零连接与旧端接回分支均通过。 |
| 3b 跨版本回归 | `3b-final.log` **70/70**，零失败/取消/跳过；真实新旧进程的身份、OIDC、账号/磁盘生命周期、排空和分组交接。 |
| 冻结及受影响旧套件 | `old-affected-final.log` **17/17**：根冻结契约 7、PR2 migrate-signal 4、worker-startup 1、原 ExportJobs 5；零失败/取消/跳过。 |
| 类型与构建 | `build-final.log` 构建通过；兼容 ES2024 lib 和两份前端 tsconfig 均通过（`typecheck-compatible.log`）。根 `npm run typecheck` 仍为原 handback.test.ts 194/212/1103 三处 Promise.withResolvers / ES2023 lib 诊断，见 `typecheck-baseline.log`，不称根脚本通过。 |

探索阶段 `fixes-green.log` 暴露全旧组未加载校验定义，已修复；`fixes-green-2.log` 中缓存转发器在已断开连接上暂停读而被人工终止，不算全套通过，修正转发器后四场景独立通过，再纳入最终普通/race 全量。没有降低断言或放宽超时。配置入口完整矩阵、本机 Compose/发布验收、真实外发、生产负载与长时间 soak 本轮未跑；前轮矩阵超时与分批覆盖记录保留，不挪作本轮实绩。

回退先停新准入/WS/媒体刷新并排空已受理请求与 worker 队列，保留持久回执、消息和导出 metadata；公开入口保留本轮回执核对与旧写口拒绝能力，否则先关闭带键写口并对账，不能直接开放裸旧服务。真正 unknown 不自动判成失败或换键重发。Redis fence 无自动 TTL/回收，每个缓存键增加一条小元数据；旧 TS/旧 Go 未适配缓存写者不在本协议内，交接要先排空它们，整体清理 L1/fence 或恢复旧 PG 快照也必须在排空后进行。本轮服务重启测试保留浏览器会话中原发件箱条目，未实现页面重载后的发件箱持久化。现有本机五个部署容器的 ID/镜像/StartedAt 前后对照完全一致（`deployment-before.log` / `deployment-after.log`）；专用 PG/Redis 在完成验证后回收，分支指针最终核验在交付回执记录。


## 3c 原评审八项修复（2026-12-04，待原评审复验）

本轮固定修复 base 为 `b44598fbf39e418c2b70c4ccdd34ae5b5df9e207`，行为基准 `4562a69811a357ccfaeed47022d85ceba522f381`，整批应用回退点仍为 `334a6b04846fd13d7e1b17481ac71401f06cd361`。3b 已放行及其已知浏览器注册偶发超时记录不变；没有开始 3d，也没有切换现有部署。

- [x] 公开入口按 `ReverseProxy.SetURL` 后的实际目标判断带键发送，包括上游 base path 和混合路由；无法保证幂等语义的旧写口一律 503 明确未受理，不再只保护已有回执键。浏览器 legacy 首发/同键重试/重启混合入口均为零外发；切回原生同键成功一次，随后新键新消息成功一次。
- [x] 补齐 `/api/v1/notification-targets` 和 `/api/v1/monitor-rules` 的 8 个真实入口，含详情、创建/修改/删除、hits 和 push-jobs；对照 token scope、属主 404、公开投影、分页、状态和持久结果，移开旧上游复验。当前原生清单 **55 个 method/path**；HEAD 同样按读处理。
- [x] 缺 Cookie 等确定零外发失败不产生阻塞 unknown；尚未尝试任何外部请求的受理失败记 `not-sent`，同键同载荷可重新受理。实际可能已外发仍保守 unknown；填入凭据后原键成功一次。
- [x] 请求资格及键/操作/载荷校验之后，先重放自己的成功回执，再检查新发送的账号状态。归档后成功重放不外发；不同载荷 409、跨属主 404，新键仍拒绝归档账号。
- [x] 每次实际提供方请求恢复原 worker key 的 `external_requests_pending` 记账，覆盖握手、文本、图片、MP4 每个分片和撤回；回执重放不增加。固定旧 collector repo 的消费次数与回环请求一致，交原 governor 后影响 requestsLastMin 和预算等待，二次消费为零。
- [x] 只给 TS 导出执行器增加原子 metadata 状态轨迹，Go `jobs=1` 读取共享目录的持久轨迹；真实 CSV 的旧/新订阅均见 queued/running/ready，核双属主、重连当前状态和过期清理。Go 没有领取或执行导出，完整轨迹要求部署这一 TS 持久化适配；未适配旧文件只提供当前快照，不编造历史阶段。
- [x] Go 刷新先失效原 Redis L1，再提交 PG 并写兼容 Redis 值/TTL，按账号隔离。旧端红图 → Go 蓝图刷新 → 旧端重启仍蓝图，另一账号仍红图；PG/Redis 字节与三次源站调用相符。无法先失效共享 L1 时拒绝缓存写入，不假报刷新成功。
- [x] 补齐 0090 导致的 PR2 storage/config-entry/worker-startup/migrate-signal 与 PR3a ports 总数断言。前 89 条冻结摘要和时间加第 90 条 0089 的独立固定对，完整保护原前 90 条；第 91 条 0090 单独核哈希/时间。没有修改旧 SQL、journal 或冻结数据。

实现说明、8 入口明细、共享导出目录/TS 适配要求、缓存故障边界及后续路由归属见 [3c 说明](docs/go-viewer-3c.md)。渠道凭据、白名单/授权码及通知统计/诊断归 Viewer 通知管理补充切片，read-post 归 Viewer 引用读取补充切片，另行排期且须在 TS 退役前完成，不由 3d 隐式接管。

### 本轮验证

证据 `/tmp/wg-3c-r1/`。完整 3c 普通/race 使用固定 `5f2fbe58d98196e1a0261cfab5d5ee84c39ffce7` 二进制，各 **18/18**，零失败/取消/跳过；最终仅将正则校验改为直接传值调用 Goja RegExp 构造器，实现树为 `b1f83d6da0ddb8addc129bed93fa028ccf01aaf1`，其正常/race token 入口定向对照各 **3/3**，并通过目标 Go 普通/race（count=1）和 vet。未把这些不同批次拼成一次执行。

| 检查 | 结果 / 日志 |
| --- | --- |
| 首次 legacy 带键发送、本地零外发失败 | 旧二进制 `send-red.log` 两项失败准确命中；修复后 `send-green.log` 2/2，完整浏览器/归档重放/预算在 media 对照及全量 18 项内。 |
| token 通知入口 | `monitor-red.log` 旧 Go 404；修复后 `monitor-green.log`、`monitor-head.log`、`monitor-values.log`、`monitor-race-final.log` 各次对应 3/3。 |
| 共享缓存与导出状态 | `cache-red.log` 旧 Go 留下红色 L1；`export-red.log` 旧 Go 收不到导出状态；`cache-green.log`、`export-green.log` 各 1/1，另纳入普通/race 全量。 |
| PR2 storage 独立复跑 | `storage.log` **5/5**；空库、历史/脱敏旧库、并发及重复开库、旧端接回。 |
| PR3a ports 独立复跑 | `ports.log` **20/20**；Go 91 条、冻结旧 TS 89 条及无连接失败分支均准确。 |
| 受影响旧套件 | `old-affected.log` 中矩阵之外 **17/17** 通过（冻结契约、迁移信号、worker 启动和原 ExportJobs）；config-entry 的原 360 秒父超时在并行及单独运行中均触发，未修改时限。`config-entry-serial.log` 有 27 场景通过；CLI 排除已通过 26 场景后，`config-entry-tail.log` 实际另跑 13 场景、含父项 **14/14**。`config-entry-coverage.json` 核对两次并集 **39/39**、无缺项；其中 bom-edges 重复执行一次，不称为单轮全文件通过。 |
| 浏览器 E2E | `e2e.log` **40/40**（outbox、notify-center、message-media）；真实 Go/旧服务的 HTTPS 浏览器链另外纳入 media 对照。 |
| 类型/构建 | Viewer 与 CGO_ENABLED=0 构建通过；兼容 ES2024 lib 的后端/契约类型检查通过，根 typecheck 的原有 3b Promise.withResolvers / ES2023 lib 诊断按原基线记录，不称其通过。 |

回退不能恢复 b44598f 的“只拦已有键”入口：应保留本轮公开拒绝策略，或先停止带键发送。保留回执/会话/队列/缓存和兼容 metadata；先停准入/WS、排空受理请求与原 worker 工作，未知发送仍按持久结果对账。原生 3c、受保护旧写口和 TS 导出适配需按说明配对，不做裸旧写口旁路。完整阶段轨迹不能由 4562a69 的一次性内存广播保证。本轮全部验证使用专用 PG/Redis、临时文件、合成账号和回环提供方，没有真实外发；专用测试 PG/Redis 已回收；现有五个部署容器 ID、镜像、StartedAt 与上一批交付记录一致。最终 SHA 与 /opt/code/weibogroup 的同名指针在交付回执核验。


## 3c Go Viewer 写入、实时与媒体（2026-12-04，已实施，待独立评审）

**3b 已由指定 PR 评审放行。** 已知的浏览器注册偶发超时仍记录为夹具稳定性边界，原测试文件完整重跑通过；下方历史 3b “待评审”标题保留当时记录，当前状态以本节为准。本批固定 base/代码回退点为 `334a6b04846fd13d7e1b17481ac71401f06cd361`，旧 TS 行为基准为 `4562a69811a357ccfaeed47022d85ceba522f381`；未开始 3d。

最终执行代码为 `13bbb1bd52dc10cd10888b87f22ec76c7fc624f6`。本节及配套说明是其后的文档补充；最终交付 HEAD 和 `/opt/code/weibogroup` 同名分支指针在交付回执中核验。普通/race 使用固定的 `/tmp/wg-3c-evidence/viewer-final` 和 `viewer-final-race`，测试期间不覆盖二进制；`validated-source.txt`、`binaries-final.log` 记录代码树与摘要。构建元信息的 modified=true 来自当时唯一未提交的说明文档，并非未提交实现。

- [x] 盘点固定旧端的 method、权限、参数与处理链；[原生清单](contracts/pr3c/native-routes.json) 只列 **47 个确由 Go 处理的入口**，并由真实 HTTP 加旧端边界计数器逐项验证。详见 [3c 入口、复跑与回退说明](docs/go-viewer-3c.md)。
- [x] 新增 `chat-write`、`read-state`、`history-control`、`notification-rules`、`notification-targets`、`message-management`、`media`、`realtime` 可逆路由组；保留 3b `account-management` 的账号/群跟踪与排序、onboarding、FID 修复命令和 crawler/collection status，保留 3a `history` 只读归属。
- [x] 0090 兼容增量保存发送受理、摘要和结果；前端同一发件箱条目复用请求键。成功结果重放、不同内容冲突、结果未知/强杀后拒绝盲发；成功回执与原 collector 补读队列一起提交。两个旧 collector 竞争得到一 processed/一 idle、一次实际补读；到期命令两 idle、零补读。通知规则经现有 matcher/worker 形成一条 push job、一次实际投递，重放事件不增加投递。
- [x] 图片/视频代理、缓存、视频解析、AMR→MP3、精确归档图片及持久表情原生化；核对所有权、软删、上游范围、Range/Content-Type、图片绑定/digest、冷热/刷新缓存、字节限额、真实 MP4 元数据回退与真实 ffmpeg。Go 子进程、等待槽和临时文件有定向释放检查。
- [x] 原生浏览器和 token WS；PG 对账覆盖同 MID 撤回、附件修复与新消息并发出现的情况，仍保留正常增量窗口。核对两个合成属主、重复提示、Redis 真断线/重连、凭据撤销、慢消费者、关闭、同端口接回旧 WS，以及 Go 已读/历史写入送达旧 WS 的逐组交接。
- [x] 实际 Chromium 通过动态 HTTPS 同源入口完成原生 WSS、发件箱发送、按精确大 MID 合成入库回声消除乐观行、未知发送的同键重试，以及消息图片加载；未改写浏览器 Origin。SIGTERM 先停止新准入，再关闭 WS 并排空已受理 HTTP；上游已受理后的 SIGKILL 只留下持久未结算回执，重启无重复发送。

### 验证记录

证据根目录 `/tmp/wg-3c-evidence/`；全部只使用独立 PG16/pgvector、独立 Redis、临时目录/端口、合成身份和回环提供方，没有真实外发。

| 检查 | 本轮结果与证据 |
| --- | --- |
| 3c 固定普通 Go 入口 / race 入口 | **11/11、11/11**，零失败、取消、跳过；`3c-final.log`、`3c-race-final.log`。使用最终代码 13bbb1b 和固定二进制复跑整个文件集合。 |
| Go 普通 / race / vet | 目标包通过，使用 `-count=1`；cmd 包无单测，由真实入口契约覆盖。`go-final.log`、`go-race-final.log`、`vet.log`。 |
| 冻结契约 | **7/7**；`frozen-fixed-final.log`。保留 0088 冻结前缀及 0089 哈希，新增 0090 后明确验证账本 91 条与新哈希。 |
| 3b 回归 | **70/70**，`3b-immutable-final.log` 使用最终固定二进制；最后停机修正后另有 `drain-final.log` **3/3**，11.5 秒锁等待后 HTTP 200、退出 0、业务行 1、旧端可见行 1。 |
| 旧 Go schema/升级兼容 | `schema-compat-final.log` **4/4**；补齐请求 schema 的 enum 打包兼容，旧 Go 可读取扩充后的请求资源。 |
| 既有 Compose 定向交接 | `compose-fixed-final.log` **2/2**：真实 in-place 交接与最终未结算回执拦截。它验证既有 3b 准备/交接流程兼容，不是 3c 的发布切流许可；没有声称重跑整个 Compose 文件。 |
| Chromium E2E | `e2e.log` **43/43**（outbox、composer、message-media、notify-center）；本批实际 Go HTTPS/WSS/图片/发件箱另在 media 契约执行，截图 `native-browser.png`。 |
| 构建、迁移与类型 | Viewer 构建、db:check 和两份前端 tsconfig 通过。根 `npm run typecheck` 仍有既有 3b 三处 Promise.withResolvers / ES2023 lib 不匹配；未改编译目标，另用 `tsc --noEmit --lib ES2024,DOM,DOM.Iterable` 完整检查后端及契约通过。 |

实际失败与修复没有合并成一次通过：`3b-regression.log` 和 `frozen.log` 留存早期账本条数与旧 Go enum 解码失败；`drain-before-listener-fix.log` 留存请求成功但重复关闭监听器导致退出 1；`3c-before-cold-worker-fix.log` 留存冷启动测试进程错过默认五秒命令期限。最后一项夹具显式使用已有的 30 秒超时配置，并另测真正到期的命令零调用；没有放宽生产默认期限。通知空值/导入语义与上游空格编码的最终对照 `parity-final.log` 为 **6/6**，之后又纳入最终普通/race 全文件集合。

### 边界与回退

原生清单不包含仍由旧端处理的渠道凭据、白名单/授权码、通知统计/诊断、read-post、导出、AI 和语义调度；转发不算原生。3d 必须等本批同一 PR 的独立评审放行。

发送默认仍由 Viewer 执行，补读交既有 collector；没有创建另一个后台微博写者。未知发送不自动判为失败或重放，本批没有自动对账 UI，也不宣称提供方 exactly-once。Go 对一个已受理发送增加三分钟总生命周期和两个并发槽；原生媒体共享旧 PG 缓存，但没有 Redis L1 字节缓存。PG 实时对账使用有界末尾窗口，不是持久事件日志或全历史变更订阅。上述取舍均需在本批评审中确认。

切回先停新写与 WS，排空已受理请求并让既有 worker 结算队列；保留会话、Cookie、任务、回执和缓存。`-handoff-status` 的 sendUnsettled 并入原 unsettled 门槛；未结算发送会阻止完整交接。新守卫阻止已受理请求键转发至不识别该协议的旧端。直接换回 base 二进制会失去这层新保护，必须先按持久回执和提供方历史对账，不能通过删回执或换新键盲发；0090 表无需删除。具体步骤和只读 SQL 见配套说明。

没有修改或重启现有本机部署。`deployment-unchanged.log` 记录五个既有容器，其 StartedAt 均早于本轮；本轮只创建/回收测试容器，专用 PG/Redis 与 Compose 测试项目均已回收，检查没有遗留 `viewer-video-*` 临时目录。未执行真实账号采集/发送、生产容量或长期 soak、设备部署、3d 导出/AI 任务，也未声称覆盖全部 CDN 格式。

## 3b 冻结协议资源与真实 HTTPS origin 修复及验收（2026-12-04，待独立评审）

目标：从 `3c64f30ec2280f2e9e5a6de7c1526693710d45c5` 修复续审的 1 P1 与 1 P2；对照已上线 `4562a69`，阶段回退点 `e506006`，不触碰本机实际部署，仅使用独立 Compose 项目、临时卷和合成账号。

背景：`docker-compose.yml:94` 设置 `AI_ANALYSIS_SOCKET`，旧 Viewer 的 `src/ai-analysis/rpc.ts:32` 启动时读取协议；`docker/viewer.Dockerfile:16` 未固定协议文件的运行用户权限，冻结镜像已有 EACCES 证据。`contracts/pr3b/docker/handback.test.ts:97,103` 用整块 environment override 掩盖了该配置；`nginx/nginx.conf:85-86,105-106` 则将外部 Host 端口替换成容器监听端口，旧端 `src/viewer/user-auth.ts:42-66` 据此校验 WS Origin。已有 `legacyTarget` 仅截取数据库构造参数，必须补上停止流量前的资源读取/解析检查。

- [x] 正式 overlay 只读提供与 `4562a69` 匹配的 analysis.proto；保持最小权限，由冻结后的同一镜像、环境、挂载、UID 读取、核对摘要并按旧端 loader 解析，初检失败保留原容器及 HTTPS 服务，排空后再检查。
- [x] 夹具合并基础 environment，保留 AI socket 等设置；真实负对照撤掉协议修复挂载，核预检非零且原 ID/PID/会话/数据不变，再执行修复后的交接与恢复；记录 UID、AI 设置是否生效、协议读取与旧端 readiness。
- [x] nginx 保留 HTTPS 请求的真实 Host/外部端口，覆盖转发头而不扩展可信入口；HTTPS 文档支持动态端口，HTTP 重定向仅保留默认固定 8080→8443 映射的明确边界。
- [x] 从干净检出按正式命令构建准备，用 Chromium 在实际发布页面建立会话，以页面 location 创建 /ws；分别验证外部动态端口和固定 8443 控制、/api/auth/me 200、同源 101、不同源拒绝及 Secure Cookie。
- [x] 最终执行树完整 Compose 36/36；保留入口镜像、精确探针、真实 HTTPS 排空、回执/替代字节、网络隔离和活动 WebSocket 恢复。应用契约及 race 的实际验证版本另列，不将不同批次拼成一次全通过。
- [x] 正式操作命令、权限、边界、失败恢复与本轮结果已记录；固定范围 `3c64f30..交付 HEAD` 和 `/opt/code/weibogroup` 同名分支指针由最终交付回执给出，3c 仍待独立评审。

决策与约束：现有 `rpc/analysis.proto` 与冻结 `4562a69` 的 SHA-256 均为 `705ef5c2369d19d824871ea64515f89b9b66351d9f1e507c2819f074c0cc21d5`，优先复用正式协议源；不关闭 AI、不提升旧写者 UID、不扩大协议写权限、不手工替换浏览器 Origin。按评审已确认的失败补真实负对照，不先重跑全套旧失败；日志仅输出非敏感身份、布尔配置、资源摘要和状态，不输出 DSN、Cookie 或密钥。

首轮实施 `7f521756190141871438dfe20ec29bdba4177a97` 的证据位于 `/tmp/wg-3b-r8-hEyh5Q/`：3b 普通/race 各 70/70；`compose-full.log` 为 17/25，不能作为全通过。该轮已证明协议 EACCES 在停接前拒绝、原入口保持、修复后 UID 1000 读取只读协议且旧端 healthy，以及 Chromium 真实动态 33909 / 固定 8443 同源 101。剩余失败来自夹具：基础 `WEIBO_PROFILES_DIR` 与临时 profile 根目录冲突；Chromium 对失败升级发送 `webSocketFrameError`，没有发送成功握手的 response 事件。夹具只覆盖该隔离目录的环境值并收集实际失败事件；其他基础环境继续继承。后续批次位于 `final/`，失败与最终验收分开保留。

第二轮 `bc04b97` 的应用回归在 `final/`：普通/race 各 70/70、冻结契约 7/7、容器排空 3/3、Compose race 2/2 及 Go vet 通过；Go Viewer 普通/race 命中缓存。完整 Compose 已通过其余 33 项，但真实浏览器的活动 WebSocket 暴露旧恢复命令按依赖顺序等待 nginx、尚未通知上游退出的问题，干净检出用例因等待而超时，不能将该轮记为全通过。现场对同一隔离栈执行并行 `docker stop --timeout -1` 在约 1 秒内完成；此人工诊断不算自动验收。正式恢复命令与夹具改为同时优雅停止三个容器，保留无限容器排空及退出/OOM 核验，回归明确保留一条活动浏览器 WebSocket 直到停机；最终完整 Compose 另记 `compose-accepted.log`。

### 本轮最终验收

最终执行源码为 `e4cfd5f44a4982f494d4dea65f181e455fc82146`，其后提交仅更新本节证据。`/tmp/wg-3b-r8-hEyh5Q/final/compose-accepted.log` 是最后代码修改后的完整文件同轮运行：**36/36，零失败、零取消、零跳过**。实际命令为 `node --import tsx --test --test-reporter=spec --test-concurrency=1 contracts/pr3b/docker/handback.test.ts`，使用该提交新建的静态 Viewer；干净检出子项从该 HEAD 克隆，重新 `npm ci --prefer-offline` 和 `CGO_ENABLED=0 npm run build:viewer:go`，未复制工作区依赖或产物。

- 资源负对照：UID 1000、AI 配置生效、冻结镜像原协议读取为 EACCES；交接初检 exit=1，原 Viewer/nginx ID、Viewer PID、原浏览器会话、账号行及原始文件字节保持。修复后协议为只读 0644，UID 1000 可读取并解析 `Analysis.Submit`，摘要与冻结版本一致，旧端 health 为 healthy；停止流量前与排空后的资源检查都执行。
- 真实 Chromium：动态 `https://127.0.0.1:34220` 与固定 `https://127.0.0.1:8443` 都保留原 Secure 会话，`/api/auth/me=200`、浏览器同源 WS 101；另一个 HTTPS origin 的真实握手均为 403。未替换 Origin 或 Cookie；浏览器失败升级的状态来自 CDP 实际 frame-error 事件。
- 原生→守卫/私有旧端→原生两次流程均通过：保留活动浏览器 WebSocket，同时优雅停止三个容器，三个退出码均为 0、无 OOM，连接关闭后恢复原生；原会话继续 200、文件仍为原始字节，永久 DELETE 在守卫为 503、恢复原生后缺少确认实例为 428。正式恢复命令见下文，不能用按依赖顺序等待的 Compose stop 替代。
- 本轮完整文件同时保留原地交接/冷启动、两入口持锁 11.5 秒后完整写入、业务库 tenant schema 的终检竞态与恢复、异常退出拒绝、14 个探针负对照、3 个非法和 8 个合法启动组合、排空期间标签变更仍使用冻结镜像、回执重放及替代数据字节保护。
- 应用契约在 `bc04b97bad4d914709d6809318a84100d7ca5003` 上运行：`3b.log`/`3b-race.log` 各 **70/70**，`contracts.log` **7/7**，`container-drain.log` **3/3**，`compose-race.log` **2/2**。Go Viewer 普通/race 检查通过（internal/viewer 命中缓存，cmd 包无单测），目标 Go vet 通过。之后仅改恢复操作步骤及其浏览器夹具；完整 Compose 在上述最终执行树重新运行，未将这两次验证说成同一次全套运行。

上述相对日志名均在 `final/`；`regressions.sh` 保存隔离 PG16/Redis 的具体命令。race 并发用当前构建的 race Viewer，pattern 为 `both published entries drain|the final check catches`，独立子网为 `10.214.8.0/24`。`accepted/clean-npm-ci.log`、`accepted/clean-build.log`、`accepted/binary-*.log` 和 `accepted/native-admin-*.png`/`accepted/guard-admin-*.png` 保存最终干净构建、静态二进制身份及两种端口的浏览器画面；上一级 `binary-*.log` 对应前述应用契约批次。初次 PG 就绪探测命中初始化临时 socket 的日志也保留，后续等待最终 TCP 服务再开跑。

本机实际部署的五个容器在前后检查中 ID、镜像及 StartedAt 完全一致，见证据根目录的 `deployment-before.log`、`deployment-after.log`。最终 Compose 测试项目及测试 PG/Redis 容器已回收。支持边界：HTTPS 保留真实外部端口，动态映射应直接访问查到的 HTTPS 地址；HTTP 重定向仍对应默认 8080→8443，不能据此发现动态 TLS 端口；原生准备只启用已迁移的 3b 路由，WebSocket 由守卫后的旧端提供。3c 继续等待原评审独立放行。



## 3b 镜像入口、原生准备与精确探针修复及验收（2026-12-04，待独立评审）

目标：从 `303bbaafaa1107efbce6fb7265cb776c5828ceed` 关闭续审剩余 1 P1、2 P2；对照旧业务镜像 `4562a69`，应用回退点 `e506006`。只用唯一命名的隔离 Compose 项目、PG16 测试卷、合成身份及临时文件，保留现有部署和此前排空/回执/可信入口行为。

已确认原因：`cmd/weibogroup-viewer/handback.go:249-266` 只检查 Compose 的 command/entrypoint，没有核对镜像继承的默认入口；`:121-123` 的独立探测命令覆盖入口，不能证明实际入口；`:195-199` 的结构体 JSON 解码忽略键名大小写。`contracts/pr3b/docker/handback.test.ts:50-64` 私自补出原生命令和 docs 挂载，仓库缺少对应正式准备配置。

- [x] 停接前冻结 Compose 配置与三服务镜像 ID；用不启动的独立容器取得真实 Entrypoint/Cmd，拒绝不支持入口；DB 探针与实际启动共用快照，最终核验 Image、Entrypoint/Cmd、Path/Args。
- [x] 交付 `docker/compose.viewer-native.yaml`，提供静态二进制、前端、docs、配置、用户权限、handoff-dir 与可信入口；干净检出实测构建、初始化、HTTPS 写入/会话、交接及原生恢复，夹具只供应隔离资源与合成配置。
- [x] guardProbe 要求顶层精确小写 code、字符串值及 HTTP 503；直接发布端口与 HTTPS 的大小写、值、类型、状态、维护页、网络错误及最终失败关闭对照全部通过。
- [x] 镜像默认入口改变且无 Compose 覆盖时在停接前拒绝，原 nginx/Viewer ID、Viewer PID、HTTPS 会话与账号保持；3 个非法入口与 8 个合法继承/覆盖组合通过，排空期间标签变化仍启动预检镜像。
- [x] 完成实际 Compose、race 并发、3b 普通/race、冻结契约、容器排空及 Chromium 验收；下方记录各批次、进程、HTTP、数据与文件结果。
- [x] 实施与验收夹具修正已提交；最终固定范围 `303bbaa..新 HEAD` 及 `/opt/code/weibogroup` 分支指针核验随 worker_done 交付，3c 仍等待原评审放行。

验收边界已由任务指定为真实 Docker/Compose、仓库交付命令和双入口 HTTP，沿用既有 PG/文件断言；按评审已确认的失败和上述代码证据补回归，不重复运行旧失败版本。故障注入只落在测试栈；不输出 DSN、口令、Cookie 或完整 Compose 配置。

### 干净检出的原生准备、交接与恢复

前提：Linux、Go 1.25+、Node 22+、npm、Docker/Compose（支持 `!override`、`docker stop --signal` 和无限等待），以及本地已核验的旧业务镜像。原生进程由静态 Go 二进制运行，临时复用旧镜像的运行时/健康检查工具；本批只选择已验收的 3b 路由，未发布其余迁移范围。以下例子只创建独立测试项目，固定 `COMPOSE_PROJECT_NAME`，显式选择服务，不对现有部署执行任何命令。

```sh
git clone --branch admin/go-backend /opt/code/weibogroup ./weibogroup-native
cd weibogroup-native
npm ci --prefer-offline
CGO_ENABLED=0 npm run build:viewer:go
umask 077
export COMPOSE_PROJECT_NAME="wg-native-$(date +%s)"
export WG_ROLLBACK_VIEWER_IMAGE="$(docker image inspect --format '{{.Id}}' weibogroup-viewer:go-api-4562a69811a3)"
export WG_VIEWER_RUNTIME_IMAGE="$WG_ROLLBACK_VIEWER_IMAGE"
export WG_HANDBACK_BINARY="$PWD/dist/bin/weibogroup-viewer"
export WG_VIEWER_PUBLIC_DIR="$PWD/public" WG_VIEWER_DOCS_DIR="$PWD/dist/viewer-docs"
export WG_VIEWER_ANALYSIS_PROTO="$PWD/rpc/analysis.proto"
export WG_VIEWER_CONFIG_DIR="$PWD/config" WG_VIEWER_DATA_DIR="$PWD/data" WG_VIEWER_LOG_DIR="$PWD/logs/viewer"
export WG_VIEWER_UID="$(id -u)" WG_VIEWER_GID="$(id -g)"
mkdir -p "$WG_VIEWER_CONFIG_DIR" "$WG_VIEWER_DATA_DIR" "$WG_VIEWER_LOG_DIR" nginx/certs
cat > "$WG_VIEWER_CONFIG_DIR/config.yaml" <<'YAML'
webPort: 8787
databaseUrl: postgres://postgres:postgres@postgres:5432/weibogroup
redisUrl: redis://redis:6379
profilesRootDir: /app/profiles
registrationEnabled: true
llm:
  protocol: responses
YAML
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
  -addext subjectAltName=IP:127.0.0.1 -keyout nginx/certs/server.key -out nginx/certs/server.crt
cat > isolated.yaml <<'YAML'
services:
  postgres:
    ports: !override ["127.0.0.1::5432"]
  viewer:
    ports: !override ["127.0.0.1::8787"]
    environment:
      WEIBOGROUP_EDITION: standalone
  viewer-rollback:
    image: ${WG_ROLLBACK_VIEWER_IMAGE}
    environment:
      WEIBOGROUP_EDITION: standalone
  nginx:
    ports: !override ["127.0.0.1::8443"]
YAML
export WG_NATIVE_COMPOSE_FILE=docker-compose.yml:docker/compose.viewer-native.yaml:isolated.yaml
export WG_GUARD_COMPOSE_FILE=docker-compose.yml:docker/compose.viewer-handback.yaml:isolated.yaml
export COMPOSE_FILE="$WG_NATIVE_COMPOSE_FILE"
docker compose config --quiet
docker compose pull postgres redis nginx
docker compose up -d --pull never --no-build --wait postgres redis
# Only initializes ownership of these fresh project's mount roots, not recursively.
docker compose run --rm --no-deps --user 0:0 --entrypoint sh viewer -c \
  'chown "$1:$2" /app/profiles /app/data /app/logs' sh "$WG_VIEWER_UID" "$WG_VIEWER_GID"
docker compose run --rm --no-deps --entrypoint sh viewer -c \
  'test -x /app/bin/native-viewer && test -r /app/public/admin.html && test -r /app/dist/viewer-docs/requests.json && test -r /app/config/config.yaml && test -w /app/profiles && test -w /app/data && test -w /app/logs'
docker compose up -d --pull never --no-build --wait viewer nginx
WG_NATIVE_ID="$(docker compose ps -q viewer)"
docker exec "$WG_NATIVE_ID" /app/bin/native-viewer -handoff-status -handoff-dir /tmp/weibogroup-viewer-handoff \
  | jq -e '.mode == "native" and .phase == "serving" and .unsettled == 0'
docker inspect --format '{{.Image}} {{.Path}} {{json .Args}}' "$WG_NATIVE_ID"
WG_HTTPS="https://$(docker compose port nginx 8443)"
curl --fail --location --cacert nginx/certs/server.crt "$WG_HTTPS/admin.html" -o /dev/null
curl --fail --cacert nginx/certs/server.crt "$WG_HTTPS/api/docs/json" -o /dev/null
```

构建输出、配置及证书都来自该干净检出；正式 `compose.viewer-native.yaml` 提供进程命令、二进制/前端/docs 挂载、用户、handoff-dir 和可信入口，隔离文件只设置测试资源，继承基础 Compose 的 AI 环境。该例子的数据库口令只用于独立测试卷。已有数据卷不可照抄初始化或清理步骤，应保持原 UID/GID、配置和 PG/profile 卷；两个 overlay 使用同一组 `WG_VIEWER_*` 目录。默认 handback 子网已占用时，为该项目同时设置 `WG_HANDBACK_SUBNET`、`WG_HANDBACK_INGRESS_IP`、`WG_HANDBACK_GUARD_IP`、`WG_TRUSTED_INGRESS`，最后一个必须等于专属 nginx 地址。

冻结旧镜像内的 `/app/rpc/analysis.proto` 是 root 所有的 0600 文件。正式 handback overlay 将 `WG_VIEWER_ANALYSIS_PROTO`（默认 `./rpc/analysis.proto`）只读挂载到该路径，协议 SHA-256 必须为 `705ef5c2369d19d824871ea64515f89b9b66351d9f1e507c2819f074c0cc21d5`，与 `4562a69` 一致。源文件及父目录须允许所选运行 UID 读取和穿透；保持只读挂载，不关闭 AI、不提升旧端 UID、不扩大目录写权限。本轮验收使用 UID/GID 1000。下面的资源检查和交接脚本均沿用旧服务的实际镜像、环境、挂载及 UID，日志只输出 UID、AI 设置是否生效、协议摘要和方法路径，不输出连接串、Cookie 或密钥。

直接用浏览器打开 `docker compose port nginx 8443` 返回的 HTTPS 地址注册合成用户、建立会话及创建账号，再执行交接。守卫接回旧业务端后，用原会话访问 `/api/auth/me`，并从当前页面 `location` 构造 `/ws` 的 `wss:` 地址；浏览器会使用真实 Origin。nginx 保留外部 Host 的端口并覆盖转发头，支持动态 HTTPS 映射；固定端口对照可把隔离文件的 nginx 映射改为 `127.0.0.1:8443:8443`。基础 HTTP 重定向仍仅对应默认 8080→8443，动态映射例子只发布 HTTPS，直接使用它的地址。原生准备入口只运行本批已迁移路由，尚未迁移的 WebSocket 不在原生模式提供。交接前保留原 ETag 与配置，不能取新实例标识替代旧确认：

```sh
export COMPOSE_FILE="$WG_GUARD_COMPOSE_FILE"
docker compose run --rm --no-deps -T --entrypoint node viewer-rollback -e \
  'const fs=require("node:fs"), p="/app/rpc/analysis.proto"; const bytes=fs.readFileSync(p); const method=require("@grpc/proto-loader").loadSync(p)["weibogroup.analysis.Analysis"].Submit.path; console.log(JSON.stringify({uid:process.getuid(),analysisConfigured:Boolean(process.env.AI_ANALYSIS_SOCKET),protocolSHA256:require("node:crypto").createHash("sha256").update(bytes).digest("hex"),method}));'
sh docker/handback.sh
# Only a successful script result admits the private writer and reports success.
docker compose ps
```

脚本在停接前创建不启动的独立容器，让 Docker/Compose 解析真实入口。支持解析后为 `node dist/app/viewer.js` 的直接入口或标准 `docker-entrypoint.sh` 包装；继承到其他入口或没有有效命令时先拒绝。继承、null 与空值均以实际创建出的容器启动向量为准；本机 Docker/Compose 对空 command 仍可继承镜像 Cmd，故不按配置表面值判定。支持显式清空镜像入口并提供合法 command，或把 node 放入 entrypoint 配合合法参数。配置与三服务镜像 ID 固定在私有 0700 临时目录、0600 文件中，所有预检、终检及启动共用该快照，退出即清除；Compose 已转义的输出直接重放，避免再次转义改变字面量 `$`。运行后再次核验镜像与旧写者启动向量，日志仅打印身份与计数。

在原服务停接前，脚本先以旧端实际 UID 读取协议、核验冻结摘要并用该镜像的 proto loader 解析 `Analysis.Submit`，同时检查数据库目标；排空后以同一快照重复资源与目标检查，才允许启动旧写者。协议缺失、不可读、摘要不匹配或不能解析均明确拒绝。初检拒绝时原生容器、PID、nginx、会话及数据保留；资源变更造成终检拒绝时保持已关闭的入口，按下述恢复步骤处理。

恢复分两种情况。初检失败保留原运行入口，修正配置后重跑；停接后终检失败且原容器尚存时，保持 nginx 停止，检查异常退出原因，通过 `docker start "$WG_NATIVE_ID"` 恢复其直接发布的受保护原生入口并结算。已切到守卫/私有写者时，先取三个容器 ID，用 Docker 同时发送各容器的优雅停止信号并无限等待；Compose 按依赖顺序停止会让 nginx 等待仍连接上游的浏览器 WebSocket。全部干净退出后，再用正式原生 overlay 恢复，始终保留数据卷：

```sh
export COMPOSE_FILE="$WG_GUARD_COMPOSE_FILE"
WG_GUARD_IDS="$(docker compose ps -q nginx viewer viewer-rollback)"
docker stop --timeout=-1 $WG_GUARD_IDS
docker inspect --format '{{.Name}} {{json .State}}' $WG_GUARD_IDS
# Require exited, ExitCode 0 and OOMKilled false for all three; otherwise investigate first.
export COMPOSE_FILE="$WG_NATIVE_COMPOSE_FILE"
docker compose up -d --pull never --no-build --force-recreate --wait --remove-orphans viewer nginx
WG_NATIVE_ID="$(docker compose ps -q viewer)"
docker exec "$WG_NATIVE_ID" /app/bin/native-viewer -handoff-status -handoff-dir /tmp/weibogroup-viewer-handoff \
  | jq -e '.mode == "native" and .phase == "serving"'
# Re-read the published port, verify the old session and bytes, then settle/retry using the original ETag.
docker compose port nginx 8443
```

每次恢复或重建后重新读取动态发布端口。异常退出或未结算操作未解决前，不启动其他旧入口；只有独立演练结束且确认不含用户数据后，才对该测试项目执行 `docker compose down --volumes --remove-orphans`。干净检出回归为 `node --import tsx --test --test-name-pattern 'a clean checkout' contracts/pr3b/docker/handback.test.ts`，它克隆已提交 HEAD、从无依赖/产物状态构建并使用上述正式 overlay，不复制工作区产物。

### 本轮实绩与证据

证据目录 `/tmp/wg-3b-r7-2avFMV/`，Docker 29.10.1、Compose 5.8.1；测试只使用独立项目、PG16/Redis、合成身份与临时 profile。实施提交 `4d53d6dba8ab255290fcf990f1939012ea72a0a9`，干净检出最终验证源码 `33877b6319433120890d81433023b47a04f4ca2b`；其后的提交只记录本节证据。本机现有部署未切换；测试项目和单独启动的两只契约数据库容器已回收。

- `compose-repaired.log`：最终入口矩阵、原地交接、标签变化 14/14。三个不支持入口均 exit=1，未进入 draining，原容器 ID/PID、旧 HTTPS 会话与账号保持；八个合法组合 exit=0，实际 Image/Path/Args 与预检相符，字面量 `before$after` 未改变。原地双入口 DELETE 均 503，替换账号、群/消息与文件保持；重启/重建、Secure Cookie、WS 101、回执重放 200、重复接回与失败初检保持服务均通过。
- `compose.log`：首批冷启动、长事务排空、业务库终检、退出 17/137、两入口 14 个探针故障子对照通过；该批总体有失败，不记作全通过。失败涉及重复转义、动态端口陈旧和对空 command 的错误预期，已修正并由上述 14/14 定向复验。严格探针父用例及 14 个子对照共 15/15，最终验收失败时两入口和私有旧写者均停止。
- `compose-race.log`：最终代码以 race 二进制运行双入口排空和业务库终检 2/2；持锁 11.5 秒的两笔已受理写入均完整 200、各落一行；初检零/终检一条未结算、tenant schema 与错 search_path 拒绝、原始暂存字节保留、恢复原生结算后安全重跑均通过。
- `clean-checkout.log`、`clean-npm-ci.log`、`clean-build.log`：无 node_modules、无 public/admin.html、无 Viewer 产物的已提交源码，经 `npm ci --prefer-offline`、`CGO_ENABLED=0 npm run build:viewer:go` 与正式 overlay 完成准备→交接→恢复，2/2。原生状态为 native/serving，控制目录 0700，进程表为 docker-init 与 `/app/bin/native-viewer`；未登录管理页 302 到登录页，登录页/资源/docs 200，Chromium 首次管理员表单截图 `native-login.png` 已查看；注册 201 且 Secure Cookie，认证后的管理页和写入 200。交接后两入口 503、旧 HTTPS 会话保持、旧端 WS 101，恢复原生后原会话可用、无实例标识 DELETE 428、原文件字节 `original` 保留。前两次夹具失败分别是 `docker top` 缺 PID 列及未登录管理页应为 302，原日志保存在 `clean-checkout-initial.log`、`clean-checkout-login.log`。
- `3b.log`、`3b-race.log`：普通与 race 各 70/70，包含旧 Chromium 确认框、迟到请求、恢复时间戳与文件保护。`contracts.log` 冻结契约 7/7，`container-drain.log` 真实容器排空 3/3；`go-race.log` 的 Viewer Go race 检查通过（internal/viewer 使用缓存）。服务端最后修改后的静态构建、typecheck、目标 Go vet 均通过，见 `final-build.log`、`final-typecheck.log`、`final-vet.log`；最后一次夹具修改由上述干净检出 2/2 验证，`binaries.log` 记录静态/race 二进制 SHA-256 与构建信息。

上述运行的旧业务/守卫宿主镜像为 `sha256:f0d68d8764f21d623479d3b11e5b2687ebd1ddc59e06bd79050fcbfe6381ddde`，nginx 为 `sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10`。干净检出记录实际进程：原生 `/app/bin/native-viewer`、守卫 `/app/bin/handback-viewer -handback`、nginx `/docker-entrypoint.sh nginx -g daemon off;`、私有旧写者 `docker-entrypoint.sh node dist/app/viewer.js`。合法清空镜像入口时实际为 `node dist/app/viewer.js`；镜像继承/空值判定来自 Docker 创建结果，不能以配置字面值或另起的 DB 探针代替。

定向复验命令：`node --import tsx --test --test-name-pattern 'the in-place|image defaults|a tag change' contracts/pr3b/docker/handback.test.ts`；race 并发用本轮 `CGO_ENABLED=1 go build -race -trimpath` 生成的 Viewer 设置 `WEIBO_CHAT_TEST_STATIC_VIEWER_BIN`，pattern 为 `both published entries drain|the final check catches`；干净检出用 pattern `a clean checkout` 并设置 `WEIBO_HANDOFF_EVIDENCE_DIR` 保留构建日志及截图。并行隔离演练使用独立的 `10.214.7.0/24`，同时覆盖原生/守卫/nginx 地址与信任配置。其余契约按上一节所列命令执行，不扩大为全仓测试。

支持边界：原生准备只承载列出的已迁移 3b 路由，未提前提供原生 WebSocket 或其余未迁移业务；已验收的 WebSocket 保留在守卫接回旧端模式。依然要求本地已核验的旧业务镜像、独占项目交接及无并发外部部署；未新增 OOM/自动重启故障注入。安装显示现有依赖弃用与 install-script allowlist 提示，实际干净构建完成，未放宽脚本许可。



## 3b 五项 Compose 交接修复与验收（2026-12-04，待独立评审）

目标：从 `e39e03539946039ecaf3b454129a46c97942bce5` 修复双入口排空、排空后终检、有效数据库/schema、一致的退出码判定及严格保护探针；保留专属 handback 网络和默认 HTTPS 信任范围，3c 仍等待独立评审放行。

已确认根因：`docker/handback.sh:58` 固定使用 `weibogroup` 与默认 search_path 且只查一次；`:66` 停 nginx 有 10 秒强杀期限，`:69` 才开始停 Viewer；`:72` 仅打印 Viewer 退出码；`:45` 接受任意包含 code 子串的响应。`cmd/weibogroup-viewer/main.go:98` 已支持等待受理 HTTP 请求完成，需把原生运行中的连接与排空后的状态交给操作脚本。

- [x] 同时发起 nginx `SIGQUIT` 和 Viewer `SIGTERM` 的 `docker stop --timeout=-1`，等待 `docker wait` 与 inspect 双重证明退出码零、无 OOM、未重启，再继续交接；异常时禁止启动旧写者。
- [x] 原生 Viewer 以 `-handoff-dir /tmp/weibogroup-viewer-handoff` 启用 0700 私有目录和 Unix 控制 socket；初检使用运行中连接池，HTTP Shutdown 完成后同一池写入带本次随机实例标识的 final.json，终检失败保留原生容器及暂存物。
- [x] 通过旧镜像真实入口的 pg.Pool 构造参数核实目标，在构造点中断原启动，不迁移、不监听；以旧驱动做只读查询，比较 PG 地址、库与角色、search_path/有效 schemas、账号/实例/回执表 OID。初检及排空后均核对，未知入口或不一致先拒绝，Docker 子进程原始错误不输出。
- [x] 守卫、nginx 以 `--no-deps` 启动，两入口均严格要求 HTTP 503、有效 JSON 顶层 code=`ACCOUNT_PURGE_UNAVAILABLE`；首次双探针成功后才启动私有旧写者，随后再次验收，失败停止两入口及私有旧写者。
- [x] 真实隔离 Compose 已验证：双入口写入停接后持锁 11.5 秒仍返回完整 200、各一条写入及旧端读回；初检零/终检一条未结算、业务库 tenant schema、保留原始暂存字节并由原生 restore 结算后重跑；另一 search_path 拒绝；Viewer 退出 17 与 nginx 137 均拒绝；双入口 8 个初始探针负对照和 2 个最终失败对照全部通过。最终定向验收 14/14；race 构建的双入口排空和终检竞态 2/2。
- [x] 完成本批真实交接及 3b 普通/race、受影响回归，记录 HTTP/DB/文件实绩、未覆盖边界和恢复条件；固定提交范围与 `/opt/code/weibogroup` 的同名分支核对结果见最终交接报告，3c 等待独立评审放行。

验收边界由本任务指定：实际 `docker/handback.sh`、真实发布 Viewer 端口、HTTPS 入口、PG16 与临时文件。仅操作本轮唯一命名的隔离栈和合成数据；保留现有部署与历史证据。失败后不自动接回旧写者，必须先恢复受保护的原生 Viewer 处理未结算操作，再从初检重跑。

状态与恢复：`原生运行 → 原生初检/旧目标核对 → 双入口同时停接并无限期优雅排空 → 两端退出证明 → 原生终检/旧目标再核对 → 仅启动守卫与 nginx 并双探测 → 私有旧写者 → 双探测最终验收`。项目锁防止两个交接脚本并发；操作期间不得有其他部署命令启动或重建原写者。原生终检在 listener 已关闭且全部受理 handler 完成后执行，控制脚本还会核对原容器 ID 未变且仍停止，再进行切换。

初检失败不切换当前入口。排空/终检失败不创建旧写者：保持 nginx 停止，原生容器保留；先查明异常退出原因，再 `docker start <原生 Viewer ID>` 恢复其受保护的直接发布端口，在该入口重试/恢复未结算操作，保留原 ETag、回执与文件；结算后从初检重跑。若原容器已在候选入口启动阶段被替换，则先按保存的原生 Compose 文件重建 reviewed Go Viewer（保留 0089 与原 PG/profile 卷，带 handoff-dir），禁止恢复未受保护的旧 TS。手工强杀只会得到失败结果，不能代替排空证明。

支持边界：原生端须先运行本轮带本地交接状态的 Go 二进制；旧版无状态证明时先拒绝。私有回退镜像仍支持原 `node dist/app/viewer.js` 入口，任意自定义旧写者 entrypoint/command 因无法证明配置加载过程而拒绝。控制面不发布 TCP 端口，状态中没有 DSN/口令；HTTPS 功能探针沿用本机证书的现有自签名验收方式。交接期间永久删除持续由守卫返回 503，其余旧功能在私有写者就绪后恢复。

实绩与日志（均在 `/tmp/wg-3b-r6-mLtIhk/`）：`compose-final.log` 为最终定向 Compose 14/14，`compose-race.log` 为 race 构建的两条并发路径 2/2；`inplace.log` 为原地交接 1/1，含 HTTPS 守卫上游、私有写者不可达、Secure Cookie、同源 WS 101、原回执重放 200 与重跑；冷启动正对照在 `compose-five.log` 中通过，但该批次另有夹具失败（9 秒客户端超时、Docker TCP 代理误作应用停接），不把该批次算作全通过。修正后的长请求与实际 HTTP 停接证据在 `compose-final.log`。`3b.log`、`3b-race.log` 各 70/70，`contracts.log` 冻结契约 7/7，`container-drain.log` 容器排空 3/3，typecheck、目标 Viewer 静态构建、Go Viewer 单测/race 与目标 Go vet 均通过。实测二进制的构建信息与 SHA-256 保存在 `binaries.log`。

本批实际命令：`CGO_ENABLED=0 go build -trimpath -o dist/bin/weibogroup-viewer-static ./cmd/weibogroup-viewer`；`node --import tsx --test --test-name-pattern 'both published entries drain|the final check catches|nonzero native|both real entry probes' contracts/pr3b/docker/handback.test.ts`；race 使用 `CGO_ENABLED=1 go build -race -trimpath -o dist/bin/weibogroup-viewer-handoff-race ./cmd/weibogroup-viewer` 后，设置 `WEIBO_CHAT_TEST_STATIC_VIEWER_BIN="$PWD/dist/bin/weibogroup-viewer-handoff-race"` 并以 pattern `both published entries drain|the final check catches` 执行同一文件。完整交接复跑入口为该测试文件，不指定 pattern；使用本地已存在的 `WG_ROLLBACK_VIEWER_IMAGE`（默认对照镜像 `weibogroup-viewer:go-api-4562a69811a3`），每例自建并回收独立 Compose/PG16/Redis、合成身份及临时 profile。

其余实际命令：隔离 PG/Redis 环境中的 `npm run test:pr3b`、`GOFLAGS=-race npm run test:pr3b`、`npm run test:contracts`，以及 `WEIBO_CHAT_TEST_VIEWER_BIN="$PWD/contracts/pr3b/container-viewer.sh" node --import tsx --test contracts/pr3b/drain.test.ts`、`go test ./cmd/weibogroup-viewer ./internal/viewer`、同一范围的 `go test -race`、`go vet ./cmd/weibogroup-viewer`、`npm run typecheck`。未重新运行与本轮交接修改无关的完整前端或全仓套件；旧确认框/恢复字节用例由 3b 契约继续覆盖。

交接执行命令沿用 `WG_HANDBACK_BINARY=<本轮静态二进制绝对路径> WG_ROLLBACK_VIEWER_IMAGE=<已核验回退镜像> COMPOSE_FILE=docker-compose.yml:docker/compose.viewer-handback.yaml COMPOSE_PROJECT_NAME=<项目> sh docker/handback.sh`。开始前原生 Viewer 须带本节的 `-handoff-dir`；脚本缺少可核实的本地状态、原进程退出异常、库/schema/表身份不一致或任一入口探针失败均返回非零。仅两个入口在旧写者启动后也通过最终探针时才报告成功。恢复路径见上文：终检失败保留原生容器并经其受保护端口结算；已启动候选入口后失败则恢复原生 Compose 配置，先查明异常退出原因，再重跑。未注入 OOM 或自动重启故障；该两项只有 wait/inspect 拒绝逻辑，退出 17 与 137 已实测。本机实际部署保持原样。



## 3b Compose 接回入口与可信入口复核修复（2026-12-04，待原评审复核）

本轮从 `92b08a69d26695dcdc254b89965cc82a5ef83ff1` 起，修复续审在实际 Compose 交接上的一条 P1 与一条 P2。对照 `4562a69811a357ccfaeed47022d85ceba522f381`，回退点 `e50600671d26e08c05d641b648349a516f70cb0e`。旧确认框与文件恢复原例保留并继续通过。评审原始日志在 `/tmp/wg-review-92b-Uw3jLn/`（verdict 及 inplace/compose/extended 系列），其负对照即 92b08a6 的实测错路。

**P1 原地切回的上游混淆。** 评审复现：已有原生 Go Viewer 与 nginx 运行时，候选 overlay 的 `up -d --wait nginx` 沿用 nginx 容器，其启动时缓存的上游 `10.201.5.4:8787` 恰被私有 TS 重新占用，HTTPS 就绪检查仍返回 200 而实际后端已是无守卫的旧端。修复分三层，均落在迁移分支与隔离测试栈：

1. **网络结构**（`docker/compose.viewer-handback.yaml`）：定义专属 `handback` 网络（默认 `10.213.7.0/24`，`WG_HANDBACK_SUBNET` 可整体覆盖）；nginx 只挂该网络并固定 `WG_HANDBACK_INGRESS_IP`（默认 `10.213.7.5`）；守卫同时挂 default（PG/Redis/私有写者）与 handback（固定 `WG_HANDBACK_GUARD_IP`，默认 `10.213.7.10`）；私有 `viewer-rollback` 只挂 default。nginx 与私有写者不共享任何网络：名称互相不可解析、地址不可路由，旧地址复用不可能命中私有 TS。Docker 的按共享网络端点解析使 nginx 对 `viewer` 只解析到守卫的 handback 地址（实测 `getent hosts viewer` 恰为该 IP，且不等于私有写者地址）。
2. **一体交接流程**（`docker/handback.sh`，实际执行的命令）：预检（`compose config --quiet`、守卫二进制存在可执行、回退镜像在本地、`viewer_account_purges where not settled` 为零，非零要求先用原生 Go 结算）→ 阻断（`compose stop --timeout 10 nginx`，公开入口拒连）→ 排空（`docker stop --timeout=-1` 当前 Viewer，打印退出码）→ 切换（`compose up -d --pull never --no-build --wait viewer viewer-rollback`）→ 守卫核验（对发布 Viewer 端口的未认证 DELETE 必须返回 503 `ACCOUNT_PURGE_UNAVAILABLE`；裸 TS 是 401，其余一律失败）→ 重建（`compose up -d --force-recreate --wait nginx`，强制重建以挂载新网络并重新解析）→ 恢复判定（对实际 HTTPS 入口重复同一功能探针，通过才算恢复；失败则再停 nginx 并退出非零）。就绪 200 不作为证据。任何失败路径 nginx 保持停止：入口拒绝连接而非指向无守卫后端；中途重跑幂等。
3. **实测**（`contracts/pr3b/docker/handback.test.ts`，隔离 Compose、合成身份、临时 profile）：原生 Viewer 在位时注册属主、建号归档并以原生 If-Match 完成删除（回执 settled+committed），随后运行脚本：排空退出码 0、输出 handback complete。结构核验：nginx 网络恰为 `<project>_handback`；viewer-rollback 零发布端口且不在 handback；从 nginx `getent hosts viewer-rollback` 以非零退出失败。行为核验：经 HTTPS 由私有 TS 重建同属主同 ID 同路径替代账号（1 行 1 群 1 大 MID 消息、文件字节 replacement）；发布 Viewer 与 HTTPS 两入口 × 裸/原 ETag DELETE 均 503，快照逐项保持、回执不变，`/api/auth/me` 200。评审的裸 `up -d --wait nginx` 误用命令复跑后 HTTPS 探针仍为守卫 503。完整重跑一次脚本同样安全完成。守卫二进制指错时预检退出码 2，运行中的原生入口不受影响继续应答 200。回到原生 Go（`--remove-orphans` 移除私有写者）：裸 DELETE 428 `ACCOUNT_INSTANCE_REQUIRED`，原 ETag 重放 200 返回原回执（1 群 1 消息），替代数据保持。冷启动对照：全新项目按 overlay 启动，两入口 503、Secure 会话、私有写者零发布端口。

**P2 默认可信入口。** overlay 默认 `-trusted-ingress ${WG_TRUSTED_INGRESS:-10.213.7.5}`，即 nginx 在专属网络上的固定地址；可信转发头范围精确为这一个地址。来源是同一文件的 handback 网络 ipam 子网与 nginx 静态 `ipv4_address`（与 `WG_TRUSTED_INGRESS` 默认值同处一处定义，覆盖时需与子网一致）。实测（默认值启动，不设任何 WG_* 环境变量）：经实际 HTTPS 入口注册 201，`wg_session` 带 `Secure`；失败登录在 `security_audit_events` 记录 handback 网关 IP（真实客户端经 nginx 追加），不是 nginx 自身地址；已登录同源 WS 握手 101（Origin 匹配 X-Forwarded-Proto/Host/Port 推导值），错误 Origin 403 `WEBSOCKET_ORIGIN_REJECTED`。nginx 重启与守卫 `--force-recreate` 后上述全部复验通过（Docker 重启会重分配动态发布端口，测试每次重读实际端口）。原有约定保持：直连注册的会话不带 `Secure`；直连携带伪造 `X-Forwarded-For: 9.9.9.9` 的失败登录记录真实套接字对端，与不带头的直连一致且不等于伪造值。

**复跑。** 本轮实绩（HEAD `3773078`）：Compose 原地切回 **2/2**（含重跑与预检失败路径，88.5 s）、冷启动对照同套；3b 普通与 race 各 **70/70**，冻结契约 **7/7**，容器排空 **3/3**，typecheck、Go build/vet 通过。静态二进制构建信息 `3773078`、vcs.modified=false，SHA-256 `62b78bab66bcfad82e1cf466220d7157e8ae890afc73ac5ab5a6358df8878f58`，Compose 复跑即用该二进制。日志在 `/tmp/wg-3b-r5/`（compose、3b、3b-race、contracts、drain、typecheck、govet、static-vcs）。隔离 PG/Redis 为一次性容器 `wg-3br5-pg`/`wg-3br5-redis`；本机实际部署（`/opt/code/weibogroup` 的 dev 工作区与 `weibogroup-*` 容器）未改动。交接命令的生产入口：在部署检出内 `WG_HANDBACK_BINARY=<静态二进制> WG_ROLLBACK_VIEWER_IMAGE=<回退镜像> COMPOSE_FILE=docker-compose.yml:docker/compose.viewer-handback.yaml COMPOSE_PROJECT_NAME=<项目> sh docker/handback.sh`；恢复服务的条件是脚本末尾 HTTPS 功能探针通过，而非任何就绪检查。


## 3b 续审修复与实际接回（2026-12-04，待原评审复核）

本轮从已核实的 `7f6223dd74a696815677b6e4c363e3ad2b11f83d` 起，修复续审发现的两条 P1 与一条 P2。行为对照仍为 `4562a69811a357ccfaeed47022d85ceba522f381`，整批回退点 `e50600671d26e08c05d641b648349a516f70cb0e`。生产代码与前端为 `87b802b`，双端回放用例为 `574a336`，Docker 接回夹具为 `5ab9ca7`。评审原始日志在 `/tmp/wg-review-7f6-YkpnVZ/`（continued-router、continued-rollback、continued-scope、continued-stamp），其负对照即修复前 7f6223d 的实测误删。

| 续审发现 | 修复后的实际观察 |
| --- | --- |
| P1 切回旧端后，已结算删除的原 ETag 重试仍会删掉新实例 | 交接期公开入口一律失败关闭：`-handback`、`legacy`、`identity` 三种路由选择下，对 settled、pending、fresh 三类账号 × 裸请求与原 ETag 两种凭据，DELETE 全部 503 `ACCOUNT_PURGE_UNAVAILABLE`；替代账号行、群、大 MID 消息、实例 UUID 与新 profile 字节逐项保持，回执状态不变。未结算对照保持 `committed=true, settled=false`，待原生 Go 回口处理。切回原生 Go 后，settled/pending 带原 ETag 重放均 200 返回原回执（1 群 1 消息计数）并结算，替代数据仍保持；他属主持同一 If-Match 为 404。回退二进制 `e506006` 收到 `-handback` 直接退出码 2，不会成为公开守卫。 |
| P1 切换前打开的确认框会误删替代账号 | 按原评审方法完整重放：Chromium 在原生 Go 上打开新确认框（绑定当时显示的实例），旧 TS 删除重建并归档同名账号，切回 Go 提交旧框，浏览器实际发送原 If-Match，返回 412 `ACCOUNT_INSTANCE_CHANGED`，替代行与文件保持；交接期由旧端页面打开的确认框（上线前端不发 If-Match）提交得 428 `ACCOUNT_INSTANCE_REQUIRED`；两次切换后的迟到请求同样 428/412。展示当前实例再明确删除的正常控制为 200，行清零且文件清理。裸 DELETE 一律 428 且不产生回执。服务端在删除事务 `for update of a` 行锁下复核实例、属主、路径与归档状态。 |
| P2 恢复记录时间值合法但偏 1 ms 时误报恢复成功 | 真实回滚留下暂存后，把待恢复记录的 stamp 改为 -1、0、原值+1 ms：restore 均 503 `PROFILE_RECOVERY_PENDING`，记录保持 `settled=false` 且被改值原样保留，归档不解除，暂存目录原字节保留、原路径不出现；同属主无关账号写请求 200。操作员还原正确 stamp 后 restore 200 取回原字节。零值 profile（纯数据库删除）下同操作 UUID 的暂存物同样视为矛盾证据而保留。 |

**接回入口的失败关闭。** `-handback` 启动参数只允许 legacy 路由组，代理在转发前拦截 `DELETE /api/admin/accounts/:id`，返回 503 并保留其余方法原样转交；条件删除不再透传给不识别 If-Match 的旧 TS。`docker/compose.viewer-handback.yaml` 让发布的 Viewer 端口与 nginx 继续指向带守卫的静态二进制，`viewer-rollback`（上线镜像）作为私有写者不发布任何端口。Compose 实测：发布 Viewer 与 HTTPS nginx 两个入口的裸/带 ETag DELETE 均 503，私有写者零发布端口，替代账号、消息与文件字节保持，回执 `settled+committed`，`/api/auth/me` 经守卫仍 200。永久删除在交接期有意整体关闭：回执重放等待原生 Go 回口，或由操作员用原生 Go 处理后仍可返回原结果。

**确认与回执协议。** 归档账号列表现在为每一行返回 `purgeConfirmation`（当前实例 UUID），不再限于已有历史回执的账号；前端确认框把该值作为 If-Match 提交，缺失实例标识时提示刷新重新确认，不会静默取最新实例替代旧确认。`previousPurge` 要求唯一且格式合法的带引号 If-Match：匹配已提交回执即返回原结果（未结算先结算），不匹配则进入 `purge`，由 `startPurge` 在删除事务内以行锁复核实例。实例复用 0089 的 `viewer_account_instances`、回执表与触发器，无新迁移。

**复跑。** 在隔离 PG16/pgvector、Redis、两位合成属主与真实临时 profile 上运行。本轮（`5ab9ca7`）实绩：3b 普通与 race 各 **70/70**（含双端回放与 Docker 停接），Docker 接回夹具 **1/1**，typecheck、db:check（90 项）、Go build/vet 均通过，Go 单测普通 38 通过、4 项原有条件夹具跳过，race 全部通过，PR 2 race **61/61**。中断前同树实绩（`87b802b`+`574a336` 内容）：3a 普通/race 各 **63/63**、计划 **9/9**、冻结契约 **7/7**、完整 TS 后端 **1231/1231**、相关 Chromium **38/38**、PR 2 普通 **61/61**、build:all 通过。日志在 `/tmp/wg-3b-r4/`（compose、3b、3b-race、3a-race、plans-race、pr2-race、gotest、gotest-race、drain、typecheck、dbcheck）与 `/tmp/wg-3b-r3/`（first、handoff、3a、plans、pr1、pr2、frontend、full）。静态二进制构建信息 `5ab9ca7`、vcs.modified=false，SHA-256 `50c4cbceb380e3db70a4180dc60f999695484ccbad00ab05bf2b8509cbf8b42d`，Compose 复跑即用该二进制。本机实际部署（`/opt/code/weibogroup` 的 dev 工作区与 `weibogroup-*` 容器）未改动；仅清理了本轮一次性测试容器。

## 3b 同名账号删除、恢复和撤会话复验（2026-12-04，待原评审复核）

本轮起点 `8362f3f3362ff23046d22035e470fa0f7e9a77e5`，固定上线程序 `4562a69811a357ccfaeed47022d85ceba522f381`，整批 3b 路由回退点 `e50600671d26e08c05d641b648349a516f70cb0e`。迁移及账本断言在 `f3c699b`，Viewer、前端重新确认及撤会话修复在 `f96df3c`，真实交接及升级用例见 `1f995ab`、`32ea6d8`、`73be3ad`。原七项已由原评审独立确认，本轮保留这些用例及 Docker 停接步骤。

| 正常入口及故障窗口 | 实际观察 |
| --- | --- |
| DELETE 成功提交，回复丢失，Go 暂时无法重连 | 客户端先收到 503 和原实例的 ETag。原写进程停止，分别由第二个 Go 和旧 TS 为同一属主创建同 ID、同路径的账号，写入不同内容并归档。重启后，连续两次无条件重放均为 409 ACCOUNT_INSTANCE_CHANGED。用原 ETag 重放均为 200，两条原消息、一个原群的删除计数与首次提交一致。逐项核对替代账号的完整 PG 行、实例 UUID、新群和大 MID 消息，以及新 profile 的字节都保持一致。对替代账号重新确认后可删除；其中一次由 Chromium 实际打开归档账号卡，输入账号 ID，检查发送的新 If-Match、HTTP 200、最终零账号行和文件清理。修复前独立二进制在同一场景的无条件重放返回 200，替代行及新文件都被删除。 |
| DELETE 回滚后，旧 collector 完成已在途的定向扫码 | 先通过 Go 发起扫码，等旧 collector 已向回环上游查询，再归档、截断提交、断开恢复连接并停止 Go。旧 collector 此时确认身份并写回原账号，尝试成功，代际从 0 到 1，xmin 改变，实例 UUID 相同。重启 Go，HTTP restore 返回 200，原路径恢复原字节；旧 Viewer 可用原会话读回账号。此前 8362f3f 的相同旧 collector 实测同样完成扫码，但两次 restore 都为 503。独立的真正替代行、路径被占用、明确提交失败、提交回复迟到等控制也仍在回放中。 |
| 管理员 POST revoke-sessions | 旧 TS 与 Go 对包含空 username 和额外字段的合法 JSON 均返回 200，目标 /me 为 401，PG 有效会话数为 0，管理员自身会话仍为 200。损坏正文先返回 400 FST_ERR_CTP_INVALID_JSON_BODY，PG 有效会话数保持原值，目标 /me 为 200。重新登录后用空的无类型请求可正常撤销。注册和修改用户名仍拒绝非法名称。旧候选对多余 username 返回 400 INVALID_USERNAME，目标 /me 为 200，有效会话数为 1。 |
| 历史目录名、坏记录与升级 | 4562a69 登记形如 `.wg-purge-<UUID>.json` 的直接子目录。Go 能读取并修改这个账号，另一属主也能登记同样格式的新目录；独立的历史暂存格式目录名同样可用。人为截断旧记录后，仅有匹配暂存目录的账号 restore 为 503，同一属主的其他账号以及另一属主的管理操作成功，坏记录、原字节和暂存文件原样保留。另损坏一项 PG 待恢复记录的时间值，关联操作为 503，不相关的创建成功；还原该值后 restore 取回原文件。分别用真正的 8362f3f 进程留下已提交及已回滚的旧文件记录，再升级到 0089。已提交的旧删除完成登记并保护旧 TS 重建的账号；回滚的原账号在升级后 UPDATE 仍可还原。 |

**0089 与重试协议。** 0089 原地为已有账号登记 UUID，并捕获迁移当时的 xmin 以读取旧记录；账号表本身不需要重写。旧程序的 INSERT 由 PG 触发器自动登记新实例。UPDATE 和旧 collector 写入凭据不会换实例，DELETE 与实例行由外键同时提交或回滚。新日志存于 `viewer_account_purges`，按属主/账号及路径定位，每个操作有独立 UUID。移动目录前先持久化意图，删除事务先锁该记录，再次核对实例、属主、路径及归档状态，并将返回值与业务删除一起提交。恢复进程锁同一记录判定最终状态。已回滚的删除只还原到原实例的空路径。成功删除的回执持续保留，使跨连接、跨重启的重放能返回原结果。记录中没有口令、会话、Cookie 或消息正文。

原生 `DELETE /api/admin/accounts/:id` 的 ETag 标识本次针对的账号实例。结果暂时待定时可保留该响应头，之后把带引号的值作为 If-Match 重试。同名账号重建归档后，无条件 DELETE 返回 409，操作方重新读取 `GET /api/admin/accounts?state=archived`、核对账号并确认，用该行 `purgeConfirmation` 的带引号值提交新删除。账号卡的二次输入确认使用同一协议；不会从一条失败的请求自动转删替代行。未命中回执且实例不匹配的条件请求针对已归档账号返回 412。已知的旧式回执缺少原统计，兼容处理不会推算已删除的数据量。

**升级和交还。** 0089 的 SQL SHA-256 为 `de897704b929dc00cb18d377ca75eb4e06f646587347bb859af2f83623199655`，journal 时间为 `1796332234957`。测试分别断言原 89 行哈希/时间和第 90 行，并在空库、0082、两种 0088 历史上并发打开、重启和接回旧版本。原有 SQL 和原 0082→0088 的冻结样本保持原值。正常旧写者在升级后的同一 PG 继续创建和更新账号。切回应用时保留 0089、触发器和回执，PG 与 profile 卷成对交接。若另外配置了独立权限的旧写者，其账号 INSERT 也需有触发器写入实例表的权限；本轮实测使用迁移及业务共用的测试角色。

交还删除写口之前，先停止新写入，保持网关已有响应连接，用下节已验证的 `docker stop --timeout=-1` 排空当前写者。通过下列只读查询核对未结算的操作，同时核对旧式暂存和未确认的客户端结果。用持有该操作的 Go 写口处理重试；旧 TS 不识别 If-Match，不能把仍在途的条件删除转给它。旧格式坏记录找不到可证明的关联、升级前原行已变且无充分身份依据、文件冲突、卷不可用等情况需保留实物并人工核对，避免在交还前清空目录。仅在隔离 Linux 回环环境使用合成数据；生产流量维持原部署。

```sql
SELECT operation_id, owner_user_id, account_id, result IS NOT NULL AS committed
FROM viewer_account_purges WHERE NOT settled;
```

**独立复跑。** 需要专用 PG16/pgvector、Redis、可建临时库的测试角色、Node 26、Go、Chromium、openssl、固定 Git 对象及 npm 依赖。数据库启用 logging_collector 与 jsonlog 供既有性能专题读取，端口 53141 留给端口移交试验。将 WEIBO_CHAT_TEST_DATABASE_URL 和 WEIBO_CHAT_TEST_REDIS_URL 显式指向回环测试服务，将 WEIBO_CHAT_DB_URL、REDIS_URL 分别设为同一对测试地址。下面按顺序运行；并行运行不同套件时分别使用专用 Redis、端口及独立输出二进制。

```sh
git -C /opt/code/weibogroup diff 8362f3f..admin/go-backend
npm run build:all && npm run typecheck && npm run db:check
npm run test:pr3b && GOFLAGS=-race npm run test:pr3b
CGO_ENABLED=0 go build -trimpath -o dist/bin/weibogroup-viewer-static ./cmd/weibogroup-viewer
WEIBO_CHAT_TEST_VIEWER_BIN="$PWD/contracts/pr3b/container-viewer.sh" node --import tsx --test contracts/pr3b/drain.test.ts
npm run test:pr3a && npm run test:pr3a:plans
GOFLAGS=-race npm run test:pr3a && npm run test:pr3a:plans
npm run test:contracts
npm run test:pr2
GOFLAGS=-race npm run test:pr2
node --import tsx --test --test-name-pattern='subscription acknowledgements' contracts/pr2/realtime.test.ts
go build ./... && go vet ./... && go test -count=1 ./... && go test -race -count=1 ./...
npm test
npm run test:frontend -- --config=playwright.loopback.config.ts --workers=2 account-rescan-cancel.spec.ts admin-core.spec.ts admin-operations.spec.ts
```

**实际结果。** 最终实现 `73be3adddf3a9696f105110ba6cfe193365a0a22` 的 3b 普通与 race 各 **69/69**，Docker 停接 **3/3**。容器停止接收连接后，已受理的写请求继续等锁 11.5 秒，放锁后客户端收到 200，容器退出 0，旧 Viewer 接回看到一条账号。3a 普通与 race 各 **63/63**，对应查询计划各 **9/9**；PR 1 冻结契约 **7/7**，完整 TS 后端 **1231/1231**，相关 Chromium **38/38**。上述套件零跳过。build:all、build:viewer:go、typecheck、db:check（90 项）、Go build/vet 均通过。Go 普通与 race 单测各 **41 通过、4 个原有条件夹具跳过**，名称沿用下节记录。

PR 2 普通 **60/61**。唯一失败是 4562a69 的 TS Viewer 在 Redis 断线回放后未在测试看门狗期限内退出。单跑同一用例 **1/1**，PR 2 race **61/61**，均零跳过，与评审认定的既有间歇现象一致。修复前二进制在历史目录对照中返回 500；本轮候选对同一合法目录及其他属主操作均返回 200。运行日志在 `/tmp/wg-3b-r2/`，逐项复核可读 `before.log`、`before-layout.log`、`accepted-3b.log`、`accepted-race.log`、`accepted-container.log` 和 `peer-retry.log`。3c 待原评审放行。

## 3b 独立评审修复（2026-12-04，待原评审复核）

本轮从 `0d45ec309f1574bf12703fbce893623d05530f78` 起。行为对照固定为 `4562a69811a357ccfaeed47022d85ceba522f381`，整批回退点为已放行的 `e50600671d26e08c05d641b648349a516f70cb0e`。生产代码分为 `69eb296`、`338a289` 两个提交，双端回放及容器入口截至 `629ceff25eafa3ba27e026e6270d3df5b69aea4a`。路由组及所有权见下节。正常写请求均由被测进程直接处理，沿用同一套授权、数据库和 HTTP 入口。

| 项目 | 上线 TS 与修复版 Go 的真实观察 | 修复前 Go 的对照 |
| --- | --- | --- |
| 已归档账号删除 | 在 accounts 上安装延迟到 COMMIT 的约束触发器。DELETE 均为 500，账号仍为 archived，原路径文件内容逐字相同，暂存目录为零。随后通过 HTTP restore、PATCH 和列表读取重新启用该账号。另保留原有 SQL 语句执行失败的回滚用例。 | DELETE 同为 500，账号行保留，但原路径文件缺失，留下一个暂存目录。 |
| SIGTERM 排空 | 先在 PG 观察到账号创建的未授锁请求，再发 TERM。TCP 新连接被拒后继续持锁 11.5 秒，此时进程仍在。放锁后客户端收到 200 和账号 ID，进程退出 0；旧 Viewer 在同一端口、同一 PG 用原会话读到恰好一条新账号。Linux 容器内对 PID 1 执行同一试验并使用 `docker stop --timeout=-1`，同样通过。 | 放锁前进程已退出 1，客户端连接中断；PG 和旧 Viewer 均为零条。 |
| OIDC 默认 443 | 回环 TLS 提供方分别使用「issuer 隐式、三个端点显式」和反向拼写。每组均由 TS 和 Go 分别发起，再交另一端完成回调，登录与回调均为 302，最终 /me 为 200 且身份正确。专用 CONNECT 中继仅连接夹具的 TLS 端口；证书、issuer 声明值、客户端登记、签名、state、nonce、PKCE 和 redirect 校验仍实际生效。 | Go 发起为 503；TS 发起后交 Go 回调为 401。 |
| 声明 JSON 的写请求 | 空 JSON 登出为 400，错误码 FST_ERR_CTP_EMPTY_JSON_BODY，随后 /me 仍为 200。损坏 JSON（含 BOM 情形）为 400，未授权请求优先 401；错误正文不会归档账号。单 BOM 加有效正文可归档，无 Content-Type 的正常登出为 200，随后 /me 为 401。保留 3a 批查的媒体类型、BOM 及错误正文对照。 | 空 JSON 登出为 200，随后 /me 为 401。 |
| 首次跟踪 | 同账号先有一项同级回填（到期值 1）。新增 initial-backfill 的原始 next_run_at 为 0，状态 oldestDueAt 为 0；固定旧 collector 实际领取新群。profile-sync 维持当时的 epoch 秒，间隔 86400 秒。 | 新回填写入当前秒，oldestDueAt 为 1，旧 collector 先领取原群。 |
| 列表 HEAD | 从注册的读取方法分派。对 token、token 审计、应用用户、安全审计、账号等 9 个端点分别比 GET/HEAD，状态 200、Content-Type/Length 和缓存头相同，HEAD 正文为空。PG 触发器确认两种方法均未增删改四张列表业务表。受保护会话仍记 last_seen_at，另用 token 对 v1 状态发 HEAD，审计原始方法为 HEAD、状态为 200。 | token、应用用户、安全审计三个列表为 400，账号列表为 409。 |
| 注册审计 | 允许注册时并发三个请求，由初始化锁授予一个 admin 和两个 user；再注册一名普通用户。审计端点及 PG 里的 actor、target 和 detail_json.role 对应每个用户的实际持久角色。 | 注册成功，detail_json 为 {}。 |

**提交结果未知时的文件处理。** 在挪动文件前先落盘并同步恢复记录，其中只有数据库 OID、事务 xid8、原账号行 xmin、属主、相对路径和操作标识。收到明确回滚时，在原账号行与 profile 路径锁下恢复；Linux 用原子 no-replace rename。COMMIT 回复丢失时通过独立连接读取 PG16 的 pg_xact_status，进程重启后对该账号重试也可处理。已提交只清理该操作唯一的暂存名。未提交只还原到原行的空路径。同名替代行或已占用的目录均保全；未知、在途或无法连库返回 503 PROFILE_RECOVERY_PENDING。已确认提交后若磁盘清理失败，保留记录供重试。文件需与原 PG 集群、数据库及 profilesRootDir 成对使用。若事务历史已不可查询、目录冲突持续、或平台缺少原子恢复操作，保留两份数据，交由操作者核实。

`contracts/pr3b/purge-recovery.test.ts` 在真实 PG 协议上分别截断 待发送的 COMMIT 和 PG 已确认但尚未到达客户端的回复。独立连接先确认原事务后端已结束、账号行实际存在或缺失，再释放客户端连接。可即时查证时观察到 500 并还原原文件，或 200 并清理已提交文件；无法重连时两类均为 503。重启后实际读取原字节，或清完旧暂存后重新创建。另验原路径已有新文件、账号同名同属主但行已替换、以及成功删除的回复尚未到达时新建账号，这三种情况下均没有错置或删除新文件。该组故障试验针对 Go 恢复协议，旧 TS 的确定回滚和正常提交另由 HTTP 对照。两侧均使用单连接池。

**复跑。** 使用独立回环 PG16.14/pgvector 0.8.5、Redis 7.4.11；四个数据库/Redis 环境变量的用途见下节。PG 角色需能建临时数据库并读性能日志，启用 logging_collector 和 jsonlog；OIDC 夹具使用 openssl 与支持环境代理的 Node 26，浏览器使用 Playwright Chromium。所有凭据及文件内容均由测试生成。以下按顺序运行；独立性能测试继续使用本轮 Go 二进制。Docker 附加实测需要本机已有 redis:7.4-alpine 镜像，容器只挂载测试目录、构建的静态资源与二进制。

```sh
git -C /opt/code/weibogroup diff 0d45ec3..admin/go-backend
npm run build:all && npm run typecheck && npm run db:check
npm run test:pr3b && GOFLAGS=-race npm run test:pr3b
npm run test:pr3a && npm run test:pr3a:plans
GOFLAGS=-race npm run test:pr3a && npm run test:pr3a:plans
npm run test:contracts && npm run test:pr2
GOFLAGS=-race npm run test:pr2
go build ./... && go vet ./... && go test -count=1 ./... && go test -race -count=1 ./...
npm run test:frontend -- --config=playwright.loopback.config.ts --workers=2 account-rescan-cancel.spec.ts admin-core.spec.ts admin-operations.spec.ts
npm test
CGO_ENABLED=0 go build -trimpath -o dist/bin/weibogroup-viewer-static ./cmd/weibogroup-viewer
WEIBO_CHAT_TEST_VIEWER_BIN="$PWD/contracts/pr3b/container-viewer.sh" node --import tsx --test contracts/pr3b/drain.test.ts
```

负对照可在一次性目录中检出原候选，构建其二进制，然后从当前仓库运行同一套断言。预期旧 Go 断言失败；运行器也计入失败子测试的父级。

```sh
replay=$(mktemp -d)
git worktree add --detach "$replay/base" 0d45ec309f1574bf12703fbce893623d05530f78
(cd "$replay/base" && go build -o "$replay/viewer" ./cmd/weibogroup-viewer)
WEIBO_CHAT_TEST_VIEWER_BIN="$replay/viewer" node --import tsx --test --test-concurrency=1 contracts/pr3b/responses.test.ts contracts/pr3b/drain.test.ts contracts/pr3b/oidc-origin.test.ts
git worktree remove "$replay/base"
```

**切回条件。** 网关先停止将新写请求送往待排空进程，保留已受理的上游连接。向独立 Go 容器发送 TERM 并等待其完成，可用 `docker stop --timeout=-1 <待排空Viewer>`，确认退出码为 0；核对客户端响应、PG 实际提交，确认 profilesRootDir 下的 `.wg-purge-*.json` 都已处理，再将该组交回同库旧 Viewer。PG 一直不放锁时，排空会继续等待，可在 PG 查明阻塞事务。生产 Compose 的 viewer 尚未指定 stop_grace_period，其他 worker 的 35/70 秒不适用于 Viewer。网关 nginx/nginx.conf 的一小时超时属于 WS，普通 API 继承上级超时；交接前应核实有效的上游、网关及客户端超时，覆盖预计持锁窗口，并保持原连接至响应完成。以同一写请求的结果和对应账户记录核实超时响应后再决定是否重试。此次实测为回环 HTTP、旧端进程及一次性 Go 容器；线上网关、服务和流量继续使用既有部署。

**运行结果。** 3b 普通与 race 各 **62/62**，Docker 停机对照 **3/3**。两份 3b 二进制构建信息均为 `2678db0`、vcs.modified=false，容器使用的静态版为 `629ceff`、vcs.modified=false。3a 普通与 race 各 **63/63**（各含 159 个实际 HTTP 响应对照），对应查询计划各 **9/9**。第一阶段冻结契约 **7/7**，完整 TS 测试 **1231/1231**，相关 Chromium E2E **38/38**；这些套件零跳过。build:all、build:viewer:go、typecheck、db:check（89 项）、Go build/vet 均成功。Go 普通与 race 各 **41 通过、4 项原有条件夹具跳过**，名称见下节历史实绩。

PR 2 race **61/61**。PR 2 普通三次均 **60/61**、零跳过。唯一失败在 `contracts/pr2/realtime.test.ts` 的一小时轮询/撤回用例结尾：消息对照与 Go 观察者退出已通过，固定 4562a69 的 TS Viewer 在断 Redis 后收到了 SIGTERM 并输出 shutting down，30 秒仍未退出，由原测试看门狗结束。独立检出本轮修改前的 0d45ec3，在同一专用环境单跑该用例同样失败；具体悬停的内部调用未确定。复跑入口为 `node --import tsx --test --test-name-pattern='subscription acknowledgements' contracts/pr2/realtime.test.ts`。其余阶段历史时序记录继续保留。

本机工件在 `/tmp/wg-3b-r1/`。核对七项可读 `before.log`、`before-responses.log`、`accepted-3b.log`、`accepted-3b-race.log` 与 `accepted-container.log`；PR 2 普通失败与旧候选复现分别见 `peer-final.log` 和 `peer-base.log`。3c 待原评审放行。

## 3b　Go Viewer 身份与账号管理（2026-12-04，待原 PR 评审）

原评审已放行 3a 完整提交 `e50600671d26e08c05d641b648349a516f70cb0e`。这是 3b 的起点与整批回退点。线上行为对照继续使用 `4562a69811a357ccfaeed47022d85ceba522f381`。身份与应用用户写口从 `561971e` 起，账号、扫码和命令队列从 `b9b52d5` 起，绑定失败处理、凭据失效与缓存见 `7aea4de` 及 `f2dea6a`。跨语言、浏览器和切回用例从 `1f97853` 起。最终验收代码为 `8d0bd90bb4d221dfa718afb6fabde5556f0f575e`。此批仅在隔离服务中运行。

### 开关与原生接口

`cmd/weibogroup-viewer` 增加两个独立写路由组，默认选择仍为 3a 读组。显式加入 identity 或 account-management 即可分组交接，写组要求正常数据库连接。只读影子模式继续服务读组。在 `internal/viewer/management.go` 有完整方法注册，延用旧路由的请求 schema 和共用迁移入口。下表 38 个方法中，两个 OIDC GET 仅在启用 OIDC 时注册。GET 同时支持 HEAD。

| 组 | 正常 HTTP 入口 | 资格及作用 |
| --- | --- | --- |
| identity | GET /api/auth/status、/api/auth/me。POST /api/auth/register、/api/auth/login、/api/auth/logout、/api/auth/change-password | 状态、注册和登录是公开入口，余项要求有效 wg_session。首次注册锁定原 bootstrap 用户行，关闭注册后仍允许一次初始化。 |
| identity | GET /auth/lazycat/login、/auth/lazycat/callback | 使用实际 issuer discovery、HTTPS、授权码、PKCE S256 和 RS256 核验。流程与待绑定 Cookie 共用旧端的 HMAC 格式、用途和十分钟有效期。平台首次初始化要求验证后的 ADMIN 组。迁移模式通过同源本地密码登录绑定 issuer+subject。 |
| identity | GET/POST /api/admin/api-tokens。GET /api/admin/api-tokens/:id/audit。POST /api/admin/api-tokens/:id/revoke。DELETE /api/admin/api-tokens/:id | 会话用户仅管理本人 token。创建时返回一次原始 token，哈希、前缀、范围、到期、使用计数与逐请求审计写入原表。 |
| identity | GET/POST /api/admin/application-users。PATCH /api/admin/application-users/:userId。POST /api/admin/application-users/:userId/reset-password、/api/admin/application-users/:userId/revoke-sessions。GET /api/admin/security-audit | 这些入口要求应用管理员。变更在原管理事务锁内重查操作者角色，禁止管理员在该入口修改自身，禁用、重置或撤会话可即时生效。 |
| account-management | GET/POST /api/admin/accounts。PATCH/DELETE /api/admin/accounts/:accountId。POST /api/admin/accounts/:accountId/archive、/api/admin/accounts/:accountId/restore。PATCH /api/admin/accounts/order | 按当前会话属主管理微博账号。普通用户可管自己的账号，应用管理员访问他人的微博账号仍受属主约束。永久删除要求已归档且旧 worker 租约已释放，与旧归档统计、级联记录和 profile 暂存名兼容。 |
| account-management | PATCH /api/admin/accounts/:accountId/groups/:groupId、/api/admin/accounts/:accountId/groups/order。GET /api/admin/stats | 自己的群可启停跟踪和排序。启用时按原页预算与已有 REST 游标提交 initial-backfill、profile-sync，PG 活跃作业唯一性避免重复入队。stats 复用 3a 的属主内聚合，供账号卡启动。 |
| account-management | POST /api/admin/onboarding。GET /api/admin/onboarding/:id。POST /api/admin/onboarding/:id/code、/resend-code、/verification-action、/cancel（后三个同属该尝试路径） | 创建和替代尝试持有原按属主命名的事务锁，锁读定向账号、保存目标账号与已知 UID。二维码到期以 PG 秒值返回。历史验证码/人工验证输入仍按原状态传递。旧 collector 继续负责领取、确认、替换凭据与推进账号代际。 |
| account-management | POST /api/admin/refetch-fid-meta。GET /api/admin/crawler/status、/api/v1/collection/status | 旧版实际独立命令提交入口按所属账号/群合并 repair-fids，TTL 为 300 秒。状态入口返回属主的 pendingCommands，外部 v1 投影要求 api:read 并省略租约持有者。旧公开 HTTP 没有通用的按命令 ID 任意入队或读结果端点。完成结果由原队列记录和旧 collector 写回。 |

本地密码沿用 scrypt 参数 N=16384、r=8、p=1、64 字节结果和原 base64url 格式。wg_session 的 Cookie 为 Path=/、HttpOnly、SameSite=Lax、Max-Age=604800，可信 HTTPS 有 Secure。依据 3a 的精确入口 IP 选取来源地址及协议。Redis 认证限流复用原键名、计数、首次 TTL 和成功后的用户/IP 桶重置，旧配置的进程内回退继续生效。安全审计写入原 PG 表。清理会话按原 30 天保留期在启动及每天运行。Go OIDC 使用锁定的 go-jose/v4 验签、issuer/audience/azp、nonce 和时间校验，并复用已冻结的安全回跳。未设置完整 OIDC 配置或 standalone 模式时保留关闭状态。

### 隔离验收和实际接回

- **身份。** 真实上线 TS 和独立 Go 在同一 PG 上分两轮轮换，分别由 TS/Go 签发，其对端读取、改密、撤权限或签发新凭据，再切回首端验证。核对 Cookie 属性、PG 存储摘要、盐及过期秒数、旧密码失败、新密码成功、改密保留当前会话并撤其他会话。还验证尚在库内的过期会话、撤销与到期 token、只读/只写 token 的 200/401/403、失败审计计数、按属主 404、删除后失效、429 与 Retry-After。在关闭注册的两端分别发出三个并发注册，结果均为一个 201 和两个 403，唯一管理员是旧 bootstrap 行。两个管理员并发互降角色时，仅一个请求提交，持续保留一个有效管理员。
- **OIDC。** 使用原 TLS 回环提供方及其独立登记的客户端/redirect URI。两种方向分别在发出跳转后停掉签发端，将流 Cookie 和授权码交给对端。核对 scope、PKCE、state、nonce、issuer、audience、azp、过期和授权码单次兑换。验证首次平台管理员、普通平台身份同名不合并、不安全回跳归根路径，以及迁移模式的同源密码绑定。旧端签的待绑定 Cookie 可交给 Go，反向也可用。错误来源或凭据不会建立错误的身份映射。
- **账号与队列。** 两名属主包含同群 ID、同大 MID 的记录。并发创建同一账号为 200/409。跟踪同一群两次只产生一条 initial-backfill 和一条 profile-sync。两次并发修复提交针对自己的两个账号，实际只留下两条 pending 命令，各自 TTL 为 300 秒。Viewer 切回后，四个独立旧 collector 进程在 PG 上同时等候，两两竞争一个账号的命令。放锁后每个账号一方 processed、一方 idle，两个 FID 各触发一次回环元数据读取，旧 FidWorkQueue 修复两条资产，原命令 ID 各自写成 succeeded。另验证归档将尚未领取的命令标为 expired、取消排队作业，恢复账号时保持禁用。存活租约阻止永久删除。故意使删除事务回滚后，账号及其 profile 文件均恢复。提交后只清理本账号。库外历史 profile 用 deleteProfile=0 仅清理账号记录。
- **扫码与浏览器。** Chromium 从正常 Go /admin.html 进入账号卡并提交目标账号，HTTP 和查询均无旧端代理。固定 4562a69 的 runOnboardingLoop、GoSession 管道协议、completeQr、代际条件更新直接操作同一 PG，只有二维码上游使用本地合成应答。分别验证并发替代、另一属主拒绝、取消时上游已收到检查请求、到期及错 UID。上述失败均未推进绑定。两个账号各正确确认一次后代际均从 0 到 1，标签/profile 仍指向原账号。旧代际的 cookie 回写被拒，旧代际的 needs-login 回写不影响新状态。对历史 SMS/人工验证行另使用两个物理克隆比较 TS/Go 的状态、DTO、Cache-Control、原始时间和持久输入。
- **单写口切回。** 真实混合网关在同一回环端口按 identity → account-management → legacy 重启。用 PG 插入触发器记录实际应用连接名，依次观测 Go 写 user_sessions、旧端写 accounts、Go 写 api_tokens、旧端写 user_sessions、Go 写 accounts。最后一次原生 HTTP 写已在 PG 等锁，向 Go 发 SIGTERM 并确认监听停止后放锁，已接收请求返回 200，进程排空退出，才在相同端口启动全旧转发。已登录会话、原生签发的写 token、刚提交的账号和历史作业均可接续，迁移账本仍是 89 行。正常直连测试不配置 legacy-url，因此已迁写口的成功响应只能来自被选的实现。

### 独立复跑、切换和剩余切片

沿用 3a 的回环 PG16/pgvector、专用 Redis、可建库并查看本角色活动的测试角色、原 Git 对象、锁定 npm 依赖、Go/CGO 和 Playwright Chromium。OIDC 回放需 openssl，计划专题需要原专用 PG 的 jsonlog 与 auto_explain。显式设置 WEIBO_CHAT_TEST_DATABASE_URL、WEIBO_CHAT_TEST_REDIS_URL，WEIBO_CHAT_DB_URL 和 REDIS_URL 取相应测试地址，53141 空闲。回放生成合成口令、会话与客户端密钥。运行报告只记录字段语义、计数和状态。

```sh
git -C /opt/code/weibogroup diff e506006..admin/go-backend
npm run build:all && npm run typecheck && npm run db:check
npm run test:pr3b && GOFLAGS=-race npm run test:pr3b
npm run test:pr3a && npm run test:pr3a:plans
GOFLAGS=-race npm run test:pr3a && npm run test:pr3a:plans
npm run test:contracts && npm run test:pr2 && GOFLAGS=-race npm run test:pr2
go build ./... && go vet ./... && go test -count=1 ./... && go test -race -count=1 ./...
npm run test:frontend -- --config=playwright.loopback.config.ts --workers=2 account-rescan-cancel.spec.ts admin-core.spec.ts admin-operations.spec.ts
npm test
```

启动使用 `npm run build:viewer:go` 产生的二进制与资源。例如在回环使用以下选择。-trusted-ingress 指向 Go 实际看到的专用可信前置代理 IP。直连时省略。两端保持同一个 PG、Redis 和 profilesRootDir，解析历史相对路径时也要使用对应工作目录。OIDC 交接使用同一 issuer、客户端凭据及 publicBaseUrl。

```sh
dist/bin/weibogroup-viewer -config /path/to/isolated-go.yaml -groups health,static,docs,directory,history,messages,unread,identity,account-management -legacy-url http://127.0.0.1:18787
```

逐组回退时，先停接并排空当前网关，再从 -groups 中去掉要交还的组并重启，或用 -groups legacy 将整个入口指回原 Viewer。已提交的用户、会话、尝试、命令与已确认的删除均留在同一库，旧 collector 继续消费。发送消息后的 sync-latest、历史任务写操作、WS 与媒体属于 3c，AI、向量执行与导出属于 3d。未引入新迁移、部署变更或实际账号流量。当前证据覆盖合成身份、回环提供方和 Chromium，真实平台/微博流量及大规模交接仍依计划后续验收。

**结果。** 从干净的 8d0bd90 检出构建普通和 race 二进制，Go 构建信息均为该完整 SHA、vcs.modified=false。3b 普通、race 各 **14/14**，包含两方向凭据与队列交接、两个并发管理员、阻塞写入时的排空、两种 OIDC 签发方向、历史尝试输入和真实账号卡扫码。3a 普通、race 各 **63/63**，各保留 159 组逐响应比较。实际查询计划各 **9/9**。PR 1 **7/7**，PR 2 普通、race 各 **61/61**，完整 TS 后端 **1,231/1,231**，上述套件均零跳过。相关既有 Chromium E2E **38/38**。这 38 项使用原前端夹具，另有上述直连 Go 且由旧 collector 驱动的浏览器实测。上述两个历史间歇用例本轮均通过。

build:all、build:viewer:go、typecheck、db:check（89 个迁移）、Go build/vet 均通过。Go 普通及 race 单测各 **41 过、4 个原有条件夹具跳过、0 失败**。条件入口仍为 TestCollectorMatcherPass、TestRecallRepairDeliveryResults、TestRecallRepairLostAcknowledgement 和 TestRecallUpgradeQueue。实现期间修正了测试 SQL 的同名列限定和角色用例的导入，并据真实对照补齐账号卡所需 stats、账号更新的标签处理、无效绑定的 Cookie 清理及取消响应头。本机原始记录在 `/tmp/wg-pr3b/`，独立复核优先查看 `accepted-3b-native.log`、`accepted-3b-race.log`、`accepted-3a-*.log`、`accepted-plans-*.log`、`e2e.log`、`full.log` 和 `final-go*.jsonl`。

## 3a 分号查询、Unicode 游标与 JSON BOM 复验（2026-12-04，已随 e506006 放行）

起点为 `c3f4191221542e50d82ef413054164ce1af82945`，实现为 `1c9326c52b40493eb093ac2895fd0ea3eb431591`，完整验收代码为 `bba0f45c977e629defaa0b2bca36628873fe02ca`。对照使用上线 `4562a69811a357ccfaeed47022d85ceba522f381` 实际启动的 Viewer 和它签发的 api:read token。两端查询各自的隔离 PG 克隆。全旧和混合模式把未选的消息路由转给同一个旧 Viewer。

| 项目 | 正常 HTTP 对照 | 修复前的实测 |
| --- | --- | --- |
| 分号查询 | 在旧端直达、Go 全旧转发、混合转发（Go 仅接 directory）和原生 Go 四条路径分别发送字面 `alpha;beta` 与编码 `alpha%3Bbeta`。逐一比较状态、完整 JSON、适用响应头和响应字节数，包括账号/群、limit=1、搜索元数据、分页和续页游标。own/shared 的两种拼写均返回 200、空数组、lexical 和空游标。first/empty 的首尾两页按序返回 MID 1002、1001，命中高亮为 alpha;beta。另有同群无关 MID 1003 和另一群匹配 MID 9999 检查筛选边界。 | c3f4191 在全旧、混合和原生 Go 都丢失字面分号所在的 q 字段。空页得到 MID 4，有命中时首条变为 1003，search 均为 null。编码版本正常。b973b77 的全旧和混合转发两种拼写均与旧端相同。 |
| 目录游标 | 在同一属主、账号下设置两个含目标字符的群名。逐项解码两端的真实首屏游标，对照固定旧端键值，再分别携旧游标访问 Go、携 Go 游标访问旧端。ΟΣ → ος，ʰΣ（U+02B0、U+03A3）→ ʰσ，𐵐（U+10D50）→ 𐵰（U+10D70）。这六次跨端续页均为 200，完整两页的群 ID 为 empty、shared，末页游标为 null。 | c3f4191 的 ΟΣ 继续通过。另两例分别生成 ʰς 和未转换的 U+10D50，旧→Go 及 Go→旧均为 400。 |
| 批查正文 BOM（另列既有差异） | 经真实 /api/v1/users/batch 发送 UTF-8 字节。普通 application/json 和带 charset 的大小写变体下，普通 JSON 与单个起始 EF BB BF 前缀均 200。相同凭据只看到 own，other 仍在 missingUids。BOM 处在合法 UID 字符串内时保留其原值。裸空正文保留 EMPTY_JSON_BODY，只有 BOM、两个 BOM、空格后 BOM、坏 JSON 和 BOM 后坏 JSON 均为原 400 错误体。匿名发送坏正文仍先得到 401。 | b973b77 和 c3f4191 对标准 application/json 的合法 BOM 正文均实际返回 400 / FST_ERR_CTP_INVALID_JSON_BODY。c3f4191 已接受普通大小写媒体类型，仍拒绝其 BOM 正文。 |

**实现与数据来源。** Fastify 把分号视为查询数据。Go 在转发请求副本进入标准 ReverseProxy 清洗前把字面分号编码为 %3B，原生查询使用同一解释。既有的无效转义处理、可信入口 IP 清单和转发头重写仍由原路径执行。JSON 读取先检查授权、媒体类型、长度和裸空正文，再按旧端 secure-json-parse 的行为仅剥去开头的一份 UTF-8 BOM。

群名筛选继续使用 PG 的 ILIKE。游标绑定的目录键使用编入 Go 的 Unicode 17.0 表。生成器固定 Node 26.13.1、ICU 78.3 和 Unicode 17.0，从该运行时的 String.prototype.toLowerCase 枚举单标量映射及多码点展开，并提取 Cased 和 Case_Ignorable 属性。Final_Sigma 同时考察前后文，先跳过 Case_Ignorable，包括同时具有 Cased 属性的字符。运行时无需 Node 或主机 Unicode 表。生成说明在 `scripts/generate-js-lowercase.mjs`，数据许可见 `scripts/icu/LICENSE`。

独立的旧 Node 预期对全部 1,112,064 个 Unicode 标量逐一调用完整字符串的 toLowerCase，覆盖单字符和四种前后文。Go 用同一输入独立转换并检验固定 SHA-256 `b058bd52116ee5385f7ed6fbf13ed3b0f35acae1cee709a9f5d670e2498bff50`。离线重生成的表文件摘要为 `a99424404fa3135e20b1d9ff00fafec97b0092d639ff501fe94a5939ff0d1d50`，与提交内容相同。

**独立复跑。** 沿用下节的回环 PG16.14/pgvector 0.8.5、Redis 7.4.11、对应测试环境变量、Playwright Chromium 和固定 Git 历史。普通与 race 先后运行，端口 53141 留给已有监听移交用例。计划专题的专用 PG 开启 jsonlog、logging_collector 与 auto_explain，具体选项见下节。

```sh
git -C /opt/code/weibogroup diff c3f4191..admin/go-backend
go generate ./internal/jsvalue && git diff --exit-code -- internal/jsvalue/lowercase_tables.go
go test -count=1 ./internal/jsvalue
npm run build:viewer:go
node --import tsx --test contracts/pr3a/edges.test.ts
npm run test:pr3a && npm run test:pr3a:plans
GOFLAGS=-race npm run test:pr3a && npm run test:pr3a:plans
npm run build:all && npm run typecheck && npm run db:check
npm run test:contracts && npm run test:pr2 && GOFLAGS=-race npm run test:pr2
node --import tsx --test --test-concurrency=1 src/db/short-text-search.test.ts src/db/search-boolean-performance.test.ts src/db/search-pagination.test.ts
go build ./... && go vet ./... && go test -count=1 ./... && go test -race -count=1 ./...
npm test
```

负对照可独立检出 c3f4191，构建 `go build -o /tmp/viewer-before ./cmd/weibogroup-viewer`，然后回到候选工作区运行 `WEIBO_CHAT_TEST_VIEWER_BIN=/tmp/viewer-before node --import tsx --test contracts/pr3a/edges.test.ts`。同一套 31 个测试节点在该版本 18 过、13 个按预期失败（含父用例）。Go 全旧切回继续用 `-groups legacy -legacy-url <回环旧端>`，可信前置代理按原先的 `-trusted-ingress` 精确 IP 配置。3a 整批回退点为 `b72686e9b39df49bd6ec376ce52bc040a5fdaeaf`。

**实测结果。** 3a 普通与 race 各 **63/63**，均保留上轮 159 组逐响应比较和新增的分号、游标、BOM 专项。可信入口、全旧和混合模式下的登录 IP 审计、Redis IP 计数和用户名/IP 桶重置、双属主访问边界、Chromium、WS、切回及小数端口对照均通过。实际查询计划普通与 race 各 **9/9**，PG 短词、布尔搜索与分页 **20/20**。另外复用了原评审的 20,000 条消息、200 条发送者资料四页夹具，按群和属主全域的两端完整响应均对齐，MID 顺序为 20000、15000、10000、5000。该数据上旧端全域 relevance 访问 40,010 条消息行，Go 访问 4 行，扩展对照 **9/9**。

第一阶段冻结契约 **7/7**，PR 2 普通与 race 各 **61/61**，全量后端 **1,231/1,231**，这些 Node 套件均零跳过。build:all、build:viewer:go、类型检查、89 项迁移元数据和 Go build/vet 均通过。Go 单测普通与 race 各 **38 过、4 个既有条件夹具跳过、0 失败**。下节记录的 worker 退出后瞬时剩余 PG 会话，以及旧 TS 采集命令等待期间的 504，此轮对应测试均通过。两次历史失败的精确触发时序仍未确定。

验证仅在独立回环服务和合成数据上执行，3b 等原评审放行。原始记录在 `/tmp/wg-3a-r2/`。正常回放见 `final-pr3a.log`、`final-pr3a-race.log`、`final-plans*.log`、`full-pages.log` 和 `full.log`，负对照见 `final-before.log`、`final-b973.log`。Unicode 重生成结果见 `regenerate.log` 和 Go 单测 JSON 日志。

## 3a 独立评审修复（2026-12-04，已随 e506006 放行）

本轮起点为 `b973b777a05463539ff6df78264950600756b92c`，上线 TS 对照为 `4562a69811a357ccfaeed47022d85ceba522f381`，3a 整批回退点为已放行的 `b72686e9b39df49bd6ec376ce52bc040a5fdaeaf`。Go 修复在 `107066a`，HTTP 与 PG 计划验收在 `f4fecb5`，短词与代理边界补验在 `204bc61`、`267b523`，最终验收代码为 `84c68f526ef0b6e945cd76d54bb3a397154555a5`。原 41 个方法入口和路由组归属见下一节。此次调整了纯词法查询的选择条件和 Go 到旧端的转发方式。

| 评审项 | 固定旧端、Go 候选与隔离负对照 |
| --- | --- |
| 1 · 登录审计与限流（P1） | 现有 nginx.conf 把实际客户端追加到 X-Forwarded-For 最后，旧 Fastify 信任一跳。Go 现在以 TCP 对端和显式 `-trusted-ingress` 精确 IP 清单识别入口，把入口确认的最右地址作为旧端的唯一客户端跳点。省略清单时用实际套接字对端。普通套件从真实回环源 127.129.197.2、127.129.197.3，经同一前置代理，分别直达旧 Viewer、经过全旧转发、经过混合组转发，6 次正常登录均为 200。每次单独查 PG 的 user.login 审计 IP 和 Redis 的 login:ip 计数，审计地址等于该客户端，所属键比登录前加 1。预置的同一用户名/IP 桶在成功登录后清除，另一用户名在该 IP 的桶仍保留。另验未授信入口和直连 Go 的来源。Go 测试单独核两段地址链和 Host、Proto、Port。修复前二进制在全旧转发时登录成功，审计却记为 Go 前面的那个代理。 |
| 2 · 双字词执行计划 | 旧端创建 20,000 条同群消息，其中 4 条正文含“美股”。ANALYZE 后关闭连接，物理克隆给两端，共用列统计，enable_seqscan 为 on。实际请求关键词统计与 relevance 搜索（limit=1），比较 4 条计数、第一条、分数、续页游标与完整响应。PG auto_explain 在执行这两条 HTTP 查询的连接记录 JSON 计划。行访问数按既有预算累加 messages 计划节点的实际行、过滤及重检行数，再乘各节点循环次数。关键词统计的旧/Go 消息行访问均为 **4 行**，都走 idx_messages_content_bigrams。相关性旧端访问 **10 行**（含候选及回取），Go 访问 **4 行**，按群搜索时两端均使用正文和发送者 bigram 索引。不带账号和群筛选的属主全域重放也得到 4 条命中。全域相关性旧端用了正文 bigram 和覆盖发送者索引，Go 用了正文及发送者 bigram，消息行访问仍为 10/4。原 b973b77 两条真实路由均访问 **20,000 行**。Go 在索引候选上复验字面 LIKE，并按账号核对资料名。另测相同 UID 在不同账号的不同资料名、否定发送者和带通配符字符的字面查询。 |
| 3 · 群目录游标 | 过滤键用与语言无关的完整 Unicode 小写转换，输入 ΟΣ 的键为 `["own","ος"]`。两端各发出首屏游标，交给对方继续，均 200，依次返回 empty、shared，末页游标为 null。修复前生成 οσ，互换失败。 |
| 4 · 转发链接 | 以原始 JSON 数字 9007199254740993 入库。旧端与 Go 的资产批查都保留转发正文并省略派生链接。字符串形式生成精确尾号 9007199254740993 的链接，安全整数 9007199254740991 可正常派生，已有独立 URL 时两端优先使用该 URL。修复前给不安全数值生成了尾号 9007199254740992 的链接。 |
| 5 · 地点附件 | 按旧端顺序选择首个对象型包装字段。`location: "Place"` 后有 poi 时两端都返回纬度 30、经度 120、地址 Place。location_info 和 poi 同为对象时选择前者。修复前第一例丢失整个 metadata。 |
| 6 · 红包 | SQL 检查消息顶层红包字段，以及 url_objects 元素自身和最多三层 object 子字段。四个正常消息中，只有直接红包和第三层 object 标记命中。转发 status.object_type 和第四层标记均排除。批查分别呈现 post 和 red_envelope。修复前会把转发微博中的标记算作红包。 |
| 7 · 已开启语义服务时的词法查询 | 独立 Go 进程没有旧端上游，旧 Viewer 的模型地址设为回环不可用端口。相同 hybrid/relevance 请求 `q=from:Reader` 均 200、4 条、no_semantic_terms。媒体纯筛选及无正向文本的 NOT 同样可查，含正向文本的复杂 OR 按旧端给出 complex_expression。后续词法游标保持 cursor_pinned_lexical。确需向量执行的请求在混合组仍走旧端，独立 Go 报 503，向量服务归 3d。修复前纯发送者筛选也返回 503。 |
| 8 · 批查媒体类型 | 按媒体类型本体解析。Application/JSON、大小写混合及带 charset/profile 的合法输入与旧端均 200。沿用旧端对无关参数的处理。相邻但不支持的子类型为 415，text/plain、空 JSON、坏 JSON 和非对象 JSON 各与旧端 400 错误体核对。修复前首个大小写变体为 415。 |
| 9 · 用户详情 | UID 详情和 UID 批查只按当前属主的成员关系选取资料。对 own 附加另一账号、无关群或搜索词，双方仍返回自己的可见资料，跨属主详情均为 404。列表传 accountId=first 时仍只列出 first。修复前详情误用列表筛选，合法 own 返回 404。 |
| 10 · 启动时的模型名 | 用真实进程分别读取仅空白、仅 BOM、有效名称及空串回退的配置，全部关闭索引。前两例两端首次连接前退出 1、HTTP 未就绪、A/B 会话和账本均为 0。有效名称和按旧规则回退的空串均返回 ready 200，SIGTERM 后退出 0，A/B 会话为 1/0、账本为 89/0。单独实跑 b973b77，空白名称下却就绪、退出 0 并在 A 留下 89 行。 |

**切回与可信入口。** 部署保持原状。复核时先在回环起旧 Viewer，给 Go 配置独立监听端口，将 `-trusted-ingress` 设为从 Go 端实际看到的已知前置代理 IP（多个精确地址用逗号分隔）。清单的地址应专属于能按现有 Nginx 约定确认客户端的入口。无前置代理的独立访问保持默认配置。下例假定前置代理的出站回环地址是 127.0.0.4，旧 Viewer 已监听 18787。

```sh
npm run build:viewer:go
dist/bin/weibogroup-viewer -config /path/to/isolated-go.yaml -groups messages -legacy-url http://127.0.0.1:18787 -trusted-ingress 127.0.0.4
# 同一回环入口转回旧端
dist/bin/weibogroup-viewer -config /path/to/isolated-go.yaml -groups legacy -legacy-url http://127.0.0.1:18787 -trusted-ingress 127.0.0.4
```

**复跑。** 使用 Node 26.13.1、Go 1.27.4/CGO、Playwright Chromium、PG 16.14/pgvector 0.8.5、Redis 7.4.11、可绑定多个 127/8 地址的 Linux 回环接口。沿用下节的四个专用 PG/Redis 环境变量与固定 Git 历史，53141 留给端口测试。计划专题还需要专用 PG 以 `-c logging_collector=on -c log_destination=jsonlog -c log_rotation_size=0` 启动，测试角色可在克隆库加载 auto_explain 并读取本轮 PG 日志。普通 HTTP 测试可在默认 PG 日志配置下单独执行。以下命令在候选工作区运行。

```sh
git -C /opt/code/weibogroup diff b973b77..admin/go-backend
npm run build:all && npm run typecheck && npm run db:check
npm run test:pr3a && npm run test:pr3a:plans
GOFLAGS=-race npm run test:pr3a && npm run test:pr3a:plans
node --import tsx --test --test-concurrency=1 src/db/short-text-search.test.ts src/db/search-boolean-performance.test.ts src/db/search-pagination.test.ts
npm run test:pr2 && GOFLAGS=-race npm run test:pr2 && npm run test:contracts
go build ./... && go vet ./... && go test -count=1 ./... && go test -race -count=1 ./...
npm test
```

**原实现负对照。** 从 b973b77 独立构建 Go 二进制，并用 WEIBO_CHAT_TEST_VIEWER_BIN 让同一 HTTP 夹具改跑该程序。为观察原有代理行为，仅在负对照启动适配器中省略旧二进制尚未声明的 -trusted-ingress 参数。目录游标、链接、地点、红包、仅筛选的 hybrid 查询、批查类型和 UID 详情均检出原差异。按群及属主全域的四个 auto_explain 断言，分别检出关键词与相关性查询扫描 20,000 行。空模型启动单独回放也复现了 ready 200 和 A 库的 89 行。

**验收实绩。** 从干净的 84c68f5 检出目录构建普通和 race 二进制，两者的 Go 构建信息均记录该完整提交和 vcs.modified=false。3a 普通及 race 分别 **41/41**，保留原 159 组逐响应比较、Chromium、WS 与切回检查。独立 PG 计划专题普通及 race 分别 **9/9**，短词、布尔搜索性能与分页 TS 套件 **20/20**。小数数值与小数字符串端口在默认 URL 下均零连接退出，在显式有效 URL 下均于 89 行迁移后退出，! 53141、合法端口重启与旧端接回仍通过。npm run build:all、build:viewer:go、typecheck、db:check（89 个迁移）、Go build/vet 均通过。Go 普通及 race 单测各 **37 过、4 个原有条件夹具跳过、0 失败**，跳过项仍为 TestCollectorMatcherPass、TestRecallRepairDeliveryResults、TestRecallRepairLostAcknowledgement、TestRecallUpgradeQueue。

第一阶段冻结契约 **7/7**。PR 2 普通 **61/61**。PR 2 首轮 race 为 60/61，三个 worker 退出后即时读取 pg_stat_activity 观察到 1 个剩余会话。对应启动套件单跑通过，在新的专库中完整 race 重跑 **61/61**。首轮全量后端为 1,230/1,231，旧 TS 客户端的“expired collector commands are reported as 504 timeouts”用例报告 CrawlCommandTimeoutError（504）。同文件单跑 **8/8**，在新的专库中完整 npm test 重跑 **1,231/1,231**，零跳过。两项首轮异常的精确触发原因尚未确定，本轮保持原断言。

本轮使用合成数据和仅绑定回环的服务。阶段 3b 等同一评审放行。本机日志在 `/tmp/wg-3a-r1/`，包括 `fixed-native.log`、`fixed-race.log`、`fixed-plans-{native,race}.log`、实际计划 `executed-plans.jsonl`、原版重放 `accepted-before.log`、`model-comparison.log` 和 `before-model.log`。既有套件的两次运行见 `pr2-race.log`、`retry-pr2-race.log`、`full.log`、`retry-full.log`。

## 3a　Go Viewer 查询（2026-12-04，已随 e506006 放行）

原 PR 评审已放行第二阶段完整提交 `b72686e9b39df49bd6ec376ce52bc040a5fdaeaf`。它是 3a 的起点及回退点。只读服务实现从 `f56cf9a` 起，双端进程回放在 `8a6a428`，外部历史任务字段白名单和游标校验见 `9d19102`。公开统计及实际监听路径见 `4d8f91b`，签发夹具隔离见 `18a32e7`。最终验收代码为 `b001c4d24f0bce4564c0c2edeea75a2128197760`。旧端取已上线的 `4562a69811a357ccfaeed47022d85ceba522f381`。本批只在回环启动，3b 等原评审放行。

### 路由归属和构建物

`npm run build:viewer:go` 生成两个 Vite 入口、`dist/bin/weibogroup-viewer` 和 `dist/viewer-docs/`。文档随构建从现用外部路由注册及 Swagger 插件导出。运行 Go 服务需要静态资源和文档目录。进程回放用绝对路径启动 Go 二进制，并将其 PATH 设为 /nonexistent。Go 自行验证凭据、查询 PG 并编码响应。正常启动使用第二阶段的配置、单连接池和嵌入式迁移，MID 排序复用归档已有的无损表达式。

下表中的“双前缀”各指 `/api/ui` 和 `/api/v1`。前者使用 wg_session，后者使用带 api:read 的 Bearer token，含表内只读 POST。GET 路由也接受 HEAD。表内共 41 个带方法的健康与 API 入口，另有静态页、文档及其资源。

| Go 路由组 | 方法与正常入口 | 行为 |
| --- | --- | --- |
| health | GET /health/live、/health/ready | 后者实际探测 PG。断开数据库连接时 live 仍为 200，ready 为 503，恢复后 ready 回到 200。 |
| static | GET /、/index.html、/login、/admin、/admin/、/admin.html、/admin/*，以及 public 下的文件 | 浏览器入口先核会话，登录页保留安全回跳。HTML 禁止缓存，带哈希的资源可长期缓存，支持 HEAD、Range 和条件请求。 |
| docs | GET /api/docs、/api/docs/、/api/docs/json、/api/docs/yaml、/api/docs/static/* | 匿名可见。两个相对路径不同的 HTML 入口、初始化脚本、外部 OpenAPI 文档与旧端逐项对照。静态资源根目录和请求校验清单分开。 |
| directory | 双前缀 GET /accounts、/groups、/accounts/:accountId/groups/:groupId/members、/users、/users/:uid，以及 POST /users/batch | 账号/群目录使用旧 keyset 游标。群含未读位置、数量、首条未读及采集缺口。成员与用户资料按可见成员关系查询。 |
| history | UI GET /history/jobs/active、/history/jobs/:id。v1 GET /history-jobs、/history-jobs/active、/history-jobs/:id | v1 的公开投影、空字段及分页独立于 UI 作业记录。两者均限制属主。 |
| messages | 双前缀 GET /messages、/messages/context、/messages/window、/messages/jump、/messages/timeline。双前缀 POST /messages/batch、/assets/batch。v1 另有 GET /messages/part | 查询内容、引用、附件元数据与撤回状态，可读取 raw 字段或分段正文。词法查询处理时间/相关性排序、AND/OR/NOT、引号、发送者和媒体筛选。日期、发送者和账号/群条件均在库中应用。 |
| messages | 双前缀 GET /analytics/stats、/analytics/user-messages、/analytics/keyword-stats | 归属内的归档总量、发送者计数和字面关键词统计。日期桶与消息时间线共用。 |
| unread | v1 GET /accounts/:accountId/groups/:groupId/unread-messages | 缓存受属主约束的未读 ID 快照，逐页重读当前可见正文和引用 URL。快照游标保持原有进程内生命周期，跨进程继续会返回 409，客户端从第一页重读。 |

**其余入口。** 配置 `-legacy-url` 后，未选组及其他路由交给指定旧 Viewer。登录、凭据签发与管理、管理账号和定向扫码沿用旧身份入口。发送、撤回、标已读、历史任务控制、媒体代理、通知、WS 继续由原处理器负责。导出、AI、管理、采集状态与计划任务仍使用旧入口。启用向量服务时，需要向量执行的 semantic/hybrid 请求交给旧端。纯发送者、媒体等可词法执行的筛选由本轮修复后的 Go 处理，向量 HTTP 与 worker RPC 在获批计划的 3d 接管。独立 Go 读端在向量服务未配置时保留原有词法降级，已配置但缺少上游时向需要向量执行的请求返回 503。独立服务上未注册的 API 响应 404。既有 API 方法清单见 `contracts/viewer/anonymous.json`，Go 的精确注册见 `internal/viewer/server.go`。

### 隔离实测与切回证据

使用 PG 16.14/pgvector 0.8.5 与 Redis 7.4.11。准备进程使用旧 Viewer 自带的进程内限流，其注册、登录、创建 token 路由实际签发两个用户的凭据，之后写入同名群、跨账号相同 MID、空群、已删除/撤回消息、引用回复、嵌套转发附件与历史任务。关闭准备进程后，PG 从该数据制作两份物理克隆。旧 Viewer 正常访问其副本并执行正常记账。Go 影子程序在另一份已迁移克隆上使用 PG 强制只读连接，启动时确认 transaction_read_only，查询前后逐行比较会话、token 和审计数量。正常 Go 模式另验 token 记账。两端使用同一套构建的前端资源。

- **读取与隔离。** 159 组完整 HTTP 比较核状态、响应体、内容类型、缓存及回跳等适用响应头。另验 Swagger 静态文件和网页 HEAD 的长度、ETag、Last-Modified、206 和 304。有效会话只能进入 UI，有效 token 可进入 v1，写专用 token 读请求返回 403。过期/撤销凭据为 401。另一属主的消息列表为空，显式消息上下文、历史详情和未读群返回 404。批量请求保留缺失键。影子查询前后记账相同，正常请求写入带 operation_id 的审计行。
- **消息序列。** 同一秒有相邻 MID 9007199254740992 与 9007199254740993，另含空时间、9/10 以及两条相邻 28 位 MID。按升降序完整遍历，在旧/新端互用续页游标，检查无漏页、无重复、空页、末页、已删除锚点可用的时间位置，以及日期绑定的 v1 旧游标。40 条搜索消息覆盖历史发送名、当前资料名和正文明中重叠，两种方向遍历 OR/AND 组合，相关性首位另有独立断言。校验原始字段、引用、撤回、附件过滤、UTF-8 分段内容及摘要，未读快照逐页与旧端比较。同一已读位置下其他属主不能重用快照。
- **切换。** 同一回环端口依次选择 Go、legacy、仅 messages、再选全部 Go。两库故意设置不同账号标签及一条不同正文来标记实际处理者。全旧选择即使 Go 端配置了不可达 PG 也能读旧库。混合组从旧端读目录，从候选库读窗口。最后 Chromium 从正常 /?accountId=own&groupId=shared 页面加载 JS、读取正常窗口 URL，并呈现目标回复。未迁 WS 透传由旧端返回 ready。只读 token 访问旧发送入口得到 403。另对两份专库分别禁止新连接并断开旧连接，检查 live、ready、恢复和退出。
- **负对照。** 在隔离构建的 Go overlay 中仅把共享 MID 排序表达式替换成纯文本排序。原样执行 query.test.ts，群目录首条未读及不同位数 MID 的消息顺序两处断言失败。11 个测试节点中 8 过、3 失败（含父用例），零跳过。候选通过相同断言。早期双端回放还检出了整数参数被重新格式化为科学计数导致 afterMessageTime 错位、文档 YAML 注册顺序、群名筛选和红包类型表达式差异，均已修正。

**实际端口与账本。** 每个旧端与 Go 场景各自新建 A/B 空库，池上限 1，在读取账本之前先从管理连接观察 pg_stat_database.sessions。数值和字符串小数分别运行，表中为每端实测。

| 文件端口与公开 URL | 监听及退出 | PG 新会话 A/B | 迁移账本 A/B |
| --- | --- | --- | --- |
| 数值小数或引号小数，使用默认公开 URL | 默认 URL 含非法端口，配置阶段退出 1，HTTP 无法连接 | 0/0 | 0/0 |
| 同上，显式给出有效公开 URL | 开库迁移后监听失败，退出 1，HTTP 无法连接。Go 的实际 net.Listen 返回错误 | 1/0 | 89/0 |
| YAML 显式非特定标签 webPort: ! 53141 | 两端均在回环 53141 实际返回 ready 200，收到 SIGTERM 后退出 0 | 1/0 | 89/0 |

每个 Go 场景随后写回合法整数端口，实启 Go、关闭，再由已上线 TS 在同库同端口接回，最终仍为 89 行。PR 2 的迁移 CLI 继续在配置阶段拒绝小数。

### 独立复跑与回退

需要仓库 Git 历史、锁定的 npm 依赖、Node 26.13.1、Go 1.27.4/CGO、Playwright 对应的 Chromium。PR 2 最小根目录用例还需要其原有 Linux 工具。为下列命令设置 WEIBO_CHAT_TEST_DATABASE_URL、WEIBO_CHAT_TEST_REDIS_URL，指向只绑定回环的专用 PG16/pgvector 和 Redis，另将 WEIBO_CHAT_DB_URL、REDIS_URL 设为对应测试地址。PG 角色需可建库、物理克隆、临时禁止连接和终止本角色会话。53141 需空闲。两套 3a 顺序执行。

```sh
git -C /opt/code/weibogroup diff b72686e..admin/go-backend
npm run build:all && npm run typecheck && npm run db:check
npm run test:pr3a && GOFLAGS=-race npm run test:pr3a
npm run test:pr2 && GOFLAGS=-race npm run test:pr2 && npm run test:contracts
go build ./... && go vet ./... && go test -count=1 ./... && go test -race -count=1 ./...
npm test
```

单独启动可用下列命令。配置中的 webPort 是此独立 Go 入口的端口，旧 Viewer 使用另一个端口。如果需要全量切回，可停止 Go 后将路由直接指回原 Viewer，也可在相同 Go 监听端口用 -groups legacy -legacy-url 重启，在该选择下由旧 Viewer 开库。仅回退某组时，从 -groups 清单中去掉对应组。无需撤销迁移或拷贝消息。

```sh
npm run build:viewer:go
dist/bin/weibogroup-viewer -config /path/to/isolated-go.yaml -host 127.0.0.1 -shadow
# 单独进程启动混合组，旧 Viewer 先在指定地址监听
dist/bin/weibogroup-viewer -config /path/to/isolated-go.yaml -groups health,static,docs,messages -legacy-url http://127.0.0.1:18787
```

独立负对照可通过 Go 的构建 overlay 在临时目录重现。以下命令只改变测试二进制采用的 MID 排序，此组断言预期失败。

```sh
probe=$(mktemp -d)
printf 'package models\nconst MessageIDOrder = "m.message_id"\n' > "$probe/order.go"
python3 - "$PWD" "$probe" <<'PYOVERLAY'
import json, pathlib, sys
repo, out = map(pathlib.Path, sys.argv[1:])
(out / "overlay.json").write_text(json.dumps({"Replace": {
    str(repo / "internal/models/message_order.go"): str(out / "order.go")
}}))
PYOVERLAY
go build -overlay "$probe/overlay.json" -o "$probe/viewer" ./cmd/weibogroup-viewer
WEIBO_CHAT_TEST_VIEWER_BIN="$probe/viewer" node --import tsx --test contracts/pr3a/query.test.ts
```

**结果。** 最终代码 b001c4d 上，3a 普通及 race 各 **22/22**，各含 159 组逐响应对照、未读快照遍历、浏览器及切回检查，零失败、取消或跳过。PR 2 普通及 race peer 各 **61/61**，第一阶段冻结契约 **7/7**。开发期间的全量后端 npm test **1,231/1,231**，这三套既有 Node 验收均零跳过。最终 build:all、typecheck、db:check（89 个迁移）、Go build/vet 通过。Go 普通及 race 单测各 **36 过、4 个既有条件夹具跳过、0 失败**。条件入口为 TestCollectorMatcherPass、TestRecallRepairDeliveryResults、TestRecallRepairLostAcknowledgement、TestRecallUpgradeQueue，全量 TS 集成套件另行驱动对应场景。

另用 CGO_ENABLED=0 构建最终 Go 入口，在独立 chroot 中只放 Go 程序、配置及两份静态资源目录。空库迁移至 89 行，ready、登录页和文档 JSON 各返回 200，匿名 UI 目录返回 401，SIGTERM 后退出 0。反复复跑曾触发准备进程共享的 Redis 注册限额（429）。准备进程改用每轮独立的旧版进程内限流后，普通和 race 均通过。同一轮还用新增的带引号 Cookie 用例检出了先前 Go 包去引号后误接纳的差异，最终 Go 按旧端字面值计算哈希，此输入两端均为 401。

本次切回实测覆盖重新监听后的新请求。浏览器实测使用 Chromium，完整跨浏览器和桌面壳沿用前阶段证据。数据为合成归档，真实脱敏约 50 万条消息的规模回放与本机流量交接留在 6b。本机原始日志位于 `/tmp/wg-pr3a/`，见 `accepted-pr3a.log`、`accepted-pr3a-race.log`、`final-negative.log`、`package.log`、`ship-pr2*.log`、`ship-pr1.log`、`full.log`、`accepted-go*.jsonl`。

## PR 2 启动配置字段复核（2026-12-04，已随 b72686e 放行）

本轮在 `admin/go-backend` 修复从 `392062626c3c6032ae8b582eebb88eee248afca6` 发现的三个启动差异。旧端统一取已上线的 `4562a69811a357ccfaeed47022d85ceba522f381`。实现见 `7f5a10e`、`aee8b0e`，完整验收代码为 `29959c07f6b63e7afa1bdb60bf5bd0166ddfbbbc`。本轮可退回 `3920626`，整阶段回退点为已放行的 `48f8c4fc29e80749e0ba5139851436f7cf6471ec`。原评审已关闭具名时区转换规则、YAML 映射键以及 Redis 二进制标量的原例。

| 配置与观察点 | 上线 Viewer 和候选迁移 CLI 的实际结果 | 修复前 CLI 的负对照 |
| --- | --- | --- |
| 时区首尾空白 | 共用加载器与 Location 均用固定的 ECMAScript trim 字符集。U+0085 在偏移前或后时，两端退出 1，专库 A/B 均为 0 个会话、无账本。两端的 U+FEFF 被移除，Unicode 减号的有效规则为 `-05:30`，偏移 −19,800 秒。UTC 元旦零时对应当地 2023-12-31 18:30。旧 Viewer 返回 HTTP 200，CLI 退出 0，仅 A 有 89 行。 | 对同一带前缀的时区，3920626 实际接纳 U+0085，在 A 写入 89 行，却拒绝带 U+FEFF 的配置。 |
| 端口与计数 | `webPort: ! 53141` 解析得到有效 TCP 端口 53141。单独运行固定旧 Viewer，53141 端口的 /api/auth/status 实际返回 200。该进程和候选 CLI 分别在独立库留下 89 行。自动化重放另用回环临时端口检查普通整数、带前导零的引号串、`!!str` 和 `!`，均在指定端口返回 HTTP 200。CLI 的同一加载接口给出相同整数，退出 0，A 有 89 行、B 无连接。默认 publicBaseUrl 插入原始端口拼写，带 0x 的字符串在提供独立 base URL 时可用，默认 URL 时两端均拒绝。裸 `queryCount: 050` 得 50，`queryCount: ! 050` 在两端都被拒绝。 | 3920626 读取 `webPort: ! 53141` 在连接前退出 1，原样拒绝字符串查询数的对照继续通过。 |
| 数据库来源 | 两端先解析整个文件，非空 WEIBO_CHAT_DB_URL 选定 A 时，文件里编码 B 地址的 !!binary 不参与选库。旧 Viewer 就绪、Go CLI 退出 0，只有 A 建立会话并写入 89 行。无覆盖或空环境时两端均拒绝该二进制值。普通文件 URL 配空环境仍可启动。文件/环境给出不同的合法 URL 时只迁环境库。即使环境地址有效，重复 YAML 文档仍在连接前失败。 | 3920626 在有效环境覆盖下仍拒绝文件里的二进制值，A/B 均无连接和账本。对无环境覆盖的二进制值，修复前后均拒绝。 |

**有界差分。** `contracts/pr2/config-fields.test.ts` 用已上线代码的实际 loadConfig 生成预期，124 行输入覆盖全部 18 个已承接字段。用例保留 TS 原值，并在适用字段对照数值消费或布尔条件的结果。例中 TS 保留端口字符串 `"09002"` 与 realtimeEnabled 字符串 `"false"`，消费者分别得到 9002 与 true。文件来源组合包括环境缺省、冲突覆盖与空环境回退。除 U+0085 外，还逐一在两端重放 JS 的 25 个空白或换行字符。

| 字段 | 选择、转换与验证 |
| --- | --- |
| databaseUrl、profilesRootDir、publicBaseUrl | 非空环境值优先。数据库检查实际选中值。文件的 profilesRootDir 取 JS trim 后的目录，环境目录保留原文。选定的 publicBaseUrl 经 trim 和 WHATWG URL 规范化。 |
| timezone、redisUrl、redisChannel | 文件字符串按 JS trim 判断。时区保存清理后的值，再查偏移或具名规则。Redis 的非空白 URL 和频道保留原文，其余禁用或用默认频道。应用 Redis URL 由文件决定。 |
| chatUrl、profileDir、captureDir | 文件使用 JS 的逻辑或回退。选择后的 chatUrl 校验绝对 URL，目录保留路径文本。 |
| webPort、queryCount、contactSyncIntervalMs | 端口接受数字或可转换的整数字符串，保留构造默认 URL 所用的原拼写。两个计数字段按旧端的原始数值类型、整数性及各自区间校验。 |
| pollIntervalMs、historyScrollPages、redisConnectTimeoutMs、realtimeConnectTimeoutMs | 缺省或 null 使用原默认值。已比较有限数值、分数及代表性可转数字符串在数值上下文中的结果。有最小值的间隔继续校验。 |
| registrationEnabled、realtimeEnabled | 注册开关以环境变量是否存在决定来源，严格解析旧端的布尔拼写。实时开关使用文件值，在条件判断时按 JS 真值处理。 |

**可观察边界。** 在显式给出合法 publicBaseUrl 时，小数端口字符串能通过旧 TS 加载器和开库。旧 Viewer 随后监听失败，退出 1，A 留有 89 行。候选迁移 CLI 在开库前拒绝，退出 1，A/B 都无账本。此差异由入口用例单独断言。对弱类型数值，本矩阵覆盖上述有效值及数值消费，后续 collector 的调度仍需核对，尤其是旧 JS 中字符串间隔参与加法可能产生拼接。现阶段验证了实际旧 Viewer 与新迁移 CLI。Go Viewer 路由属于 3a。

**独立复跑。** 使用 Node 26.13.1、已安装的锁定 npm 依赖、Go 1.27.4/CGO、含 4562a698 的 Git 历史，以及可运行现有最小根目录测试的 Linux 环境。PG 16.14/pgvector 0.8.5 与 Redis 7.4.11 仅绑定回环，PG 角色可创建测试库、读取连接统计及创建扩展。分别设置 WEIBO_CHAT_TEST_DATABASE_URL 和 WEIBO_CHAT_TEST_REDIS_URL 为专用实例。WEIBO_CHAT_DB_URL 和 REDIS_URL 指向对应测试地址。顺序执行即可复用同一测试实例。并行普通/race 需各自的 Redis 实例及 PG 测试库。

```sh
git -C /opt/code/weibogroup diff 3920626..admin/go-backend
npm run build:all && npm run typecheck && npm run db:check
node --import tsx --test --test-concurrency=1 contracts/pr2/config-fields.test.ts contracts/pr2/config-entry.test.ts
npm run test:pr2 && GOFLAGS=-race npm run test:pr2 && npm run test:contracts
go build ./... && go vet ./... && go test -count=1 ./... && go test -race -count=1 ./...
npm test
```

用修复前代码重放同一批断言，可在候选工作区运行下列命令。公开资源使用 build:all 的输出。该负对照预期返回非零。

```sh
probe=$(mktemp -d)
git worktree add --detach "$probe/before" 3920626
cp contracts/pr2/config-{fields,entry}.test.ts "$probe/before/contracts/pr2/"
ln -s "$PWD/node_modules" "$probe/before/node_modules"
ln -s "$PWD/public" "$probe/before/public"
(cd "$probe/before" && node --import tsx --test --test-concurrency=1 contracts/pr2/config-fields.test.ts contracts/pr2/config-entry.test.ts)
git worktree remove --force "$probe/before"
```

**实测结果。** PR 2 普通及 race peer 各通过 61/61，均零失败、取消或跳过，包含 39 个真实启动场景，每个场景各运行一次旧 Viewer 和候选 CLI，各自使用独立的 A/B 空库。保留 33 组数字、647 组时区、36 组 Redis 值与来源、37 组 YAML 类型/键，以及 428 个标识 × 12 个时刻的最小根目录回放。将新断言原样放入 3920626，41 个测试节点中 31 过、10 个按预期失败（8 个真实入口子场景、其父用例和字段矩阵），零跳过。另分别构建修复前后 CLI 独立重放，在 U+0085、U+FEFF、字符串端口和数据库覆盖四个探针上，退出状态和 A 库账本均翻转。B 的新增会话和账本始终为零。

第一阶段冻结契约 **7/7**，全量 npm test **1,231/1,231**，均零跳过。全量测试在本轮首次构建后启动，本轮后续变更为等效的固定 trim 字符表及小数端口回放，最终验收代码另跑了两套 PR 2、冻结契约、build:all、typecheck、db:check（89 个迁移）、Go build/vet。普通和 race Go 单测各 **34 过、4 个既有夹具入口条件跳过、0 失败**。这四个入口是 TestCollectorMatcherPass、TestRecallRepairDeliveryResults、TestRecallRepairLostAcknowledgement 和 TestRecallUpgradeQueue，全量 npm test 已运行对应集成场景。本次全量回放中的分页夹具通过。浏览器 E2E 沿用已放行阶段的证据。本轮仅使用合成数据和隔离服务，3a 待本阶段独立评审放行。

本机原始日志在 `/tmp/wg-pr2-fields/`。候选见 `ship-pr2.log`、`ship-race.log`、`ship-pr1.log`、`ship-go*.jsonl` 和 `full.log`，负对照见 `prior-replay.log` 和 `negative.log`，固定 53141 端口见 `fixed-port.log`。

## PR 2 具名时区规则与 YAML 类型复核实绩（2026-12-03 至 12-04，待原评审复核）

本轮起点为 `1717cd9ae427d92dbf0f8070346604b979478f1f`，生产修复在 `e37bf3f2b32e7068642d5d1d6c2ad4688999611c` 和 `b7874854bcb67864956781f6ad11b7c592d62dd7`，最终验收代码为 `409d60ff70b738b7ba02369d4a1f89e88d2eb38f`。复核范围为 `1717cd9..admin/go-backend`。第一阶段放行点及本阶段回退点仍为 `48f8c4fc29e80749e0ba5139851436f7cf6471ec`。

| 评审项 | 使用 4562a698 的旧端与候选观察 | 对照证据 |
| --- | --- | --- |
| 具名时区的实际转换 | Go 从编入二进制的固定 TZif 规则读取所有 637 个接受名称对应的 458 个规则目标。静态 Go 程序和旧 Node/ICU 分别放在独立最小根目录，均无系统 zoneinfo、GOROOT 或有效 ZONEINFO，Go 根目录也无 Node。对 428 个标识、12 个 UTC 时刻逐项比接受结果、规则、当地日期时间及偏移。Canada/Pacific 与 America/Vancouver 在 `2026-12-03T07:30Z` 同为 **2026-12-02 23:30:00、−08:00**。覆盖温哥华春秋切换前后 1 秒、Coyhaique 与 Santiago 分流、Asunción 和 Almaty 的规则变更。ASCII 混合大小写、CST/PST/JST、SystemV 和固定偏移继续通过。CſT 被拒绝，Unicode 减号 −05:30 与 ASCII -05:30 相同。 | 原 Go 的最小环境回放曾为温哥华返回次日 00:30、−07:00。实际复跑 1717cd9 CLI，长 s 误获 89 行账本，Unicode 减号误遭拒绝。修复后，旧 Viewer 与候选 CLI 的长 s 场景均在首次 PG 连接前退出 1，减号场景正常启动、账本 89 行。临时改用宿主/Go 时区规则、恢复 Unicode EqualFold 匹配、去掉 Unicode 减号处理，三个变体各自触发最小根目录断言。 |
| 非特定标签与属性名 | 利用 YAML 解析器给出的节点起点恢复非特定 ! 的标量语义，包括标签与锚点交换顺序、注释换行及显式空节点。先按固定 js-yaml 4.2.0 的标量类型建立值，再对映射键作属性名转换。有限数字使用 ECMAScript 十进制/指数切换阈值，处理负零，显式重复键在每一层独立检测。平面与嵌套用例的 `1000000` 和 `"1000000"` 均重复，将字符串改为 `"1e+06"` 则是不同键。回放还覆盖流式映射、数值精度边界、别名、合并覆盖及显式字符串。 | 原 CLI 用 `queryCount: ! 050` 或含重复数值键的配置均退出 0 并写入 89 行，反而拒绝了两个不同的键。新 CLI 和真实旧 Viewer 在前两种输入上都退出 1，两份隔离 A/B 库都无新增 PG 会话及账本；两个不同键时旧端返回 HTTP 200、CLI 退出 0、仅 A 有 89 行。忽略非特定标签的变体和恢复 Go 科学计数格式判重的变体分别失败。 |
| !!binary 与 Redis | 在标量阶段将 !!binary 构造为独立字节值，区分字符串、引号、别名及合并映射。按旧端的 typeof 规则读取可选字符串字段；文件中普通非空白 Redis URL 仍覆盖冲突环境值。真实专用 Redis 通过 PUBSUB NUMSUB 统计各用例的独占频道。同一可用 URL 作为二进制输入时，旧 Viewer 进入 db-polling、迁移 CLI 成功、Go 订阅器报告禁用，两端各为 **0 订阅**；作为普通字符串时，两端各为 **1 订阅**。false、缺省及之前的环境组合继续通过。 | 同属 0088 的隔离库中，1717cd9 与候选 CLI 对两种 Redis 配置均退出 0；1717cd9 订阅器对二进制/普通串实际为 1/1，候选为 0/1。新增用例覆盖二进制别名、合并、数字字节属性名、非标量标签和无效 base64。临时把二进制转回字符串时断言失败。 |

**数据与校验。** 规则输入为 IANA tzdata 2026a 的公共领域 rearguard 源，配合 Unicode ICU 78.3 的 SystemV 补充数据及其许可。制作源文件时校验上游压缩包，生成器校验 compact source 和 ICU 补充文件的固定 SHA-256，使用固定 Node 26.13.1/ICU 78.3 选择规则名，zic 2026f 编译，锁定的 JSZip 按排序和固定时间戳生成归档。IANA 发布包摘要 `77b541725937bb53bd92bd484c0b43bec8545e2d3431ee01f04ef8f2203ba2b7`；独立从发布包重建的 tzdata.zi 摘要 `a3524afb1ad642b919ee40ebc09085c004f013b6343b6264ad7feabd26d75962`；离线重生成的 intl-zones.zip 摘要 `7c3088d69baa748679b234e131275a418ba27f79aa07d4acaa25dcafff362b53`。另以 ICU 78.3 本身的 zoneinfo64 资源 `726b7eecf58a39bc0c9b61ba1b140bbac0f1d3d08d0d89d9d0f26ca27ad0a6a8` 独立检查归档内所有规则的显式历史转换，共 **39,608 个边界偏移全部一致**。未来重复规则另用实际 Intl 与 Go 最小根目录用例检验。来源、授权、构建和更新步骤见 `scripts/icu/README.md`。[IANA 2026a](https://data.iana.org/time-zones/releases/tzdata2026a.tar.gz) · [ICU 78.3 的转换数据](https://github.com/unicode-org/icu/blob/release-78.3/icu4c/source/data/misc/zoneinfo64.txt)

**复跑。** 使用回环专用 PostgreSQL 16.14/pgvector 0.8.5 和 Redis 7.4.11，按后文设置 WEIBO_CHAT_TEST_DATABASE_URL、WEIBO_CHAT_DB_URL、WEIBO_CHAT_TEST_REDIS_URL、REDIS_URL。需要原 Git 历史、Go/CGO 和本地 npm 依赖。最小根目录测试还需 Linux 的 unshare 用户命名空间、chroot、ldd 和 readelf。验证器只在审计时使用可预先下载的固定 ICU 资源，服务启动不读取外部规则文件。

```sh
git -C /opt/code/weibogroup rev-parse admin/go-backend
git -C /opt/code/weibogroup diff 1717cd9..admin/go-backend
go generate ./internal/workerconfig
git diff --exit-code -- internal/workerconfig/zone-names.txt internal/workerconfig/intl-zones.zip
sha256sum internal/workerconfig/intl-zones.zip
python3 scripts/verify-icu-history.py /path/to/zoneinfo64.txt
npm run build:all && npm run typecheck && npm run db:check
node --import tsx --test --test-concurrency=1 contracts/pr2/config-values.test.ts contracts/pr2/config-entry.test.ts contracts/pr2/zone-rules.test.ts
npm run test:pr2 && GOFLAGS=-race npm run test:pr2 && npm run test:contracts
go build ./... && go vet ./... && go test -count=1 ./... && go test -race -count=1 ./...
npm test
```

固定验收提交 409d60f 的 PR 2 普通及 race peer 套件各 **45/45**，零失败、取消或跳过。保留了原 33 组数字、647 组时区与 36 组 Redis 文件/环境对照，另增 37 组 YAML 类型与键值样本（13 接受、24 按预期拒绝）。最小根目录覆盖 428 个标识与 12 个 UTC 时刻；六个刻意恢复错误行为的变体均在对应断言处失败。第一阶段冻结契约 **7/7**，全量后端最终复跑 **1,231/1,231**，均零跳过。类型、构建、89 个迁移元数据、Go build/vet 全部通过。普通与 race Go 单测各 **34 过、4 个既有条件夹具跳过、0 失败**；这四个采集/通知入口仍由 TS 全量测试另行驱动。最终一次提交只补强审计脚本与最小根目录用例，生产实现与上述构建、全量回归的代码一致。

首次额外全后端运行有 1 个既有用户资料分页用例的夹具前提失败：分开写入的资料跨过秒边界，updatedAt 有两个值，用例要求所有值相等。在新的隔离库完整复跑通过，本轮没有改动该测试或生产 TS 代码。最小根目录初次仅复制动态库的解析路径，未保留 ELF 声明的解释器路径；已改为按 readelf 的实际路径复制，两份根目录回放通过。未重跑浏览器全套，未改前端、部署清单或迁移 SQL。本轮验证范围为已承接的配置字段、列出的类型与转换边界，以及此前已通过的 PR 2/PR 1 契约；不代替 6b 的真实脱敏规模演练。正常、原版和负对照见本机 `/tmp/wg-pr2-wire/` 的 `ship-pr2.log`、`ship-race.log`、`final-pr1.log`、`final-full.log`、`verify-icu.log`、`cli-probes.log` 和 `mut-*.log`。3a 等待原评审放行。


## PR 2 配置兼容三项补验（2026-12-03，待原评审复核）

上轮独立评审已关闭 JSON 精确选库与 YAML 单文档、Redis 首连/重订补读、同尾 MID 撤回、迁移取消四项。本轮复核范围为 `d8757280028ca280bb7718fef75da97c1b2c4aba..admin/go-backend`。生产修复在 `85a4cf487f16d0ea0df86c0ce7b40088a445fc3e`，对照测试在 `31559de74916cd3be94dd19ce085837b1b63df01`，最终测试代码为 `4bbc81d95f410da52b646c7eeeccd811d44152c2`。整阶段基线、回退点仍为 `48f8c4fc29e80749e0ba5139851436f7cf6471ec`。

| 项目 | 固定旧端与候选的实测 | 原实现或独立反例 |
| --- | --- | --- |
| YAML 数字 | 在 go-yaml 解码映射前，按原始标量的引号、显式标签和 js-yaml 4.2.0 的 int/float 语法确定数值，再应用字段校验。原始 `050`、`0o62`、`0x32`、`+0b110010` 均为 50，`060` 为 60，超过 queryCount 上限。`"050"` 和 `!!str 050` 是字符串，无法作为查询数；`!!int "050"` 可以。与 4562a698 的真实 loadConfig 对照 33 组，13 组通过、20 组按预期拒绝，包含锚点、符号、边界、非整数与指数形式。 | d875728 实际 CLI 读 060 退出 0，留下 89 行；新 CLI 与旧 Viewer 在独立 A/B 库均于建连前退出 1，两库都无账本。050 的旧 Viewer 返回 200，新 CLI 退出 0 并迁移正确的 A 库。临时绕过标量解析，050 变成 40；忽略引号，则错误接受字符串。两种变体分别触发断言。 |
| 时区规则 | 647 组输入在固定旧端和 Go 逐项比较接受/拒绝、配置原拼写、具名时区的有效规则名，以及同一冬夏时刻的 UTC 偏移和本地日期时间。两端各接受 643、拒绝 4。CST 映射 America/Chicago，冬夏分别为 −06:00/−05:00；PST 为洛杉矶 −08:00/−07:00，JST 为东京 +09:00/+09:00。覆盖 EST、IST、ACT、NST、PNT、大小写 IANA、固定偏移及 SystemV。Factory 与 Etc/Unknown 在参考 Intl 下被拒绝。 | d875728 CLI 拒绝 CST、却在 Factory 下迁入 89 行；修复后两结果反转，与上线 Viewer 实际就绪或退出一致。Factory 退出前无新增 PG 会话。将 CST 恒写为 −06:00 的变体在夏季断言失败，恢复接受 Factory 的变体在接受性断言失败。 |
| 可选 Redis URL | 按旧 TS 的 typeof 与 trim 判定：只有文件中非空白字符串才启用，保留原字符串；布尔 false、null、缺省和空白均禁用。对 REDIS_URL 未设、空串、非空且冲突三种环境各核 12 个文件值，含字符串 `"false"` 与布尔 false 的差异。真实旧 Viewer 在 false 和缺省时以 db-polling 就绪，文件指向专用 Redis 时以 redis-subscriber+db-reconcile 就绪；Go 迁移成功，Go 订阅器在前两种配置报告禁用，在后一种实际订阅成功。 | d875728 实际 CLI 以 invalid redisUrl 退出 1、未建库；新 CLI 在 false 下退出 0、账本 89 行。临时恢复严格字符串解码、或将 REDIS_URL 作为应用覆盖，两种变体各自失败。原 matcher、统一通知和 analysis 的独立 worker 加载方式继续使用原入口。 |

**映射来源与更新。** `scripts/generate-intl-zones.mjs` 固定 Node 26.13.1、ICU 78.3、tz 2026a，从 IANA 名、参考 Intl 的主名称和固定 ICU 补充表的 Zone/Link 构造候选集，逐名以 Intl 的接受结果和 resolvedOptions().timeZone 生成表。额外核对本机同版本 ICU 的 ucal_openTimeZones 枚举，未发现漏掉的可接受名称。表内有 637 个名称，其中 179 行显式记录目标规则。普通目标用 Go IANA 规则，13 个现代 IANA 数据未收录的 SystemV 名称使用 zic 编译的对应 ICU 规则文件；另以 1974 年特殊 DST 和 2024 年三月边界核对，避免将它们近似为现代美国规则。Go 运行只使用 Go 时区库和嵌入数据。独立的 CGO_ENABLED=0 迁移程序在 PATH=/nonexistent 下以 CST、050、redisUrl:false 配置完成了 89 个迁移。

生成时需要与参考一致的 Node/ICU、Go 工具链、unzip 和 zic。本机 zic 为 2026f，关于历史 min 年的提示不影响 ICU 源中 1901 年的显式规则边界。`go generate ./internal/workerconfig` 后检查 `git diff --exit-code -- internal/workerconfig/zone-names.txt internal/workerconfig/icu-zones`，已验证重生成没有差异。升级参考版本时需复核脚本中的版本、上游源摘要和矩阵差异；普通 Go 构建不运行生成器。仓库保留了原始补充表及 Unicode 许可。[ICU 78.3 补充时区源](https://github.com/unicode-org/icu/blob/release-78.3/icu4c/source/tools/tzcode/icuzones)

**复跑入口。** 使用独立回环 PG16/pgvector 和 Redis，显式设置 WEIBO_CHAT_TEST_DATABASE_URL 和 WEIBO_CHAT_TEST_REDIS_URL，WEIBO_CHAT_DB_URL、REDIS_URL 赋对应测试值。测试从固定 4562a698 的 Git 对象取旧端 src/config.ts 和实际 Viewer，并使用该版本锁定的 js-yaml 4.2.0。相关命令如下。

```sh
git -C /opt/code/weibogroup rev-parse admin/go-backend
git -C /opt/code/weibogroup diff d875728..admin/go-backend
npm run build:all && npm run typecheck && npm run db:check
node --import tsx --test --test-concurrency=1 contracts/pr2/config-values.test.ts contracts/pr2/config-entry.test.ts
npm run test:pr2 && GOFLAGS=-race npm run test:pr2 && npm run test:contracts
go build ./... && go vet ./... && go test -count=1 ./... && go test -race -count=1 ./...
npm test
```

PR 2 最终普通和 race peer 套件各 **34/34**，前阶段冻结契约 **7/7**，全量后端 **1,231/1,231**，均零失败、取消或跳过。最后一次测试提交仅扩充了 Redis 环境矩阵；两种 PR 2 套件均在该提交重跑。类型检查、build:all、89 个迁移检查、Go build/vet 均通过。普通与 race Go 套件各 **34 过、4 个既有条件夹具跳过、0 失败**，这四个采集/通知夹具由 TS 全量集成场景另行驱动。上述六个临时错误变体全部触发了预期断言。 原始日志在 `/tmp/wg-pr2-config/` 下，见 `entry-repro.log`、`values-final.log`、`mutations.log`、`pr2-final.log`、`pr2-race-final.log`、`pr1.log` 和 `full.log`。本轮没有改动部署、前端或迁移 SQL，也未复跑浏览器全套。既有 TS Redis PUBLISH 关停边界与 6b 约 50 万条真实脱敏消息快照门槛仍按前轮记录执行；3a 等待原评审放行。


## PR 2 独立评审修复（2026-12-03，待原评审复核）

阶段基线为 `48f8c4fc29e80749e0ba5139851436f7cf6471ec`。本轮从 `be42870bb52cb615d1c53a5735f217cbc8e61a60` 起修复五项发现，生产改动在 `dc26fce`，固定验收代码为 `ac8fb7304576afa67900a842ec427113ffa68740`。可从 `/opt/code/weibogroup` 查看 `be42870..admin/go-backend`。本轮未切换流量或改动历史 SQL。

| 项目 | 原复现 | 本轮可观察结果 |
| --- | --- | --- |
| 精确配置键与单个 YAML 文档 | 同一 JSON 先列 databaseUrl=A、再列 DatabaseUrl=B，旧 Viewer 写 A，原 Go CLI 写 B。多文档 YAML 在旧端被拒绝，原 CLI 仍迁移了第一份文档的库。 | 新加载器只从原始映射取确切键名，YAML 解析后要求文档流结束。实际运行固定 4562a698 的 Viewer 与候选迁移 CLI，每个进程各用全新的 A/B 两库。两种键顺序均使 A 出现 89 行账本、B 无账本。无效输入的两端退出码均为 1，A/B 都无新增 PG 会话，也无账本。 |
| 已承接字段的解析及运行 | 原 Go 拒绝 `asia/shanghai`、`+08:00`，接受无主机的 `http://`，把 YAML 查询数 20.75 截为 20，且未处理公开链接中的编码点段。 | 保留 TS 输出的时区原拼写，`Application.Location()` 按不区分大小写的 IANA 名或 ISO 偏移返回可用的 Go 时区。两种输入均在旧 Viewer 返回 200，CLI 成功迁移且退出 0；冬夏时间样本均与旧 Intl 对齐到 08:00。整数查询数严格校验，缺主机 HTTP URL 和 20.75 均在开库前被拒绝。客户端 URL 解析使用 WHATWG 实现；旧端与 Go 均把 `https://host.invalid/app/%2e/foo/%2E%2e/viewer` 规范为 `https://host.invalid/app/viewer/`。共享字段对照另覆盖分数轮询毫秒、IPv6、IPv4 短地址及空文档。已有 Go worker 继续使用原 Load(lazyFlag)。 |
| Redis 首连、重订与快照之间的缺口 | 原 Go 在 watch 1h 离线启动时会等一小时才重试。连接中断后即使已重新订阅，期间落库的数据也须再收一条提示才可见。 | 首连失败独立以 1 秒间隔重试。订阅层保留初次及重新 SUBSCRIBE 的确认，观察器每次获确认即唤醒有属主约束的 PG 查询。回环代理真实断开 TCP，在一小时 PG 轮询下，离线启动后、订阅成功前新增的 MID，以及运行中断线后产生的撤回，分别在首订、重订后可见；这两个补读窗口均未发送额外提示。 |
| 同一尾 MID 的持久变更 | 原 Go 的四项签名在同一尾 MID 被撤回后完全相同，无法给出回调；旧 TS 的带窗口 WS 在提示后可看到 false→true。 | 通过索引定位最新可见行，在同一 SQL 快照中读撤回标志，并对尾行的内容、种类、发送者、撤回及引用呈现字段作指纹。使用 4562a698 的真实 markRecalled、原 Viewer 和真实 Redis。通知原消息后，旧端 WS 与 Go 均看到同 MID 的撤回；重复撤回写入返回 0，同一持久状态的重复提示不增加 Go 回调。另一属主同群号、同 MID 的撤回不改变本账号尾行。第二个 MID 离线撤回后，Go 重订主动补读，旧 TS 的窗口在明确发送提示后检验。4,096 条同秒消息的隔离库实际执行 ReadGroupState，只读两个消息索引项、零顺序扫描消息行。 |
| 迁移取消和提交状态 | 原 CLI 在 PG 握手或提交后 GORM 自动 Ping 的回复被扣住时，发 SIGTERM 后 2.2 秒仍在等待。 | 为建池阶段的 TCP 连接和连接后的协议 I/O 绑定取消；先给 lib/pq 的正常 CancelRequest 留 500ms，再中断未完成的 I/O，开库成功则解开启动上下文。GORM 复用迁移后的池且关闭自动 Ping。真实 PG 代理始终扣住指定回复：握手阶段 SIGTERM 后普通模式 514ms 退出 1、context canceled，无账本；扣住服务端 COMMIT 成功回复时同样 514ms 退出 1，但独立 SQL 已看到 89 行。两次均实际确认代理两端连接消失、PG 无残留会话、锁可重领。另将 COMMIT/ReadyForQuery 正常交付后扣住任何后续回复，CLI 无额外往返即退出 0。取消时应以实际账本判定有无提交。 |

**验收与边界。** 在专用 PostgreSQL 16.14/pgvector 0.8.5 和 Redis 7.4.11 的回环环境执行。PR 2 普通和 race peer 套件各 **24/24**，零失败、取消或跳过；race peer 下握手及 COMMIT 回复被扣时各 513ms 退出。单连接池、DDL 中断回滚、TS 强杀后释放锁、两个旧 0088 克隆账本和旧版本接回都通过。旧 TS WS 是提示驱动的窗口输出，重复提示可产生重复帧；Go 接口对照的是经 PG 证实的当前群状态。这里的指纹覆盖当前可见尾行和原有群级签名，不作为全群编辑事件的持久流水。旧 TS 的 PUBLISH 在关闭时可能悬停是评审另行观察到的既有边界，本轮未改 TS Redis 代码。6b 的约 50 万条真实脱敏消息快照仍须在本机切换前回放、对账和演练回退。

独立临时检出中恢复「等待一小时再首连」「忽略重订确认」「沿用原四项持久签名」三个错误，各自触发对应测试失败。另在 be42870 上跑本轮信号对照，握手与 COMMIT 两个场景都超出 2.2 秒 SIGTERM 上限，阻断提交后额外往返的场景也超时。初建测试代理逐帧转发时遇到小包合并造成的超时，已关闭两条回环连接的 Nagle 后再测。上述新增用例均使用隔离库和合成业务数据。

**复核命令。** 为当前检出设置专用 `WEIBO_CHAT_TEST_DATABASE_URL` 与 `WEIBO_CHAT_TEST_REDIS_URL`，并给 WEIBO_CHAT_DB_URL、REDIS_URL 赋同值；PG 角色应有 CREATEDB、扩展和活动监视权限。需要固定历史 Git 对象、原 npm 依赖、Go/CGO；新增 WHATWG URL 依赖已锁定在 go.mod/go.sum，沿用项目的 Go 版本要求。旧端由契约从固定 SHA 提取。普通与 race 协议套件使用同一 Redis 时按顺序运行。

```sh
git -C /opt/code/weibogroup rev-parse dev admin/go-api-collector admin/go-backend
git -C /opt/code/weibogroup diff be42870..admin/go-backend
npm run build:all && npm run typecheck && npm run db:check
npm run test:pr2 && GOFLAGS=-race npm run test:pr2 && npm run test:contracts
go build ./... && go vet ./... && go test -count=1 ./... && go test -race -count=1 ./...
npm test
```

定向入口是 `contracts/pr2/config-entry.test.ts`（真实选库、状态和账本）、`config.test.ts`（两端字段）、`realtime.test.ts`（断线、撤回与索引计数）及 `migrate-signal.test.ts`（真实 PG 回复与取消），均可用 `node --import tsx --test contracts/pr2/<文件>` 单跑。固定代码 ac8fb73 的 build:all、typecheck、db:check（89 个迁移）、Go build/vet 均通过。前阶段契约 **7/7**，全量后端 **1,231/1,231**，均零失败、取消及跳过。普通和 race Go 套件分别 **33 个通过、4 个既有条件夹具跳过、0 失败**；四个入口仍是下节列明的 matcher/通知夹具，在全量 TS 集成场景中另行驱动。此次没有复跑浏览器全套，前端、桌面壳和部署清单无改动。 原始日志位于本机 `/tmp/wg-pr2-fix/` 的 `final-pr2.log`、`final-race-pr2.log`、`final-pr1.log`、`full.log`、`old-cancel.log`、`mut-*.log`。阶段 3a 等待本批原评审放行。


## PR 2 共用配置、迁移和数据契约（2026-12-03，待独立评审）

原 PR 评审已放行第一阶段完整 HEAD `48f8c4fc29e80749e0ba5139851436f7cf6471ec`。它是 PR 2 的起点和回退点。生产实现位于 `131e167`，跨语言验收从 `46ed09c` 起，`8d1c007` 补充了历史任务补读及 Go 订阅唤醒断言，最终验证代码为 `e93dceb91af504f970a6a67e43465592f5d0809c`。本批在 `admin/go-backend` 上累进，没有部署或切换服务流量。

### 实现与边界

- **配置。** `internal/workerconfig.LoadApplication` 供后续 Viewer、collector 及新建的 `cmd/weibogroup-migrate` 使用。显式路径或 `WEIBO_CHAT_CONFIG` 存在时优先读取，否则依次找工作目录中的 config/config.yaml、config.yaml；.json 按 JSON 解析。覆盖 databaseUrl、timezone、webPort、publicBaseUrl、chatUrl、profileDir、profilesRootDir、captureDir、pollIntervalMs、contactSyncIntervalMs、realtimeEnabled、realtimeConnectTimeoutMs、historyScrollPages、queryCount、registrationEnabled、redisUrl、redisChannel 和 redisConnectTimeoutMs。保留旧配置要求显式指定受支持 LLM 协议的前置检查。相对目录保持相对，WEIBO_CHAT_DB_URL、WEIBO_PROFILES_DIR、WEIBOGROUP_PUBLIC_BASE_URL、REGISTRATION_ENABLED 按旧 Viewer/collector 规则覆盖；其 Redis URL 来自文件。默认 UTC+8 的 IANA 名为 Asia/Shanghai，默认频道为 weibogroup:group-updates。配置专题将同一组文件、环境交给 4562a698 的实际 TS 加载器与 Go 接口，核对结果和拒绝样例。
- **已有 worker。** matcher、统一通知和 analysis 的原 Load(lazyFlag)、LazyCat 凭据和各自的环境优先级继续生效。例如显式 worker 配置文件中的 databaseUrl 优先于 WEIBO_CHAT_DB_URL，LazyCat 模式仍由 PGHOST/PGPASSWORD 构造连接。三者共用 `internal/archive.Open`，复用现有 lib/pq 连接池、GORM、嵌入式迁移及 2 秒迁移重试。迁移命令遇错返回，支持 SIGINT/SIGTERM。`PG_POOL_MAX` 仍控制原 Go 池大小。TS 在持锁连接上选当前 schema，打开失败时关闭自建池，释放会话锁未获确认则丢弃连接。
- **事务。** SQL 与 GORM 共用已迁移的连接池。事务通过 GORM 的 Transaction 传递同一 tx；`archive.ReadGroupState` 接受该 handle，以一个 PG 快照核属主，读群计数、最新 MID、最后可见时间和引用修订号。精确 MID 排序与原 analysis 导出复用同一表达式。没有更改历史 SQL、journal 或快照。
- **实时。** `internal/realtime.Bus` 实现 group-updated、history-job-updated、account-status JSON 发布与订阅。ID 保持原协议类型，MID 始终是字符串，可选零值与 false 可显式传输。`WatchGroup` 在启动、定时和匹配的提示到来时读取 PG，以持久状态变化驱动回调。Redis 重连在单独的 goroutine，不阻塞 PG 对账。旧 TS Viewer 继续全局轮询群和任务；断连中的 TS Redis 客户端在关闭时中止重连，已就绪客户端按驱动的 close 语义排空队列。
- **后续切片。** 3a 承接 Viewer 查询与 HTTP 路由，3b/3c 承接身份、写入和 WS。Go 的群状态是有属主约束的数据接口；未把全局历史任务或账号在线状态迁成 Go Viewer。在线心跳仍是瞬时提示。模型配置的完整 provider/预算、搜索/分析运行策略、旧浏览器选项、collector 治理/退避参数及其业务行为按对应功能切片迁移。原 worker 的专属配置和 TS 池的连接/空闲超时选项仍走原入口。

### 数据库、接回与故障实绩

协调者确认本批采用固定旧程序生成的两份 **0088 物理克隆**。业务行、账号、凭据和投递目的地均为合成数据；PostgreSQL 在独立实例上用 CREATE DATABASE ... TEMPLATE 复制完整数据库。账本摘要按 created_at 排序，序列化 89 对 hash、created_at 后取 SHA-256。对每个场景同时比较候选前后及重开的 12 张业务表行数和整行内容摘要。

| 实际来源 | 0088 账本 SHA-256 | 并发启动与旧版接回 |
| --- | --- | --- |
| `4562a69811a357ccfaeed47022d85ceba522f381` 从空库迁到 0088，再写入合成业务行并创建物理克隆。绑定代际 7，有已送达和结果未知的历史投递审计。 | `050f8811bda3c6749780d91aeb12160cbea6a646751bad5964b69977273a5121` | 先在 PG 观察两个 Go 迁移进程和一个候选 TS 进程同时等待 0x77656962，再放锁。三者成功打开，之后 Go、候选 TS、放行点 48f8c4fc 和上线 4562a698 分别重新连接，账本、行和业务键一致。旧版登录凭据、会话、token 和未完成任务可读。 |
| `74cfa6b589bf9540557a371e28a1f94a58a97dd7` 建到 0082 并种入业务行，`d48c91ee37c7ea853ed1ea704ff7b136630bd175` 实际执行当时的 SQL 至 0086，再由 `4562a698` 升至 0088 后物理克隆。保留早期 0085/0086 的哈希，原绑定升级后代际 0。 | `e5718151a58dcbf7f274617fbd599746b55b245ceab619f81a89fc2e0ba88924` | 同一组 3 个进程并发打开，随后依次以 Go、候选 TS、48f8c4fc、4562a698 重开。历史哈希保持原值；两版旧 TS 均验证旧 scrypt、会话和 token 所有者，读回同一运行中任务，且无法以该属主看到另一账号。 |

- 空库及正在升级的 0082 也分别与旧 TS 升级参考库比较。检查同秒相邻 MID `9007199254740992/3`、账号属主与 Cookie、租约 owner/期限、任务游标/目标/领取代际/续跑时间和命令到期时间。两条历史投递继续占用事件 51/52 与目的地 44 的业务键，其中已发送记录保留 sent_at，取消记录保留尝试次数。
- 全部开库进程都以池上限 1 运行。在 0082→0088 的实际迁移期间持有 push_jobs 表锁，等 SQL 已进入 DDL 后分别向 Go 发 SIGTERM、取消 TS 的 PG 查询，以及 SIGKILL TS。对被杀客户端先释放注入的表锁，让 PG 能继续 I/O 并识别断连。三种场景均确认锁可重领、账本仍为 83 行、0083 创建的表不存在，然后重新执行迁移。业务事务另在同一 tx 中写入并读到 revision 73，再触发重复键失败，库内摘要恢复到事务前值。
- 实际 matcher、统一通知、analysis 和 TS 在非 public schema 的同一把迁移锁上排队两轮。两轮各自完成启动，通知进程实际访问命名 schema 的队列；该 schema 有 89 行账本，public 中专设的哨兵账本保持原值，关闭后 PG 无遗留业务连接。
- 专用 Redis 两种频道上均做 TS 发/Go 收、Go 发/TS 收，按顺序比较三种事件、零计数、false、空字符串与大 MID，且验证无效类型后正常帧仍能到达。切断参与者到 Redis 的 TCP 连接后确认订阅数降为零，丢失提示时 Go 从 PG 补读状态，真实 TS Viewer 以 db-poll 从 PG 补到新消息和新历史任务。恢复后再次收到 Go 提示；重复发布两次，同一状态只触发一次 Go 回调，REST 窗口中的业务消息各一条。另在离线时重启 Go、恢复订阅，并用一小时轮询间隔观察两次及时更新，证明由 Redis 唤醒读库。TS 与 Go 进程均能通过 SIGTERM 退出并释放订阅。
- 首轮的测试代理错误转连自身，修正为分别保存上游与本地监听地址。真实断线复跑还发现 TS Viewer 关停时 QUIT 卡在重连队列，修复后在再次断线时正常退出。通知 worker 的启动检查从短暂的最后一条 SQL 文本改为观测实际队列表锁等待。

### 独立复跑及回退

需要本机 Node/npm、匹配的 node_modules、Go/CGO 工具链和上述固定 Git 历史。测试实例为 PG 16.14/pgvector 0.8.5 与 Redis 7.4.11，均仅发布到 127.0.0.1，PG 使用镜像默认提交参数。测试角色能创建和删除测试数据库、创建扩展、查看本角色的活动并取消故障注入的查询。为 WEIBO_CHAT_TEST_DATABASE_URL 和 WEIBO_CHAT_TEST_REDIS_URL 指向专用实例，同步设置 WEIBO_CHAT_DB_URL 和 REDIS_URL。Redis 频道跨逻辑库，协议套件依次运行。

```sh
git -C /opt/code/weibogroup rev-parse dev admin/go-api-collector admin/go-backend
git -C /opt/code/weibogroup diff 48f8c4fc..admin/go-backend
npm run build:all && npm run typecheck && npm run db:check
go build ./... && go vet ./...
go test -count=1 ./...
go test -race -count=1 ./...
npm run test:contracts
npm run test:pr2
GOFLAGS=-race npm run test:pr2
npm test
```

单独验证迁移入口可用 `go build -o /tmp/weibogroup-migrate ./cmd/weibogroup-migrate` 后运行 `/tmp/weibogroup-migrate -config <隔离配置路径>`。PR 2 套件自行创建/清理临时库并构建测试 peer。附加的 GOFLAGS=-race 为套件构建的 Go peer 和迁移 CLI 开启竞态检测；三个既有 worker 及 Viewer 使用 build:all 构建物。

**本次结果。** Node 26.13.1、npm 12.2.3、Go 1.27.4（Linux amd64）。build:all、typecheck、db:check（89 个迁移）、go build 和 go vet 均通过。PR 2 普通与 race peer 重放在 e93dceb 上各 **9/9**，零跳过、失败或取消；PR 1 冻结契约 **7/7**。独立固定检出 46ed09c 的全量 npm test **1,231/1,231**，零跳过、失败或取消，之后两次提交仅调整 PR 2 验收驱动。普通和 race 下的 go test ./... 各有 **33 个用例通过、4 个既有夹具入口按条件跳过、0 失败**。这些入口为 TestCollectorMatcherPass、TestRecallRepairDeliveryResults、TestRecallRepairLostAcknowledgement、TestRecallUpgradeQueue，分别只在 TS 送入隔离 schema、投递目标及预期副作用时实际执行；本次全量 npm test 的相应采集/通知集成用例（含 round-four、round-five、round-six）已实际运行并检查业务行与回环接收结果。本批未重跑前端 E2E；前端、桌面壳、部署清单及历史 SQL 与放行基线一致。原始日志在本机 `/tmp/wg-pr2/`，见 `end-pr2.log`、`end-pr2-race.log`、`verified-pr1.log`、`verified-full.log`、`verified-go.jsonl` 和 `verified-race.jsonl`。

回退使用 `48f8c4fc`，已上线 TS 接回参考为 `4562a698`。本阶段没有新 schema 或在线 Go writer，可关闭 Go 观察器、停止新迁移入口，在同一兼容 PG 上重启上一版。若迁移中断，等待在途事务回滚和锁释放后重新打开。**6b 的上线门槛仍为实际脱敏的约 50 万条消息快照**，须在本机切换前完成回放、逐业务键对账和回退演练。上述两份合成 0088 克隆仅覆盖本批兼容性范围。


## PR 1 统一复核的三项补验（2026-12-03，已随 48f8c4fc 放行）

本轮起点为 `b54aae281b389d16c830794f69c96c9a597933eb`，契约修复提交为 `25826a574ef0aa2cd6e69533f3586788dd61f0fe`。改动限于测试、合成客户端注册和固定输出夹具。复核范围为 `b54aae2..admin/go-backend`。

| 复核项及断言位置（25826a5） | 4562a698 和候选的正常重放 | 隔离副本的对照结果 |
| --- | --- | --- |
| OIDC 授权请求，`contracts/support/oidc-provider.ts:68`、`contracts/viewer-startup.test.ts:155`、`:169` | 实际构建的 Viewer 发出授权跳转。回环 HTTPS 提供方按自己的注册核对唯一的 client_id、完整 redirect_uri、response_type 和 scope 参数。注册值为 `test-client`、`https://app.example.invalid/auth/lazycat/callback`、`code`，scope 集合为 openid、profile、groups。GET/HEAD 跳转均经校验，签发 code 前再校验一次。原 PKCE、回调和最终管理员身份断言均通过。 | 在 Viewer 构建物中仅改发送到授权端的参数。未注册的 client_id、同源但路径错误的 redirect_uri、错误的 response_type、缺少 groups、额外增加 scope 五个变体，分别在相应参数断言失败。仅将 scope 改序为 `groups openid profile`，完整登录仍通过。 |
| 扫码原始秒值，`src/viewer/routes/onboarding.test.ts:45`、`:73`、`:81` | 对每次等待确认记录夹具设置的绝对到期秒值。在每步真实 Fastify 路由返回后，以 id 和 owner_user_id 直接查询 PG 的 qr_expires_at、created_at、updated_at。先比写入预期与原始列，再比原始列与 HTTP 响应，最后才归一化可变时钟。创建/更新时间还需为整数且处在本次测试的 PG 时钟区间内。非等待步骤核对 null，取消竞争、迟到确认和属主断言继续通过。 | 仅将仓储读取映射的到期值提前 30 秒，HTTP 与原始列不等；仅把路由输出秒乘 1000，同一断言失败。另仅把仓储更新写入值提前 30 秒，原始列与夹具预期不等。 |
| 双时区导出，`contracts/analysis.test.ts:34`、`:169`、`:215` | 同一 Go worker 默认 UTC，同一个 MID `9007199254740993` 经真实 worker.sock 顺序请求 UTC 和 Asia/Shanghai，分别打开独立输出文件。CSV 与 XLSX 单元格分别为 `2023-11-14 22:13:20` 和 `2023-11-15 06:13:20`。用户 ZIP 中 Markdown 的日期标题和正文时间分别对齐这两天。UTC 预期取自 efd009e 的原固定文件，上海预期取自 b54aae2 的固定文件，均保存在 `contracts/analysis/control.json`。 | 消息、用户两种导出分别编译两个错误变体。忽略请求并使用默认 UTC 会破坏上海结果，恒定使用上海则破坏 UTC 结果；消息路径的差异同时反映在 CSV 和 XLSX，用户路径出现在 ZIP 的日期标题和正文，四个变体均失败。 |

**实测范围。** 专用 PG 16.14/pgvector 及 Redis 7.4.11 仅绑定回环，固定旧端与候选使用独立数据库，变异使用第三份数据库。两端 typecheck、build:all、db:check（89 个迁移）均通过。协议 7 项、真实扫码路由和 OIDC 源码套件合计每端 14/14，通过且无跳过、取消。另以仓库回环配置各跑一次原有扫码取消浏览器场景，两端各 1/1，零重试。扫码服务端本项使用 Fastify inject 驱动真实注册路由和序列化；浏览器分别执行旧端原有场景及候选冻结交换。此次未重跑整套后端与浏览器回归，上轮统一评审的全量结果对应 b54aae2。本轮不涉及部署或第三方真实账户。

**独立复跑。** 从主目录执行 `git -C /opt/code/weibogroup rev-parse admin/go-backend` 和 `git -C /opt/code/weibogroup diff b54aae2..admin/go-backend`。在每份独立检出中设置测试专用的 `WEIBO_CHAT_TEST_DATABASE_URL`、同值 `WEIBO_CHAT_DB_URL` 及独占 `WEIBO_CHAT_TEST_REDIS_URL`，避免同时在同一 Redis 频道跑两套重放。候选命令如下。

```sh
npm run typecheck && npm run build:all && npm run db:check
node --import tsx --test --test-concurrency=1 'contracts/*.test.ts' src/viewer/routes/onboarding.test.ts src/auth/lazycat-oidc.test.ts
CI=1 npm run test:frontend -- --config=playwright.loopback.config.ts --workers=1 --retries=0 account-rescan-cancel.spec.ts
```

旧端在 4562a698 的独立检出中构建。复制候选的 contracts/、新增的 `src/viewer/routes/onboarding.test.ts` 和 `playwright.loopback.config.ts` 到对应路径，使用相同命令，并为 Node 重放设置 `CONTRACT_RELEASED_VIEWER=1`（下节说明旧版影子适配）。保留旧端自己的 OIDC 源码测试。单项复查可将 Node 命令缩小至 `contracts/viewer-startup.test.ts`、`src/viewer/routes/onboarding.test.ts` 或 `contracts/analysis.test.ts`。负向复查在另一个检出中只改被测行为，保留固定夹具。OIDC 改 `dist/app/viewer.js` 中构造授权 URL 的单一参数，扫码改仓储映射、路由或写入其一；Go 导出每次只改 `analysisworker/export.go` 或 `analysisworker/export_user.go` 的 zone 选择，用 `go build -trimpath -o dist/bin/weibogroup-analysis-worker ./analysisworker` 重建后跑对应套件。本机记录在 `/tmp/wg-pr1-r3/`，正常日志为 `old-tests.log` 和 `candidate-tests.log`，每项变异和预期断言见 `probes.py`、`probe-summary.log` 及 `probe-*.log`。

## PR 1 独立评审修复实绩（2026-12-03，历史送审记录）

上一轮评审提交为 `efd009e696938eaafdac3b778e56c78669d64abe`。实施基线和整批回退点仍为 `da46f471bffe73f376f57590b79a790c16fc1c7a`。修复代码为 `cf89f660efebd25b08673b6d31581e8ce308345e`，浏览器时钟与启动断言补充为 `e25a1cb733b4b4648bdb29aadbc3a457650f7b67`。复审范围为 `efd009e..admin/go-backend`。

| 评审项 | 固定旧版 4562a698 与候选的正常结果 | 独立临时检出中的反例 |
| --- | --- | --- |
| 构建后的 Viewer、Swagger 和 OIDC | 实际启动 `dist/app/viewer.js`。两种配置的 `/api/docs/json` 均返回 200，整份文档和 53 个操作摘要匹配。未配置 OIDC 时登录和回调的 GET/HEAD 均为 404；配置后登录为 302，缺授权的回调为 401。核对 `/api/auth/status` 的三个 SSO 字段，使用回环 HTTPS 提供方走完授权码、PKCE、回调和管理员会话。 | 取消构建物里的 Swagger 注册，实际响应 404；忽略 OIDC 配置，启用场景实际登录返回 404，均被检出。 |
| 查询只读、会话与 token | 准备、过期、禁用和撤销使用写连接。路由和 WS 只得到单独的只读连接池，测试核 `transaction_read_only=on` 和 SQLSTATE 25006。把 last_seen_at 先置 1，已登录、禁用/过期/撤销凭据、跨属主、WS 重连均按旧行为响应；比较查询前后所有会话时间/撤销状态、token 行及访问审计。正常启动的 Viewer 另实际验证登录会话刷新 last_seen_at、token 请求计数加一且写一条审计。 | 给影子查找加回 UPDATE 后已登录查询返回 500；去掉正常 Viewer 的会话时间更新后，生产启动测试发现时间仍为 1。 |
| collector 两种参数 | 在两份同等初始 schema 分别运行 `--once` 和 `--once --no-history`，两者退出 0，实际写入群 7 的 MID `100`、`9007199254740993`，覆盖区间相同。`initial-backfill` 游标 100，30 页、每页 20 条；同时产生 `profile-sync`。逐字段比较属主账号范围、群、状态、游标和任务参数，见 `contracts/cli/once.json`。 | 只给带兼容参数的单次采集跳过启动阶段，缺少预期任务；直接报告 collected 而不执行采集，消息、范围和任务均缺失。 |
| 扫码过期时间 | 真实路由逐字段比 PG 创建/更新时间和可空的原始 qrExpiresAt，再用 PG 秒时钟验证本次签发的 60 秒窗口。保留跨属主 404、取消、迟到确认和 Cookie 断言。 | 仅将响应 qrExpiresAt 乘 1000，观察到 13 位与数据库 10 位整数不相等。 |
| Analysis 导出 | 真正的 `worker.sock`，worker 默认 UTC，请求明确 Asia/Shanghai。CSV 和 XLSX 单元格为 2023-11-15 06:13:20，ZIP 的 Markdown 日期标题为 11-15 且正文为 06:13:20。JSON 的原始 epoch 仍为 1700000000。 | 分别重新编译忽略消息导出、用户导出请求时区的 Go worker。前者 CSV/XLSX 回到 11-14 22:13:20，后者 ZIP 标题与正文回到前一日，各自失败。 |
| Redis | 默认和自定义频道均按到达顺序比较解码后的字段、类型和精确 MID，发布端与订阅端分别观测。 | 所有 JSON 键逆序仍通过；布尔变字符串、事件类型变更、交换前两个事件的顺序分别失败。 |
| 浏览器回环复跑 | 仓库提供 `playwright.loopback.config.ts`。浏览器外部请求交本地拒绝代理，Vite 关闭 API/WS 转发。隐藏根 src 后两种 tsconfig、两个 Vue 入口构建、桌面双入口挂载和 193 个 Chromium 用例通过，0 重试。 | 额外检查保留域名及文档网段 IP，两者在 Chromium 实际连接的对端均为 127.0.0.1:19174，响应 403。 |
| 历史库生产升级与重启 | helper 建 0082 后填充账号、Cookie 和 MID。随后两次通过正常 `ChatDatabase.open` 各自打开并关闭连接。逐次比较 89 行账本的摘要、最后六个哈希/时间、撤回与收件箱表、投递修复字段和唯一约束，以及业务行。 | 去掉生产 open 中的 migrate 调用，首次打开仍为 83 条账本，断言要求 89。 |
| WS 完整帧序列 | 从握手即收集全部帧，依次广播本属主、其他属主和本属主的事件；等待服务端发送的有序 ping 标记。浏览器和 token 的序列各为 ready 加两条本属主事件，另核订阅窗口和重连、撤销、关闭。 | 仅复制浏览器窗口帧、仅复制 token 提示帧两个变体，分别被对应连接的完整数组断言检出。 |
| verify-range 终端汇总 | 完整匹配唯一的 Total missing 行，和持久 JSON 的缺口计数之和、实际退出码一起检查。gap 为 1/退出 2，complete 为 0/退出 0，证据不足与中断继续覆盖 3/130。 | 保留 JSON 和退出逻辑，只把终端行改成恒为 0，gap 的完整行断言失败。 |

**验证环境与边界。** 使用独占 PG 16.14/pgvector 0.8.5 和 Redis 7.4.11；负向实验另用私有检出与数据库。正常启动测试运行构建后的实际进程和默认记账，临时目录只链接编译产物所需的静态页、证书和迁移，测试预加载脚本只把监听地址限制为 127.0.0.1。启用场景给 Viewer 单独信任临时签发的回环 TLS 证书。OIDC 首次登录前 setupRequired 为 true，登录后为 false；用于归属对照的影子库已预置两位用户。

影子 Viewer 单独挂载真实路由，停用调度和 token 写后审计。候选正常 resolveSession 与影子复用同一 lookupSession 查询，只有正常访问执行记账。旧版没有分离的查找方法，重放 4562a698 时显式设置 `CONTRACT_RELEASED_VIEWER=1`，在测试连接边界仅将旧版那一条精确匹配的 last_seen_at 更新替换为无副作用查询；实际认证 SELECT 和其他 SQL 仍在只读库执行。实际启动测试和生产入口均不使用这个适配器。基线夹具的采集及反例变更没有进入候选服务。真实外部 OIDC、实际微博、部署和流量交接留在后续批次。

**复跑。** 从 `/opt/code/weibogroup` 用 `git rev-parse dev admin/go-api-collector admin/go-backend` 核对指针，`git diff efd009e..admin/go-backend` 查看修复。对测试专用的 PG/Redis 设置 `WEIBO_CHAT_TEST_DATABASE_URL`、同值的 `WEIBO_CHAT_DB_URL`、`WEIBO_CHAT_TEST_REDIS_URL`。在候选独立检出运行以下命令。

```sh
npm run typecheck && npm run build:all && npm run db:check
npm run test:contracts
npm test
```

在 4562a698 的独立检出先构建旧版，仅复制候选 `contracts/`，用 `CONTRACT_RELEASED_VIEWER=1 node --import tsx --test --test-concurrency=1 'contracts/*.test.ts'` 重放同一套断言。另把新增的 `src/viewer/routes/onboarding.test.ts` 复制到旧检出同路径，即可重放真实扫码路由。运行旧版浏览器用例时一并复制 `playwright.loopback.config.ts`。

在候选归档的临时副本中移走根 src/，保留 contracts/、配置和本地依赖，再执行以下命令。

```sh
test ! -e src
node_modules/.bin/tsc -p frontend/tsconfig.json --noEmit
node_modules/.bin/tsc -p frontend/e2e/tsconfig.json --noEmit
npm run build && test -s public/index.html && test -s public/admin.html
CI=1 npm run test:frontend -- --config=playwright.loopback.config.ts --workers=4 --retries=0
node contracts/desktop-smoke.cjs
```

复现反例时另开临时检出和独占测试实例，保留 contracts/ 下的预期。修改 Viewer、collector 或 verify-range 后先执行 `npm run build:all` 再分别运行 `node --import tsx --test contracts/viewer-startup.test.ts` 或 `node --import tsx --test contracts/cli.test.ts`。两种时区变异分别在 analysisworker/export.go 和 export_user.go 中改为使用 w.zone，执行 `go build -trimpath -o dist/bin/weibogroup-analysis-worker ./analysisworker` 后跑 contracts/analysis.test.ts。其他变异直接用同一 Node 命令跑 contracts/viewer.test.ts、contracts/config-redis.test.ts、contracts/migrations.test.ts 或 src/viewer/routes/onboarding.test.ts。

旧版与候选 typecheck、build:all 和 db:check 均通过（89 个迁移）。两端新协议重放各 7/7，旧版原扫码/媒体/模型/Viewer 浏览器场景 67/67。全量 npm test 在固定旧端为 1,229/1,229，在 cf89f66 为 1,231/1,231，均无失败、取消或跳过；e25a1cb 的后端源码和全量后端测试与 cf89f66 相同，该 SHA 额外复跑受影响源码套件 23/23 及协议 7/7。候选首次全浏览器复跑为 192/193，旧的搜索防抖测试在运行中的时钟上额外推进 249ms，实时时间会跨过 250ms；暂停虚拟时钟后两条场景各连跑 5 次通过，全套 193/193。负向实验初次仅跳过常驻 collector 的启动调用，单次运行如实仍通过；把变异施加到实际的 runOneShotCollectionPass 后，两种跳过错误均被检出。原始日志保存在本机 `/tmp/wg-pr1-r2/`，其中 `mut-*.log` 为逐项反例，`final-replay.log`、`old-final-replay.log`、`e2e-final.log` 为正常复跑。


## 实绩｜PR 1 实施基线与契约（2026-12-03，首次送审记录）

实施分支为 `admin/go-backend`。从 `/opt/code/weibogroup` 核实 dev 与 `origin/dev` 同为 `74cfa6b589bf9540557a371e28a1f94a58a97dd7`，已上线采集分支为 `4562a69811a357ccfaeed47022d85ceba522f381`，merge-base 为 `882ee8388895be28ac9069198bbef397afe664d2`，两侧独有提交数为 1 和 13。

| 提交 | 复核范围 |
| --- | --- |
| `a8fd9a61911763503a9d450794b9224c6e34cfc2` | 从 dev 合入已放行采集分支，保留其原始提交、0083–0088 SQL、快照、journal 和旧版升级夹具。保留 dev 的 1.0.36 及升级记录。 |
| **`da46f471bffe73f376f57590b79a790c16fc1c7a`** | 合入计划 `63461affa23b1b834d4ce43b2913f27bba465be8` 后的**实施基线及回退点**。相对已上线 SHA，仅 `package.yml` 和 `task.md` 有差异。 |
| `53a3dfa2a868627a4b9e12bf433b5e563ef86b03` | 两个 Vue 入口与浏览器测试使用前端 DTO、精确 MID 比较、引用链接、登录回跳及冻结的媒体和扫码数据。 |
| `5c58bfd3d4783771b7d4dde79441387afe7ef970` | 增加协议、CLI、数据库升级的可执行对照，Viewer 的 Swagger 注册由生产与测试共用。 |
| **`3c219d1c2dcf2deef21a120597ff8c302b418450`** | 增加旧端纯函数样本，固定扫码夹具时钟。下表的最终候选代码 SHA。此后的本批记录提交仅更新本文。 |

### 契约输入与预期

`contracts/` 的预期在隔离的 4562a698 上采集或由固定的协议断言核实。常规重放只读预期文件。两端均使用合成账号和同组号的归属数据，含同秒、超过 JS 安全整数的相邻 MID。覆盖范围如下。

- **HTTP / OpenAPI**。真实 Fastify 注册回调捕获 291 个 method/path（含 94 个隐式 HEAD），逐项发送匿名请求并对照状态、响应类型及响应体。在 `/api/docs/json` 读取 Swagger 实际输出，核对 53 个公开操作的路径、operationId、状态码和规范摘要，以及整份规范的规范化 SHA-256。14 个指定请求另测浏览器会话与只读 token、跨属主查询/批取/下载、写操作拒绝、空值、排序、旧游标续页、重定向及带 UTF-8 文件名的 CSV 下载字节。影子路由使用独立 PG schema 和导出目录，停用分析执行器、计划调度及 token 访问回写。既有 `auth-boundaries`、`tenant-isolation` 和路由套件继续检验鉴权、PG 故障时的 503/Retry-After 等行为。
- **WS / Redis**。两个真实回环 WS 对照握手拒绝、ready、带订阅的浏览器窗口与 token 提示帧、跨属主过滤、重连、撤销和关闭码/原因。独立 Redis 上分别以默认与自定义频道交叉检查原始 JSON 发布和实际订阅解码，覆盖三种事件、无效 JSON 与无效任务 ID。
- **Analysis**。运行构建出的 Go worker，校验 `service.sock`、`worker.sock` 的目录与 socket 权限、旧 proto 字段号、默认值、实际 Submit 拒绝、接收与运行中复用；模型请求由回环服务接住。控制 socket 测 health、semantic status/run/reset、两种导出、错误方法/路径/请求体。打开 CSV、JSON、XLSX 和用户 Markdown ZIP，核对 BOM、公式转义、时区、精确 ID、行/成员/正文、跨属主空集、返回大小和临时文件清理。
- **配置 / CLI / 升级**。独立进程验证 YAML/JSON 搜索顺序、显式路径和逐键环境覆盖（含 Redis URL 的文件行为）、默认时区、路径和超时。经旧 Go 采集测试传输把真实 CLI 的上游指向回环，测 collector `--once --no-history` 的 0/1/2、verify-range 的 0/1/2/3/130、SIGINT、输出流、报告名及 JSON。用种过账号、Cookie、原消息和大 MID 的 0082 schema 连续迁移两次，对照 89 行账本、最后六条哈希/时间、属主与代际。全量套件另实际执行 `round-six.test.ts` 的 11 条历史路径，包含较早的 0085–0087 和回环投递次数断言。
- **前端边界**。`frontend/e2e/support/mock-api.ts` 和媒体夹具的 `../../src` 解析到 `frontend/src`。真实扫码路由的六个 HTTP 交换在浏览器重放，拟真 503、重试在途、取消成功及确认先于取消都经过 UI；同一份交换另在真实路由与 PG 上核对返回体、属主 404、被取消后的迟到确认和原 Cookie/刷新 Cookie。原始时间归一为固定时钟。浏览器组合的嵌套引用和旧解析器共用文本，图片、文件、语音、分享卡片 E2E 使用发布版场景的呈现 DTO。

### 隔离实测与复核入口

PG 为 `pgvector/pgvector:0.8.5-pg16-bookworm`（16.14，vector 0.8.5），Redis 为 `redis:7.4-alpine`（7.4.11）。临时容器仅绑定回环，数据库和文件独立于运行中的实例。Node 26.13.1、npm 12.2.3、Go 1.27.4、Playwright 1.60.0、Electron 45.4.1。依赖从本机对应版本的安装目录复制，构建和测试均在本批工作区或临时目录完成。

| 命令或入口 | 4562a698 基线 | 3c219d1 候选 |
| --- | --- | --- |
| `npm run build:all` / `npm run db:check` | 通过；89 个迁移，末尾 0088 | 通过；同一迁移树 |
| `npm test` | 1,229 通过，0 跳过/失败 | 1,231 通过，0 跳过/失败 |
| 新契约的 `node --import tsx --test --test-concurrency=1 'contracts/*.test.ts'` | 复制同一套重放器与夹具到固定版本临时工作区，6/6 通过 | `npm run test:contracts`，6/6 通过，0 跳过 |
| 候选整体 `npm run typecheck`；仅客户端验收 | 基线另跑原媒体 16 项及真实扫码浏览器场景取得样本 | 整体 typecheck 通过。归档副本移走根 `src` 后，前端和 E2E 两个 tsconfig 均通过，`npm run build` 产出两个非空 HTML。Playwright 全量 193/193（Chromium，4 workers，0 retry/skip）。Electron 使用独立 user-data-dir，从壳的连接入口打开已构建页面，确认 WebContentsView 中 `.app-shell` 与 `.admin-shell` 均已挂载。 |

前两次使用关闭同步提交等写入优化的临时 PG 时，基线和候选的 `stats-performance.test.ts` 都观测到 20,000 条堆读取，超过原断言的 100 条上限。基线单跑也出现过此结果。切换到镜像默认 PG 参数后两端重新执行全量测试；具体单一参数的因果关系未作判定，默认参数下两端该项均为零条堆读取。开发过程中一次运行跨过正在修改的 package.json，tsx 报 JSON 解析错误；最终结果取自固定代码的独立检出。浏览器初次更换本机端口时发现三个书签断言硬编码 5173，已改为相对 baseURL；一次并发全量出现两个搜索防抖时间断言失败，最终全量无重试通过。

独立评审可从主目录核对分支并查看两个差异范围。

```sh
git -C /opt/code/weibogroup rev-parse dev admin/go-api-collector admin/go-backend-plan admin/go-backend
git -C /opt/code/weibogroup diff --stat 4562a698 da46f471
git -C /opt/code/weibogroup diff da46f471..admin/go-backend
```

本表为首次送审版本的实绩。当前修复版的旧端影子连接参数和浏览器回环复跑命令见文首「PR 1 独立评审修复实绩」。

本机本轮原始日志位于 `/tmp/wg-pr1-a07/`，基线见 `base-default*.log`、`base-replay.log`，固定候选见 `verified-*.log`。

回退点 da46f471 已在独立检出重建两个 Vue 入口与后台构建物，并重跑迁移检查和原 auth-boundaries。可在该 SHA 接回原别名、扫码测试及 TS 入口。此次未切流量、发布镜像或使用生产数据库；真实账号扫码、运行实例交接留在后续获批批次。

## 当前已有｜基线与入口

`/opt/code/weibogroup` 的 `dev` 和本计划分支的起点均为 `74cfa6b589bf9540557a371e28a1f94a58a97dd7`。**行为基准是本机已上线的 `admin/go-api-collector@4562a69811a357ccfaeed47022d85ceba522f381`**。共同祖先为 `882ee8388895be28ac9069198bbef397afe664d2`；规划时 `git rev-list --left-right --count dev...admin/go-api-collector` 为 `1 13`。dev 独有提交将 `package.yml:2` 从 1.0.35 升到 1.0.36，并在 `task.md` 记录懒猫升级。除注明 dev 的位置，本文源码和测试锚点均按 **4562a698** 读取，例如 `git show 4562a698:src/services/collector-service.ts | nl -ba`。下文的验收条件均待实施，不以历史记录代替候选版本实测。

| 当前入口 | 职责与边界 | 核对位置 |
| --- | --- | --- |
| `src/app/viewer.ts:4` | Node/Fastify 提供静态页、浏览器和外部 API、登录、WS、导出管理、AI 调度和后台定时器。 | `src/services/viewer-service.ts:24`、`src/viewer/routes/api.ts:159`、`src/viewer/routes/ai.ts:145` |
| `src/app/collector.ts:4` | TS supervisor 持有账号租约，调度入库、账号命令与历史任务。每个账号和每次扫码各有独立 Go 子进程，经私有 stdin/stdout 通信；Go 已负责微博 HTTP、Cookie jar、Passport 扫码、WebIM 和媒体读取。 | `src/services/collector-service.ts:23`、`src/services/collector/onboarding.ts:14`、`src/weibo/go-session.ts:32`、`collectorapi/main.go:34`、`collectorapi/session.go:273`、`collectorapi/live.go:145`、`collectorapi/assets.go:13` |
| `src/app/discord-worker.ts:4` | 可单独启动的 TS Discord 客户端和投递进程，仍有 npm 命令、构建产物和旧镜像。现有 Compose/懒猫配置由统一 Go worker 同时服务 Telegram、Discord。 | `src/services/discord-worker-service.ts:26`、`package.json:15`、`docker/telegram.Dockerfile:30`、`telegramworker/main.go:24`、`telegramworker/discord_gateway.go:43` |
| `src/app/lazycat-init.ts:34` | 懒猫运行镜像入口建目录和配置、降权、等待迁移标记和 PG，再 exec 所选服务；兼容列表含旧 Discord。matcher、通知与 analysis 已各有 Go 入口和镜像。 | `src/app/lazycat-init.ts:8`、`:84`、`:167`，`matcher/main.go:199`、`analysisworker/main.go:192`、`lzc-build.yml:6` |
| 线程、子进程与 RPC | 导出有 `message-worker`、`user-worker` 两个 Node worker_threads 入口，音频另起 ffmpeg。analysis 在 `service.sock` 提供 gRPC `Analysis.Submit`，同目录 `worker.sock` 提供 HTTP 的 health、semantic status/run/reset、exports messages/user。Viewer 仍有本地执行/回退路径。 | `scripts/build-server.mjs:8`、`src/exports/runtime.ts:46`、`src/viewer/services/weibo/amr-transcoder.ts:63`、`rpc/analysis.proto:4`、`analysisworker/main.go:257`、`analysisworker/worker_http.go:23`、`src/worker-rpc/client.ts:78`、`src/viewer/services/export-service.ts:125` |
| 开发、离线和发行 | npm 提供 collector/scrape、viewer/web、history、verify-range、research 等别名。esbuild 另列四个 app、两个导出线程和三个 tools；直接执行的探针和维护脚本见 PR 5b。采集相关三种发行镜像为独立 collector、懒猫 runtime、standalone。Compose 另建独立 viewer 和三个 Go worker，HUB 使用预构建标签。 | `package.json:7`、`:42`、`scripts/build-server.mjs:8`、`docker/collector.Dockerfile:47`、`docker/lazycat.Dockerfile:48`、`:56`、`docker/viewer.Dockerfile:36`、`docker/compose.hub.yaml:42` |

## 拟议｜分支、契约与持久化

每个 PR（含字母子批）单独评审、验证和回退。依赖为 **1 → 2 → 3a → 3b → 3c → 3d**；采集在 2 后按 **4a → 4b → 4c** 展开。账号写入的端到端交接须同时通过 3b 和 4c。5a、5b 可在所需的事务、身份和 RPC 切片通过后验证。待上述各批就绪，再做发行 6a、本机交接 6b、清理 6c。每批记录基准 SHA、候选 SHA、夹具版本、实测结果和恢复到上一批的证据。

**PR 1　合并实施基线，冻结外部行为，切开前端依赖。** 实施时从最新核准的 dev 开独立分支，重新核对 merge-base 和两侧独有提交，吸收已放行采集分支的代码、0083–0088、冻结夹具及各轮修复。按含义合并 `package.yml`、`task.md` 并保留 dev 独有内容。对比两侧文件和旧库升级结果，记录共同实施基线 SHA。

- 建立可执行的契约样本。遍历 `src/viewer/routes/api.ts:105` 的全部注册项、`src/viewer/openapi.ts:119` 及 `src/services/viewer-service.ts:98` 的 Swagger 产物。记录 method/path、鉴权、错误体/状态码、头、空值、排序游标、下载格式，以及浏览器 `/ws` 和 token `/api/v1/chat/ws` 的握手、订阅、重连、关闭帧（`src/viewer/ws/routes.ts:9`、`:32`）。只读影子实例关调度、写后钩子及外部调用，受保护查询始终检查属主。
- 固定 Redis 默认频道 `weibogroup:group-updates`、自定义频道与 `group-updated`、`history-job-updated`、`account-status` 三种 JSON 事件（`src/config.ts:283`、`src/types.ts:19`、`src/event-bus.ts:45`、`:107`）。分别冻结 gRPC 字段号、默认值、错误/复用标志，以及控制 socket 的 HTTP 方法、路径、文件约定、权限和错误。收录 YAML/JSON 与环境变量的实际优先级、时区、超时、路径、信号、stdout/stderr 和退出码。如 collector `--once` 的 0/1/2、`--no-history` 的兼容空操作（`src/services/collector-service.ts:18`）；`verify-range` 完整无缺口 0、有缺口 2、证据不足 3，致命 1、中断 130（`src/tools/verify-range-cookies.ts:89`、`:484`）。
- 按 OpenAPI/事件契约生成或维护客户端 DTO，前端持有长度/媒体常量、精确 MID 比较、消息链接和登录回跳等纯函数。核 `vite.config.ts:35`、`frontend/tsconfig.json:14`、`frontend/src/types.ts:3`、`frontend/src/composables/useMessages.ts:1`、`frontend/src/utils/message-links.ts:7`、`frontend/src/utils/auth-continuation.ts:2`。E2E 中的 normalizer、资产呈现、引用解析、直接 Fastify/DB 测试改为冻结数据或隔离 Go 服务的 HTTP 夹具（`frontend/e2e/message-media.spec.ts:2`、`frontend/e2e/models.spec.ts:2`、`frontend/e2e/account-rescan-cancel.spec.ts:7`）。逐个解析相对路径的真实目标；`frontend/e2e/support/mock-api.ts:2` 的 `../../src` 指向前端自身。
- 完成标志：在固定 SHA 的隔离工作区先用 `npm run build:all`、`npm run db:check`、`npm test` 取得 TS 基线，使用单独的 PG16/Redis；用 `src/viewer/auth-boundaries.test.ts:206` 验 OpenAPI 可见性，保存可重放的输入与预期输出。移开根 `src/` 后两个 Vue 入口仍能独立 typecheck 和 Vite build，桌面壳可加载页面。前端/E2E 独立改造可用冻结的 HTTP/帧夹具，在 Go 入口就位后补实服务场景。每个后端 PR 把相应 TS 行为断言移植为 Go 测试或协议/SQL 夹具，记录对应关系。回退可恢复旧 alias、构建和入口，本批不切流量。

**PR 2　共用配置、迁移和数据契约。** 复用 `drizzle-pg/embed.go:16` 的 SQL/journal、`:33` 的事务、`:39` 的同键 advisory lock、`:46` 的当前 schema 账本和 `:70` 的哈希写入。TS 在 `src/db/index.ts:146` 用专用连接持同键会话锁（`0x77656962`）。复用 `internal/workerconfig/config.go:25`、`:70`、`:97` 及 `internal/workerconfig/gorm.go:13`，按切片与 `src/config.ts:102` 对照补齐 Viewer/collector 配置。PG repo 按用例迁移，传递同一个事务；Redis 按事件加 publisher/subscriber。保留 Redis 的低时延提示和 Viewer 常驻的 PG 补偿（`src/services/viewer-service.ts:125`）。

- 以已部署 `0088_preserve_recall_delivery_slots` 为下限（`drizzle-pg/meta/_journal.json:625`、`drizzle-pg/0088_preserve_recall_delivery_slots.sql:1`）。保留 schema、journal 时间/哈希、账号/属主标识、MID 精度、密码/会话/token、Cookie 和代际、任务租约/到期时间/断点、投递占位及回执。需要新 schema 时单提兼容性的增量 SQL、索引和 journal，以新旧程序均可继续读写为条件。
- 验收：空 PG16/pgvector、脱敏 0088 旧库副本、较早历史夹具，分别让 TS 和多个 Go 进程并发开库，再各启动一次。比账本、锁释放、关键行与业务键，也验单连接池、中断回滚、重复启动及升级前后同一组登录和任务。依据 `src/db/migration-connection.test.ts:7`、`src/services/collector/round-five.test.ts:149`、`src/services/collector/round-six.test.ts:28`。分别测 TS 发/Go 收、Go 发/TS 收，断 Redis 后从 PG 补齐。账本无重复、旧版本可接回、隔离 PG 用例确实执行后完成。失败停候选，上一版复用兼容库；整库恢复按 6b。

## 拟议｜Viewer 按路由交接

按路由组保留可逆的入口选择。在同一快照的两份隔离副本上比较旧/新输出。每组对齐授权、响应体、错误和资源归属后才选 Go；副作用只交给当前写入者。表中所有者指迁移后承担职责的模块。

| 批次与所有者 | 最小交付与当前证据 | 完成标志与失败回退 |
| --- | --- | --- |
| **3a　Go viewer 查询** | 先 `/health/ready`、静态资源、文档，再迁只读账号/群目录、群历史、未读、消息/引用/附件、过滤和搜索。保持 `/api/ui` 与 `/api/v1` 的访问边界，保留时间/相关性排序、双向分页和旧游标。入口在 `src/viewer/routes/static.ts:17`、`src/viewer/routes/v1.ts:13`、`src/viewer/routes/query-messages.ts:104`、`src/viewer/contracts/crawler-status.ts:10`。 | 以匿名、两位属主和 token 在同一数据集分页，核 401/403/404、空页、末页、同秒及超 JS 安全整数的大 MID；只读对照响应与顺序。验 `src/db/search-pagination.test.ts:33`、`src/viewer/services/cursors.test.ts:169`、`src/utils/message-id.test.ts:35`。失败把该读路由指回旧 viewer。 |
| **3b　Go viewer 身份与账号管理** | 登录、注册/引导管理员、登出、改密/失效、限流、懒猫 OIDC 与绑定、Cookie、API token 创建/撤销/范围及审计；账号 CRUD、跟踪、定向扫码创建/取消、账号命令入队与查询。Viewer 核属主和角色，collector 领取执行。入口在 `src/auth/password.ts:43`、`src/auth/session.ts:23`、`src/auth/lazycat-oidc.ts:116`、`src/viewer/user-auth.ts:86`、`src/viewer/api-token-auth.ts:44`、`src/viewer/routes/accounts.ts:77`、`src/viewer/routes/onboarding.ts:43`。 | 验旧 scrypt 串、旧 `wg_session`、旧 token 可用，新凭据可被旧端识别；核 Cookie 属性/期限、OIDC state/nonce/回跳、改密/过期/撤销、跨属主拒绝。两账号同群数据隔离，命令有效执行一次。用 `src/viewer/tenant-isolation.test.ts:273`、`src/db/repo/onboarding.test.ts:67` 和身份路由套件。逐组停接、排空再切回旧写口，保留会话与入队命令。 |
| **3c　Go viewer 写入、实时与媒体** | 接管发消息/附件、撤回、已读、跟踪与历史任务控制、通知规则/目标和管理命令；媒体代理、缓存、图片/视频和音频转码归 viewer。两个 WS 入口保留订阅归属、事件和关闭语义。入口在 `src/viewer/routes/query-send.ts:31`、`src/viewer/routes/history.ts:24`、`src/viewer/routes/assets.ts:14`、`src/viewer/routes/notify.ts:173`、`src/viewer/ws/realtime.ts:26`。 | 对照重复请求、断线补读、会话失效、越权订阅、Redis 中断、慢消费者、媒体 URL/范围/内容类型及 ffmpeg 超时。用 `src/viewer/ws/realtime.test.ts:7`、`:189` 和浏览器媒体/发件箱场景。失败关闭新写入口与 WS，排空发送/命令，客户端重连旧路由；结果不明的发送按持久记录核对。 |
| **3d　Go viewer 管理任务，Go analysis 执行** | viewer 负责导出准入、属主、状态/下载，analysis 负责 CSV/XLSX/JSON 流式文件与用户 Markdown/图片 ZIP。viewer 负责 AI、语义搜索 HTTP、计划任务领取/提交；`Analysis.Submit` 对接 AI 执行，`worker.sock` 对接语义索引/导出。旧任务/产物可读。入口在 `src/viewer/services/export-jobs.ts:23`、`src/viewer/services/export-service.ts:37`、`src/viewer/routes/ai.ts:149`、`src/ai-analysis/ai-summary-scheduler.ts:43`、`src/semantic-search/service.ts:222`、`analysisworker/worker_http.go:30`。 | 打开四种产物，核 BOM/公式防护、行数顺序、ZIP 成员/图片、超限/中断清理和跨用户下载拒绝。测搜索排序、索引重置、同日计划去重、权限、RPC 断开。对照 `analysisworker/export_test.go:18`、`:66`、`analysisworker/worker_test.go:78` 与 TS 用例。无 socket 的受支持形态须具等价 Go 执行入口；验证单一调度者后才退役线程与 TS fallback。回退先停新调度、排空或交还未开始任务，共用产物目录和既有 worker。 |

## 拟议｜Collector 按账号交接

**PR 4a　账号会话和扫码。** 复用 `collectorapi/session.go:287` 的二维码流程、`collectorapi/cookies.go:113` 的 Cookie 快照及私管道协议。Go 接回 `src/weibo/go-session.ts:141` 的绑定、旧 Cookie 兼容/轮换和 `src/services/collector/onboarding.ts:14` 的扫码生命周期。每次扫码独立 jar；校验应用属主、目标账号、预期 UID、当前尝试与期限，按 `src/db/repo/onboarding.ts:195` 原子绑定，重扫成功递增 session generation；`src/db/repo/accounts.ts:261` 的旧代际或 Cookie 比较失败即放弃回写。先交付隔离会话/扫码驱动，保留 TS 管理入口。用 `collectorapi/session_test.go:42`、`:131`、`src/services/collector/onboarding.test.ts:7`、`frontend/e2e/account-rescan-cancel.spec.ts:12` 测 A/B、错 UID、替代尝试、取消、过期、迟到确认和并发轮换。完成标志是只更新目标卡、另一卡及原有效 Cookie 完整。失败取消在途尝试、排空该账号驱动，由旧入口接回当前代际。

**PR 4b　消息写入、撤回、匹配与投递边界。** Go 写入器接 `src/weibo/persist.ts:73` 和 `src/services/collector/messages.ts:108`。规范化内容、引用、附件/FID、资料与原始精度；同账号/群/MID 的原文和撤回按既有次序加锁，消息/资产关系、持久修复工作、合格的 `alert_events` outbox、REST 页覆盖与断点按原事务提交。头像/表情等提交后工作保持原时序。保留普通与静默批量回填的告警资格差异。WebIM 先按账号持久化 inbox，成功提交后 ack，崩溃可重放，精确补读未命中保留到期时间（`src/services/collector/webim-stream.ts:134`、`src/db/repo/webim-inbox.ts:47`）。matcher 继续负责 claim、命中和唯一投递槽（`matcher/events.go:29`、`:95`、`:346`），通知 worker 负责带租约的发送与结果回写（`telegramworker/queue.go:184`、`:413`）。

- 完成标志：在隔离 PG 和回环提供方输入 WS/REST 同一事件、撤回先到/后到、同 MID 重写、回执丢失、旧租约重领及重复回放。在 stage、写入、commit/ack 和发送/回写之间注入停机。比对原文、附件、撤回证据、覆盖、outbox、规则命中、每个事件/目的地的唯一槽及实际接收次数。应送达目标恰好收到一条告警；不确定的历史投递保留 0088 槽位和审计，禁止因迁移重发。对照 `src/services/collector/round-three.test.ts:65`、`src/services/collector/round-four.test.ts:443`、`src/services/collector/round-six.test.ts:28`、`telegramworker/recall_fixture_test.go:81`。失败停 Go 写入、排空事务与外发，旧进程接同一 inbox/outbox，保留去重键和回执。

**PR 4c　Supervisor、历史调度与维护。** 将 `src/services/collector/supervisor.ts:45` 的稳定 configId 和代际交接、`src/services/collector/account-runtime.ts:52` 的续租栅栏与独立 watchdog、`src/services/collector/acquisition-scheduler.ts:6` 的公平调度、`src/services/collector/history.ts:300` 的任务量子迁入 Go。含 WebIM 握手/上报/本人频道/长轮询、重连 REST 对账、latest、手工/深度/缺口回填、边界与断点、任务租约/暂停/取消/恢复、账号命令、成员/资料、头像/FID 队列、引用修复与清理（`src/services/collector/maintenance.ts:19`、`src/services/collector/profile-sync-job.ts:78`、`src/services/collector/quote-repair-loop.ts:6`）。只有成功的 REST 页推进连续覆盖；缺页、哨兵 MID 和稀疏推送均不得封洞。

- 保留双层退避。请求层按账号减慢令牌补充、熔断与恢复，队列层按退化状态延迟下一次领取（`src/services/collector/governor.ts:450`、`:597`、`src/services/collector/history.ts:710`）；当前倍数行为可用 `src/services/collector/governor.test.ts:309`、`:352` 重放。同时保留页失败重试和终态缺口重排的独立上限（`src/services/collector/history-job.ts:16`、`src/services/collector/history.ts:220`）、受限账号重启与 WebIM 断线退避（`src/services/collector/supervisor.ts:28`、`src/services/collector/webim-stream.ts:228`）。inbox 将目标尚不可见与连续异常分别计数，前者间隔最高 1024 秒，后者连续 12 次留待人工处理（`src/db/repo/webim-inbox.ts:81`、`docs/go-collector-review-fixes.md:95`）。以假时钟和相同上游响应比较请求节奏、状态、预算和到期时间；吞吐、限流或匹配规则调整另提 PR。
- 完成标志：可控 HTTP/WS/长轮询下断网、杀进程、换代和丢租约，再从 PG 续上。对照 `src/services/collector/go-integration.test.ts:31`、`src/services/collector/publications.test.ts:35`、`:85`、`:265`、`src/services/collector/history.quantum.test.ts:117`；比较 REST 覆盖、游标、下一任务、账号状态和新消息唯一键。进入 6b 前，先证明每个账号只有一个采集写入者；先停并排空旧账号 worker，确认释放/到期与代际栅栏后才启用 Go。失败按相反方向交接，保留期间的数据库写入。

## 拟议｜其余后台、发行和最终审计

**PR 5a　验收三个 Go worker，退役遗留 Discord。** 复用 matcher、统一 Telegram/Discord 和 analysis，给剩余 TS 调用者换 Go 接口。按 `src/services/discord-worker-service.ts:26` 与 `telegramworker/discord_gateway.go:186` 对照网关鉴权/重连/心跳、命令注册/响应、绑定/授权、租户范围、多机器人、规则/目标解析、管理端凭据校验、代理、渲染、队列重试和回执；同时回归 Telegram 轮询、AI 命令、matcher 历史补偿。用 `telegramworker/discord_test.go:68`、`:133`、`matcher/claim_test.go:14`、`analysisworker/worker_test.go:122` 和回环提供方比命令清单、持久状态与外发次数。通过后撤旧 npm 命令、旧 Discord 镜像与 init 支持。回退先停并排空当前网关/发送者，确认同一 token、目的地和队列只交给一个消费者，再按原分工恢复上一版。

**PR 5b　CLI、离线作业和运维工具。** 逐入口记录调用者、输入/输出、退出码、租约、幂等与替代命令。在同一输入的独立副本上比较，再更新运维说明和调用点。

| 归属 | 本批处理 | 验证入口 |
| --- | --- | --- |
| Go 后台命令 | 承接历史抓取 simple/full、历史探针、范围与 Cookie 核对、引用/系统通知回填、引用关系修复、matcher 对账。历史工具的认证失败为 2，发现缺口或中断为 3（`src/tools/history-crawl-core.ts:361`、`:521`、`:593`）。保留各自支持的 dry-run/apply、筛选、报告、限速/中断、账号被占用与续跑行为。 | `src/tools/history-crawl.ts:4`、`src/tools/history-crawl-core.ts:175`、`src/tools/probe-history.ts:11`、`src/tools/verify-range-cookies.ts:186`、`scripts/backfill-quotes.ts:489`、`scripts/backfill-system-notices.ts:29`、`scripts/repair-quote-relations.ts:120`、`scripts/verify-matcher-parity.ts:10` |
| 发布、备份与维护 | 替换 esbuild server、Drizzle 生成/检查、schema 导出、备份/恢复、索引准备、镜像验证/冒烟/打包各处对 Node 的依赖。可由 Go/SQL/系统工具完成的包装保留，测试旧备份、幂等、恢复顺序及错误码。 | `scripts/build-server.mjs:66`、`package.json:23`、`scripts/export-latest-schema.sh:44`、`scripts/dump-db.sh:7`、`scripts/lazycat/backup.mjs:67`、`scripts/lazycat/restore.mjs:95`、`scripts/lazycat/prepare-short-text-index.mjs:12`、`scripts/lazycat/verify-image.mjs:39`、`scripts/lazycat/smoke.mjs:63`、`scripts/lazycat/release.mjs:56`、`build.sh:35` |
| 测试或研究 | 保留有生产诊断价值的扫码冒烟、AI API 探针、quote benchmark，以 Go 黑盒验收/基准替代。冻结旧版本结果和 SQL/payload，Go 测试独立读取。核对 `src/tools/research.ts:159`、`scripts/analyze-login.ts:48`、`scripts/weibo-login.ts:3` 的文档和调用者；仍承担运维职责的能力移入 Go，其余退役。 | `scripts/smoke-onboarding.ts:13`、`scripts/qa/ai-api-probe.mjs:1`、`scripts/benchmark-quote-lookups.ts:9`、`src/testing/legacy-collector.ts:1`、`src/testing/fixtures/` |
| 前端工具 | 保留 Vue/Vite、浏览器 E2E、桌面打包及浏览器资产生成。核 `scripts/fetch-weibo-emojis.mjs` 等的输入和消费者，把纯前端步骤移到客户端构建流程。 | `vite.config.ts:65`、`frontend/e2e/tsconfig.json:1`、`desktop/package.json:1` |

完成标志是隔离库故障重试后数据/报告一致，CLI 可直接从 Go 二进制运行，备份可在临时库恢复。回退按命令逐一恢复旧工具，部分执行的批次从持久进度接续。维护命令与在线采集遵守同一账号租约。

**PR 6a　逐入口替换发行镜像与健康检查。** 在本地构建、加载并启动隔离项目，按表验收。保存旧 digest、配置和卷挂载清单。按镜像实现 Go 原生 readiness 命令或从容器外执行 HTTP/DB 探测，记录等待依赖时失败、真正就绪后成功的退出状态。失败可从本地缓存按 digest 逐服务退回。

| 发行与入口 | 本机完成标志 |
| --- | --- |
| 独立 collector / viewer / 三个 Go worker | 按 `docker/collector.Dockerfile:47`、`docker/viewer.Dockerfile:36` 及 `docker/matcher.Dockerfile:15`、`docker/telegram-worker.Dockerfile:15`、`docker/analysis-worker.Dockerfile:16` 构建运行。分别测 collector 默认/once、viewer 静态/登录/ready/WS 与转码、matcher 消费、通知回环投递、analysis 两个 socket 及共享产物。保留 TLS CA、ffmpeg 等实际依赖，逐项核二进制、退出码和 SIGTERM。 |
| 懒猫 runtime / init | 以 `lzc-manifest.yml:45`、`:69`、`:89`、`:105`、`:124` 及 `lzc-build.yml:29` 核 viewer、collector、matcher、通知、analysis 的用户、卷和 socket 权限。新装、导入旧数据分测。init 仅处理所需根目录、降至 1000:1000、设 0600 配置且保留已有设置；迁移模式缺 `.viewer-ready` 时查看等待页/ready 503，缺 `.workers-ready` 时 worker 待命。有标记且 DB 可用后转就绪，另测关闭迁移模式、信号退出、并发启动（`src/app/lazycat-init.ts:38`、`:84`、`:150`）。 |
| standalone / Compose / HUB | 构建 `docker/lazycat.Dockerfile:48` 的 standalone target；用 `docker/standalone.yaml:1` 验公共地址、该版本的登录形态、默认 viewer 和覆盖命令的 collector。源码 Compose 与 HUB 清单分别渲染，并用本地镜像覆盖测试。替换 `docker-compose.yml:75`、`:108`、`:110`、`docker/compose.hub.yaml:59`、`:68` 的 Node 命令/探针；验证 viewer 的 HTTP 状态、PG/Redis health、worker 心跳/积压及 RPC、nginx 转发、重启与停机宽限。校验 HUB 引用的镜像入口和打包标签。 |

**PR 6b　本机交接与回退演练。** 先验候选镜像和健康探针，记录切换前 PG 一致性快照、schema/journal、时间点、业务表水位、账号代际/租约、每群 REST 区间/游标、队列/外发回执、产物/配置和原 profiles 卷。用脱敏的 **50 万级消息快照** 分别恢复到隔离 PG，同一段录制上游依次喂给 TS、Go；Redis、socket、输出目录及回环提供方独立。比较各账号/群的 ID 集、消息/附件摘要、撤回、历史进度、搜索分页、未读、事件/目的地键与实际接收数。记录行数、耗时、资源峰值与基准差异。先做禁止副作用的只读对照，再核受控写回放，差异逐项归因。

- 随后的两张账号卡由账号持有人配合在本机逐一实测。A 全部通过才动 B。停旧入口接新请求/领新任务，等在途请求、PG 事务、WebIM 批、Cookie 轮换、外发结束；发送结果不明保留审计和槽位。确认旧进程已停、旧租约已释放或到期且旧代际不可再写，再启 Go 指向同一持久库和原卷。过渡期的切换开关须按账号约束两端；全局 QR 领取、资料/修复及投递消费者各指定唯一负责人。切换账号只允许一个采集写入者和一组外发消费者，另一卡持续原进度。
- 在原账号卡发起定向扫码，验本人确认、UID、Cookie 轮换、重启恢复、在线新消息、媒体/撤回、下一次 REST 对账及历史任务递进。两卡的错扫、取消、过期、迟到确认和跨账号写入均核原绑定未变。比对切换前后及重启后的消息键、缺口、断点、在途队列和回环目标收到的同一告警次数。旧 backlog 可续、水位相接、新消息无漏重、同一事件每目标一次，两卡分别留验收记录。真实账号验收待执行。
- 任一路由、账号、目标出现差异，先摘流、停新领取并排空，隔离异常任务，记录切换窗口内新增消息、凭据代际、job 与投递回执。优先让先前镜像接回**当前兼容库**，从持久游标补读核账。若必须恢复升级前快照，先停所有写入，另存当前完整库与文件，在隔离库恢复旧快照，按业务键、代际和依赖顺序合并窗口增量。核对消息、任务租约、外发回执和不确定槽位，防止重复投递或覆盖新 Cookie。验证数据及旧程序回接均成功再恢复服务；无法证明窗口数据完整时保留原库和隔离现场。评审批次、镜像推送和线上发布另行安排。

**PR 6c　删除 TS 后端，证明终态。** 6b 验收齐全后，移除 TS 后端实现、旧 TS 后端测试/启动脚本、esbuild 服务端 bundle、DB/队列的 JS 后备路径及后台 npm 依赖，保留中立格式夹具。根 `src/weibo/certs/embed.go` 仍属于 Go 的 TLS 资源链，先迁到 Go 包并核证书和镜像 TLS。每个拟删入口须有 Go 测试/黑盒证据或经确认的退役记录。清理单独成提交，回退可恢复上批代码/镜像。

1. 用 `git ls-files '*.ts' '*.tsx' '*.mts' '*.cts' '*.js' '*.mjs' '*.cjs'` 为受控文件标出消费者，只接受网页/桌面客户端、前端构建或浏览器测试。再从 package scripts、发布脚本、Compose/HUB/LPK、Docker 的 FROM/COPY/ENTRYPOINT/CMD/healthcheck 逆向追到运行文件。审阅 `git grep -nE 'tsx|ts-node|worker_threads|@backend|dist/(app|exports|tools)/|node[[:space:]]+-e|build-server'` 的每个命中，检查间接 shell 调用、动态 import、打包后的 JS、镜像内 node/node_modules。
2. 在仅有 Go 工具链、隔离 PG16/pgvector、Redis、回环提供方及所需系统工具的环境中，显式配置 `WEIBO_CHAT_TEST_DATABASE_URL` 并校验 DB 可用与测试跳过项。现有 `matcher/collector_fixture_test.go:15`、`telegramworker/recall_fixture_test.go:81` 依赖外部夹具条件；把现由 TS 驱动的建库、喂事件和回环响应移入 Go 测试驱动，逐场景核真实执行数。运行 `go build ./...`、`go test -count=1 ./...` 和 `go test -race -count=1 ./...`。从真实入口验证迁移、后台 CLI、API/RPC、采集、任务、通知和恢复；去掉 Node/npm/tsx 及旧 TS 源码后仍全绿。另起客户端环境独立 typecheck、Vite build，执行桌面冒烟和指向隔离 Go 服务的 Playwright E2E。
3. 检查每个最终后台镜像的文件系统、配置、健康探针和实际进程树，覆盖 init、子进程、定时作业和 CLI。从干净卷、旧卷各启动一次，在无 Node 的最终运行层完成 6a 矩阵和交接回归。提交镜像 digest、入口清单、契约差异结果、DB 对账及回退记录。全部后台能力可独立运行后关闭迁移。

---

## 第六轮投递升级修复

从 `df7b40adcae32206d4c4a0af1edc95a380776cfb` 开始。0086 的投递分类和 0087 的槽位修复采用了频道与事件时间的先后，频道停用使用 PostgreSQL 事务起始时间。旧库没有按领取代际记录外部请求的完整流水。

- [x] 在单独的 PG16 启动早于事件的事务，通过旧采集入口、matcher、投递 worker 与回环提供方重现首次发送、回写失败、租约重领、迟到停用，以及升级后重复发送。
- [x] 从直接升级和历史已运行迁移两条路径保留旧事件/目的地的唯一键与投递审计，核对替代任务、外部已确认记录和无旧投递的原文对照。
- [x] 重启 matcher、恢复频道并消费，按事件与目的地验证实际副作用，复跑升级专题和迁移检查，记录复核提交。只使用隔离测试实例。

## 第五轮修复计划

基线 `d48c91ee37c7ea853ed1ea704ff7b136630bd175`。复现 0082 模板撤回产生空告警后的原文补采、旧收件箱 Unicode 转义导致的迁移失败、提供方确认成功而结果回写失败后重领遭拒。用旧代码、独立 PG、回环提供方、生产 Go matcher 与 Node 迁移入口验证兼容；不访问运行库，不更新部署。

- [x] 从 Git 归档运行历史采集器和投递 worker，在 PG 中重现原文事件、不可提取的 JSON 和发送回写丢失。
- [x] 验证 0082、0084、两版冻结 0085/0086 和当前入口的后续升级与重放。
- [x] 记录真实 matcher 的命中、目的地唯一键、仍可取消的任务和已发生的外部副作用。

## 第四轮复核修复计划

从 `c0fd9d9865ecf737c58a21e1e0675e028d32917e` 出发。用 0084 撤回告警、0085 已迁移等待槽和当前本机镜像对应的旧模式合成数据，复现回收站抑制、来源不确定、未可见与异常混计、静默补读晋升、旧目的地冲突。以真正的 Go matcher 作断言，检查新旧 outbox、规则命中、任务状态与审计。只读本机镜像标签，使用独立 PG 实例与模拟数据，不变更运行库或部署。

已验证并提交，完整实现为 `efdacd868d44761f2a71066f31955d7c77961238`；见[第四轮复核记录](docs/go-collector-review-fixes.md)。

## 第二轮独立评审修复计划

起点 `d151274acc7894f371ca837fed35ad7c8d327b4f`。按评审样例检查撤回合并、正整数 MID 与升级后的空覆盖、别名与 UID 的并发创建、取消确认、CLI 缺口退出码、持久化公平重试、附件识别和聊天身份页分类。用真实服务入口、临时 PostgreSQL、浏览器及模拟上游验证，记录旧版本已误封区间的升级边界。

已完成。本轮实现为 `41fd2c2b736b215a19abf74350470094b433546a`，逐项复现、验收和旧数据限制见 [第二轮复核记录](docs/go-collector-review-fixes.md)。

## 2026-12-02 独立评审修复计划

送审起点 `2b50a9ec8d97570035a5c612ec8a9ba32b7f007d`。按评审复现分三组执行回归：群历史覆盖、推送撤回及分页事务（1、2、3、7、8、13）；登录态归属与拒绝分类、退避、巡检（5、6、10）；资料读取器所有权、单次采集结果、探针租约和附件排空（4、9、11、12）。用临时 PG、可控 HTTP/WebSocket、假时钟及 CLI 退出码验证，保留旧版账户和任务的读取能力。代码和测试均在原工作区，不修改运行库。追加的既有账户重扫使用目标账户和预期 UID 绑定尝试、事务提交和会话代际检查，并验证账户卡、错扫、迟到、并发与跨用户。

逐项实现位置、复现断言、迁移与实机限制见 [复核记录](docs/go-collector-review-fixes.md)。

# Go API 采集切换计划（2026-12-02）

基线为本地 dev 的 `882ee8388895be28ac9069198bbef397afe664d2`。默认入口 `src/app/collector.ts:4` 调用账户 supervisor，`src/services/collector/account-runtime.ts:125` 持租约驱动采集，`onboarding.ts:185` 领取登录任务。PG 的 accounts.cookies_json 保存账户 Cookie，现有消息事务负责去重、通知 outbox 与引用修复。

1. 在已有 Go 模块增加账户专属子进程。通过私有标准输入输出传递请求、结果和 Cookie，登录临时进程只用于一次扫码。先校验 primary_info 的 UID，再开放该账户的 API 和 WebIM。保留原 PG Cookie 格式与 profiles 卷。
2. 微博 Passport 二维码 image/check 负责扫码状态，手机确认后仅访问预期 HTTPS 来源并用聊天身份接口验明 UID。Viewer 沿用用户所有权检查和短时二维码展示。额外验证交给用户。
3. 对照 WeiboChatDesk 78e4e13 的 REALTIME-PROTOCOL、live.py 和本仓库的 urls.ts。Go 负责 HTTP、JSON 精度、WebSocket 握手、上报及本人频道订阅；TS 负责受跟踪群、任务限流、消息校验、幂等入库与范围合并。完整推送单独入库，连续覆盖只由历史 REST 证明。重连和周期对账继续补洞。
4. 核对联系人、成员、资料、FID、微博正文、历史工具和分发镜像。替换常规浏览器入口，保留 PostgreSQL、事件总线和前端协议。无 API 证据的正文返回部分或不可用。
5. 用本地 HTTP/WebSocket、临时 PG 和构建后的入口验证轮换、重启、租户隔离、扫码、乱序/重放和缺页。真实手机确认及线上协议兼容性单列。切换前停旧 collector，保留数据库备份、旧镜像和旧 profiles；停止新版再用旧镜像接回原卷。新增 API 登录的账户回滚到旧浏览器版本时可能要重新扫码。

## 实施与验证记录

采集服务仍从 `src/app/collector.ts` 启动。每个持有 PG 租约的账户使用一个 `collectorapi/` 进程和一对私有管道。Go 访问 Passport、群清单、消息、成员资料、FID、短链和媒体。TypeScript 沿用 PG 任务、公平调度、限流、历史覆盖、缓存与通知 outbox。扫码尝试使用独立 Cookie jar，成功绑定和归属检查同事务提交。新会话兼容旧 PG 格式，旧 profiles 卷留作回滚。

WebIM 先握手，向 `report.json` 上报会话并绑定 clientId，再订阅已验证的本人 UID。优先使用 WebSocket，升级不可用时支持 Bayeux HTTP 长轮询。已对照公开网页客户端 `app.15b59f04.js` 中的 WebIM 地址、本人频道、report、primary_info 和 query_messages 调用，以及 WeiboChatDesk 的结构与协议说明。支持完整推送直写、精确 MID 定点复查、撤回目标更新、重连对账和原有定时补洞。只有 REST 页推进连续覆盖，过期登录停止采集。[微博聊天客户端](https://api.weibo.com/chat) · [参考协议 78e4e13](https://github.com/jerrywang95/WeiboChatDesk/blob/78e4e13/docs/REALTIME-PROTOCOL.md)

### 本机验收

测试连接独立的一次性 pgvector/PG16 容器，地址通过 `WEIBO_CHAT_TEST_DATABASE_URL` 指定。联测使用临时生成的凭据和本地 HTTP/WebSocket。替换上游的能力仅编译在 Go 测试二进制内。实际命令与结果如下。

| 检查 | 结果 |
| --- | --- |
| `go test -count=1 ./...`，`go vet ./collectorapi`，`go test -race -count=1 ./collectorapi` | 通过。覆盖扫码状态/到期、回调来源、UID 验证、Cookie 作用域/轮换/删除、长轮询降级和拒绝响应 |
| `npm test` | 开发期间完整后端回归 1172/1172。后续针对变更路径分批复跑，见下文 |
| `node --import tsx --test src/services/collector/go-integration.test.ts` | 通过。真实进程边界、扫码入库、会话重启、同群多账号隔离、WebIM 上报订阅、乱序/重放、连续边界不被推送推进、断线多页补齐、撤回和会话失效 |
| `node --import tsx --test src/db/repo/onboarding.test.ts` | 10/10。含过期、取消后迟到的确认和跨用户提交被拒 |
| `node --import tsx --test --test-concurrency=2 src/services/collector/{go-integration,history.quantum,onboarding,commands}.test.ts src/services/profile-scraper.test.ts src/db/repo/onboarding.test.ts src/viewer/routes/api.test.ts` | 该轮 155/155 |
| `node --import tsx --test --test-concurrency=2 src/services/collector/{go-integration,account-runtime,history,maintenance,messages,onboarding,commands}.test.ts src/viewer/services/weibo/{emoji-assets,client,asset-proxy}.test.ts src/tools/{history-crawl-core,verify-range-cookies}.test.ts src/weibo/api.test.ts` | 该轮 80/80 |
| `npm run typecheck`、`npm run build:all`、`npx --no-install playwright test frontend/e2e/admin-core.spec.ts -g 'QR onboarding'` | 通过。页面按上游状态显示手机确认并在过期后重新申请 |
| `docker build -f docker/collector.Dockerfile .`，`docker build -f docker/lazycat.Dockerfile .`，同一 Dockerfile 的 `--target standalone` | 三种本地镜像均成功。首次构建访问 Go 模块代理遇到 EOF，随后以 `--network host --build-arg GOPROXY=http://127.0.0.1:38546` 提供本机缓存的两个已锁定模块 |
| `node scripts/lazycat/verify-image.mjs <独立采集镜像> --collector` 和 `node scripts/lazycat/verify-image.mjs <懒猫运行镜像>` | 通过。独立镜像补回系统 CA 后，在临时 PG 中申请真实微博二维码达到 awaiting_scan，验证图片和有效期，只输出状态。容器内进程为 Node 和 Go。standalone 镜像的 collector --once 正常退出 |

### 上线与回退

1. 记录旧镜像 digest 并备份 PG，保留原 profiles 卷。停旧 collector，等待账户租约释放，启动新镜像指向同一 PG。保留群跟踪、历史断点和通知规则。
2. 检查 UID 与账户状态、WebIM 订阅、下一次 REST 对账和 catch-up 任务。显示登录失效时，用原应用用户在管理页重新扫码。旧账户只有浏览器资料而没有有效 PG Cookie 时同样需要扫码。
3. 回退时先停新 collector，再用旧镜像连接同一 PG 和旧 profiles 卷。初次送审无数据库迁移；复核版的 0083 为增量迁移。回滚前用新版取消未完成的重扫尝试，再停止新版 Viewer 和 Collector。原浏览器会话已失效或仅在 API 版本创建的账户，可能需要在旧版重新登录。优先保留切换期间已采到的消息。
4. 真实账号还需本人手机确认、额外验证、在线群的真实推送、媒体和撤回验收。已验证匿名发码与待扫码状态。正文接口只能提供部分文本时返回部分或不可用。没有执行真实账号登录、部署、LPK 发布、镜像推送或合并。


---

# Go Worker Migration: Discord Worker, Streaming Exports, and Semantic Embedding Indexer (2026-11-28)

## Scope and design

Migrate three high-leverage background/streaming workloads from Node.js into existing Go static worker binaries:
1. **Unified Go Notification Worker (`telegramworker/` + Discord)**:
   - Implement Discord REST API client, alert rendering, push queue delivery, target metadata backfill, Gateway v10 WebSocket client, and 13 slash commands inside `telegramworker/` alongside Telegram (parameterizing shared `scope` / `queue` / `commands` / `rule_commands` by `platform`).
   - Retire the separate Node.js `discord-worker` service from `docker-compose.yml`, `docker/compose.hub.yaml`, `lzc-manifest.yml`, and `lzc-build.yml`, while keeping `src/services/discord/` intact for `viewer` admin credential validation and target parsing.
2. **Internal Worker Control Socket + Go Semantic Search Embedding Indexer (`analysisworker/`)**:
   - Add an internal HTTP-over-Unix-socket server on `worker.sock` alongside `AI_ANALYSIS_SOCKET` (`service.sock`) in `analysisworker/` (no protoc codegen required).
   - Move `message_embeddings` background indexing (`reconcilePending`, `claimBatch`, chunked OpenAI `/embeddings` client, pgvector `completeBatch`, exponential backoff `failBatch`, `run`, `reset`, `status`) into Go `analysisworker/semantic_indexer.go`.
   - Wire `src/semantic-search/service.ts` + `src/services/viewer-service.ts` to delegate background/manual indexing and reset to Go `analysis-worker` when `worker.sock` is available (disabling `viewer`'s in-process `setInterval` loop), while keeping clean in-process fallback for standalone unit tests.
3. **Go Streaming Bulk Message Exports (`analysisworker/`)**:
   - Implement O(1)-memory streaming CSV (UTF-8 BOM + formula neutralization), JSON, and OOXML XLSX (`archive/zip` inline-string streaming) exports directly from PostgreSQL `sql.Rows` to `<outputPath>.tmp` -> atomic rename in `analysisworker/export.go` + `export_xlsx.go`.
   - Implement user Markdown + images ZIP streaming export (`analysisworker/export_user.go`) with quote sender resolution, 4-way concurrent image fetcher (checking `asset_cache` + account cookies + Weibo host allowlist, 20 MiB/img, 64 MiB total, 3 retries), and exact zh-CN/en Markdown output.
   - Extend `ExportArtifact` and `ExportJobs` for zero-copy file output (no Node `Buffer` heap buffering when worker writes directly to `artifactPath(id)`), and mount `/app/data` read-write on `analysis-worker` in compose/lzc configs.

## Plan

- [x] Introduce shared Go GORM models (`internal/models/`) + `workerconfig.OpenGorm` to replace raw SQL string concatenation across Go workers (`telegramworker/`, `analysisworker/`, and `matcher/`).
- [x] Add `github.com/gorilla/websocket` and implement Discord push queue + Gateway v10 slash commands inside `telegramworker/` using GORM, plus Go unit tests.
- [x] Add `worker.sock` Unix-socket HTTP RPC server and GORM-based Go semantic embedding batch indexer inside `analysisworker/`, plus Go unit tests.
- [x] Implement GORM-based Go streaming CSV/XLSX/JSON and User Markdown+Images ZIP exporters inside `analysisworker/`, plus Go unit tests and Node `xlsx` compatibility check.
- [x] Add Node `worker-rpc` client and wire `SemanticSearchService`, `ExportJobs`, `ExportService`, and compose/lzc configs (removing redundant `discord-worker` container and mounting `/app/data` rw on `analysis-worker`).
- [x] Format all Go (`gofmt -s -w`) and TypeScript/JavaScript/Vue/CSS/HTML (`prettier --single-quote --print-width 110`) files, verify raw SQL audit, Go tests/builds, TypeScript typecheck/builds, Node unit tests, and Go→Node `xlsx` compatibility.

### Verification summary (2026-11-28)
- **Formatting & raw SQL audit**: `gofmt -l analysisworker telegramworker matcher internal drizzle-pg` clean; `prettier --check --single-quote --print-width 110` clean across `src/`, `frontend/src/`, `frontend/e2e/`, `scripts/`, `desktop/app/`, and root TS configs; production Go packages (`analysisworker/`, `telegramworker/`, `matcher/`, `internal/`) contain zero raw SQL string concatenation or `QueryRow`/`QueryContext`/`ExecContext` calls (only `sql.ErrNoRows` sentinel / `*sql.DB` pool setup and parameterized `pg_advisory_xact_lock`).
- **Go tests & builds**: `go test -v ./internal/... ./analysisworker/... ./telegramworker/... ./matcher/...` passed (all non-PG unit tests passed; PG-dependent `TestStaleWriteAndGlobalLease`, `TestUnreadSnapshotEvidence`, `TestClaimOrderAndLease` skipped without `WEIBO_CHAT_TEST_DATABASE_URL`); `go build` succeeded for `analysisworker`, `telegramworker`, `matcher`, and `npm run build:server` passed.
- **TypeScript, frontend build & Node tests**: `npm run typecheck`, `npm run build`, and 20/20 non-DB unit tests (`src/worker-rpc/client.test.ts`, `src/viewer/services/export-jobs.test.ts`, `src/viewer/services/export.test.ts`, `src/semantic-search/embedding-client.test.ts`, `scripts/build-server.test.mjs`) passed; Go `streamingXLSX` output verified readable via Node `xlsx` (`XLSX.readFile`). DB-dependent Node tests (`src/semantic-search/service.test.ts`, `src/viewer/services/user-export.test.ts`) were not run against PostgreSQL because no weibogroup PostgreSQL instance is running on `127.0.0.1:5432` here.

# Repository-wide audit and module decoupling (2026-11-13)

## Scope and evidence

Review production entry points and shared paths across auth/ownership, ingestion/history, message queries, notifications, AI job execution, exports and frontend request lifetimes. Supplement static review with full backend/browser regression suites. This does not establish absence of all possible bugs or substitute for live upstream/provider failure testing.

Confirmed findings to address:
- MemoryAuthRateLimiter evicts active windows when full, allowing an already limited key to regain its budget after unrelated key churn. Preserve active windows; reject new keys when saturated and reclaim expired entries.
- useSearch leaves an old in-flight request valid until the next debounce fires, allowing old suggestions to repopulate under a new query. Reuse the existing latest-task lifecycle module and invalidate immediately when scheduling.
- Asset cache eviction fires an async DB operation without a rejection handler; a temporary DB failure can produce an unhandled rejection. Contain and log maintenance errors.
- Configuration-only AI consumers import the full job runtime to resolve LLM settings. Extract configuration resolution into a small module; separate in-memory rate-limit policy from Redis setup/transport.

## Work

- [x] Implement fixes with regressions for saturation/expiry, stale search responses and cache-maintenance errors.
- [x] Extract independent rate-limit policy and AI configuration modules; migrate direct callers/tests with no forwarding facade.
- [x] Record review coverage and unresolved limits; run full backend/browser tests, typecheck, migration consistency and builds.
- [x] Review final diff and commit verified changes, following the user's existing request to commit fixes.

## Audit coverage and results

- Auth/ownership: reviewed rate-limit capacity, administrator guards and resource scopes; fixed active-window eviction under capacity pressure. Memory policy now lives in rate-limiter-core with no Redis import. Saturation rejects new keys until capacity expires or resets; existing limited keys cannot regain their budget through churn.
- Frontend requests: reviewed search/debounce, shared latest-task and outbox behavior. Search now delegates cancellation/generation ownership to latest-task and invalidates old results immediately on new input. Tests cover existing suggestions and delayed prior-query responses during debounce.
- AI: reviewed configuration selection, submission deduplication and execution interfaces. Configuration resolution moved out of the job runtime, depends only on two settings-read methods, and supplies one shared ResolvedLlmConfig type to admission/execution/adapters.
- Media/exports: reviewed cache maintenance, worker cancellation and export admission. Failed background cache eviction is caught and logged without raw DB errors; later maintenance still runs. No change to export formats or job ownership.
- Collection/search/notifications: reviewed entry points, scoped queries and shared pagination paths, with full ingestion/fencing/recovery/notification contract regressions covering prior fixes.
- Dependency scan covered 388 TS/Vue source files and found no cycles in relative non-type static imports. Dynamic imports and external runtime behavior are not a formal proof of whole-program acyclicity.
- Full backend suite: 481 + 694 = 1,175 passing tests, zero failures/cancellations. Final full browser suite: 174 passing tests. An initial image-preview test encountered transient DOM detachment; three isolated repeats and the final full suite passed without altering that test. Two new search lifetime browser regressions pass.
- Typecheck, 78-migration metadata consistency, frontend/server builds and diff checks passed. No live Weibo/provider calls, migrations or deployment; the ephemeral test DB is removed after validation. Scope is whole-repository automated regression plus critical-path source review, not a guarantee that every latent bug has been exhausted.

# Bound OpenAPI collection queries (2026-11-13)

Fix status offset pagination and expired-lease reporting. Push owned account selection into SQL before enriching only the selected page; scope leases, heartbeats and queue aggregates to those keys. Give external task lists a bounded projection without COUNT or sensitive payload fields while retaining admin totals. Compute gap adjacency/count/page in SQL, preserving first-session exclusion and predecessor semantics. Keep earlier uncommitted search/backfill improvements.

- [x] Implement scoped status queries and stable SQL pagination; preserve unpaged browser behavior.
- [x] Add lean task-list and bounded gap-summary queries; synchronize API behavior/documentation.
- [x] Add integration regressions for non-overlapping pages, expired leases, owner isolation, empty scopes, gap adjacency and query budgets.
- [x] Run API/database/collector regressions, typecheck and build; review and record results.
- [x] User expanded scope: run full backend and browser feature regressions, investigate and fix observed bugs, then commit all completed search/backfill/OpenAPI fixes from this session.

## Results

- Fixed collection-status pagination by selecting owned accounts with SQL offset/limit before enrichment. Scope leases/heartbeats and job/command aggregates to selected IDs; empty scopes do no enrichment SQL. Expired leases now report workerLeaseActive=false using the same response clock.
- External history lists use one bounded query, omit COUNT and payload/error/lease columns, and retain stable createdAt/id ordering. Browser admin totals remain available. Gap summaries compute predecessor relationships and exact counts in SQL and transfer at most 100 gaps; filled predecessors are retained when calculating adjacency.
- Broader feature audit found and fixed the same repeated-first-page defect in notification channel pagination. New integration tests traverse all pages and verify exhaustion, ownership and expired leases. SQL budget regressions verify narrow task projections, empty scopes, and 155-session gap fixtures.
- Full backend suite passed in two sequential batches: 479 + 693 = 1,172 tests, zero failures/cancellations. Full Chromium feature suite passed: 172 tests covering account/admin/auth, search, notifications, AI, exports and message/media behavior. Typecheck and frontend/server production builds passed; diff whitespace checks passed.
- Prior uncommitted search/backfill/OpenAPI optimizations are included in this commit. No database migration or live Weibo/production write. Temporary test database removed after validation; no push/deployment requested.

# Optimize search, backfill and OpenAPI (2026-11-13)

## Evidence and design

- `search-presentation.ts` parses the same Boolean query once per result row. Parse once per page, preserving branch-specific highlights, scores and snippets. Add backward-compatible `includeSearchMetadata` (default true) to search so bulk/API consumers can skip per-message scores/snippets/highlights without changing matching or cursors; execution and pagination metadata stay present.
- `collector/history.ts:646` queries both crawl state and oldest archive message on every quantum. Reuse catchup's saved cursor; backfills still clamp against the older state cursor. Query archive minimum only when neither durable cursor exists. Retain leases, transactional progress and gap completion rules.
- Browser and AI history contracts independently define the same numeric parameters. Reuse one bounded request schema while preserving browser unlimited-duration and AI 30-minute defaults; document cursor reuse, per-page count, and polling behavior.

## Validation

- [x] Implement query parsing reuse and optional search presentation; synchronize OpenAPI examples and guidance.
- [x] Remove redundant history cursor reads; verify fallback/clamping and gap behavior.
- [x] Share history parameter schemas between UI and external API while preserving defaults.
- [x] Run affected search, history, API/MCP contract regressions, typecheck and builds against an isolated test database; record results.

## Results

- Search presentation parses once per result page. A synthetic 1,000-row / 20-OR-term benchmark (seven measured runs after warmup, median) measured 13.69 ms for the previous per-row parsing path, 2.34 ms for page parsing, and 0.093 ms with metadata disabled. This measures presentation only, not SQL or end-to-end latency; outputs were compared for exact equality before timing.
- `includeSearchMetadata=false` is documented and discoverable through OpenAPI/MCP with a typed boolean example. Default behavior remains enabled. Integration tests confirm identical message IDs, cursor, execution metadata and pagination, including changing the option between pages, and rejection of invalid values.
- Backfill now avoids the archive minimum query when progress exists; saved catchup cursors avoid both state and archive cursor queries. Tests cover stale-cursor clamping, legacy null-cursor fallback and already-reached catchup targets.
- Shared history numeric schemas retain browser duration default 0 and external API default 30 minutes. Documentation clarifies per-page counts, pacing, duration and incomplete-archive semantics.
- All 176 targeted search/history/API/ownership/contract/MCP regressions passed in a dedicated ephemeral pgvector database. Typecheck, server build and diff whitespace checks passed. No migration, commit, deployment or production-data write; temporary database removed after verification.

# Organize collector modules (2026-11-13)

## Goal and design

The user authorizes restructuring crawler components. `collector-service.ts` currently combines process bootstrap, account lifecycle, browser maintenance timers, recovery policy, fair scheduling and startup collection. Establish explicit ownership without changing queue schemas or request pacing.

- Keep collector-service as process composition root: configuration, shared DB/event publisher, supervisor, onboarding and process shutdown.
- Move account lease/browser/background-task lifetime into collector/account-runtime.ts; expose runAccountWorker to the supervisor.
- Extract browser maintenance into collector/maintenance.ts. It owns poll/contact/session timers, suspend detection and recovery state, exposing runPass plus last successful poll time for heartbeat reporting.
- Move fairness into acquisition-scheduler.ts and startup/one-shot passes into collection.ts. Runtime and tests use these same interfaces.
- Place session recovery policy in existing session.ts and clock calculations in existing work-timing.ts. Avoid forwarding exports through the old root.
- Move existing tests to the modules they exercise, preserve every assertion, and add a maintenance behavior check if needed for the new seam. Preserve all prior edits, transaction boundaries, 2:1 fairness, cancellation and group failure isolation.

## Steps

- [x] Extract process/account/maintenance responsibilities and update imports.
- [x] Consolidate policy and collection ownership; migrate tests to their real module interfaces.
- [x] Update architecture documentation and verify imports do not cycle back to the process entry.
- [x] Run relevant collector/ingestion/CLI regressions, typecheck and builds; review final diff.

## Results

- Process root reduced from 760 lines to 94. Account resource lifetime lives in account-runtime (352 lines); maintenance owns browser timers/recovery (172 lines); collection and fairness have dedicated small modules. Session recovery and clock calculations live in the existing session/work-timing modules.
- Removed the old collector-service test container and moved all 17 existing describe/test descriptions to their owning modules. No forwarding exports remain in the process root; only the application entry imports it.
- Runtime one-shot collection now calls the same collection interface exercised by tests, with separate startup/job and latest gateways. The test verifies both request routes and saved messages/tasks.
- Added two maintenance integration regressions for freshness on partial failure and suspend-recovery retries. All 155 related collector/CLI/ingestion/gateway/realtime/profile tests pass using an ephemeral database. Typecheck, server build, compiled collector syntax check and git diff whitespace checks pass.
- README includes the component dependency diagram; CODE_MAP lists the new owners and test locations. No deployment, migration or production-data mutation. Temporary database cleaned up after verification.

# Remove collector redundancy (2026-11-13)

## Goal and evidence

Clean up unnecessary crawler code following the approved architecture fixes, retaining their behavior. `latest-scheduler.ts:52` receives a Playwright Page only to forward it to `accounts.ts:67`, which never uses it. `messages.ts:43` exposes a non-atomic ingest path used only by tests, and duplicates emoji/FID work already owned by the post-commit path. `collector-service.ts:602` repeats the same error-to-idle handler for three quanta.

## Design and scope

- Remove the unused browser dependency from latest scheduling, inline the single-caller tracked-group mapping, and pass only account ID instead of an entire RuntimeAccount. Remove the forwarding-only refreshGroups wrapper and obsolete observe-mode comment.
- Make transaction-scoped message persistence private and database-only. Keep one public atomic ingest entry point; queue emoji/FID/avatar enrichment only after commit. Update policy tests to use the production atomic interface, including instrumenting transactional alert inserts rather than bypassing the transaction.
- Share the local quantum failure handler while preserving the existing log messages and idle result. Retain distinct scheduler state sets, account failure classification, partial-sweep reporting, cancellation priority and 2:1 fairness.
- Preserve earlier work, configuration, durable schema and historical messages. No deployment or feature removal.

## Steps and validation

- [x] Simplify scheduler dependencies and single-caller group lookup; update callers and fixtures.
- [x] Remove non-atomic ingest export and duplicate enrichment path; migrate existing regressions to the atomic interface.
- [x] Deduplicate local quantum error handling and update affected documentation.
- [x] Run collector, history, ingestion, realtime and command regressions against an isolated database; run typecheck, build and diff checks.
- [x] Review the incremental cleanup and record results.

## Results

- Removed unused Playwright Page and RuntimeAccount dependencies from latest scheduling, deleted the single-caller group lookup wrapper, and exposed refreshGroups directly.
- Removed the exported non-atomic ingest path and its duplicate emoji/FID scheduling. Transaction-scoped persistence is now private and accepts database capabilities only; production callers and policy regressions use the same atomic interface.
- Shared three identical quantum error handlers while retaining their log messages. Production code is 32 lines shorter than at the start of this cleanup (25 added / 57 removed); necessary scheduler/recovery state remains explicit.
- 153 collector, history, ingestion-performance, CLI history, command, governor, realtime, gateway and profile regressions passed against a dedicated temporary database. The added enrichment regression proves exactly-once queueing after commit and no queueing after rollback.
- Typecheck, server production build and diff whitespace checks passed. Updated the source entry-point comment and code map. No deployment, migration or production-data mutation. Temporary test database is removed after validation.

# Collector fairness and group failure isolation (2026-11-13)

## Goal and evidence

Implement the first two crawler architecture improvements approved in this chat. In local minimal reproductions, `latest-scheduler.ts:123` stopped a two-group fallback sweep after the first group threw, and `collector-service.ts:95` gave history zero turns across 100 ready-command ticks.

## Design and guardrails

- Keep per-group polling sequential and coalesced; catch group-local failures, continue the sweep, then reject the partial sweep so account freshness/outage recovery never records incomplete work as success. Explicit authentication, risk, rate-limit/malformed session failures and a paused governor stop the account sweep immediately.
- Failed groups are retried by the next scheduled sweep, using existing pacing. Preserve deferred session-capture intent after failed recovery attempts. No new concurrency, retry loops, configuration or durable queue is needed.
- Replace the stateless acquisition tick with an account-owned scheduler whose small `runTick()` interface hides a bounded command streak. Allow at most two command quanta before offering history the next turn. If history is idle, immediately fall back to a command; if commands are idle, immediately offer history. Cancellation retains unconditional priority and governor pauses preserve the fairness state.
- Keep startup/one-shot behavior, leases/fencing, ingestion transactions, upstream limits and prior analytics/export edits intact. No deployment or historical archive mutation.

## Implementation and validation

- [x] Add regressions demonstrating partial sweep continuation/failure reporting, session failure short-circuiting, and recovery retry intent.
- [x] Add regressions demonstrating bounded history/command waiting, idle queue fallback, cancellation priority and governor pause/resume.
- [x] Implement group isolation and encapsulated per-account fairness state, and wire the runtime to retain the scheduler across ticks.
- [x] Run focused collector/governor/history/realtime/command integration tests against an isolated database; run typecheck, server build and diff checks.
- [x] Review final source changes and record results.

## Results

- Reproduced the original failures before implementation: the second group was never polled after the first group's timeout, and continuous commands starved history.
- 145 collector, history quantum/fencing, governor, command, realtime, gateway, profile-sync and startup/one-shot regressions passed against a dedicated ephemeral PostgreSQL/pgvector database.
- Typecheck, compiled server build and `git diff --check` passed. No frontend behavior changed in this follow-up.
- Partial sweeps now finish healthy groups then reject with collected failures; account-wide errors stop immediately. Failed recovery captures keep their intent and paused accounts do not execute coalesced retries.
- The account runtime retains a 2:1 command/history scheduler across ticks. Idle queues yield immediately, cancellation remains first, and paused accounts retain the history turn owed to them. The guarantee is in work quanta, not elapsed seconds.
- Updated README and code map. No deployment or database migration; original archive data and earlier analytics/export edits are preserved. The ephemeral test container is removed after checks.

# Simplify analytics and exports (2026-11-13)

## Goal and scope

Implement the three priorities approved in this chat: remove word clouds, consolidate statistics under one navigation entry, and remove new PDF generation. Keep archive ingestion, search, notifications, CSV/XLSX/JSON message exports, Markdown/images ZIP exports, and Markdown answer exports. No deployment, database migration or historical-data mutation is required.

## Evidence and design

- `frontend/src/admin/navigation.ts:35` exposes separate statistics, sender rankings, keywords and word-cloud entries. Replace the three useful statistics entries with one statistics view containing local sections; map old statistics URLs to the corresponding section and canonical URL so bookmarks/history remain usable.
- `frontend/src/admin/AdminApp.vue:36` mounts WordCloud; admin and external analytics routes/contracts expose word-cloud generation. Remove the UI, routes/contracts, segmentation service, unused sampling method and dependencies together, and update discovery/docs/probes.
- `src/exports/user-export.ts:22` accepts PDF/ZIP; `src/viewer/routes/admin.ts:258` exports AI answers as PDF. Restrict new user exports to ZIP, preserve existing ready artifacts and job metadata (including legacy PDF jobs), remove PDF rendering/UI/routes and dependencies. API callers requesting PDF receive validation errors.
- Keep the existing statistics components and queries under one lazy-loaded view rather than change search semantics or member/profile data joins. Browser regression uncovered Vite serving Viewer for direct admin URLs; match the production admin fallback in development so bookmarks and reloads can be verified.

## Implementation

- [x] Consolidate navigation and implement accessible local statistics sections with legacy URL/history support.
- [x] Remove word-cloud feature from frontend, backend, API discovery and dependencies.
- [x] Remove PDF creation; retain other exports and legacy downloadable jobs; synchronize contracts, UI, packaging and docs.
- [x] Update meaningful existing regressions and cover removed endpoints/formats plus consolidated navigation/deep links.
- [x] Run typecheck, focused backend/frontend regressions and production builds; inspect changes and record results.

## Validation results

- Backend: all test files covered, 1,150 passing tests. The first full run was interrupted after 659 passes (no test failures); resumed the remaining 53 files for another 491 passes, with zero failures or cancellations in the resumed run. Database integration tests ran against a dedicated temporary pgvector container, not production.
- Browser: 52 passing admin/core/operations/responsive regressions, including consolidated navigation, legacy bookmarks/reloads, history, ZIP submissions, Markdown answers and absence of removed export controls.
- Typecheck, frontend/server production builds, `git diff --check`, and explicit compiled XLSX/ZIP worker smoke checks passed. Inspected desktop/mobile statistics rendering and checked mobile elements stay within the viewport.
- Removed five direct dependencies (68 installed packages including transitive dependencies), PDF-only fonts (~12 MB), and obsolete renderer/segmentation code. Preserved existing ready PDF job metadata and downloads until their normal expiry; new PDF requests fail validation and removed generation endpoints return 404.
- No database migration, deployment or historical archive mutation was performed. Temporary QA processes and database are cleaned up after validation.

# Feature: reuse background exports from external AI API and Harness (2026-11-11)

## Goal and evidence

Expose existing export generation through Token-authenticated AI operations and deliver real downloadable files in Harness. The backend already has CSV/XLSX/JSON message exports and PDF/ZIP per-user exports (`src/viewer/routes/admin.ts:182-258`), a persisted owner-scoped queue (`src/viewer/services/export-jobs.ts:20`), bounded worker/render functions, a shared admission slot and private download headers. Harness currently discovers only read tools (`src/api/catalog.ts`) and has no export workflow.

## Design

- Reuse one ExportJobs/ExportService instance per Viewer context for the admin UI and AI API. Share validation, tenant ownership, artifact builders, queue quota, retention and cancellation; do not add an alternate renderer or queue.
- Add two JSON creation endpoints (messages and user), list/status JSON endpoints, and a Bearer-protected binary download endpoint. Export creation requires api:write; status/list/download require api:read. Keep binary download outside the JSON-only MCP compiler.
- Preserve useful result metadata (rows/limit/truncated/assets) in queued jobs. Old persisted jobs with absent metadata remain readable.
- Advertise artifact generation as an explicit export capability, not as a read-only operation. Harness enables that capability while keeping real Weibo sends/recalls outside its tool catalog.
- Stream authenticated downloads into the native Harness attachment store. Return a durable file attachment; keep Token and binary content out of model arguments/context. Bound byte size, lifetime, redirects and response identity, and propagate cancellation.

## Implementation and validation

- [x] Extract/share the export service and add result metadata to existing queue/artifact types.
- [x] Add AI contracts/routes using the existing body schemas, strict result schemas and owner checks; keep admin behavior using the same service.
- [x] Extend MCP capability metadata and synchronize the plugin contract/shared modules.
- [x] Add plugin export operations and a streaming attachment download tool, with workflow instructions for queued/running/ready/failed and truncation.
- [x] Verify shared UI/API visibility, cross-owner denial, read/write scopes, input validation, queue failures, all five existing formats, cancellation and truncated exports.
- [x] Backend full suite 1150 passed; focused contracts/API/queue tests and five formats passed; plugin streaming/native attachment tests passed.
- [x] Backend typecheck/migration check, full1150 tests and final focused89 tests pass; no database migration is needed for this feature.
- [x] Backend implementation committed as c4f1861; compiled runtime deployed as 1.0.26. Plugin 0.3.0 installed in desktop/web/headless; compiled files match all three installations. Real DSH session session-9fd0c669-a639-4a0f-b350-5f47f91729d6 generated and downloaded all five formats on tt. Attachment hashes and byte counts verified. No database migration or archive-message write is part of this feature; production mounts/configuration match before deployment and message counts increased from 527074 to 527123. Counts are not a full historical-content hash. Evidence: release/export-dsh-qa and release/weibogroup-1.0.26-deployment.json.

No changes to original archive messages, no sending to real groups, no raw Token or binary output in chat/logs. Reuse existing read/write Token configured for Harness; preserve original source changes. User authorization for commits/deployment and the tt test group persists from earlier turns.

# Follow-up: PostgreSQL query plans and extensible Harness plugin (2026-11-10)

User authorizes database migrations, API additions/removals, source commits and production deployment, while preserving historical data. The plugin serves general archive Q&A; red packets are one example, not its primary domain.

- [x] Deployed and committed 1.0.24 (`b5a07a4`), and launched a real headless DSH. All 18 native read tools were exercised. Its pressure script covered all 22 external endpoints with 62 requests: 0 unexpected failures, 4 expected write rejections, market data explicitly disabled.
- [x] Captured read-only EXPLAIN ANALYZE/BUFFERS for 11 real query shapes. Accounts SQL takes 0.134 ms; do not misattribute network latency. The two-character keyword scan read 107418 buffer pages in 123.179 ms.
- [x] Added exact Unicode-bigram GIN prefilter and an additive migration, with concurrent production index prebuild; source data rows are not rewritten. Local 20000-row regression uses the GIN index and inspects 4 matching heap rows.
- [x] Added a bounded text-only word-cloud sample that groups duplicate content in PostgreSQL, preserving sample order, weights and truncation; added optional dates to sender rankings and literal keyword counts.
- [x] Split plugin configuration, connection/transport, catalog/client, Harness adapter/instructions and synchronized contracts/vendor code. Added reproducible upstream synchronization and hash provenance.
- [x] Current full backend suite: 1147 passed; 95 API/auth/tenant/database regressions passed; migration metadata and typecheck pass. Real short-keyword plan: 123.179 ms / 107418 buffer reads before, 10.525 ms / 1986 reads after; ranked seven-day sender page: 2.716 ms. Plugin: 8 tests passed.
- [x] Committed database code as a61bfbb, deployed 1.0.25, verified all 18 native tools and 22 external endpoints. Final pressure: 190 requests / concurrency4 / 0 unexpected failures / 10 market-disabled responses; historical 526811 keys and configuration/mount fingerprints unchanged. Plugin 0.2.1 is modularized, tested, installed in desktop/web/headless profiles and committed in its independent repository as 8aeb518. Final 4-concurrency pressure covered all22 operations with190 requests,0 unexpected failures; disabled market responses remain explicit.

# Optimization: bound AI archive lookups and pagination (2026-11-10)

## Goal and evidence

Optimize the API and Harness plugin using session-5dd6a2b7-7af2-4d65-8e81-e3d7532c586f as the acceptance scenario. The session requested 2000 full member profiles to locate one nickname, spilled output, attempted inaccessible temporary-file reads, and timed out after 30 seconds on searchMessages(limit=10). Preserve existing tenant isolation, Bearer authentication, search semantics, opaque cursors and amount evidence rules.

## Implementation plan

- [ ] Cover both supplied DSH sessions (member/red-packet lookup and recent-speaker/topic analysis). Run a fresh DSH process with the revised plugin; inspect every external AI API operation, repeat bounded concurrent read calls, and verify write rejection online plus isolated write tests. Commit both backend and plugin sources and update production after validation. User authorizes adding/removing APIs, replacing obsolete configuration, and code changes provided historical data remains intact.

- [x] Baseline the exact member lookup and sender search using read-only requests, recording request count, bytes and duration without message bodies.
- [x] Add server-side literal nickname/UID filtering to member/profile discovery, sharing one predicate between count and result queries (`src/db/repo/users.ts:17`, `src/viewer/routes/v1.ts:237`, `src/viewer/contracts/v1/routes.ts`). Keep existing unfiltered callers compatible.
- [x] Bound Harness normal message queries to one REST page. Retain stdio MCP automatic aggregation, remove its extra request after the message budget is reached, size each next page to the remaining budget, and account response bytes incrementally instead of serializing the accumulated history after every page (`src/mcp/http-tools.ts:347`).
- [x] Mark the three POST batch reads as read-only/idempotent using explicit operation metadata. Keep unsupported multipart uploads out of the JSON-only MCP catalog while retaining the REST endpoint.
- [ ] Update the Harness schema snapshot, instructions, vendored implementation, tests, package version and desktop installation. Prefer nickname filtering and monthly server counts over full profile/history downloads.
- [ ] Run focused regressions, existing API/auth/search/performance tests, typecheck and builds. Repeat the session's exact query scenario and compare evidence. Package/deploy and verify before claiming a live change.

## Guardrails and decisions

No archived messages, credentials or settings in test artifacts. Do not send or recall live messages. No model-side shell parsing of spill files for member lookup. No approximation of money or counts. No forced restart of an active user conversation. Preserve prior API ingress changes and all unrelated working-tree edits. Do not replace established search SQL or add persistent caches without evidence.

## Progress

- [x] Read API/contracts/SQL/MCP implementation and the requested DSH session; confirmed query expansion and contract mismatches with local fixtures.
- [x] Full backend suite: 1143/1143 passed; focused API/auth/search/performance suite: 130/130; typecheck and production builds passed. Synthetic 1000-message MCP walk: 206 ms / 101 requests before, 27 ms / 100 requests after. Read-only live baseline: roster 1074 rows / 817818 bytes / 2312 ms; REST sender page 10 rows / 13266 bytes / 610 ms.

# Feature: render Weibo dynamic emoji links in the Viewer

**Date:** 2026-09-10 · **Branch:** `dev`

## Goal

Render Weibo dynamic-emoji links such as
`https://photo.weibo.com/h5/comment/compic_id/...` as animated inline images
in message and quote content, while retaining the original URL as a fallback
when the upstream resource is unavailable.

## Background

- `frontend/src/utils/weibo-emoji.ts:90-147` splits message content into
  emoji, URL, and text segments, but currently treats every absolute URL as a
  text link.
- `frontend/src/viewer/MessageItem.vue:127-138` and
  `frontend/src/viewer/QuoteBlock.vue:51-63` already render emoji segments as
  inline images and are the two content presentation seams that must share the
  new dynamic-link behavior.
- `frontend/src/utils/assets.ts:20-39` builds the authenticated media-proxy
  URL, and `src/viewer/services/weibo/asset-proxy.ts:15-49` already allows
  Weibo subdomains and attaches the saved account cookies required by
  `photo.weibo.com`.
- The supplied URL currently cannot be assumed to be a directly cacheable
  image: its host may require the account session and the resource may expire.

## Implementation

- [x] Add a strict `photo.weibo.com` `compic_id` URL recognizer and annotate
      matching parser segments as dynamic images without changing ordinary URL
      rendering.
- [x] Resolve recognized absolute image segments through the existing
      account-scoped asset proxy in messages and nested quotes; keep the source
      URL clickable and show it if image loading fails.
- [x] Add parser/helper and Viewer regression coverage for recognition,
      authenticated proxy URL construction, ordinary-link preservation, and
      broken-resource fallback.
- [x] Run focused tests, typecheck, production build, the full test suite, and
      review/commit only the implementation files while preserving unrelated
      user files.

## Design decisions / guardrails

- Allow only HTTPS/legacy-HTTP `photo.weibo.com/h5/comment/compic_id/<safe-id>`
  URLs; do not turn arbitrary links into remote images or broaden the proxy
  allowlist.
- Use the existing proxy rather than a browser-direct request so Weibo cookies,
  tenant ownership, redirects, and response limits remain enforced server-side.
- Preserve the complete original URL in the DOM as an accessible link. If the
  image fails, the UI must not leave a broken-image icon or hide the link.
- Keep support in the shared segment renderer so quoted dynamic emoji behave
  the same as root-message dynamic emoji.

## Verification

- [x] Focused frontend model/Viewer regression passes; the full frontend suite
      has one pre-existing mouse-selection clipboard timeout.
- [x] `npm run typecheck`, `npm run build:all`, and `npm test` pass.
- [x] `git diff --check` passes; `/code-review` completed and the implementation
      files are ready to commit.

# Bug: restore image upload controls and verify TT Viewer rendering

**Date:** 2026-09-05 · **Branch:** `dev`

## Goal

Restore the Viewer image-pick flow so a selected image visibly offers preview,
send, and cancel actions, then verify the live `tt` group does not produce a
frontend rendering error when selected.

## Background

- `frontend/src/viewer/Composer.vue:195-238` still owns image selection,
  Object URL cleanup, and `sendGroupImage()` invocation, but the template at
  `:387-395` renders only the video pending state. Selecting an image therefore
  leaves `pendingImage` set without any send control.
- `frontend/src/api/messages.ts:72-78` and
  `src/viewer/routes/v1.ts:513-530` already define the image request boundary;
  the first fix should stay in the Composer presentation seam.
- The live `tt` group must be checked separately from the selected AI date:
  its archived messages may be outside the currently selected day, so a zero
  AI sample is not itself a render failure.
- `src/viewer/services/ai-search-tool.ts:391-410` maps database search rows to
  AI-facing messages and currently drops the already-normalized `quote` tree;
  this is the previously reported cause of missing quote senders/IDs in
  interactive AI searches.

## Implementation

- [x] Reproduce the TT group selection and image-pick flow in a browser-level
      harness, capturing console errors, failed requests, and rendered state.
- [x] Restore the pending-image preview/send/cancel block without changing the
      existing video flow or image API contract; release a previous preview URL
      when the user picks a replacement image.
- [x] Add a frontend regression that selects a PNG in the Composer, verifies
      the preview and send control, asserts that selection/cancel do not send,
      and verifies the image request payload.
- [x] Confirm that TT has no independent selection/rendering defect: its
      2026-09-05 AI range contains zero messages by database fact, while its
      archived history remains visible.
- [x] Preserve the normalized quote tree in interactive AI search results,
      including root and nested sender names and message IDs.

## Design decisions / guardrails

- Keep image and video pending states independent; image sending remains an
  explicit action and must not be triggered merely by file selection.
- Revoke image Object URLs on cancel, successful send, and component unmount.
- Use a harmless local PNG fixture in automated tests; do not send the user's
  screenshot or another sensitive workspace file to TT.
- Do not treat “no messages for the selected date” in the AI panel as an error
  unless browser state or console/network evidence shows a real failure.

## Verification

- [x] Focused frontend regression passes.
- [x] Live TT upload check accepted a harmless 1×1 PNG as message
      `5339807326406058`; the archive contains its `fid` asset.
- [x] `npm run typecheck` and `npm run build` pass.
- [x] `git diff --check`; preserve unrelated untracked screenshots. The full
      frontend suite has one known pre-existing mouse-selection timeout.
- [x] `npm test` completed with 990/991 tests passing; the one full-suite
      failure was the pre-existing `message send completion does not wait for
      collector synchronization` timing test, which passes in isolation.

# Feature: AMR voice playback in Viewer

**Date:** 2026-08-30 · **Branch:** `dev`

## Goal

Play Weibo `.amr` voice attachments in the Viewer by converting them to MP3
on demand, while keeping the original AMR URL available for opening and
downloading.

## Background

- `frontend/src/viewer/AssetRenderer.vue:35-72,145-177,279-296` classifies
  fid/audio assets and currently points `<audio>` at the original asset URL;
  playback needs a separate URL so original actions remain unchanged.
- `frontend/src/utils/assets.ts:7-39` builds the authenticated media-proxy
  URL and is the narrow seam for adding the `transcode=mp3` option.
- `src/viewer/contracts/assets.ts:3-24` owns the strict media-proxy query
  contract; `src/viewer/routes/assets.ts:8-26` forwards it to
  `src/viewer/services/weibo/asset-proxy.ts:224-314`.
- `src/viewer/services/weibo/asset-proxy.ts:112-222` already bounds upstream
  redirects, body size, timeout, ownership and host allowlisting; transcoding
  must retain those boundaries and avoid the image cache.
- `docker/viewer.Dockerfile:1-31` builds and runs the Viewer image; runtime
  ffmpeg must be installed with minimal apt layers.

## Implementation

- [x] Add the strict `transcode=mp3` query enum and route plumbing; suppress
      upstream Range forwarding for full AMR pulls.
- [x] Add a bounded, timeout/concurrency-limited ffmpeg AMR→MP3 module with an
      injectable runner seam, and map failures to stable proxy errors.
- [x] Keep conversion slots occupied until a timed-out runner settles while
      returning HTTP timeout responses promptly.
- [x] Keep original/open/download URLs separate from AMR playback URLs in the
      Viewer renderer; cover fid and ordinary audio filename detection.
- [x] Add backend/frontend regression coverage, Docker runtime ffmpeg setup,
      and README usage notes.

## Design decisions / guardrails

- Only an explicit `transcode=mp3` request with an AMR filename hint is
  accepted; the fetched body must also carry the `#!AMR\n` or `#!AMR-WB\n`
  signature, so a forged filename cannot turn this into a generic converter.
- AMR input is fully buffered under a dedicated limit (below the generic
  200 MiB proxy limit), output and process lifetime are bounded, and a small
  independent transcode gate returns a safe busy error.
- Transcoded responses are `audio/mpeg`, `200`, `no-store`, without range
  headers or the existing image asset cache. Original proxy behavior remains
  unchanged.
- ffmpeg is invoked with `spawn` and argument arrays only (no shell); stderr
  is discarded and internal process details never cross the HTTP boundary.

## Verification

- [x] Run focused asset-proxy/transcoder and frontend model/e2e tests (AMR
      coverage passes; an unrelated pre-existing mouse-selection menu test
      still times out when run in isolation).
- [x] Recheck the timeout/slot race with runners that ignore abort until they
      are explicitly released.
- [x] Run `npm run typecheck`, `npm run build:all`, and `npm test`.
- [x] Run `git diff --check`; commit only the implementation files and leave
      the pre-existing untracked `122.png` untouched.

# Refactor: user-statistics query and realtime refresh

**Date:** 2026-08-08 · **Branch:** `dev`

## Goal

Keep the user-statistics module correct under frequent updates while reducing
duplicated query construction and avoiding unnecessary message-table work.

## Background

- `src/db/repo/messages.ts:1513-1575` has separate account/group result
  shapes, while `:219-240` owns the scoped sender-name aggregate used by both.
- The previous fallback aggregated all active messages without the selected
  account/group scope, even though counts and last-message times already live
  in `user_message_stats`; the refactor keeps one scoped sender-name aggregate
  and reuses it for both result shapes.
- `frontend/src/admin/UserStats.vue:31-86` needs to merge matching WebSocket
  events and prevent an older response from replacing a newer refresh.

## Implementation

- [x] Centralize stats query construction and restrict sender-name fallback to
      the selected account/group scope without one correlated message query per
      result row.
- [x] Coalesce realtime refreshes and ignore stale responses while preserving
      silent background updates.
- [x] Add regression coverage for scoped nickname fallback, coalesced
      realtime refresh behavior, and an out-of-order response.

## Design decisions / guardrails

- Keep `user_message_stats` and its database trigger as the durable invariant;
  this is a query/UI refactor, not a counter-schema redesign.
- Preserve canonical names from `users`, with message sender names as a
  compatibility fallback for messages whose user profile is not present.
- Keep the public repository interface and API response unchanged.

## Verification

- [x] Run focused repository and frontend tests.
- [x] Run typecheck, build, migration check, and the full backend suite.
- [x] Review the final diff and commit without including `src/db.test.ts`.

# UI follow-up: compact system notices

**Date:** 2026-08-08 · **Branch:** `dev`

## Goal

Reduce the visual weight of system notices and keep the notice label, time,
and content on one compact line. Long notice text must remain readable without
making the message list taller than necessary.

## Background

- `frontend/src/viewer/SystemMessage.vue:19-23` placed the notice label and
  time in one grid row while rendering the system content on a second row.
- The same component renders `AssetRenderer` for system messages, so the
  compact text row must be separated from any media or card attachments.

## Implementation

- [x] Wrap the label, timestamp, and content in a dedicated single-line flex row.
- [x] Reduce padding and content font size; apply ellipsis when the available
      width is insufficient.
- [x] Keep assets outside the text row and add a Viewer E2E layout assertion.

## Design decisions / guardrails

- The notice remains centered and pill-shaped, but its text row uses
  `white-space: nowrap` so a system notice never creates a second text line.
- Attachments, when present, stay below the compact text row and keep their
  existing renderer behavior.

## Verification

- [x] Run the full backend test suite: 817 passed; the only failure is the
      pre-existing `viewer/Composer.vue` i18n guard.
- [x] Run `npm run typecheck` and the focused Viewer E2E test.
- [x] Run `npm run build` and `git diff --check` before commit.

# Feature: realtime per-user message statistics

**Date:** 2026-08-08 · **Branch:** `dev`

## Goal

Make the Admin → 用户发言 module show every sender instead of stopping at 200
rows, and keep each sender's count current as newly collected messages arrive.

## Background

- `src/db/repo/messages.ts:1496-1525` currently groups the full `messages`
  table on every request and applies a default limit of 200.
- `src/viewer/routes/admin.ts:99-108` exposes that unpaged result to the
  admin UI, so older senders disappear permanently from the module.
- `src/services/collector/messages.ts:138-175` already publishes a
  `group-updated` WebSocket event after a batch is persisted; the Admin user
  stats component currently does not subscribe to it.

## Implementation

- [x] Add a per-account/group/sender counter table and migration backfill from
      existing non-deleted user messages.
- [x] Maintain the counter through database triggers for inserts, updates,
      soft deletes, restores, sender changes, and message-time changes.
- [x] Read the counter table in `getUserMessageStats`; preserve bounded
      pagination for API consumers while the Admin route returns all rows.
- [x] Refresh the selected Admin user-stat scope on matching `group-updated`
      events and add persistence/API regression tests.

## Design decisions / guardrails

- Count only rows with a non-empty sender UID, `is_system = 0`, and
  `is_deleted = 0`; system notices and deleted messages are not user speech.
- Keep counters scoped by account and group so the existing group filter stays
  exact; canonical display names still come from the `users` table.
- Use the database as the invariant owner so all ingestion paths and trash
  restore/delete operations update the same count without double-counting
  idempotent re-crawls.

## Verification

- [x] Add persistence and API tests for insert idempotency, system/deleted
      filtering, restore, sender/time updates, and pagination; the realtime path
      reuses the existing `group-updated` WebSocket event.
- [x] Run typecheck, focused tests, production build, migration check, and the
      full backend suite (817 passed; one pre-existing i18n guard failure).

# Follow-up review: quote sender and historical-link integrity

**Date:** 2026-08-08 · **Branch:** `dev`

## Goal

Review the quote-navigation commits after the initial implementation, verify
sender-name resolution and history ingestion, and lock any discovered defects
with regression tests.

## Findings and design decisions

- A source message can have a blank `messages.sender_name` while its canonical
  `users.screen_name` is available; quote matching and sender fallback must use
  the same canonical name used by message-list responses.
- Reverse history linking must consider explicit trailing-`…` prefixes, not
  only exact `quotedContent` equality.
- Source navigation is valid only for a live source row. Deleted messages stay
  unresolved because the viewer cannot load them through its normal context
  window.
- The quote tree is now a shared API type. Every nested node is independently
  resolved when its source can be identified deterministically; unresolved
  nodes remain display-only.

## Verification

- [x] Red regression tests reproduced canonical sender and truncated reverse-link failures.
- [x] Persistence quote suite passes, including history, sender fallback, deleted-source, and media-placeholder cases.
- [x] Viewer tests cover both in-window and context-window quote navigation.
- [x] Typecheck, production build, migration check, and backfill-script typecheck pass.
- [ ] Full repository test suite still has one pre-existing i18n guard failure in `viewer/Composer.vue`.
- [ ] Full Viewer suite still has two pre-existing password-field locator failures.

# Bug/feature: consistent quote layout and source navigation

**Date:** 2026-08-08 · **Branch:** `dev`

## Goal

Render the quoted sender inline with the quoted message text, add a small source arrow that navigates to a deterministically linked quoted message, and stop guessing source links for images, emoticons, animated emoticons, and other media placeholders.

## Background

- `frontend/src/viewer/QuoteBlock.vue:36-45` currently renders a structured sender in a block-level header above the quote body. When the parser did not extract a sender, an `@name` left in the body naturally stays inline, which creates the inconsistent layout reported by the user.
- `frontend/src/viewer/MessageItem.vue:89-93` receives the linked source ID in `quote.messageId`, but does not expose an interaction for it.
- `frontend/src/viewer/ViewerApp.vue:169-184` already owns the correct load/scroll/highlight path for message navigation; quote navigation should reuse it instead of duplicating window-loading logic.
- `src/db/repo/messages.ts:42-55,449-564` currently contains uncommitted media-placeholder matching that guesses a source by media type. The requested behavior is to leave media quotes unresolved rather than force a potentially wrong match.

## Implementation

1. [x] Add a browser regression proving the quoted sender and quoted text share one line and a linked quote exposes a source arrow.
2. [x] Route quote-arrow clicks through `MessageItem` and `MessageList` to the existing Viewer message navigation handler.
3. [x] Render the sender inline before the quote body while preserving URL linkification and nested quote rendering.
4. [x] Remove media-placeholder forward/reverse matching and retain deterministic text matching, sender constraints, chronology, and sender fallback.
5. [x] Add persistence regressions proving image, emoticon, animated-emoticon, and other media placeholders remain unresolved even when compatible media exists.
6. [x] Run targeted persistence/E2E tests, typecheck, build, and `git diff --check`.

## Design Decisions

- Show the arrow only when `quote.messageId` is present; unresolved quotes remain plain display blocks.
- Emit the current account/group plus the linked message ID as a `Message` navigation target so the existing context-window fetch and highlight behavior remains the single navigation implementation.
- Attach each arrow to the quote block represented by its parent node's
  `messageId`; nested historical nodes receive their own sender and source ID
  when the same account/group and chronology rules resolve them.
- Treat all media placeholders as non-linkable guesses. Text quotes continue to match exact content, or an escaped prefix only when Weibo explicitly truncates with `…`.

## Guardrails

- Never navigate to an inferred media source.
- Never link across accounts/groups, to a later message, or to the quoting message itself.
- Preserve an explicit sender from Weibo and existing deterministic sender fallback for linked text quotes.
- Do not revert or rewrite unrelated changes in `src/db.test.ts`, generated PDFs, `commit.txt`, or other dirty files.

## Verification

- [x] Targeted and full persistence quote-link tests pass; `src/weibo/persist.test.ts` is 33/33.
- [x] Targeted Viewer quote display/navigation test passes; all 15 Viewer tests unrelated to the known registration-locator issue pass.
- [x] `npm run typecheck`
- [x] `npm run build`
- [x] `git diff --check`
- [ ] Full Viewer file has two pre-existing registration failures because `/密码/` now matches both password and confirm-password fields.

## Documentation And Commit

1. [x] Document Viewer quote layout/navigation and unresolved media behavior in `README.md`.
2. [x] Record the deterministic quote-link contract in `design.md` and component ownership in `docs/CODE_MAP.md`.
3. [x] Add the 2026-08-08 user-visible changes to `CHANGELOG.md`.
4. [x] Re-run verification, stage only quote-related code/docs, inspect the staged diff, and commit using the repository's conventional commit style (`a6802f3`).

# Bug: media quote placeholders link to old literal text

**Date:** 2026-08-08 · **Branch:** `dev`

**Superseded:** The requested behavior changed: media placeholders must remain unresolved rather than selecting a nearby media message. The active plan above replaces this section.

## Goal

Resolve media-placeholder quotes such as `「微博」` to the nearest preceding compatible media message in the same account/group, rather than an older ordinary message whose literal content happens to be `微博`.

## Evidence

- Reply `5329413035790501` at 2026-08-07 22:55:46 has `quotedContent=微博`.
- It was incorrectly linked to old literal-text message `5303900272068909` from `Aurora白White-little-hajimi`.
- The nearest preceding Weibo-status message is `5329410430337939` at 22:45:25 from `茴字的1970种写法`; it has `media_type=14` and a `weibo_status` asset.
- The quote payload itself has no source message ID or URL, so nearest preceding compatible media is the available deterministic rule.

## Implementation

1. [x] Add a regression reproducing an old literal `微博` message competing with a newer Weibo-status message.
2. [x] Match recognized media placeholders by compatible media type while retaining same-account/group, preceding chronology, optional explicit sender, and nearest-first ordering.
3. [x] Make reverse linking recognize newly inserted media messages whose body differs from the placeholder.
4. [x] Update the historical backfill to recompute media-placeholder links and sender names using the same nearest-compatible rule.
5. [ ] Run targeted/full verification, deploy Collector, repair production rows, and verify `5329413035790501` links to `5329410430337939` with sender `茴字的1970种写法`.

## Guardrails

- Do not treat ordinary literal text `微博`, `图片`, `视频`, `文件`, or `链接` as media candidates.
- Never link across accounts/groups or to a later message.
- Keep an explicit sender from Weibo authoritative when selecting candidates and displaying the quote.
- Prefer the nearest preceding compatible message; same-second ordering uses message ID.
- Do not modify unrelated `src/db.test.ts`, PDF files, or `commit.txt`.

# Bug: linked quotes can omit the quoted sender name

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

When Weibo omits the optional `@sender:` prefix inside quote plaintext but the quote matcher resolves a source `messageId`, populate the quote display sender from that source message.

## Evidence

- Reply `5329416160810970` quotes source `5329414704595470` and links correctly, but its parsed `quote.sender` is null because Weibo returned `「原文」` rather than `「@春天小羚羊:原文」`.
- The linked source row has `sender_name=春天小羚羊`.
- `frontend/src/viewer/MessageItem.vue:60` and `QuoteBlock.vue:37-38` display only `quote.sender`, so the quote block has no nickname.

## Steps

1. [x] Return the matched source sender together with message ID.
2. [x] When `quote.sender` is absent, atomically add the source sender during forward/reverse linking; preserve a sender supplied by Weibo.
3. [x] Add regressions for sender fallback and explicit-sender preservation.
4. [x] Backfill linked production quotes whose sender is missing, deploy, and verify the reported message.

## Verification

- [x] Six quote-linking regressions pass, including sender fallback and explicit sender preservation.
- [x] Sender backfill runs in 500-row `FOR UPDATE SKIP LOCKED` batches and can coexist with Collector writes.
- [x] Backfilled 55,715 linked quote senders; a post-deploy pass added 7 rows that the old Collector had overwritten during the deployment window.
- [x] Reply `5329416160810970` now has `quote.sender=春天小羚羊`.
- [x] Reply `5329412134011172` now has `quote.sender=古拉TE`.
- [x] Typecheck, build, `git diff --check`, deployment, Viewer health, and ongoing latest polling passed with no quote-resolution errors.

## Guardrails

- Do not replace an explicit `quote.sender` from the source plaintext.
- Only derive a sender from the exact message already selected by deterministic quote matching.
- Do not guess names for unresolved quotes.

# Analysis: classify unresolved quote links

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

Classify production messages whose structured quote has no deterministic `messageId`, separating media/recall placeholders, ambiguous repeated text, sender mismatches, chronology conflicts, truncation, nested quotes, and genuinely absent archive sources.

## Steps

1. [x] Count unresolved quotes and classify obvious placeholder/content shapes.
2. [x] Check exact/prefix candidates within the same account/group under progressively relaxed sender and chronology constraints.
3. [x] Report mutually exclusive categories, percentages, representative examples, and what can or cannot be resolved safely.

## Results

- Total unresolved structured quotes: 10,643.
- Mutually exclusive reason categories: 8,349 same-group archive has no exact source content; 1,596 media placeholders; 597 prior exact-text candidates fail sender identity; 94 recall placeholders; 7 exact text exists only later in time.
- Sender-conflict split: 400 candidate source rows have no sender name; 197 have another nickname/user.
- Explicit truncation overlap: 76 quotes end in `…`; 75 have no same-group literal-prefix source, one has a prefix candidate but fails sender/chronology.
- Nested quote overlap: 398 unresolved rows contain another quote payload.
- No unresolved row had an exact candidate satisfying account, group, sender, and preceding chronology, so the current matcher is not leaving safe exact links behind.

## Guardrails

- Run read-only SQL only.
- Do not infer a link from content alone when sender or chronology contradicts it.
- Keep categories mutually exclusive where possible and disclose overlaps separately.

# Refactor: reliable quote linking during realtime and history ingestion

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

Make Weibo quote/reply parsing and message linking correct, idempotent, and bounded for both normal collection and out-of-order historical crawling.

## Required behavior

- Forward matching: when a newly persisted message contains a quote, find the nearest matching prior message in the same account/group using `quotedContent`, sender when available, and deterministic time/message ordering; store its ID in `quote.messageId`.
- Reverse matching: when an older source message is newly inserted later, resolve existing unlinked quote messages in the same account/group that match its content, sender, and chronology.
- Recrawling an unchanged quote must preserve an existing `quote.messageId` and remain an unchanged upsert.
- Matching must support same-second messages, null timestamps, nested quote payloads, and the frontend truncation ellipsis without treating literal `%`/`_` as wildcards.

## Background

- `src/db/repo/messages.ts:416-435` built `$1...$5` SQL but discarded its parameter arrays, so forward matching always failed.
- `src/db/repo/messages.ts:336,370` overwrote linked JSON with the normalizer's unlinked parse on every recrawl.
- `src/db/repo/messages.ts:448-458` reverse-linked solely by content and ignored sender/chronology, allowing false links.
- `drizzle-pg/0050_message_quote_column.sql` was not registered in `meta/_journal.json`, so fresh/test databases lacked the column.
- `src/viewer/contracts/v1/resources.ts:112-154` omitted `quote` from a strict response schema, so Fastify stripped it.
- `scripts/backfill-quotes.ts:31-51` could loop forever on candidates rejected by the parser.

## Steps

1. [x] Register migration 0050 and make migration checks reject unregistered numbered SQL files.
2. [x] Add integration regressions for forward, reverse, same-second, duplicate-content sender isolation, recrawl preservation, and batch ordering.
3. [x] Replace raw/per-message SQL with parameterized repository matching and preserve resolved IDs in upsert merge semantics.
4. [x] Add quote to the strict API contract and verify serialization.
5. [x] Make the backfill keyset-based, resumable, terminating, and migration-dependent.
6. [x] Run related/full tests, typecheck, build, migration checks, deploy, and verify production linking.

## Verification

- [x] Forward match: a newly ingested quote links to an existing source in the same group.
- [x] Reverse match: a later historical insert resolves an existing unlinked quote.
- [x] Same-second messages use message ID as the deterministic preceding tie-breaker.
- [x] Duplicate text is disambiguated by quoted sender and nearest preceding order.
- [x] Recrawling a linked quote preserves `messageId` and reports zero saved changes.
- [x] Strict API serialization returns nested `quote` data.
- [x] 112 related persistence/parser/contract/API tests passed.
- [x] `npm run typecheck`, `npm run build`, `npm run db:check`, and `git diff --check` passed.
- [x] Migrations 0050/0051 are journaled; production has `idx_messages_unlinked_quote_content`.
- [x] Keyset backfill terminated after 10,646 rows and recovered 3 additional deterministic links.
- [x] Deployed Collector and Viewer are healthy; realtime/latest and four catch-up history pages ran without quote-resolution errors.
- [x] Production linked count increased from 65,119 to 65,131; 10,642 unresolved quotes remain because no deterministic source exists in the archive.

## Guardrails

- Never link across accounts or groups.
- Never link a quote to a later message or to itself; same-second ordering uses message ID as the tie-breaker.
- Prefer exact content; prefix matching is allowed only for explicit trailing `…` truncation and must treat `%`/`_` literally.
- Matching failure must not block message persistence, but SQL/programming failures must be covered by tests rather than silently accepted.
- Do not include unrelated `src/db.test.ts` or generated PDF changes.

# Maintenance: migrate manual profile directory to UID

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

Move the existing profile for Weibo account `8014516591` (陈陈想吃西瓜) from `/app/profiles/chnut` to `/app/profiles/8014516591` without changing its identity, ownership, groups, messages, or immutable `configId`.

## Background

- `docker-compose.yml:67-77` mounts the persistent `weibogroup_weibo-profiles` volume at `/app/profiles` for Collector.
- `src/services/collector/accounts.ts:13-23` loads the browser path from `accounts.profile_dir`; `configId` remains the worker/lease identity.
- The production account row currently has `account_id=8014516591`, `config_id=default`, `profile_dir=/app/profiles/chnut`, `enabled=1`, and `session_status=active`.

## Steps

1. [x] Verify the source directory exists and the UID target directory does not.
2. [x] Gracefully stop Collector and confirm its browser/lease owner has exited.
3. [x] Rename the persistent volume directory from `chnut` to `8014516591`.
4. [x] Conditionally update only account `8014516591` whose current path is `/app/profiles/chnut`.
5. [x] Restart Collector and verify it launches the account from the UID directory, confirms login, and returns online.

## Verification

- [x] The volume contains `/app/profiles/8014516591`; `/app/profiles/chnut` no longer exists.
- [x] The account row retains `account_id=8014516591`, `owner_user_id=legacy-owner`, `config_id=default`, and `enabled=1`; only `profile_dir` changed.
- [x] Collector launched Chromium with `profileDir=/app/profiles/8014516591`, confirmed UID `8014516591`, synchronized two groups, and restored realtime subscription.
- [x] Post-migration state is `session_status=active`, with 2 groups and 317,486 existing messages still linked to the account.

## Guardrails

- Do not overwrite an existing `/app/profiles/8014516591` directory.
- Keep `account_id`, `owner_user_id`, `config_id`, enabled state, groups, messages, and other account-linked records unchanged.
- If the database update fails after the rename, move the directory back before restarting Collector.
- Do not use or persist the supplied admin password; this maintenance is performed directly against the owned deployment.

# Bug: abandoned onboarding sessions block new logins

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

Prevent stale QR/SMS onboarding sessions from monopolizing the collector's serial login loop and leaving newer sessions indefinitely `pending`.

## Evidence

- Session 19 remained pending because session 16 was already `awaiting_scan`; the collector intentionally drives only one onboarding browser at a time.
- Sessions 17-19 were canceled, but session 16 survived page navigation and continued refreshing its QR image.
- `AddAccountModal` cancels only through its explicit `close()` handler; component unmount/page refresh merely stops polling and leaves the server session active.

## Steps

1. [x] Confirm the previously blocking session 16 reached a terminal state and the queue was released.
2. [x] Supersede an owner's prior active onboarding session whenever a new session starts, serialized by an owner-scoped transaction lock.
3. [x] Best-effort cancel active sessions when the modal closes indirectly or unmounts.
4. [x] Preserve `canceled` status when the collector unwinds an interrupted browser flow.
5. [x] Add repository/route/frontend coverage, update docs/changelog, run verification, and deploy collector + Viewer.

## Root cause

- The collector deliberately runs one onboarding browser globally. Session 16 was still in `awaiting_scan`, so session 19 remained queued in `pending` and was never claimed.
- The frontend canceled only through the modal's explicit close button. Navigation, parent-driven close, or component unmount stopped polling without canceling the server-side session.
- New sessions now atomically supersede active sessions belonging to the same Application User. Concurrent starts are serialized with an owner-scoped PostgreSQL advisory transaction lock.

## Verification

- [x] Production sessions 16-19 are terminal; session 16 is `failed` after expiry and sessions 17-19 are `canceled`.
- [x] Repository regression covers sequential supersede.
- [x] Repository regression covers concurrent starts leaving exactly one active session.
- [x] Collector error unwind checks persisted state and preserves `canceled`.
- [x] Frontend close, parent close, and unmount paths use the same best-effort cancel helper.
- [x] Targeted tests: 93 passed.
- [x] `npm run typecheck`
- [x] `npm run build`
- [x] `git diff --check`
- [x] Rebuilt and deployed collector, Viewer, and Nginx; Viewer is healthy and collector onboarding loop started without errors.
- [x] No active onboarding sessions remain after deployment.

## Guardrails

- Canceling onboarding must not modify accounts, profiles, groups, or archived messages.
- Only sessions owned by the same Application User may be superseded.
- Keep the globally serial onboarding browser invariant.
- Do not include unrelated DB changes or generated files.

# Bug: expose Weibo HTTP 418 send throttling

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

Diagnose text-send failures currently returned as generic `500 INTERNAL_ERROR` and expose a stable, actionable upstream throttle/risk-control response.

## Evidence

- Sends at 10:54:18 and 10:54:27 both reached the owned group route and failed before any background `sync-latest` command was created.
- Viewer logs show `fetchWeiboJson` received `HTTP 418` from Weibo; the route error handler then collapsed it to `INTERNAL_ERROR`.
- The JSON body and the non-blocking reconciliation change are not implicated because Weibo rejected the synchronous upstream phase.

## Steps

1. [ ] Safely probe the authenticated WebIM handshake to identify whether 418 occurs before or during `send_message.json`.
2. [ ] Add a typed upstream Weibo error with endpoint-safe context and stable status/code mapping.
3. [ ] Add regression tests for HTTP 418 and preserve internal-detail redaction.
4. [ ] Update API docs/changelog, run tests/typecheck/build, and deploy Viewer.

## Guardrails

- Do not retry or resend the user's message automatically; send operations are non-idempotent.
- Never expose cookies, client IDs, request bodies, tokens, or full upstream URLs.
- Keep HTTP responses explicit enough for the UI to distinguish risk control from internal failures.

# Performance: return message sends before collector sync

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

Remove the visible 1-4 second pause after sending a text, image, or video message while preserving prompt database ingestion and realtime refresh.

## Evidence

- Every send currently waits for WebIM handshake, Weibo `send_message.json`, and then a cross-process `sync-latest` command.
- Recent production `crawl_commands` show `sync-latest` total times of 2-4 seconds, with 0-1 second waiting for collector claim and 1-3 seconds querying/persisting.
- The collector command stores its result but does not publish a group event, so simply dropping the wait would delay UI refresh until normal polling.

## Steps

1. [x] Add a deterministic test proving send completion does not wait for collector command completion.
2. [x] Return immediately after Weibo accepts the message and move `sync-latest` to a background helper.
3. [x] Broadcast only after the background sync persists messages, avoiding stale/duplicate immediate refreshes.
4. [x] Run related tests, typecheck, build, deploy Viewer, and compare the remaining request latency.

## Documentation

- [x] `README.md`: interactive send fast path and asynchronous archive reconciliation.
- [x] `design.md`: crawl-command awaiting semantics versus send-message background reconciliation.
- [x] `docs/CODE_MAP.md`: `client.ts` ownership and realtime timing.
- [x] `docs/REST_API_AUDIT.md`: 21 operations, three writes, video limits, and send response semantics.
- [x] OpenAPI contracts: successful send means Weibo accepted; archive reconciliation is asynchronous.
- [x] `CHANGELOG.md`: multimedia video fixes, old-tab metadata compatibility, and non-blocking send reconciliation.

## Verification

- [x] Latency regression was red before the change (`waiting` after 100 ms; ~1.88 s total in the isolated run).
- [x] Latency regression is green after the change (send promise returns within 100 ms).
- [x] Background callback fires only after command completion with the persisted message ID/time.
- [x] Related contract/API/client tests: 81 passed.
- [x] `npm run typecheck`
- [x] `npm run build`
- [x] `git diff --check`
- [x] Deployed Viewer is healthy.
- [x] Real authenticated WebIM handshake measured at 317 ms; caching it was rejected because the small gain does not justify stale-clientId risk.
- [x] Production `sync-latest` history showed the removed blocking portion was 2-4 seconds.

## Guardrails

- Keep ownership, Weibo error handling, and response event shape unchanged.
- Do not cache WebIM client IDs until their lifetime and invalidation behavior are measured.
- Background failures must be logged but must not create unhandled rejections.
- Do not include unrelated DB changes or generated files.

# Bug: preserve video metadata through multipart parsing

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

Fix the browser video-send request returning `400 INVALID_VIDEO_METADATA` for a valid 22.9-second MP4.

## Evidence

- Nginx recorded repeated complete multipart POSTs to the `tt` video route; every request returned the same 103-byte 400 response.
- The exact MP4 previously uploaded successfully through the lower-level multimedia client with metadata `3072x1920`, duration `22.933333`.
- Therefore the failure is between browser FormData construction and route metadata extraction, before the Weibo client runs.

## Steps

1. [x] Reproduce the FormData/request.file field shape with Fastify multipart in isolation.
2. [x] Add a regression test for an older browser request that omits metadata fields.
3. [x] Fix metadata extraction without buffering the video in memory.
4. [x] Run targeted tests, typecheck, build, deploy Viewer, and retry the browser-equivalent request.

## Root cause

- The open browser tab was still running the pre-metadata frontend bundle after Viewer had been rebuilt. It sent only the `video` multipart part, while the new route initially required `width`, `height`, and `duration`.
- Fresh FormData was verified to expose all fields correctly through `request.file().fields`; the parser was not dropping them.
- The server now derives MP4 metadata from the streamed temporary file whenever fields are missing or invalid, so already-open tabs remain compatible without buffering the video in memory.

## Verification

- [x] Fastify isolation showed new FormData fields arrive as `width=3072`, `height=1920`, `duration=22.933333`.
- [x] Missing-metadata MP4 regression test passes.
- [x] Related contract/API/client tests: 80 passed.
- [x] `npm run typecheck`
- [x] `npm run build`
- [x] Deployed Viewer is healthy.
- [x] Exact file `CVE-2018-17246.mp4` auto-parses as `3072x1920`, duration `22.934s` with no upstream upload or group message.

## Guardrails

- Keep MP4, <100 MiB, and <5 minute product constraints.
- Preserve streaming upload and the official Weibo multimedia protocol.
- Do not send another group message during parser verification.
- Do not include unrelated DB changes or generated files.

# Bug: diagnose and fix Weibo video upload response

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

Reproduce the failed video send to the `tt` group with a local Kooha video, identify the exact Weibo upload response, and make video sending complete successfully.

## Evidence

- Viewer logs at 09:29:39 and 09:30:00 show `屏幕录像_20250624_093054.webm` was parsed successfully at 619,006 bytes.
- The upload preflight returned a `fileToken`; failure occurred only after `uploadx.json`, where the current client expected a top-level `fid`.
- A later 2,258,637-byte MP4 failed at the same point, ruling out WebM and file size as the primary cause.

## Steps

1. [x] Build a one-shot local reproduction using a small video under `/home/chnut/视频/Kooha/` and the real `tt` account/group scope.
2. [x] Capture only the shape and non-secret error fields of the Weibo upload response.
3. [x] Add a regression test for the observed response/parameter requirement.
4. [x] Apply the smallest upload protocol fix and send one test video successfully.
5. [x] Run targeted tests, typecheck, build, and remove temporary instrumentation.

## Verification

- [x] `npx tsx --test src/viewer/services/weibo/client.test.ts src/viewer/contracts/contracts.test.ts src/viewer/routes/api.test.ts` (79 passed)
- [x] `npm run typecheck`
- [x] `npm run build`
- [x] Real multimedia upload returned fid `5329338990072309`
- [x] Real `tt` group send returned message ID `5329339100956820`

## Root cause

- The failed WebM and MP4 requests used the ordinary attachment API (`fileplatform/init.json` + multipart `uploadx.json`) while marking the attachment as video.
- Weibo's official chat client recognizes only MP4 video and uses `2/multimedia/init.json` plus raw chunks sent to `up.video.weibocdn.com/2/multimedia/upload.json` with `X-Up-Auth`, whole-file MD5, and per-chunk MD5.
- Playwright against the authenticated Weibo WebChat confirmed the exact production protocol. A 2,258,637-byte Kooha MP4 then uploaded successfully as fid `5329338990072309` and was sent to `tt` as message `5329339100956820`.

## Guardrails

- Never print or persist cookies, file tokens, or authorization headers.
- Send only one successful test message to the explicitly requested `tt` group.
- Preserve the 500 MB multipart limit and streaming temporary-file behavior.
- Do not modify or commit unrelated existing DB changes or generated PDF files.

# Fix: centralize video/PDF routes and make video uploads valid

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

Restore the contract-owned HTTP route invariant for video sending and AI-job PDF export. Ensure video upload requests use a supported wire format with one effective upload limit, and make the route contract architecture test pass again.

## Background

- `src/viewer/contracts/contracts.test.ts:56-93` forbids production route adapters from calling `app.get/post/...`, redeclaring literal paths, or casting request wire values.
- `src/viewer/routes/v1.ts:622` currently declares video POST directly and projects it across browser/external boundaries without a contract.
- `frontend/src/api/messages.ts:74` sends multipart `FormData`, but Viewer does not register a multipart parser; `src/services/viewer-service.ts:37` also caps all bodies at 35 MB while UI/handler claim 200 MB.
- `src/viewer/routes/admin.ts:197` directly declares the PDF export route, so it is absent from `adminContracts` and central uniqueness checks.

## Implementation steps

1. [x] Add `sendGroupVideoContract` beside text/image contracts and include it in the v1 contract manifest.
2. [x] Register `@fastify/multipart` and keep video uploads as multipart streams; enforce a 500 MB file limit without base64 expansion.
3. [x] Register video through `registerContractRoute(resolveQueryRouteContract(...))`; remove path construction and request casts from `routes/v1.ts`.
4. [x] Add `exportAdminAiAnalysisJobPdfContract` to `contracts/admin.ts`, include it in `adminContracts`, and register through `registerContractRoute`.
5. [x] Keep frontend multipart upload and update the matching 500 MB limit/error copy.
6. [x] Run route contract tests, relevant route tests, frontend/server typecheck, and build.

## Guardrails

- Keep text/image send behavior and existing `/api/v1` + `/api/ui` dual-boundary projection unchanged.
- Keep PDF export owner-scoped and hidden from external OpenAPI.
- Do not weaken `contracts.test.ts`; remove the violations instead.
- Do not include unrelated existing DB/message changes in the commit.

## Verification

- [x] `npx tsx --test src/viewer/contracts/contracts.test.ts`
- [x] `npx tsx --test src/viewer/routes/api.test.ts`
- [x] `npm run typecheck`
- [x] `npm run build`

# Feature: parse and send Weibo emoji + send video

**Date:** 2026-08-07 · **Branch:** `dev`

## Goal

1. Display Weibo bracket-style emoji (`[打call]`, `[doge]`, `[笑cry]`) as Unicode emoji in the viewer
2. Add emoji picker to Composer for inserting emoji codes into text
3. Add video file upload + send support to Composer

## Background

- `frontend/src/viewer/MessageItem.vue:163-170` renders message content as plain text with `pre-wrap`; `[打call]` shows as literal brackets
- `frontend/src/viewer/Composer.vue` only supports text and image; no emoji or video
- Weibo text messages with `media_type=0` can contain `[emoji_code]` which Weibo converts to emoji
- Animated stickers (`media_type=15`) have `pids` in `raw_json` for image URLs
- Backend send API: `src/viewer/services/weibo/client.ts` only implements text (`media_type=0`) and image (`media_type=1`)
- Upload endpoint: `src/weibo/urls.ts:95` `uploadFileUrl()` -> `/webim/uploadx.json`

## Implementation steps

### 1. Emoji parsing and display

- [ ] Create `frontend/src/utils/weibo-emoji.ts` with mapping of ~100 common Weibo emoji codes -> Unicode
- [ ] Add `parseWeiboEmoji(text)` that replaces `[code]` with Unicode, leaves unknown codes as-is
- [ ] Integrate into `MessageItem.vue` `contentSegments` pipeline

### 2. Emoji picker in Composer

- [ ] Add emoji button + popover to `Composer.vue`
- [ ] Show grid of common Weibo emoji
- [ ] Insert `[code]` into textarea on click

### 3. Video sending

- [ ] Add video file input to `Composer.vue`
- [ ] Add backend route `POST /api/ui/accounts/:id/groups/:id/messages/video`
- [ ] Implement `uploadGroupVideo` + `sendGroupVideoMessage` in `src/viewer/services/weibo/client.ts`
- [ ] Send with `media_type=10`

## Verification

- [ ] Messages with `[打call]` display emoji in viewer
- [ ] Composer emoji picker inserts codes
- [ ] Video file can be selected, uploaded, and sent

用户消息被撤回后, 回撤信封 (type 344 / sub_type 101 / "撤回了一条消息") 覆盖原行时不再把该行标记为系统消息; 已入库的混合行 (`message_type=321` 等 + `is_system=1`) 修复回 `user_message`。

## Background

- `src/db/repo/messages.ts:274-311` `upsertMessage` 在 `incomingPreservesExistingContent` (回撤信封覆盖已有真实正文) 时保留 `content/messageType/subType/mediaType`, 但 `isSystem` 与 `messageKind` 无条件取 `excluded.is_system`/`excluded.message_kind` —— 而 classifier 按规范把回撤信封判为 `system_notice`, 于是产生"用户正文 + 系统标记"的混合行, viewer 显示为"系统提示"。
- 线上实例: `messages` 表 `5328578564853040` (安克充电宝) `raw_json.type=344, sub_type=101, content="一团意大利面 撤回了一条消息"`, 存储行 `message_type=321, is_system=1, is_recalled=1`; 同文本下一条 `5328578631699692` 为正常 `user_message`。全库共 5 条此类混合行。
- `src/db.test.ts:260-306` 已有回撤保留正文的测试, 但未断言 `isSystem`。

## Implementation steps

1. [x] `src/db/repo/messages.ts`: `isSystem`/`messageKind` 改为 `CASE WHEN incomingPreservesExistingContent THEN messages.<col> ELSE excluded.<col> END`, 并用解析后的值参与 `setWhere` 比较, 保证重复回撤信封仍幂等。
2. [x] `src/db.test.ts` 回归断言: 回撤信封到达后 `isSystem=0`、`messageKind='user_message'` 保持不变, `isRecalled=1`。
3. [x] 修复线上 5 条混合行: `UPDATE messages SET is_system=0, message_kind='user_message' WHERE is_recalled=1 AND is_system=1 AND (message_type IS NULL OR message_type <> 344)` → UPDATE 5。
4. [x] `npm test` 相关用例 + `npm run typecheck`。

## Guardrails

- 真实回撤占位行 (`message_type=344` 且无原正文) 仍保持 `system_notice`, 不动。
- 生命周期/安全提醒的 isSystem 判定逻辑不变。
- 撤回消息仍按原设计在 `MessageItem.vue:86` 右下角显示"已撤回"。

## Verification

- [x] `npx tsx --test src/db.test.ts`：107/107 通过（含新增回归断言）。
- [x] `npx tsx --test src/weibo/persist.test.ts src/weibo/normalizer.test.ts src/weibo/classifier.test.ts src/weibo/message-types.test.ts`：42/42 通过。
- [x] `npm run typecheck`：通过。

# Feature: reorder viewer accounts

**Date:** 2026-08-04 · **Branch:** `dev`

## Goal

让首页左侧账号栏像群组栏一样支持拖放排序，并把排序保存到数据库，刷新页面后仍保持用户选择的顺序。

## Background

- `frontend/src/viewer/AccountRail.vue:1-45` 已渲染账号列表，但目前只有点击切换和收起/展开。
- `frontend/src/viewer/GroupColumn.vue:1-52` 已提供拖放、位置提示和 `reorder` 事件，可作为账号交互参考。
- `src/db/repo/groups.ts:174-196`、`src/viewer/routes/accounts.ts:290-298` 已有群组排序持久化模式；账号列表需要独立的 `display_order` 和 owner-scoped API。

## Implementation steps

1. [x] 为 `accounts` 增加 `display_order` 字段、索引和迁移初始值。
2. [x] 让账号查询和分页游标按保存顺序稳定排序，并在共享 API 类型中返回顺序字段。
3. [x] 增加 owner-scoped `PATCH /api/admin/accounts/order` 排序接口，并拒绝过期或不完整的账号列表。
4. [x] 在账号栏实现拖动、放置位置提示、乐观更新和失败回滚。
5. [x] 补充数据库、API 和 Playwright 回归测试。
6. [x] 运行完整测试、typecheck、build、db check 和 diff check。

## Guardrails

- 排序接口只能更新当前登录用户拥有的账号，不能通过请求体改动其他用户账号。
- 未排序的新账号排在已保存顺序之后；拖动后一次保存当前账号列表的完整顺序。
- 保留账号选择、在线状态和群组选择逻辑，不因排序触发不必要的数据刷新。

## Design decisions

- 账号顺序按 owner 维度持久化；活动账号列表使用 `display_order ASC NULLS LAST`，账号 ID 作为稳定 tie-breaker。
- 前端拖动采用与群组相同的原生 Drag and Drop 交互；保存失败时恢复拖动前快照。
- 排序请求必须覆盖当前 owner 的全部活动账号，避免陈旧请求留下重复顺序；不改变归档账号的顺序。

## Verification

- `npm test`：765/765 通过。
- `npm run typecheck`：通过。
- `npm run build`：通过。
- `npm run db:check`：通过。
- `npx playwright test frontend/e2e/viewer.spec.ts -g "reorders accounts"`：通过。

# Fix: distinguish ordinary messages from system notices

**Date:** 2026-08-04 · **Branch:** `dev`

## Goal

避免仅凭微博数字 `type/sub_type` 把普通消息、红包或复用编码的正文显示成“系统提示”；只有 payload 明确表达撤回、生命周期或粉丝群安全提醒时才分类为系统消息。

## Background

- `src/weibo/message-types.ts:70-110` 与 `src/weibo/classifier.ts:40-75` 原先把部分数字编码直接当作系统消息。
- `frontend/src/utils/message-types.ts:1-25` 还会绕过后端分类，仅凭编码展示系统标签。
- `src/weibo/message-types.test.ts:1-45` 已覆盖枚举，但缺少普通消息复用系统编码的回归断言。

## Implementation steps

1. [x] 让共享消息描述器依据正文、模板和发送者 payload 判断系统语义，保留未知编码的普通消息降级路径。
2. [x] 让后端分类器和前端消息类别只信任共享分类结果，保留必要的粉丝群安全提醒兼容路径。
3. [x] 增加普通 `type=322/344`、红包 `sub_type=101` 和真实生命周期通知回归测试。

## Guardrails

- `type=322/344` 是提示编码，不是无条件的系统消息白名单。
- `sub_type=101` 在不同 payload 中可能代表安全提醒、撤回占位或普通红包，必须结合上下文。
- 不丢弃未知消息类型或原始 payload。

## Design decisions

- 数字 `type/sub_type` 只作为提示；系统语义由正文、模板、发送者和媒体 payload 共同确认。
- 前后端共享 `describeWeiboMessage` 的 `isSystem` 结果，未知编码继续沿 fallback 渲染路径保存和显示。

## Verification

- 消息分类定向测试：9/9 通过。
- `npm test`：765/765 通过。

# Feature: Weibo message-type enums and rich renderers

**Date:** 2026-08-04 · **Branch:** `dev`

## Goal

集中定义微博群聊 `type/sub_type/media_type` 编码，完整保留未知编码，并为
系统通知、图片、动画表情、文件、音频、视频、链接、红包、微博状态、位置、
卡片和转发消息提供对应的归一化附件或可读降级展示。

## Background

- `src/types.ts:47` 是前后端共享 wire-format 边界，适合放置不会拒绝未知值的
  数字枚举和语义类别。
- `src/weibo/normalizer.ts:67` 已统一处理 `fids/pids/pic_infos/url_objects`，但
  之前只为图片、文件和部分视频提供专用附件；`src/weibo/classifier.ts` 对
  `type=322/344` 生命周期消息也没有集中编码。
- `frontend/src/viewer/AssetRenderer.vue:1` 是现有媒体渲染入口，API 已返回
  `messageType/subType/mediaType` 和 `message_assets`，无需新增数据库字段。

## Implementation steps

1. [x] 在共享类型模块定义已观测的消息/媒体枚举，并集中处理未知编码。
2. [x] 扩展系统消息分类、附件提取和 fid 媒体识别，保留完整 `rawJson`。
3. [x] 扩展 Viewer 的系统通知、音频/视频播放器和特殊消息卡片。
4. [x] 补充枚举、归一化和附件提取回归测试。
5. [x] 运行完整测试、类型检查和生产构建。

## Guardrails

- 枚举是已观测值的描述，不作为拒绝未知微博 payload 的白名单。
- 不改变现有数据库字段；新消息类别通过现有 `rawJson` 和 `message_assets` 保存。
- 未知或缺少媒体地址的消息显示可读占位，不伪造媒体内容。

## Design decisions

- 已观测的数字值集中在共享常量中，媒体类别再通过共享 lookup 映射，避免
  前后端分别维护一套数字含义；未来未知值继续进入 shape-based/fallback 路径。
- `type=322/344` 只有在 payload 明确表达撤回或生命周期语义时才归为系统通知；已知 `sub_type=101`
  在共享描述器中标记为可复用编码，现有分类器结合微博系统发送者信息识别安全提醒；语音、位置、卡片和转发优先依据 payload
  字段推断，紧凑的顶层媒体 URL 也会被扫描。
- 顶层或嵌套语音 fid 保留为 canonical `fid`，用共享内部 marker 临时识别为
  音频，并继续进入原有 metadata 修复队列；直链语音才使用 typed audio asset。

## Verification

- `npm test`：759/759 通过。
- `npm run typecheck`：通过。
- `npm run build`：通过。

---

# Feature: OpenCode Go multi-protocol LLM provider

**Date:** 2026-08-08 · **Branch:** `dev`

## Goal

让后台 AI 分析真正适配 OpenCode Go 官方文档列出的三类接口，而不是把所有模型都发到 OpenAI Chat Completions。

## Background

- `src/llm/chat-client.ts:482-716` 原先只有 Chat Completions 的请求、工具循环和响应解析；OpenCode Go 官方文档把模型分到 `/chat/completions`、`/responses` 和 Anthropic-compatible `/messages` 三种协议。
- `src/config.ts:63-142` 是 provider/bootstrap 配置边界；`src/viewer/routes/ai.ts:88-149` 从数据库 profile 解析 Viewer 实际使用的 provider、model 和 effort。
- `frontend/src/admin/LlmSettings.vue:176-218` 的模型读取和连接测试必须把 provider 传到后端，否则管理端测试会错误地落到 Chat Completions。
- `src/db/repo/messages.ts:262-280` 与 `scripts/backfill-quotes.ts:149-235` 还需要保持引用回填和媒体占位符清理的历史数据契约，不让本次 provider 改动掩盖已有引用数据缺口。

## Implementation

- [x] 保留 `https://opencode.ai/zen/go/v1` 作为 provider service base URL，并从 `/models` 读取当前模型列表。
- [x] 将 Chat Completions、Responses 和 Anthropic-compatible Messages 作为显式 profile protocol 保存；运行时配置必须提供 `llm.protocol`/`LLM_PROTOCOL`，不再按 provider/model 猜协议；数据库 bootstrap 预设保留 OpenAI/DeepSeek V4 Flash/Pro 的 Responses 默认及其它 provider 的 Chat Completions 默认。
- [x] 支持可选 `llm.effort`/`LLM_EFFORT`（`low`、`medium`、`high`），仅向 Responses 模型发送 `reasoning.effort`。
- [x] 统一转换系统消息、工具调用、工具结果和文本响应；向 API 发送模型 ID 时移除可选的 `opencode-go/` 配置前缀。
- [x] 管理端的模型读取、连接测试和 Viewer AI 分析都传递 provider 与显式 protocol；模型名不再隐式选择请求协议。
- [x] 将 `gpt-5.6-luna` 识别为推理模型，使用更大的分析输出预算，避免高 effort 时预算被思考过程耗尽。
- [x] 重新抓取时清除媒体占位符上遗留的错误 `messageId`，并让历史回填使用同一清理规则。
- [x] 覆盖三类请求/响应、工具循环、密钥头和模型路由回归测试，并更新使用说明。

## Design decisions / guardrails

- 所有 provider profile 都必须显式选择 Chat Completions、Responses 或 Anthropic Messages；模型名不再触发 transport 猜测。发送前只移除可选 OpenCode 配置前缀，不改写模型 ID 的其它部分。
- `/chat/completions` 和 `/responses` 使用 Bearer；Anthropic-compatible `/messages` 使用 `x-api-key` 与 `anthropic-version`，请求体分别遵循对应协议。`effort` 只写入 Responses 的 `reasoning.effort`。
- `llm.effort` 是服务配置/YAML/环境变量设置，数据库中保存的 provider profile 不复制 API key 或 effort；未设置时交给 provider 默认值。
- 媒体占位符（`图片`、`文件`、`视频`、`链接`、`微博`、`表情`、`动画表情`）不产生可导航来源；回填只在同账号/群组、前序时间和确定发送者约束下链接文本引用。
- 历史回填只更新 `messages.quote` 与 `updated_at`，并以旧 JSON 的 `IS NOT DISTINCT FROM` 条件防止覆盖并发采集。

## Source

- OpenCode Go 官方文档：<https://opencode.ai/docs/go/>

## Verification

- [x] OpenCode Go/config/LLM 路由 focused tests：全部通过。
- [x] 引用持久化回归（包括 5329372853833261、5329373655474464、嵌套发送者、媒体清理）：全部通过。
- [x] `npm run typecheck`、`npm run build`、`npm run db:check`、`git diff --check`：通过。
- [x] 完整后端测试：815 项通过、1 项失败；唯一失败是既有 `viewer/Composer.vue` i18n guard。
- [x] 运行生产库历史引用回填并核验用户报告消息：扫描 77,447 条候选，更新 35,170 行，建立 26,591 个链接；`5255825947109934`、`5329373655474464` 和 `5255731663080914` 的引用链已核验，媒体占位符残留根链接为 0，直接指向已删除来源的链接为 0。

---

# Feature: configurable AI group-message summaries

**Date:** 2026-08-02 · **Branch:** `dev`

## Goal

新增持久化的群聊 AI 总结定时任务。默认可创建“每天 00:10（应用时区）总结前一天群发言”的任务；用户可在管理界面按账号/群、执行时间、时区和总结提示词创建、启停、编辑和删除任务，并查看每次生成的 AI 总结。

## Background

- `src/viewer/routes/ai.ts:138` 与 `src/viewer/services/ai-analysis-submission.ts:59` 已有所有权隔离、消息采样、LLM 调用和持久化 AI 分析任务，定时总结应复用这些边界而非另建一套 LLM 管道。
- `src/db/repo/ai-analysis-jobs.ts:127` 已有 summary job 的幂等、队列限制和状态持久化，但尚无“何时自动创建 job”的 durable schedule。
- `src/app/viewer.ts:4` 是当前部署中始终运行的 Viewer 入口；调度器需可在重启后 catch up，且不能因多个 Viewer 实例重复生成同一日任务。
- `frontend/src/viewer/AiPanel.vue:269` 已经按当前账号/群展示 AI 操作，适合作为定时总结任务的配置入口；`frontend/src/admin/LlmSettings.vue:20` 管理提供商配置。
- OpenCode Go 官方文档列出共享 service base URL
  `https://opencode.ai/zen/go/v1`、模型列表 `/models`，以及按模型分流的
  `/chat/completions`、`/responses` 和 Anthropic `/messages`；模板默认选用
  `deepseek-v4-flash`，不能把非 Chat Completions 模型伪装成该协议。

## Implementation steps

1. [x] 定义 schedule 的领域模型和数据库迁移：owner、账号/群、启用状态、IANA 时区、每日 HH:mm、可选提示词、上次成功/尝试的逻辑日期；用唯一约束和事务锁保证同一 schedule/date 不会重复入队。
2. [x] 抽取现有 AI summary job 的可复用提交/执行服务，新增单实例/多实例安全的 scheduler：按任务本地日期计算到期窗口，默认 `00:10` 生成前一天的 summary job，服务重启后补跑遗漏日期，并遵循 LLM/用户队列限制。
3. [x] 增加 owner-scoped REST contract/routes：列出、创建、更新、删除、启停和手动触发 schedule；所有输入严格校验，默认时间为 `00:10`，日期范围始终为任务运行日的前一个本地自然日。
4. [x] 增加管理 UI：选择已同步群、配置时间/时区/提示词、管理任务和最近结果，明确展示默认“每日 00:10 总结前一天”。
5. [x] 将 OpenCode Go 增加为 LLM provider 模板，预填 service base URL 和默认模型；由模型选择对应协议，覆盖保存、模型读取、连接测试和前端选择。
6. [x] 覆盖时区/跨日、幂等、重启补跑、禁用、所有权和 API/UI 回归；运行 typecheck、相关测试、完整测试、build、db check 和 diff check。
7. [x] 按 `code-review` skill 对改动做 Standards/Spec 复核，修复确定问题并提交任务相关文件。

## Design decisions / guardrails

- “每天 00:10”解释为 schedule 自己的 IANA 时区中的本地时间；创建时若未指定则使用应用配置时区。默认日期范围是前一个完整本地自然日，不使用滚动 24 小时。
- 调度只创建既有 `summary` job，不把 LLM key 或输出复制进 schedule；所有 summary 输出继续走现有 owner-scoped job 权限模型。
- 任务触发是 durable 的：数据库记录逻辑日期，事务/advisory lock 防止多实例、重试或 restart 产生重复总结。
- 未配置或禁用 LLM 时不伪造成功；保持任务待下次正常 tick 重试并记录可观察状态。任务绝不跨账号、跨群或跨用户读取消息。
- 保留当前手动 AI 总结和问答 API 合同；新接口与表为 additive。不要修改用户的 PDF、PNG、示例配置或不相关的已有工作区变更。

## Verification

- Public test seams (inferred from the requested user workflow): (1) browser-session schedule API for create/list/edit/enable/delete, (2) scheduler service boundary that turns a due local execution time into exactly one owner-scoped AI job, and (3) the Viewer AI panel's schedule controls. Time is injected at the scheduler boundary and the existing test database is used rather than mocking repositories.
- [x] repo/service unit tests for schedule due calculation, dedupe and catch-up.
- [x] route and ownership tests.
- [x] frontend component/API tests or Playwright regression where appropriate.
- [x] `npm run typecheck`
- [x] focused tests and `npm test`
- [x] `npm run build`
- [x] `npm run db:check`
- [x] `git diff --check`

---

# Fix: high-priority MCP/AI review findings

**Date:** 2026-08-01 · **Branch:** `dev`

## Goal

修复审查中标记为高优先级的 AI/MCP 可靠性和资源安全问题，保持现有
Viewer/MCP 合同和用户工作区改动不变，并用回归测试证明分页、任务提交和
LLM 出站请求在异常条件下仍有明确边界。

## Background

- `src/viewer/services/ai-search-tool.ts:224` 解码游标时丢弃语义排序字段，导致
  semantic/hybrid 第二页无法复现上一页的排序上下文。
- `src/semantic-search/service.ts:406` 只在有限候选集内判断 `hasMore`，而内置
  AI 工具 `src/viewer/services/ai-search-tool.ts:313` 丢弃执行元数据并固定声明
  chronological ordering，可能把候选集误报为完整归档。
- `src/viewer/routes/ai.ts:217` 在限流/并发闸门前加载、统计并采样会话，POST
  可重复创建大量排队任务；`src/db/repo/ai-analysis-jobs.ts:82` 没有每用户
  队列上限或重复任务约束。
- `src/llm/chat-client.ts:110,263` 的模型列表和聊天请求没有超时或响应体上限，
  provider 卡住或返回超大 body 会长期占用 AI 任务资源。

## Implementation steps

1. [x] 扩展并严格校验 semantic/hybrid cursor，保持 relevance、searchMode、
       embeddingModel 和查询范围完整；为候选集截断增加明确的执行元数据。
2. [x] 让 AI 搜索工具透传执行元数据并声明真实排序/完整性；补充 semantic、
       hybrid fallback 和跨页回归测试。
3. [x] 将 AI 提交阶段的限流、每用户排队/运行上限和相同请求去重前置到昂贵的
       `loadConversation()` 之前，并保证 worker 在取得并发槽前不扫描完整会话。
4. [x] 为模型列表、聊天 completion 和连接测试共享 bounded fetch：增加可配置
       超时、响应体大小限制，并把超时/超大响应映射为稳定的 provider 错误。
5. [x] 运行 focused tests、typecheck、完整测试、build、diff-check，按
       `code-review` skill 做独立复核后提交当前分支。
6. [x] 优化 AiPanel 的 queued/running/succeeded/failed 反馈、任务复用提示、
       轮询失败重查、终态失败重试和无障碍状态播报，并补充 Playwright 回归场景。
7. [x] 优化大模型配置的模型下拉选择、已保存 API Key 脱敏提示与服务端复用，
       修复 `common.delete`，并以稳定 errorCode 持久化异步任务失败原因。

## Design decisions / guardrails

- semantic/hybrid 仍是 bounded discovery result；只有 lexical chronological
  分页可被声明为可继续的完整归档。候选集耗尽不等同于全量归档耗尽。
- 游标采用不透明 token，但解码必须拒绝缺字段、越界数字、模式/模型/范围不匹配，
  避免静默从第一页重启或跨查询复用。
- 任务限制使用数据库查询而非仅进程内集合，避免多请求/多实例绕过；去重只复用
  相同 owner、账号、群组、日期、类型和问题的 queued/running job；队列满时在
  消息计数前快速拒绝，跨实例仅允许超过 stale threshold 的 running job 重排队。
- 不改变现有用户可见 API 合同之外的业务语义；候选集完整性元数据沿已有
  search execution contract 以 additive 字段对外暴露，AI 分析任务的复用标记
  也以 additive 字段返回；资源上限和错误码保持稳定、可测试。
- 不使用破坏性 git 操作，不覆盖工作区已有用户修改。

## Verification

- [x] semantic/hybrid cursor round-trip and invalid cursor tests.
- [x] AI tool metadata/order/completeness tests.
- [x] AI submit rate/concurrency/duplicate/queue-limit tests.
- [x] LLM timeout/response-limit tests for chat and model listing.
- [x] `npm run typecheck`
- [ ] `npm test` — 当前 sandbox 中整套测试同时初始化数据库时触发 PostgreSQL 连接 `EPERM`；逐文件/关键回归测试通过。
- [x] `npm run build`
- [x] `npm run test:frontend`（62 passed）
- [x] `npm run db:check`
- [x] `git diff --check`

# Fix: eight AI quality improvements

**Date:** 2026-08-01 · **Branch:** `dev`

## Implementation steps

1. [x] ① Built-in search tool: support semantic/hybrid by routing through
       `context.semanticSearch.searchMessages` when a `query` is present; keep
       lexical for sender-only/date-only.
2. [x] ② Tool-round exhaustion: return last assistant content (or a bounded
       "partial evidence" notice) instead of throwing; the model gets to answer
       with whatever evidence it has.
3. [x] ③ Ask fast path: when `chunks.length > 1` but the question looks simple
       (sender + date), skip map-reduce and pass a bounded raw transcript directly.
4. [x] ④ Citation validation: collect known messageIds from transcript + tool
       results; strip unknown [messageId] citations from final content.
5. [x] ⑤ Reasoning-model detection by model name pattern; raise map/maxOutput
       budgets for reasoning models instead of blind retry-doubling.
6. [x] ⑥ Job-level soft retry: retry once on transient provider errors before
       failing the job.
7. [x] ⑦ Merge the duplicated range-guidance text between tool description and
       ask prompt.
8. [x] ⑧ AiPanel: map server error codes to friendly i18n messages; add retry
       suggestion on failure.
9. [x] typecheck, test (682 backend + 60 frontend), build, diff-check.

# Fix: natural-language relative ranges and reasoning-model empty replies

**Date:** 2026-08-01 · **Branch:** `dev`

## Goal

On the latest `dev` commit, questions like "总结五天内用户tombkeeper发言" or
"总结七天前的群内发言" either fail with `LLM provider returned an empty chat
message` / `LLM provider exceeded the maximum tool-calling rounds`, or search
only the selected single day. Restore the `04a579f` behavior where the built-in
assistant resolves the natural-language range and the sender, searches the
group archive, and answers with evidence.

## Background (file:line anchors)

- The active provider is a reasoning model (`deepseek-v4-flash`); its replies
  carry `reasoning_content` and can consume the whole `max_tokens` budget in
  reasoning, then return `content: ""`, `finish_reason: "length"` with no
  `tool_calls` — `src/llm/chat-client.ts:264-266` turns that into a hard error.
- Reproduced live: map-phase digest calls with `max_tokens=800`
  (`src/llm/conversation.ts:460`, default/cap 800) returned
  `{"finish_reason":"length","content":"","reasoning_tokens":800}`.
- "五天内" / "七天前" are not recognized by
  `src/viewer/services/ai-question-range.ts:21-29` (only 今天/昨天/前天,
  explicit dates, and fail-closed ambiguous periods), so the search tool is
  created in `model-resolved` mode with no server-approved range
  (`src/viewer/routes/ai.ts:238-246`). The model then either loops tool calls
  (rounds guard at `src/llm/chat-client.ts:186`) or defaults to the selected
  single day (`src/viewer/services/ai-search-tool.ts:186-193`).

## Implementation steps

1. [x] Extend `resolveQuestionHistoryRange` to approve "N天内" (window of N
       calendar days ending at the reference day) and "N天前" (the single calendar
       day N days before the reference day), N in Arabic digits or Chinese numerals
       (一–三十一, 两), capped at 31; keep genuinely ambiguous phrases fail-closed.
2. [x] Harden `OpenAiChatClient.request` against reasoning-budget exhaustion:
       when the provider returns empty content with no tool calls, retry (max 3
       attempts total) doubling `max_tokens`, then throw the existing error.
3. [x] Raise the map-phase digest budget default/cap from 800 to 2000 tokens so
       reasoning models finish digests on the first attempt.
4. [x] Move all natural-language time expressions (最近/近期/前几天/上次/那天/
       之前/上周/本月/今年… and their English equivalents) from fail-closed to
       model-resolved, and strengthen the ask prompt + tool description so a
       question that names a time range forces the model to fill paired from/to
       dates computed from the displayed range end (user decision: let the AI
       decide; it must ask for a concrete date rather than guess for anaphoric
       phrases like 上次/那天). Only invalid explicit dates stay fail-closed.
5. [x] Unit + route regressions: "总结五天内用户tombkeeper发言" approves
       2026-07-28..2026-08-01 and the tool result covers the window;
       "总结七天前的群内发言" approves 2026-07-25; "总结最近几天用户tombkeeper的发言"
       exposes paired dates for model resolution; invalid explicit dates stay
       fail-closed; empty-reply retry tests.
6. [x] Drop noise greetings (早/早上好/晚安/hello/你好) and pure symbol/emoji
       messages from the AI transcript evidence; keep counts and the truncation
       flag honest so dropping noise is not reported as incomplete evidence.
7. [x] `npm run typecheck`, `npm test`, `npm run build`, `git diff --check`.

## Design decisions

- Approved "N天内" range is `[referenceDay - (N-1), referenceDay]` (inclusive,
  calendar-day arithmetic in the configured timezone, consistent with the
  昨天/前天 resolution).
- "N天前" resolves to the exact single day `referenceDay - N`, so
  "七天前的群内发言" summarizes only that day.
- The retry lives inside `request()` so both `complete` and `completeWithTools`
  rounds benefit; it never re-executes a tool because tool results are appended
  only after a non-empty round returns.
- Chinese numeral parsing supports 一–十, 两, 十一–十九, 二十–三十一; anything
  outside the bounded set (e.g. 三十二天前, 每天) stays model-resolved or
  fail-closed rather than guessing.
- Recent-period and calendar-period phrases are model-resolved by user decision:
  the model chooses the window length and must emit paired from/to; live checks
  against deepseek-v4-flash confirmed the strengthened wording produces dated
  searches (`总结最近几天用户tombkeeper发言` → from=2026-07-29, to=2026-08-01;
  `总结上周tombkeeper发言` → 2026-07-25..2026-07-31; `总结上个月大家的发言` →
  2026-07-01..2026-07-31) instead of omitting dates, and anaphoric phrases
  (上次/之前) stay conservative rather than guessing a range.

## Guardrails

- Summary jobs keep the selected-range-only tool (`src/viewer/routes/ai.ts:238-240`
  unchanged); approved cross-day ranges apply only to `ask` jobs.
- No cross-account/group scope changes; ownership predicates untouched.
- Empty-response retry stays bounded (3 attempts, `max_tokens` capped at 32768) so a broken provider cannot loop forever.
- Do not touch the user's PDF/PNG/example/config files.

## Verification

- [x] Repro script against the live provider showed `finish_reason:length,
content:""` for `max_tokens=800` and a good final answer when the model had
      room; after the fix the same map call returns content.
- [x] `npm run typecheck`
- [x] `npm test`
- [x] `npm run build`
- [x] `git diff --check`

---

# Centralize Viewer REST contracts

**Date:** 2026-07-31 · **Branch:** `dev`

## Goal

Make every Viewer REST method/path, request/response JSON Schema, request wire
type and AI OpenAPI example discoverable from one domain-oriented Contract
layer, while leaving route files as thin HTTP adapters and preserving all
existing API behavior.

## Background

- AI response resources were partly centralized in the former
  `src/viewer/routes/v1-schemas.ts:1-292`, but request schemas and request types
  were embedded throughout `src/viewer/routes/v1.ts:38-223` and other routes.
- The former `src/viewer/openapi.ts:8-159` separately maintained
  operationId-to-example maps, so one API change required edits in unrelated
  files.
- Password lengths from `src/auth/password.ts:8-25` were repeated as numeric
  literals in auth and administrator-user routes.
- The former `src/viewer/routes/notify.ts:23-239` mixed transport declarations
  with notification rule intake and orchestration, obscuring the intended
  domain boundary.

## Plan

1. [x] Add `src/viewer/contracts/common.ts` and domain-specific Contract files.
2. [x] Move request types, method/path and request/response Schema out of every
       production route module; move v1 resources to `contracts/v1/resources.ts`.
3. [x] Define the 17 AI operations in `contracts/v1/routes.ts`, colocating
       operationId, OpenAPI parameter examples and success/error examples.
4. [x] Reduce `src/viewer/openapi.ts` to global security/error/document
       adaptation driven by the Contract registry.
5. [x] Add architecture tests for uniqueness, strict AI inputs, examples,
       password constants and thin route adapters; update `docs/CODE_MAP.md`.
6. [x] Run full verification, independent Standards/Spec review, repair findings
       and commit only the task-owned files.

## Design decisions

- Contract files are split by domain rather than collected into one large
  `contracts.ts`.
- HTTP shape/format/length constraints belong to Contract; notification rule
  combination rules stay in `src/notify/rule-intake.ts`; relational integrity
  stays in `src/db/schema.ts` and migrations.
- v1 Contract paths are relative because the same handlers are registered under
  `/api/v1` and hidden `/api/ui`; the registry expands both actual boundaries.
- AI operationId is supplied once to `defineAiRouteContract()`, which injects it
  into Fastify Schema and exposes it to OpenAPI/MCP tooling.
- Authentication username input Schema accepts uppercase because the domain
  normalizes before validation; normalized username and password limits remain
  exported domain constants.

## Guardrails

- Preserve exactly 17 AI-visible read operations, their URL/operationId,
  defaults, response envelopes, security boundary and MCP output.
- Do not introduce a new Schema library or duplicate notification/database
  invariants into the HTTP layer.
- Do not stage the user's `.dockerignore`, `docker-compose.yml`, reports,
  backups, scratchpad or `verify-range-*.json` files.

## Verification

- [x] Repeated `npm run typecheck` during migration.
- [x] Focused auth/application-user tests.
- [x] Focused REST/OpenAPI/MCP tests.
- [x] Contract architecture tests.
- [x] `npm test` — 618 passed.
- [x] `npm run test:frontend` — 60 passed.
- [x] `npm run typecheck` and `npm run build`.
- [x] `npm run db:check` and `npm run db:generate` — metadata current,
      no schema changes.
- [x] `git diff --check` and Standards/Spec review.

## Review result

- Standards review initially found duplicated runtime HTTP methods/prefixes,
  request types outside Contract, implicit wide notification bodies and a
  repeated notification-platform enum. These were repaired with
  `registerContractRoute()`, `resolveQueryRouteContract()`, Contract-owned wire
  types/body Schema and `NOTIFY_PLATFORMS`.
- Spec review initially found the same method drift risk plus the
  search-specific 503 example in the global OpenAPI adapter. The operation now
  owns its 503 metadata, and the final Standards and Spec reviews report no
  remaining findings.

---

# Restore natural-language history search for built-in AI

**Date:** 2026-08-01 · **Branch:** `dev`

## Goal

Restore the useful behavior from `04a579f` where a question such as
“总结一下昨天用户 tombkeeper 的发言” retrieves the previous local calendar
day, without removing the fail-closed group/range protections added in
`699b0f3`. The built-in Viewer assistant must translate supported natural
date expressions into a server-approved range and then use its bounded
`search_chat_messages` tool to retrieve evidence.

## Background

- `04a579f:src/viewer/services/ai-search-tool.ts` always advertised `from/to`,
  so the model could translate “昨天” from the prompt's displayed range and
  search `2026-07-31`.
- `src/viewer/routes/ai.ts:66-84` in `699b0f3` only recognizes literal
  `YYYY-MM-DD`; “昨天” therefore selects `selected-range` at `:256-258`.
- `src/viewer/services/ai-search-tool.ts:94-101` omits `from/to` in that mode
  and rejects model-supplied date fields, so correct model reasoning cannot
  reach the previous day's messages.
- `src/llm/conversation.ts:575` and the Viewer copy currently reinforce the
  ISO-only restriction.
- The built-in assistant already supports OpenAI-compatible function calling
  and queries the same owner-scoped archive as MCP. It does not need to spawn
  or loop through the external stdio MCP adapter to obtain this evidence.

## Design decisions

1. Resolve relative dates against the selected range's `to` calendar day, in
   the configured application timezone. This matches the context shown to the
   model and remains stable across queued-job retries and midnight crossings.
2. Support unambiguous day expressions (`今天/今日`, `昨天/昨日`, `前天`) plus
   explicit `YYYY-MM-DD`, `YYYY.M.D`, `YYYY/M/D`, and `YYYY年M月D日` forms.
   Normalize all approved values to `YYYY-MM-DD`; ambiguous periods such as
   “最近” or “上次” remain fail-closed.
3. Keep `ai-search-tool.ts` as the enforcement boundary: model `from/to` must
   be paired and, when the server resolved a date, remain inside that approved
   range. Other question phrasing may still use model-resolved dates within the
   same owned group, with bounded calls/page size/output; summaries never gain
   this cross-range capability.
4. Test through `/api/ui/ai/ask`, the user-visible seam. The exact reported
   phrase must result in a `2026-07-31` tool call and tombkeeper evidence when
   the selected day is `2026-08-01`.
5. Keep the external MCP adapter architecture unchanged. The built-in
   question tool exposes MCP-equivalent history-search capability directly in
   Viewer; broader use of every MCP catalog operation remains a separate
   product surface.

## Implementation steps

1. [x] Add a deterministic route regression reproducing the exact “昨天 +
       tombkeeper” failure and observe it fail on the latest commit.
2. [x] Add a small, timezone-safe natural-date resolver and wire its approved
       range into AI job submission/execution and the search-tool prompt.
3. [x] Cover month/year/leap-day boundaries and update Viewer guidance/docs.
4. [x] Run focused tests, typecheck, full backend/frontend verification, then
       perform Standards/Spec review and commit only this task's files.

## Guardrails

- Do not expose cross-range search to summary jobs or cross account/group
  boundaries; question history search remains bounded to two calls and 50 rows
  per page.
- Never let a relative expression cross group/account ownership boundaries.
- Use calendar-day arithmetic, not `epoch - 86400`, so DST dates remain valid.
- Preserve the user's commits `0cac465` and `afb6f64` and do not rewrite their
  configuration/example files.
- Do not broaden ambiguous phrases silently; explain when a date cannot be
  resolved.

## Verification

- [x] Exact `/api/ui/ai/ask` regression for “昨天tombkeeper发言总结”,
      including a provider call that omits `from/to` and relies on the approved
      server default.
- [x] Natural-date unit boundaries and an ambiguous-period route escape test.
- [x] `npm run typecheck`.
- [x] `npm test` — 671 passed.
- [x] `npm run build` and `npm run test:frontend` — 60 passed.
- [x] `npm run db:check` — 41 migrations, latest `0040_robust_magik`.
- [x] `git diff --check`.

---

# Fix: distinguish skipped images from failed downloads

## Goal

区分用户导出中的真正下载失败、URL 不允许和达到图片预算后主动跳过的资源。

## Findings

- 最近一次导出报告 115 个失败资源。
- 其中 108 个是 `image budget exceeded`，不是上游下载失败；ZIP 已保存约 201 MB 图片。
- 另外 7 个是 `img.t.sinajs.cn` 表情资源，被 asset proxy 的 host 白名单拒绝。
- `fid=5327430514116596` 在数据库有完整元数据，直接上游请求和应用 `proxyAsset` 均返回 200 JPEG。

## Implementation

- [x] 导出日志记录失败原因分类和样例 URL。
- [x] 移除用户导出图片累计预算，不再因为累计大小主动跳过图片。
- [x] Markdown 将真实下载失败显示为失败原因，不再混入预算跳过状态。
- [x] 为原因分类增加回归测试。

## Verification

- [x] 用户导出测试。
- [x] `npm run typecheck`。
- [x] `git diff --check`。

---

# Fix: filter persisted lifecycle/policy notices from user exports

## Goal

继续从指定用户 PDF/ZIP 导出中排除未被持久化分类为 `isSystem = 1` 的无意义系统文本，
包括“用户加入了群”和“群聊是网络公共空间”的微博群提示。

## Background

- 部分历史消息虽然内容明显是系统通知，但入库时 `isSystem` 仍为 0，导致仅按
  `messages.isSystem` 过滤不完整。
- 典型文本包括 `某人加入了群`、`某人退出了群`、`某人被移出群`，以及
  `尊敬的用户，群聊是网络公共空间...《微博私信群组使用规范》`。
- 过滤只作用于指定用户导出，不改变 Viewer 或通用表格导出。

## Implementation

- [x] 在 `listUserMessagesForExport` 增加内容级噪声通知过滤。
- [x] 增加生命周期通知和群规范提示的回归测试。
- [x] 新增 `scripts/backfill-system-notices.ts`，并对当前数据库执行历史回填。

## Verification

- [x] DB + 用户导出聚焦测试。
- [x] `npm run typecheck`。
- [x] `git diff --check`。

---

# Fix: reuse Viewer quote normalization in user exports

## Goal

不要在用户导出中重新猜测引用关系；直接复用网页 API 的 `compactMessages()` 和
`normalizeApiQuote()`，确保 Markdown/PDF 与网页使用同一份引用树。

## Implementation

- [x] 用户导出取数先经过 `compactMessages()`，兼容旧消息 envelope。
- [x] 引用树使用共享 `normalizeApiQuote()` 规范化。
- [x] 导出继续按 `sender -> nested.text` 语义输出 `>` / `>>` 层级。
- [x] 增加外层 sender 与多层引用回归测试。

## Verification

- [x] `npm run typecheck`。
- [x] 用户导出测试 10/10 通过。
- [x] `git diff --check`。

---

# Fix: retry transient image failures during user export

## Goal

避免导出图片因一次瞬时网络/上游错误直接显示“图片下载失败”，并保留失败原因便于排查。

## Implementation

- [x] 每张图片最多重试 3 次，采用递增退避。
- [x] 区分 HTTP 状态、代理错误和异常消息，并写入导出失败记录。
- [x] 增加“第一次失败、第二次成功”和最终失败的回归测试。

## Verification

- [x] 用户导出测试。
- [x] `npm run typecheck`。
- [x] `git diff --check`。

---

# Fix: preserve outer sender attribution in nested user-export quotes

## Goal

让多层引用导出与 Viewer 一致：外层 `sender` 表示其内层被引用内容的作者，
而不是把内层缺失 sender 回退成当前发言人。

## Implementation

- [x] 按引用树的 `sender -> nested.text` 语义生成 `>` / `>>` Markdown 和 PDF 行。
- [x] 保留已有 sender，只有缺失时才回查引用源或回退未知用户。
- [x] 增加外层 sender 与多层引用回归测试。

## Verification

- [x] `npm run typecheck`。
- [x] 用户导出测试 10/10 通过。
- [x] `git diff --check`。

## Review result

- Standards review found that omitting `from/to` after server approval still
  defaulted to the selected day. Approved ranges are now the execution default,
  and the exact route regression deliberately has the provider omit both fields.
- Spec review found that ambiguous phrases such as “最近几天” could still let
  the model invent a cross-range query. Unsupported/ambiguous expressions now
  keep the tool on the selected range, reject date arguments, and instruct the
  model to request a concrete date. Both reviewers report no remaining findings.

---

# Registered-user integrity and security hardening

**Date:** 2026-07-31 · **Branch:** `dev`

## Goal

Finish the UI/external-AI authentication split with enforceable database
ownership, hardened identity entry points and documentation that remains a
reliable first-read map for later code/API work.

## Plan

1. [x] Remove implicit bootstrap-owner writes and enforce account/message/job
       and notification channel ownership with PostgreSQL constraints.
2. [x] Add self-service password change, Session revocation/pruning, security
       audit, login/registration/改密 throttling and WebSocket Origin checks.
3. [x] Separate public AI account DTOs from management-only profile/config
       fields and keep OpenAPI examples consistent with the strict response schema.
4. [x] Add migration generation/metadata checks and a complete current schema
       snapshot.
5. [x] Update `CODE_MAP`, REST audit and changelog; run focused/full tests,
       typecheck, build and diff validation.

## Guardrails

- `/api/v1/*` remains Token-only and exposes exactly 17 read operations;
  `/api/ui/*`, `/api/admin/*` and `/ws` remain Browser-Session boundaries.
- Viewer never receives an AI Token, and AI Token calls never accept a browser
  Cookie as a credential.
- Administrator lifecycle authority does not grant ownership of another
  user's Weibo/notification resources.
- Preserve unrelated `.dockerignore`, collector logging, reports, backups,
  scratchpad and verification JSON changes.

## Verification

- [x] Focused auth/REST/OpenAPI/migration tests.
- [x] `npm run typecheck`.
- [x] `npm test` — 614 passed after all review fixes.
- [x] `npm run build`.
- [x] `npm run test:frontend` — 60 passed.
- [x] `npm run db:check` / `npm run db:generate`.
- [x] `git diff --check` and Standards/Spec review.

## Implementation notes

- Nginx remains the only trusted proxy hop. Authentication limits therefore
  use the actual address appended by Nginx rather than a client-prepended
  `X-Forwarded-For` value.
- Public account discovery deliberately omits container paths and worker keys;
  admin account management uses a separate `ManagedApiAccount` DTO.
- Migration `0033` has already been exercised from an empty database by every
  isolated integration schema and is present in the current running database;
  follow-up schema changes must use a later migration rather than rewriting it.
- Migration `0034` adds push-job claim tokens. Delivery and channel deletion
  share a transaction advisory lock so an archived channel cannot be sent
  through or have a cancelled job resurrected by an in-flight worker.

---

# Enable ordinary-user intranet registration by default

**Date:** 2026-07-30 · **Branch:** `dev`

## Goal

After the first administrator is created, keep the shared login page's ordinary
user registration path available in the supported intranet deployment without
requiring an extra environment override.

## Plan

1. [x] Change the application, active config, examples and Compose default for
       `registrationEnabled` / `REGISTRATION_ENABLED` to true.
2. [x] Add browser coverage for switching from login to registration and
       creating an ordinary `user` after bootstrap.
3. [x] Update README, REST audit, ADR and changelog while retaining an explicit
       `false` override for closed-registration deployments.
4. [x] Run verification and review.
5. [x] Commit the task hunk only, rebuild and probe live status.

## Guardrails

- The first user remains the only automatic administrator; later self-registered
  users always receive the `user` role.
- Operators can still set `REGISTRATION_ENABLED=false`, after which only an
  administrator can create users from `/admin/application-users`.
- Registration does not bypass owner scoping or change `/api/v1` Token auth.
- Preserve the user's collector logging Compose hunk as an uncommitted change.

## Verification

- [x] Config/auth focused tests
- [x] Ordinary-user registration Playwright test
- [x] `npm run typecheck` and `npm run build`
- [x] `npm test` — 600 passed
- [x] `npm run test:frontend` — 59 passed
- [x] `git diff --check` and standards/spec review
- [x] Task-scoped commit and rebuild; container reports
      `REGISTRATION_ENABLED=true`, `/api/auth/status` returns
      `{setupRequired:false, registrationEnabled:true}`, and the login page returns HTTP 200

## Implementation notes

- `loadConfig()` now defaults `registrationEnabled` to true, while both YAML/
  JSON config and `REGISTRATION_ENABLED=false` remain explicit opt-outs.
- Compose defaults `REGISTRATION_ENABLED` to true, so an administrator does not
  need to edit `.env` before another intranet user can select “没有账号？注册”.
- The registration route was already role-safe: bootstrap activates `admin`,
  while every later self-registration inserts role `user`. No authorization or
  ownership predicate changed in this task.

## Review result

- **Standards:** the setting keeps one source of truth in `AppConfig`, with
  Compose/examples/docs matching the runtime default and a focused config test.
- **Spec:** the ordinary-user registration control remains visible after admin
  bootstrap, submits username/password to the existing registration endpoint,
  and creates a regular user rather than another administrator.

---

# Intranet bootstrap without ADMIN_TOKEN

**Date:** 2026-07-30 · **Branch:** `dev`

## Goal

Remove `ADMIN_TOKEN`/`adminToken` from first-administrator registration and
Docker Compose. In the supported intranet deployment, the first successful
username/password registration becomes the administrator atomically.

## Plan

1. [x] Remove setup-token validation and configuration from the backend while
       retaining the bootstrap row lock and later-registration switch.
2. [x] Remove the setup-token field from the shared AuthGate, API client,
       localized copy and Playwright scenario.
3. [x] Remove `ADMIN_TOKEN` from Compose, active/example config and current
       architecture/API documentation without including unrelated Compose edits.
4. [x] Run focused/full verification and review.
5. [x] Create a task-scoped commit and rebuild Viewer/Nginx.

## Guardrails

- The database row lock remains the authority that chooses exactly one first
  administrator during concurrent registration attempts.
- `registrationEnabled=false` still closes self-registration after bootstrap;
  administrators can create later users from the registered-user form.
- `/api/v1` continues to require per-user `wg_ai_*` Bearer Tokens. Removing the
  bootstrap secret does not make AI or browser data APIs anonymous.
- Preserve the user's existing collector logging hunk in `docker-compose.yml`
  as an unstaged, uncommitted change.

## Verification

- [x] Auth repository/route focused tests — 12 passed, including concurrent bootstrap
- [x] First-admin frontend Playwright test
- [x] `npm run typecheck`
- [x] `npm test` — 600 passed
- [x] `npm run build`
- [x] `npm run test:frontend` — 58 passed
- [x] `git diff --check`
- [x] Standards/spec review found no unresolved issue
- [x] Task-scoped commit and Viewer/Nginx rebuild; container environment and
      mounted config both report Token absent, health/auth/setup-page probes return HTTP 200

## Implementation notes

- `AuthRepo.register()` still locks the deterministic `legacy-owner` row before
  deciding whether the request is bootstrap or later registration. A concurrent
  regression proves exactly one request becomes admin when later registration
  is closed.
- `/api/auth/register` now has the same strict username/password body for first
  and later registration. The removed `setupToken` field is not retained as a
  hidden compatibility credential.
- `adminToken`, `ADMIN_TOKEN` and `WEIBO_ADMIN_TOKEN` are no longer part of
  `AppConfig`; the active config, all examples and Viewer Compose environment
  no longer carry the secret.
- The first registration remains public only while the bootstrap row is pending.
  After it succeeds, `registrationEnabled=false` closes self-registration and
  administrators create users through `/admin/application-users`.

## Review result

- **Standards:** the change removes a cross-layer special case rather than
  adding another authentication path. Route schema, repository transaction,
  API client and AuthGate now share one registration contract.
- **Spec:** first registration no longer asks for or validates a deployment
  Token, Docker Compose no longer injects it, and the first user still becomes
  administrator without weakening `/api/ui`, `/api/admin`, `/ws` or `/api/v1`.

---

# Administrator-managed registered users

**Date:** 2026-07-30 · **Branch:** `dev`

## Goal

Extend the unified Application User model so an administrator can manage other
registered users from a dedicated bilingual admin form, without turning the
administrator into an implicit owner of those users' Weibo data.

## Background and design decisions

- `src/db/repo/auth.ts` currently supports setup registration, ordinary
  registration, login and Session resolution, but has no administrator-facing
  user lifecycle methods.
- `src/viewer/routes/api.ts` installs Session authentication for `/api/admin/*`;
  `src/viewer/user-auth.ts` exposes the resolved role, so the new routes can
  enforce `admin` independently from owner-scoped account routes.
- `frontend/src/admin/AdminApp.vue` already has a vertical tab system. Its
  existing “用户数据库” tab means scraped Weibo users, so registered users need
  a separate “注册用户” / “Application Users” tab and route.
- Management will include list, create, rename, role/status update, password
  reset and Session revocation. Hard deletion is excluded because users own
  accounts, Tokens and notification resources; disabling preserves referential
  integrity and audit history.
- An administrator cannot mutate their own role/status/password through this
  form. This prevents accidentally disabling or demoting the only active admin;
  normal logout remains available separately.
- Disabling a user revokes all browser Sessions immediately. Their AI Tokens
  also stop authenticating because Token lookup already requires an active owner.

## Implementation steps

1. [x] Add administrator user lifecycle methods and invariants to `AuthRepo`,
       including resource/session counts and wrapped unique-name errors.
2. [x] Add admin-only `/api/admin/application-users` routes for list/create,
       update, password reset and Session revocation, with integration tests.
3. [x] Add a bilingual registered-user management tab/form for administrators;
       keep it hidden for ordinary users and add Playwright mock coverage.
4. [x] Update code map, REST audit, domain/ADR notes and changelog.
5. [x] Run focused tests, typecheck, full backend/frontend/build verification,
       and review the diff.
6. [x] Commit only task files, then rebuild the Viewer container.

## Guardrails

- Administrator user management never bypasses `owner_user_id` on Weibo,
  message, Token or notification resource APIs.
- Never return password hashes, raw Sessions or raw AI Tokens.
- Normalize usernames exactly like registration and return stable 409 conflicts.
- A disabled user must lose browser and AI access immediately while retaining
  owned data for later re-enable or an explicit future transfer workflow.
- Preserve the user's `.dockerignore`, collector logging change, reports,
  backups, scratchpad and verification JSON files.

## Verification

- [x] Auth repository and admin route focused tests — 9 passed
- [x] Admin user-management Playwright test
- [x] `npm run typecheck`
- [x] `npm test` — 600 passed
- [x] `npm run build`
- [x] `npm run test:frontend` — 58 passed
- [x] `git diff --check`
- [x] Standards/spec review found no unresolved issue
- [x] Task-scoped commit and Viewer rebuild; Nginx restarted after
      upstream address refresh, readiness/auth/admin-page probes return HTTP 200

## Implementation notes

- `AuthRepo.listManagedUsers()` returns only public user fields plus aggregate
  counts; password hashes, Session hashes and AI Token secrets never cross the
  repository boundary.
- Status disablement and Session revocation are transactional. API Token lookup
  joins the active owner, so disabled users immediately lose AI access; the
  regression also confirms re-enable restores eligible unrevoked Tokens.
- The form deliberately has no delete or ownership-transfer action. A future
  transfer workflow must define how accounts, notification resources, Tokens
  and audit history move together.
- The administrator tab skips unrelated account/stat loading, localizes role
  and status badges, and falls back to `/admin/accounts` when a regular user
  directly enters the administrator-only URL.

## Review result

- **Standards:** no repository-specific standards file exists; manual review
  against the project conventions and smell baseline found no unresolved
  violation. Validation remains at the route boundary, lifecycle invariants in
  `AuthRepo`, and the frontend uses the existing API/i18n/admin-tab patterns.
- **Spec:** the requested administrator form covers other registered users'
  creation and lifecycle management while preserving the prior requirement
  that Weibo/Token/notification resources remain owner-scoped.

---

# Registered users, unified browser authentication, and per-user resources

**Date:** 2026-07-30 · **Branch:** `dev`

## Goal

Replace the deployment-wide Viewer/admin identity with registered Application
Users. Viewer and management pages share one revocable login session; each user
owns multiple Weibo Accounts, AI API Tokens, Telegram/Discord channels, targets
and Monitoring Rules, and no request can observe or mutate another user's data.

## Background (file:line anchors)

- `src/services/viewer-service.ts:22-116` authenticates `/api/admin` and browser
  traffic with one global `ADMIN_TOKEN`; `src/viewer/session-auth.ts:1-71`
  creates a stateless HMAC cookie with no user identity or revocation row.
- `src/db/schema.ts:15-136` stores API Tokens, accounts and onboarding sessions
  without an owner. `src/db/schema.ts:423-669` likewise stores notification
  channels, targets, grants, rules, jobs and activity globally.
- `src/viewer/routes/v1.ts:453-1156` permits account-optional discovery,
  message and analytics calls, so tenancy cannot be implemented only by
  checking explicit `accountId` parameters; global queries must also be scoped.
- `src/viewer/routes/notify.ts:363-948` and repositories under
  `src/db/repo/{telegram,discord,targets,whitelist,rules,activity}.ts` expose
  numeric identifiers that would become cross-user IDORs without repository
  ownership predicates.
- `src/services/collector/`, matcher and notification workers intentionally
  process the whole deployment. Request-facing scoping must not prevent those
  background processors from handling every user's resources.

## Domain and architecture decisions

1. Canonical terms and invariants live in `CONTEXT.md`; the hard-to-reverse
   ownership/auth migration is recorded in ADR 0001.
2. Registration uses normalized username + password. Passwords use Node's
   asynchronous `scrypt` with per-user random salt; plaintext is never logged or
   stored. Minimum password length is 12 characters.
3. Browser auth uses a random opaque `wg_session` cookie and a database session
   hash with expiry/revocation. `/api/ui`, `/api/admin` and `/ws` all resolve the
   same Application User. The later intranet-bootstrap change removed the
   deployment setup Token; the bootstrap row lock remains the concurrency guard.
4. The first registration activates a deterministic Bootstrap Administrator,
   receives the `admin` role, and adopts all existing data. Later registration follows `registrationEnabled`, which
   defaults to false and must be enabled explicitly for open self-registration.
5. Ownership is direct `owner_user_id`, not a speculative workspace/team model.
   One Weibo Account remains globally exclusive to one user.
6. Request-facing repositories receive an explicit owner identity and enforce
   it in SQL. Route checks improve 404/403 errors but are not the final invariant.
   Background-worker methods remain intentionally deployment-wide.
7. API Tokens carry their owner's identity into `/api/v1`; the 17 tool names and
   paths stay stable while every result becomes owner-scoped.
8. Frontend Viewer and Admin share one auth module/component supporting setup,
   registration, login, logout and current-user restore. No password or session
   token enters localStorage.

## Implementation steps

1. [x] Add migration/schema/types for users, sessions and ownership; backfill all
       current rows to the Bootstrap Owner without losing existing accounts/rules.
2. [x] Add password/session/auth repositories with tests: setup registration,
       optional open registration, login, expiry, logout and session revocation.
3. [x] Replace global admin/session hooks with one principal hook for UI/admin/WS;
       make API Token auth establish the token owner's principal.
4. [x] Add ownership-aware account/onboarding/history/assets/crawler/admin query
       interfaces and deny cross-user account IDs, including global analytics/trash.
5. [x] Scope all 17 AI operations and API-token lifecycle/audit to the owner while
       preserving OpenAPI/MCP paths, operation IDs and pagination contracts.
6. [x] Scope Telegram/Discord channels, targets, grants, auth codes, rules, hits,
       push jobs and activity logs; enforce same-owner channel/target/account rules.
7. [x] Replace Viewer/Admin token login gates with shared username/password setup,
       registration/login/current-user/logout UI and bilingual strings.
8. [x] Add two-user integration/E2E coverage proving accounts, messages, jobs,
       tokens and notification rules are isolated; update README/code map/API audit.
9. [x] Run focused tests throughout, full backend/frontend/type/build verification,
       required Standards/Spec review, repair findings and commit only task files.

## Guardrails

- Do not expose registration until every request-facing global/account query is
  owner-scoped; partial tenancy is less safe than the existing single-user model.
- Never store plaintext passwords or raw browser session tokens.
- Do not let an authenticated user claim an already-owned Weibo Account, channel,
  target, rule, job, onboarding session or AI API Token by guessing its ID.
- Existing accounts/messages/rules/API Tokens must remain usable by the Bootstrap
  Owner after migration; background collection and notification delivery continue.
- Keep `/api/v1`'s 17 paths/operationIds and Bearer semantics stable.
- Preserve the user's `.dockerignore`, collector logging hunk, reports, backups,
  scratchpad and verification JSON files.

## Verification

- [x] Auth/password/session focused tests — first-admin, later-user, duplicate-name,
      expiry, logout/revocation and tenant-boundary suites pass
- [x] Two-user account/message/API-token isolation tests
- [x] Two-user notification ownership tests, including rule source-account validation
- [x] `npm run typecheck`
- [x] `npm test` — 596 passed
- [x] `npm run build`
- [x] `npm run test:frontend` — 57 passed
- [x] `git diff --check`
- [x] Standards/Spec review and task-scoped commit

## Implementation notes

- Migration `0032_registered_users.sql` creates a pending `legacy-owner`, assigns
  all historical resources to it, and adds owner foreign keys/indexes. The
  first authorized registration activates that exact row as `admin`; a row lock
  prevents two concurrent first registrations from both becoming administrators.
- Browser sessions are random opaque values in `wg_session`; only SHA-256 hashes
  are stored, logout revokes the row, and last-seen writes are throttled to avoid
  polling-driven write amplification. WebSocket bindings retain that hash and
  revalidate it before private event delivery, closing revoked/expired sessions.
- Owner columns use a temporary migration default only to backfill historical
  rows, then drop it so direct owner-less SQL writes fail closed. Legacy/system
  repository compatibility is centralized in `src/db/ownership.ts`.
- Matcher rule loading drains 5000-row pages until complete; a 5001-rule
  regression prevents older users' rules from disappearing behind a global cap.
- Onboarding always leases the resolved UID, including the first profile for a
  brand-new account, and rechecks owner inside the lease before replacing the
  permanent profile directory.
- Manual account creation uses that same UID lease, rechecks global ownership
  after acquisition, and returns `ACCOUNT_BUSY` instead of racing onboarding.
- Permanent account deletion holds the account lease, locks the owner row in
  the deletion transaction and renames the Profile to a durable tombstone.
  Collector startup under a live account lease restores a rollback tombstone;
  new account/onboarding flows discard a committed deletion tombstone before
  installing or claiming the same Profile path.
- Duplicate usernames map Drizzle's wrapped PostgreSQL `23505` cause to HTTP
  409 `USERNAME_TAKEN`; expired Sessions fail both repository resolution and
  `/api/auth/me`. Closed registration rejects before performing expensive
  scrypt work, while the repository keeps the transactional recheck.
- Group mutations, user-triggered manual/backfill/profile-sync job creation and
  media proxy lookup carry owner predicates into the final repository/SQL
  operation rather than relying only on an earlier route check.
- The source-account rule guard now has a typed `RuleSourceAccountScopeError`
  mapped to HTTP 400. Its regression uses an owned target so it proves the
  cross-user `sourceAccounts` check rather than failing earlier on target scope.
- Owner-scoping exposed one joined SQL defect in crawler status: an unqualified
  `updated_at` became ambiguous after joining accounts. The aggregate now
  qualifies all history-job columns and has a focused route regression.

## Review result

- Standards review found no hard standards breach. Its findings about duplicated
  error traversal, an unused legacy Profile remover and crash recovery for
  staged Profile directories were repaired.
- Spec review reports no unresolved gap: first-registration admin serialization,
  owner-scoped AI/browser access, final history/account mutation predicates,
  WebSocket Session revocation, matcher pagination and UID lease coordination
  all match the task invariants.

---

# Refactor: catch-up fetching robustness — no historical message may be lost

**Date:** 2026-07-15 · **Branch:** `dev`
**Source:** `docs/bug-2026-07-15-catchup-integrity-defects.md`

## Goal

Repair the catch-up control plane so that every detected gap is guaranteed to
eventually be filled (or explicitly reported unavailable), independent of clock
anomalies, stale workers, empty API pages, or a stalled profile sync.

## Background (file:line anchors)

- Sessions ordered by wall clock: `src/db/repo/groups.ts:196-216` (`latestSession`,
  `listSessions`), `:271-292` (`getOpenGapCounts` row_number). `findGaps` (`:256`)
  pairs adjacent sessions in that order → wrong topology after clock rollback.
- Unfenced terminal transitions: `completeHistoryJob` (`groups.ts:672`),
  `failHistoryJob` (`:695`), `markHistoryJobCanceled` (`:850`) update by id only,
  while `releaseHistoryJob` (`:634`) is owner-checked. Called only from
  `src/services/collector/history.ts`.
- False success on empty pages: `runHistoryJobQuantum` completes a catch-up as
  `succeeded/exhausted` when a page is empty (`history.ts:366-372`) or the cursor
  stops advancing (`:403-409`), leaving `gap_filled_at IS NULL` with no active job
  and nothing that requeues it.
- Monolithic profile-sync quantum: `history.ts:250-301` runs the whole
  `runGroupProfileSync` (`src/services/profile-scraper.ts:309-358`) in one quantum
  with no fetch timeout, no lease renewal — blocks the whole account loop.
- Heartbeat/lease renewal/sweeps live inside the acquisition loop's maintenance
  (`src/services/collector-service.ts:203-346`), so a stalled quantum starves them.
- Gap discovery only happens at startup/resume (`initSessionAndQueueGapFills`);
  there is no continuous "every open gap has an active catch-up job" invariant.

## Design decisions

1. **Session order = `id`** (monotonic sequence). `created_at` becomes
   display/audit metadata only. No data migration needed — id order is already
   correct for existing rows. Pruning retains the immediate predecessor of every
   open session because that row is the gap's durable target.
2. **Fencing = lease owner + claim generation.** New `claim_generation` column
   (migration 0026) incremented by every claim. Every claimed mutation
   (`release`, `complete`, `fail`, `markCanceled`, `updateProgress`) requires the
   owner, matching generation, an unexpired lease, and an allowed active status.
   Claims return the incremented generation from the same SQL statement (no
   post-claim read race). `finish()` commits completion and gap seal atomically.
3. **Catch-up never reports false success.** An empty page / non-advancing cursor
   before the target is a _retryable_ condition: release with `attempts+1` and
   backoff; after max attempts the job terminates as `failed` with new
   completion reason `source-exhausted` (cursor preserved, gap stays open).
4. **Continuous gap reconciler.** `reconcileOpenGapCatchups()` — every open gap
   with no active catch-up job gets a job requeued, with a requeue delay that
   backs off by the number of prior terminal catch-up jobs for that session
   (capped at 6 h) so an upstream-unavailable gap retries forever but cheaply.
   Runs from the watchdog (below), so it cannot be starved by acquisition work.
5. **Profile-sync becomes resumable batched quanta.** Phase `members` syncs the
   roster and persists `uidsNeedingScrape` into `payload_json`; phase `scrape`
   handles ≤8 users per quantum (well under the 120 s lease TTL), persisting the
   index after every batch. Browser fetches use `AbortController`; navigation,
   roster writes and scrape batches have hard deadlines capped at 80% of the
   configured job lease, cancellation is checked between small batches, and a
   deadline persists the completed prefix for the next quantum.
6. **Independent watchdog loop** in `runAccountWorker`: heartbeat publish +
   upsert, account lease renewal, duration sweep, clock-skew sweep, and gap
   reconciler run on their own timer, never blocked by acquisition. Lease renewal
   starts before browser launch/login; browser maintenance stays in the main loop.
7. **Outage-recovery session capture.** The fallback-poll branch escalates to a
   `captureSession` poll when the last successful poll is older than an outage
   threshold (max(3× poll interval, 10 min)), turning any live stall window into
   a durable, catch-up-covered gap.

## Steps

1. [x] Migration `0026_catchup_integrity.sql`: `history_jobs.claim_generation`
       int not null default 0; replace the wall-clock session index with
       `idx_crawl_sessions_account_group_id` on `(account_id, group_id, id)`. Schema
   - types updated. (Hand-authored + journal
     entry — `drizzle-kit generate` needs a TTY and the repo keeps no meta
     snapshots past 0002, so all migrations are hand-authored.)
2. [x] `groups.ts`: order sessions by `id` (latestSession, listSessions,
       getOpenGapCounts); make session cursor updates monotonic; claim bumps
       and atomically returns `claim_generation`; require `HistoryJobFence` for release/complete/fail/
       markCanceled/updateProgress; reject green catch-up completion unless it is
       `target-reached`; preserve open-gap predecessors during pruning; add
       delayed/race-safe catch-up enqueue and open-gap queries.
3. [x] `history.ts`: thread owner+generation through terminal calls; catch-up
       empty/stalled-cursor → `catchupStall` retry/backoff → `source-exhausted`
       failure; add `reconcileOpenGapCatchups`; preserve partial cursors; make
       target completion + gap sealing one transaction.
4. [x] `profile-scraper.ts` + `history.ts`: resumable batched `runProfileSyncBatch`
       (members → scrape ≤8/quantum, progress in `payload_json`) + browser-fetch
       AbortSignal + `withDeadline` races; new `ProfileSyncHandler` wired in
       collector-service.
5. [x] `collector-service.ts`: independent `runWatchdog` task (heartbeat, lease
       renewal, duration + clock-skew sweeps, gap reconciler); outage-triggered
       `captureSession`; browser-bound maintenance (poll, session refresh, probe,
       suspend/backward-step detection) stays in the acquisition loop.
6. [x] Tests: session ordering across a backward clock step (db.test.ts
       defect 1); stale complete/fail/release/progress, cancellation and cursor
       monotonicity; atomic seal rollback; empty/partial source exhaustion and
       automatic requeue; profile timeout/cancellation/batching; watchdog isolation;
       live-outage fallback wiring and multi-page recovery with all API-visible MIDs
       stored; combined host-clock rollback across jobs, sessions and leases.
7. [x] Verification (2026-07-15): `npm run typecheck`; `npm test` — 449 passed /
       0 failed; `npm run build`; `git diff --check`.

## Guardrails

- Message insert path (`persistMessagesAtomically`) is correct — do not touch.
- Preserve cursors on every failure path; never delete or regress
  `cursor_mid`/`session_oldest`.
- `requestCancelHistoryJob` stays operator-facing (id-only): cancellation must
  work even when no lease exists.
- Keep public admin/viewer APIs backward compatible (`completionReason` is
  additive).

---

# Feature: show each group's earliest database message in account management

**Date:** 2026-07-12

## Goal

In the account-management group list, show the timestamp of the earliest
non-deleted message currently stored for every group, alongside the existing
message count/latest timestamp.

## Background

- `src/db/repo/groups.ts:98-133` already returns `firstMessageTime` from
  `min(messages.message_time)` and excludes soft-deleted rows in the join.
- `src/viewer/routes/v1.ts:159-168` already exposes that row through
  `GET /api/v1/groups`; no new query or endpoint is needed.
- `src/types.ts:78-86` omits `firstMessageTime` from the shared `ApiGroup` wire
  type, while `frontend/src/admin/AccountGroupList.vue:36` currently renders
  only count and latest time.

## Steps

1. [x] Add `firstMessageTime` to the shared group API type.
2. [x] Assert the v1 groups response includes both coverage boundaries.
3. [x] Add localized account-management coverage text for earliest/latest.
4. [x] Render it for every group; empty groups use the existing unknown-time
       formatter behavior.
5. [x] Run focused API test, typecheck, frontend build, full tests, review, and
       commit the completed change.

## Guardrails

- Reuse the existing aggregate; do not add per-group queries.
- Keep the ordinary viewer group column unchanged—the request is specifically
  for account management.
- No new frontend test framework solely for one text binding; the correct seams
  are the API boundary assertion plus strict Vue/TypeScript compilation.

---

# Fix: Chrome profile lock deadlock after container recreate

**Date:** 2026-07-10 · **Branch:** `dev`
(Prior v1-API-review plan archived at `scratchpad/task.v1-api-review.bak.md`.)

---

# Audit: earlier daytime collection gaps resembling suspend/resume

**Date:** 2026-07-12

## Goal

Inspect earlier dates for suspicious daytime message discontinuities (especially
days whose visible messages appear to stop around 09:00 or 10:00), correlate
them with collector log freezes/restarts and durable catch-up history, and
recover any still-open omissions.

## Steps

1. [ ] Inventory per-group/per-day message counts and first/last timestamps.
2. [ ] List large daytime gaps with adjacent message IDs and ingest sources.
3. [ ] Correlate candidates with collector log discontinuities, crawl sessions,
       catch-up jobs, and current open-gap state.
4. [ ] For ambiguous candidates, verify against the upstream history walk rather
       than assuming that quiet chat time means missing data.
5. [ ] Queue/recover confirmed omissions and report exact dates/counts.

## Guardrails / verification

- Distinguish message timestamp from database insertion timestamp.
- A time gap alone is not proof of missing messages; require upstream pagination
  continuity or a durable session/job boundary.
- Do not disturb the currently healthy collector/account lease.

---

# Fix: host suspend/resume leaves an unfilled latest-message gap

**Date:** 2026-07-12 · **Branch:** `dev`

## Goal

When the laptop/Docker VM is suspended long enough for more than one Weibo API
page of messages to arrive, detect the resume and durably queue a catch-up walk
instead of keeping only the newest page. Recover the already-missing 2026-07-12
messages as part of verification.

## Observed production evidence

- `logs/collector/collector.log:87997` jumps from `2026-07-11T19:10:32.499Z`
  (2026-07-12 03:10:32 Asia/Taipei) to `2026-07-12T04:25:17.570Z`
  (12:25:17), a 33,285-second process freeze with no collector restart.
- PostgreSQL has `茧房建筑师协会` message `5319678068261855` at 02:12:29,
  then `5319822734789643` at 11:47:20. The resume poll inserted exactly its
  newest 20-message page at 12:25:38.
- The newest `crawl_sessions` row for that group is session 330 created at
  01:52:55. No resume session or catch-up job exists after the freeze.
- `src/services/collector-service.ts:166-187` uses monotonic deadlines for the
  fallback timer, but a due fallback calls only `scheduler.triggerAll()`.
- `src/services/collector/latest-scheduler.ts:50-74` routes `triggerAll()` to
  `pollLatest()`, which always requests `max_mid=0` once.
- `src/services/collector/history.ts:45-100` is the only path that snapshots a
  new crawl session, compares adjacent boundaries, and enqueues catch-up jobs;
  today it is called only from the account startup pass.

## Feedback loop / regression seam

- Add a deterministic in-memory DB test which creates a pre-suspend session,
  feeds a full newer page whose oldest ID is still newer than the prior session
  boundary, runs the resume recovery pass, and asserts that a catch-up job is
  queued from the new page's oldest ID toward the prior session's newest ID.
- Command: `node --import tsx --test --test-concurrency=1
src/services/collector-service.test.ts`.

## Implementation steps

1. [x] Add and run the red regression test for a >20-message suspend gap.
2. [x] Add a suspend detector based on the difference between wall-clock and
       monotonic elapsed time, so ordinary delayed loop ticks do not create a crawl
       session every poll.
3. [x] On detected resume, run the existing atomic session snapshot + gap queue
       path for every tracked group before normal fallback polling resumes.
4. [x] Keep resume recovery best-effort per group/account; structured logs must
       show detection, session/job creation, and failures without killing workers.
5. [x] Run focused tests, full `npm test`, typecheck, and `git diff --check`.
6. [x] Rebuild/restart the collector if needed, trigger a one-time recovery
       snapshot for the live gap, and verify DB continuity/catch-up completion.

## Design decisions and guardrails

- Reuse `initSessionAndQueueGapFills`; do not introduce a second pagination or
  gap algorithm.
- A wall-clock-only timer is insufficient because normal event-loop work can be
  delayed. Compare wall and monotonic elapsed time and require a conservative
  suspend threshold.
- Startup behavior, normal realtime/fallback alert semantics, account leases,
  API governor, idempotent persistence, and per-page history pacing remain
  unchanged.
- Catch-up remains durable and restart-safe through `history_jobs`; no unbounded
  synchronous crawl in the wake handler.

## Verification

- [x] Red test failed on the exact missing catch-up symptom before the fix
      (`sessions.length`: expected 2, actual 1).
- [x] Same test passes after the fix and validates job cursor/target.
- [x] Existing collector/history/scheduler suites pass.
- [x] Full suite passes (400/400), typecheck passes, `git diff --check` clean.
- [x] Live catch-up job 358 succeeded at 13:00:54 (`target-reached`, 7 pages,
      140 fetched/saved); 114 previously absent rows from 03:31:13 through 11:47:07
      were inserted, directly adjoining the former 11:47:20 boundary. Session 333
      is sealed and the group has zero open gaps.

## Goal

Collector account workers crash-loop on launch with
`The profile appears to be in use by another Google Chrome process (PID) on
another computer (<hostname>)`. Make `recoverChromeProfileLock` clean the stale
lock so launches recover automatically.

## Background

- `src/weibo/browser.ts:148` `recoverChromeProfileLock` reads the
  `SingletonLock` symlink (`<host>-<pid>`).
- `src/weibo/browser.ts:170-173`: if `owner.host !== hostname()` it returns
  `'skipped'` and never cleans the lock.
- Chrome records the lock host as the container hostname. Docker assigns a new
  hostname on every container recreate, so a lock left by a previous incarnation
  looks like "another computer" and is skipped forever → permanent crash loop.
- Profiles live on a container-local volume (`/app/profiles/*`), so a
  different-host lock is stale unless a live _local_ process holds the profile.

## Implementation steps

1. [x] Added helper `liveLocalProcessHoldsProfile(pid, profileDir)` reusing
       `processExists` + `readProcessCommandLine` + `commandLineUsesProfileDir`.
2. [x] Cross-host branch removes the stale Singleton files (return
       `removed-stale-lock`) unless a live _local_ process holds this exact profile
       (then `skipped`). Never kills a cross-host owner.
3. [x] Added tests: cross-host stale lock removed; cross-host + live local holder kept.

## Guardrails

- Keep same-host behavior + return values unchanged (existing tests must pass).
- Cross-host path only removes lock files; killing stays same-host + lease-gated.

## Verification

- `npm test` (browser.test.ts suite green).

---

# Fix 2: `__name is not defined` in page.evaluate (profile-scraper)

## Goal

Profile scrapes fail with `page.evaluate: ReferenceError: __name is not defined`.

## Background

- `tsx`/esbuild transpiles the app with `keepNames`, wrapping every named/assigned
  function with a module-local `__name()` helper.
- Passing such a function to Playwright `page.evaluate()` serializes it via
  `Function.toString()` and re-parses it in the page realm, where `__name` does
  not exist → ReferenceError. Affects all 10 evaluate sites (profile-scraper.ts,
  api.ts, realtime.ts, session.ts, onboarding.ts, verify-range.ts).

## Fix (done)

- [x] Added `ESBUILD_HELPER_SHIM` init script defining a no-op `globalThis.__name`
      in every page realm; injected via `applyWeiboInitScripts(ctx)` (helper shim +
      stealth) at both launch and post-recovery-retry sites in `browser.ts`.

## Verification

- [x] Reproduced the exact error in a fresh VM realm and confirmed the shim fixes it.
- [x] `npx tsc --noEmit` clean; `browser.test.ts` + `profile-scraper.test.ts` green (9/9).

---

# Post-review fixes: verify-range-cookies acquisition plane + design.md §13-D deviation

**Date:** 2026-07-11 · **Branch:** `dev`
Source: two-axis code review of the design.md implementation (Standards + Spec).

## Goal

Close the two findings the review confirmed:

1. **Unpaced Weibo caller outside the acquisition plane.**
   `src/tools/verify-range-cookies.ts:133-173` walks history pages back-to-back
   (200 ms every 10 pages), holds no account lease, and reports nothing to the
   governor — violating design.md §16 (only viewer send-message and the
   lease-holding CLI may talk to Weibo outside the collector) and §25 rule 8
   (no new pacing values).
2. **design.md §13-D describes a durable non-eligibility guarantee that no
   longer exists.** `viewer-older` rows persist alert-eligible + outbox rows
   (`src/services/collector/messages.ts:49-56`); alerting is controlled by
   per-rule `ingestSources` (default `['realtime','latest-poll']`,
   `src/notify/ingest-sources.ts:14`). **Decision (user, 2026-07-11): keep the
   code — it is consistent with catchup/backfill and the notify workstream's
   deliberate per-rule filtering (admin UI exposes `viewer-older` at
   `frontend/src/admin/telegram/NotifyPhase1.vue:100`) — and record the
   deviation in design.md per §25 rule 10.** No production code change.

## Background (file:line anchors)

- CLI precedent for operator tools: `src/tools/history-crawl-core.ts:75-92`
  (`acquireHistoryCrawlerAccountLease`, fail if collector holds the lease),
  defaults `MIN_DELAY_MS 6_000` / `MAX_DELAY_MS 18_000` (`:26-27`),
  `ACCOUNT_LEASE_TTL_SECONDS = env ACCOUNT_LEASE_TTL_SEC || 120` (`:23`).
- Lease API: `src/db/repo/accounts.ts:204,229,239`
  (`acquireAccountLease` / `renewAccountLease` / `releaseAccountLease`).
- Lease key is the immutable `configId || accountId`
  (`src/services/collector/accounts.ts:15`); resolve via
  `db.accounts.getAccount(accountId)` (`repo/accounts.ts:169`).
- design.md §16: CLI "runs only while it holds the account lease … exempt by
  construction" — the verify tool must earn the same exemption.

## Implementation steps

### A. `verify-range-cookies.ts` joins the acquisition plane

1. [x] Add exported `acquireVerificationLease(db, accountId)` →
       `{ leaseKey, owner, renew(), release() } | undefined` (undefined = leased
       elsewhere). Owner `` `${hostname()}#${process.pid}:verify-range` ``;
       TTL from `ACCOUNT_LEASE_TTL_SEC` (default 120), same as the CLI.
2. [x] Group the walk per account: acquire the lease once per account before
       its groups; if unavailable, **skip that account's groups** with a console
       warning and a result row `stoppedReason: 'account-leased'` (multi-account
       runs keep going; exit code unaffected). Release in `finally`.
       (Lease-lost mid-walk also aborts the group: `stoppedReason: 'lease-lost'`.)
3. [x] Renew the lease every page iteration (cheap single UPDATE; pages are
       6–18 s apart so a 120 s TTL never lapses mid-walk).
4. [x] Replace the `200 ms per 10 pages` sleep with per-page
       `randInt(minDelayMs, maxDelayMs)`, defaults 6 000/18 000 ms matching the
       CLI; expose `--min-delay` / `--max-delay` (seconds) like the CLI flags.
5. [x] Tests (`verify-range-cookies.test.ts`, fake `db.accounts`): acquire
       success wires key/owner into renew/release; configId-fallback key; acquire
       failure returns undefined; existing cursor tests untouched.

### B. design.md dated deviation notes (§25 rule 10)

6. [x] §13-D: dated note — `viewer-older` rows persist alert-eligible and
       enter the outbox; per-rule `ingestSources` (default realtime/latest-poll)
       controls alerting; durable non-eligibility remains only for the CLI's
       `silent-bulk` imports.
7. [x] §1.2 ingest-policy paragraph: bracketed dated note that per-rule source
       filtering superseded "only realtime/latest-poll are alert-eligible".
8. [x] §16: conformance note that `verify-range-cookies` is now lease-holding
       and human-paced like the CLI (exempt by construction).

## Guardrails

- No pacing-value invention: reuse the CLI's 6–18 s defaults verbatim (rule 8).
- No behavior change to `viewer-older` persistence (user decision above).
- Tool remains read-only against the DB; lease usage cannot block the
  collector (acquire fails fast, never waits).

## Verification

- [x] `npm test` green — 391 pass / 0 fail (incl. 3 new lease tests).
- [x] `npm run typecheck` clean (backend + frontend + e2e tsconfigs).
- [x] Grep: no remaining `setTimeout(resolve, 200)` fast-path in the verify tool.

---

# Fix: history job stuck "running" forever (breaker over-trip + un-enforced duration budget)

**Date:** 2026-07-11 · **Branch:** `dev`
Source: user report — job #331 (backfill) shows 运行中 for 22m+, progress frozen
at 2680/2680, never stops; job #333 frozen at 100/100. Diagnosed live against
the running stack + DB.

## Root cause (two defects, one visible symptom)

**Defect 1 — a benign profile-scrape miss trips the account-wide breaker.**
`profile-sync` fetches `weibo.com/ajax/profile/*` for arbitrary group members.
A deleted/private/garbled member makes `fetchProfileFromWeibo` throw
`WeiboApiError('…malformed')` (`profile-scraper.ts:146`). That call runs inside
`governor.execute('job', …)`; the governor maps `malformed → 'risk'`
(`governor.ts:66`), which sets the account `degraded` and **opens the circuit
breaker** (`governor.ts:188-191`). An open breaker pauses ALL background
acquisition — every backfill/catch-up for that account
(`shouldPauseBackgroundWork`). The session is actually healthy: the auth probe
`queryPrimaryInfo` keeps succeeding, and a live cookie curl of the profile
endpoint returned HTTP 200. profile-sync re-enqueues and keeps hitting the same
benign miss, so the breaker re-trips with escalating cooldown (30→60→120→240→
300s cap), starving backfills in widening windows.
Evidence: jobs 327/328 (profile-sync) `error='profile endpoint failed
(malformed)'`, both accounts `session_status='degraded'`, breaker `open`.

**Defect 2 — the duration budget can't fire while a job is paused.** The
deadline check lives INSIDE the quantum (`history.ts:298-305`). Between pages a
backfill stays `status='running'` (`releaseHistoryJob` never resets status).
While the breaker is open the fair loop never claims the job, so the deadline
never runs — job 331 (20-min budget) showed running ~28 min, only finalizing
(`completion_reason='duration'`) once the breaker briefly closed.

## Decisions (user, 2026-07-11)

- Defect 1 → **Don't trip the breaker on best-effort profile-sync malformed.**
  Still draw a rate token + record ok/rate-limit; a `malformed` outcome is
  recorded as a benign `transient` (never degrades / opens breaker). Genuine
  `auth`/`risk-control` from profile-sync still count. History/message-path
  malformed stays risk-class (design §15 unchanged).
- Defect 2 → **Add a duration-budget sweeper** in the maintenance pass (runs
  regardless of breaker state): finalize running, unleased, past-deadline jobs
  as `succeeded` + `completion_reason='duration'`.

## Implementation steps

### Defect 1 — scope malformed→transient to best-effort enrichment

1. [x] `governor.ts`: `outcomeFromErrorCode(code, malformedIsTransient=false)`;
       threaded optional `{ malformedIsTransient }` through `execute(cls, op, opts)`
       → `recordError(cls, err, malformedIsTransient)`. Default unchanged.
2. [x] `profile-scraper.ts`: pass `{ malformedIsTransient: true }` at both
       governor.execute sites (member list + per-user profile fetch).
3. [x] `fid-queue.ts`: same option at its `queryFileMeta` execute site (same
       best-effort class, same latent bug — prevents recurrence via fid path).
4. [x] Governor tests: best-effort malformed leaves session not-degraded +
       breaker closed; session-bearing malformed still opens; genuine risk-control
       still degrades even in best-effort mode (guards existing behavior).

### Defect 2 — duration-budget sweeper

5. [x] `db/repo/groups.ts`: `expireOverdueDurationJobs(accountId, now?)` — one
       UPDATE: `status='running' AND duration_seconds>0 AND started_at IS NOT NULL
AND started_at+duration_seconds <= now AND (lease_owner IS NULL OR
lease_expires_at <= now)` → set `succeeded`, `completion_reason='duration'`,
       `finished_at=now`, clear lease; RETURNING → full records.
6. [x] `history.ts`: `sweepDurationExpiredJobs(db, publisher, accountId, now?)`
       calls the repo method and publishes each via existing `publishHistoryJobUpdate`
       (optional `now` keeps it clock-injectable for tests).
7. [x] `collector-service.ts`: call the sweeper inside the 30s heartbeat-cadence
       block (cheap, breaker-independent). Logs swept job ids.
8. [x] Repo/integration tests: overdue+unleased → swept to succeeded/duration +
       published; within-budget untouched; actively-leased untouched; no-budget
       untouched.

## Guardrails

- Sweeper's `lease_owner IS NULL OR lease_expires_at <= now` guard prevents
  racing an active quantum (which enforces the deadline itself); no double
  finalize (`claimDueHistoryJob` ignores `succeeded`).
- Job-level retry semantics unchanged: profile-sync malformed still goes to
  `attempts++` (isSessionFailure is auth/risk-control only) — only the governor
  recording changes.
- No change to history/message-path malformed handling (design §15 intact).

## Verification

- [x] `npm test` (398 pass / 0 fail, +7 new) + `npm run typecheck` green.
- [x] Governor + repo/integration tests above pass.
- [ ] DEPLOY PENDING (user runs): rebuild collector image; confirm on the live
      stack that backfills progress while a profile-sync miss occurs (no breaker
      open from profile-sync), and a duration-overdue job flips to succeeded within
      ~30s even if degraded. Note: stuck jobs 331/333 already self-cleared to
      succeeded/duration; the fix prevents recurrence and enforces the budget on
      time (333 took 1729s to close a 1200s budget pre-fix).

---

# Admin UI: unify and improve all form experiences

**Date:** 2026-07-12 · **Source:** user request — “优化一下后端的各个表单”

## Goal and background

The management UI currently implements each form/filter bar independently. As
a result, controls have inconsistent heights, focus/disabled states and mobile
layouts; several filter selects have no accessible label; action buttons inside
form-like groups do not declare their type; and data-entry flows such as export,
word-cloud generation, account onboarding and history backfill do not use native
form submission semantics. Representative seams are `ExportPanel.vue:47-104`,
`WordCloud.vue:75-98`, `jobs/BackfillForm.vue:72-106`, and
`AdminApp.vue:344-359`.

## Implementation steps

1. [x] Add a shared admin form design layer in `frontend/src/style.css`: field
       labels, 40px controls, segmented choices, primary/secondary buttons,
       disabled/invalid/focus states, feedback regions, and responsive form grids.
2. [x] Convert the account login/settings and onboarding flows to semantic
       `<form>` submission, complete input metadata (`autocomplete`, `inputmode`,
       bounds), explicit button types, and accessible live error/status feedback.
3. [x] Rework export and word-cloud forms into labeled responsive cards; add
       date-range validation, keyboard submission, deterministic feedback tone,
       and retain all current API/download behavior.
4. [x] Rework the backfill form into a responsive labeled grid with native
       numeric validity, explicit loading/feedback state, and unchanged job payload.
5. [x] Normalize analytics, users and job filter bars with shared controls,
       field labels/ARIA names, segmented-group semantics and mobile wrapping.
6. [x] Add/adjust frontend E2E coverage for keyboard form submission and invalid
       date-range prevention; preserve existing selectors where practical.
7. [x] Run frontend typecheck, targeted admin Playwright tests, full typecheck,
       then the complete test suite. Review the diff for visual/accessibility
       regressions before committing only the form-related files.

## Design decisions and guardrails

- “后端” is interpreted as the existing management/admin UI (`/admin.html`),
  not server-side database schemas.
- Use native HTML form validation and semantics rather than adding a form
  library or changing backend APIs.
- Preserve every current API payload, query parameter, tab route and E2E-facing
  user-visible label.
- Keep the Reading Room theme tokens and dark-mode behavior; shared styles use
  only existing `--color-*`, radius and font tokens.
- Do not touch the unrelated in-progress collector/history changes already in
  the working tree.

## Verification

- [x] `npm run typecheck`
- [x] `npx playwright test frontend/e2e/admin-core.spec.ts frontend/e2e/notify-center.spec.ts frontend/e2e/admin-operations.spec.ts --grep-invert 'keyword alerts|Telegram bot'` — 25 passed. The two excluded legacy tests target tabs/components removed before this change (`关键词提醒` / `Telegram 配置`); running the unfiltered pair produces only those two pre-existing navigation timeouts.
- [x] `npm test` — 400 passed / 0 failed.
- [x] `npm run build`
- [x] `git diff --check`
- [x] Two-axis review completed. Fixed the reviewers' concrete findings:
      numeric notification limits are normalized before payload construction;
      export feedback clears on edits; notification dialogs now submit through
      native forms; onboarding inputs carry native bounds/patterns; account saves
      report success/failure in a local live region. The remaining low-severity
      period-switch markup duplication is backed by the shared form CSS and can be
      extracted if a third analytics period control is introduced.

---

# Notification center: redesign entity forms and lists

**Date:** 2026-07-12 · **Source:** user feedback — the Channels, Push targets,
Whitelist and Monitor rules sections look visually poor.

## Goal and diagnosis

The four notification-management sections currently render domain entities as
raw dot-separated sentences or oversized pill chips (`NotifyPhase1.vue:746-871`).
Actions have equal visual weight, fields lack hierarchy, and the two-column
`editor-grid` wastes horizontal space on a repeated section label. The result
looks like debug output rather than an operator console even though the modal
forms themselves now use consistent controls.

## Implementation steps

1. [x] Replace each repeated `editor-grid` wrapper with a full-width section
       shell: title/count/description on the left and primary actions on the right.
2. [x] Render channels as responsive entity cards with identity, platform,
       state badge, masked token, optional metadata, test feedback and grouped
       secondary/destructive actions.
3. [x] Render push targets and whitelist grants as structured list rows with
       an avatar/icon block, primary/secondary metadata, state badge and compact
       action groups; split auth codes and grants into clearly titled subsections.
4. [x] Render monitor rules as readable cards with selection, name/status,
       target, hit count, keyword/source chips, and a distinct batch-action bar.
5. [x] Add bilingual copy for section descriptions, counts and metadata labels;
       keep every API call, confirmation and existing E2E locator usable.
6. [x] Add responsive rules for desktop/tablet/mobile and verify dark-theme
       tokens, keyboard focus, typecheck, notification-center E2E, build and diff.

## Guardrails

- This is a presentation/information-architecture change; mutation behavior,
  payloads and authorization remain unchanged.
- Primary creation actions are visually prominent; delete/revoke actions are
  visually destructive but do not bypass existing confirmation dialogs.
- Do not touch the unrelated collector/history work already in the tree.

## Verification

- [x] `npm run typecheck`
- [x] `npx playwright test frontend/e2e/notify-center.spec.ts` — 17 passed.
- [x] `npm run build`
- [x] `npm test` — 400 passed / 0 failed.
- [x] `git diff --check`
- [x] Visual inspection at 1440×1000 for all four sections. Two-axis review
      findings resolved: semantic channel-test tones, scoped batch selection,
      contextual action labels, decorative avatars, localized metadata, auth-code
      empty state, pluralized English counts and 44px mobile action targets.

# Task: verify crawl completeness for 茧房建筑师协会 (2026-06-05 → 2026-07-13)

**Date:** 2026-07-13

## Goal

Confirm no messages were missed by the crawler for group 茧房建筑师协会
(account 8014516591) between 2026-06-05 and now.

## Background

- `src/tools/verify-range-cookies.ts` walks the Weibo API page-by-page via the
  cookie gateway and diffs message IDs against the DB; writes
  `verify-range-<from>-<to>.json`.
- `verify-range-2026-06-26-2026-07-10.json` already covers 06-26 → 07-10
  (checked 07-10 16:33, missing=0), so only 06-05→06-25 and 07-10→07-13 need
  walking.
- The tool requires the per-account lease (`default` for 8014516591), which the
  running collector holds continuously (`collector-service.ts:111`), so the
  collector container must be paused for the run.
- DB-side daily counts show no empty days in the whole range (283–1353 msg/day).

## Steps

1. [x] Stop `weibogroup-collector-1`; wait for lease release (second
       attempt — first failed on a stale cookie snapshot; collector restart
       re-synced cookies).
2. [x] Verify 2026-07-10 → 2026-07-13 — 47 pages, 2315 msgs, 0 missing.
3. [x] Verify 2026-06-05 → 2026-06-25 — first attempt crashed ~page 50+ on a
       transient TLS ECONNRESET after clearing Jun 23 13:50 → Jun 25 (0 missing);
       added transient-error retry with backoff to the tool
       (`queryPageWithRetry`, verify-range-cookies.ts), then resumed the
       remainder as 2026-06-05 → "2026-06-23 13:50" using the new datetime
       boundaries.
4. [x] Restart `weibogroup-collector-1` regardless of outcome.
5. [x] Report findings: **131 missing messages, all on 2026-06-05 evening**
       (20:27–20:57 ×36, 21:50–22:47 ×95; predates the 07-10 clock-skew fix).
       Every other day June 5 → July 13 verified clean (0 missing across ~32k
       API messages). Recovered via manual history job 410 (cursor at first
       post-gap message, 8×50 pages); all 131 IDs confirmed present in DB.

## Guardrails

- Use the cookie-gateway tool (holds lease, 6–18s page pacing) — not the
  browser-profile `verify-range.ts`, which would fight the collector profile.
- Collector restart must happen even if verification errors (script `trap`).

# Feature: time-of-day precision for verify-range-cookies

**Date:** 2026-07-13

## Goal

Allow verifying crawl completeness for a sub-day window (e.g. 12:00–13:00),
because suspected gaps are often narrower than a day and walking whole days
costs hundreds of human-paced API pages.

## Background

- `src/tools/verify-range-cookies.ts:105-106` resolves `--from`/`--to` via
  `dayStartEpoch`/`dayEndEpoch` (`src/time.ts:60-67`), which only accept
  `YYYY-MM-DD` and pin boundaries to 00:00:00 / 23:59:59.
- The API walk itself (`selectVerificationStartCursor` + backward paging) is
  already boundary-agnostic — it works off epoch seconds, so only argument
  parsing and the output filename need to change.
- `src/viewer/routes/v1.ts` also uses the day helpers; their signatures and
  semantics must not change.

## Steps

1. [x] Add `rangeBoundaryEpoch(input, boundary, timeZone)` to `src/time.ts`
       accepting `YYYY-MM-DD`, `YYYY-MM-DD HH:mm`, `YYYY-MM-DDTHH:mm`, and
       `YYYY-MM-DD HH:mm:ss`; omitted fields expand to the widest range
       (start→minimum, end→maximum), matching existing day semantics.
       Refactor `zonedDayEpoch` onto the same wall-clock→epoch core.
2. [x] Use it in `verify-range-cookies.ts`; sanitize datetimes in the output
       filename (`2026-06-15T1200`) so date-only runs keep their old filenames.
3. [x] Unit tests: new `src/time.test.ts` for the parser (expansion, T/space
       separators, invalid inputs, DST-free Asia/Shanghai wall-clock math) and the
       day-helper equivalence.
4. [x] Typecheck (backend clean) + full test run (407 pass, 0 fail).

## Guardrails

- No behavior change for date-only invocations (filenames included).
- Reject malformed/out-of-range times (25:00, 12:60) with the existing
  "Invalid date range" error path.
- Do not touch the legacy browser-profile `verify-range.ts`.

---

# Fix: recover from inconclusive auth probes and expose paused history jobs

**Date:** 2026-07-13 · **Source:** live incident for 茧房建筑师协会 / job 407

## Goal and background

The account stopped ingesting after `src/services/collector/governor.ts:172-183`
treated an inconclusive `queryPrimaryInfo` failure as a confirmed login loss;
`recordProbeResult(false)` at `governor.ts:248-262` then latched the account in
`needs-login` even though restarting the same browser profile recovered without
new credentials. Separately, `/api/admin/history-jobs` at
`src/viewer/routes/admin.ts:114-130` returns the durable job status verbatim, so
`frontend/src/admin/jobs/JobsTable.vue:26-62` displays `running` and keeps the
duration clock advancing after the collector heartbeat has gone stale.

## Implementation steps

1. [x] Add a governor regression test proving malformed/timeout probe failures
       are inconclusive, keep the account degraded but acquisition-capable, and do
       not enter `needs-login`; retain confirmed-auth behavior.
2. [x] Change probe failure handling so only explicit auth failures latch
       `needs-login`; transient/malformed/HTTP failures enter a cautious half-open
       recovery state, while explicit risk-control remains breaker-protected.
3. [x] Add an admin history-jobs route regression test for a stale worker
       heartbeat and expose a derived paused runtime status without mutating the
       durable job state.
4. [x] Render paused jobs with a dedicated localized badge and freeze their
       displayed elapsed time at the last job update; keep polling and cancellation
       behavior intact so a resumed collector is reflected automatically.
5. [x] Document both fixes in `CHANGELOG.md`, run targeted tests/typecheck/full
       tests, perform the required two-axis review, and commit only this task's
       hunks/files.

## Design decisions and guardrails

- A malformed/timeout probe is evidence that the probe is inconclusive, not
  evidence that credentials are invalid. Ordinary session-bearing requests
  still retain their existing fail-safe malformed classification.
- `history_jobs.status` remains the durable scheduler state. The API adds a
  derived runtime presentation state based on the account's worker heartbeat;
  it does not rewrite jobs merely because a worker is temporarily offline.
- Heartbeat freshness uses the same 90-second threshold as crawler health.
- Preserve all unrelated dirty-worktree changes, including the active
  `verify-range-cookies` run; do not restart collector until that lease-owning
  verification process finishes.

## Verification

- [x] Governor targeted test red then green.
- [x] Admin history-jobs API and frontend jobs-table targeted tests red then green.
- [x] `npm run typecheck`.
- [x] `npm test` — 416 passed / 0 failed.
- [x] Relevant Playwright test.
- [x] `npm run build`.
- [x] `git diff --check` and two-axis code review. Review findings resolved:
      probe-specific transient counters cover malformed/timeout/HTTP/unknown;
      missing-heartbeat behavior is tested; probe transitions are explicitly named;
      worker-health mapping and runtime-status types are shared.

---

# Fix: classify FID assets correctly and remove untyped escape hatches

**Date:** 2026-07-14 · **Source:** live collector FID/pg warning incident and follow-up type-safety request

## Goal and background

The collector repeatedly logged `failed to fetch fid meta` because
`src/weibo/normalizer.ts` classified nested linked-status `fid` values as WebIM
upload attachments. MSS returned permanent file-not-found responses for those
IDs. The same log window exposed overlapping pg Client queries caused by
parallel alert-outbox inserts inside one transaction. The follow-up requirement
is to replace explicit `any` variables, parameters, return values and assertions
with concrete SDK/domain types or `unknown` plus narrowing.

## Implementation steps

1. [x] Add red/green regressions for linked-status FID classification and
       overlapping transaction-client queries.
2. [x] Restrict MSS attachments to top-level `message.fids`; add migration 0025
       to remove unresolved/confirmed-error nested FID assets while preserving
       messages, top-level FIDs and already-resolved historical previews.
3. [x] Sequence alert-outbox writes on the transaction client.
4. [x] Replace all 36 explicit-any sites under `src/` and `frontend/` with
       Pino, Telegraf, Discord, repository patch, permission, rule, cursor-query and
       JSON boundary types.
5. [x] Re-run static, targeted, full-suite and live collector verification.

## Design decisions and guardrails

- Do not alter message/history cursors, history-job scheduling, catch-up pacing
  or fetch-older semantics.
- Top-level WebIM `fids` remain fully enriched; nested linked-status assets keep
  their independent status/image/URL extraction.
- External JSON is `unknown` until narrowed; dynamic SDK loading retains
  concrete imported types.
- Repository patch methods accept named domain patch types instead of raw
  request bodies.
- Preserve all unrelated dirty-worktree changes and stage only this task's
  files/hunks.

## Verification

- [x] Static explicit-any scan: 36 → 0.
- [x] `npm run typecheck` (backend, frontend and frontend e2e configs).
- [x] Type-change targeted tests: 54 passed / 0 failed.
- [x] Crawler-path targeted tests: 67 passed / 0 failed.
- [x] `npm test`: 419 passed / 0 failed.
- [x] `git diff --check`.
- [x] Live collector smoke: realtime subscriptions and latest polls active,
      top-level FID enrichment successful, repair command successful, zero FID
      failures and zero pg overlap warnings.

# Fix: host clock rollback wedges collector and strands stale jobs (415/418/419)

**Date:** 2026-07-15 · **Branch:** `dev`
Source: `docs/bug-2026-07-15-rtc-clock-rollback-stale-jobs.md` (RTC contained local
time, kernel read it as UTC, NTP stepped the clock back 8h at 08:07:51 UTC).

## Goal

Make the collector resilient to a large backward wall-clock step and durably
repair the contaminated `history_jobs` rows, then recover the live stack
(jobs 415/418/419 are still stale and both account workers are wedged now).

## Live diagnosis (confirmed against the running stack)

- `governor.ts:52` clocks the governor with `Date.now()`; `refill()`
  (`governor.ts:388-394`) clamps negative elapsed to 0 **without re-anchoring
  `lastRefillAt`**, so after the rollback the token bucket refills nothing for
  ~8h and `acquire()` (`governor.ts:148-155`) spins in short sleeps forever.
  Both account-worker loops are wedged inside that spin: worker heartbeats and
  account-lease renewals stopped at the rollback second (DB deltas ~+27.6ks),
  while browser-push realtime events (separate path) keep flowing.
- Job 419: `running`, lease expired, future `next_run_at` (+114ks). The
  suspicious-future reclaim in `claimDueHistoryJob` (`groups.ts:592-599`)
  requires `lease_owner IS NULL`, so this shape is unreclaimable until
  `next_run_at` passes (~31h).
- Jobs 415/418: future `created_at`/`started_at`/`updated_at`/`next_run_at`
  persisted from DB `now()` while the whole host clock was wrong. The 07-10
  fix (DB time as source of truth) cannot help when PostgreSQL itself is wrong;
  nothing repairs the rows afterward.

## Implementation steps

1. [x] Governor: default clock uses `performance.now()` (monotonic; immune to
       wall steps in both directions). Harden `refill()` to re-anchor
       `lastRefillAt` and clamp `cooldownUntil`/`rateLimitUntil`/`degradedUntil`
       when an (injected) clock steps backward. Regression test with a
       backward-stepping ManualClock proving `acquire()` still refills.
2. [x] `claimDueHistoryJob`: widen the suspicious-future reclaim to accept
       running jobs whose lease has **expired** (not only `lease_owner IS NULL`).
       Regression test constructing the job-419 shape via a 1s lease.
3. [x] New repo method `reconcileClockSkewedHistoryJobs(accountId, now?)`:
       one UPDATE over active jobs that clamps impossible-future
       `created_at`/`started_at`/`updated_at` to now, clamps `next_run_at` to now
       for contaminated rows or rows beyond the kind-specific legitimate horizon
       (mirrors the claim thresholds), and clears far-future leases. Wrapper
       `sweepClockSkewedJobs` in `history.ts` publishes repaired jobs; called from
       the 30s heartbeat-cadence maintenance block (breaker-independent), same as
       the duration sweeper.
4. [x] Backward-step observability: log a warning from the account maintenance
       pass when wall time steps backward across a tick (mirror of the existing
       suspend detector; no recovery action — the reconciler handles durable
       repair and message continuity is unaffected by a backward step).
5. [x] Tests: governor rollback test; repo tests for the expired-lease reclaim
       and the reconciler (contaminated rows repaired; legitimate future schedules
       untouched); full `npm test` + `npm run typecheck`.
6. [x] Deploy: rebuild collector image, restart the wedged collector. Verify
       live: fresh heartbeats/lease renewals, jobs 415/418/419 repaired and
       claimable, catch-up 418 resumes from its stored cursor (180 saved messages
       preserved), audit query returns no active row beyond its legitimate
       schedule, open sessions eventually sealed.
7. [x] Record the resolution in the bug doc; commit only this task's hunks
       (the finished 07-12 suspend/resume WIP was committed first as its own
       commit, since this fix's rollback logging builds on its clock sampling).

## Design decisions and guardrails

- The governor is in-memory, relative-time state — a monotonic clock is the
  correct source; no durable timestamps flow out of it.
- Do NOT add an application NTP client (07-10 decision stands); host-level
  RTC/NTP hygiene is documented in the bug doc as ops work.
- The reconciler treats `created_at`/`started_at`/`updated_at` in the future
  (beyond a 60s allowance) as proof of clock contamination and clamps
  `next_run_at` too; otherwise `next_run_at` is only clamped beyond the same
  kind-specific horizon `claimDueHistoryJob` uses, so legitimate periodic
  schedules (e.g. profile-sync +24h) are never touched.
- Preserve unrelated dirty-worktree changes (suspend/resume WIP, .dockerignore).

## Verification

- [x] Red→green regression tests: both governor rollback tests fail against the
      old `refill()` (verified by temporary revert) and pass with the fix; new repo
      tests pass; full suite 425/425, typecheck clean.
- [x] Live recovery: after rebuild+restart the new workers stole the stale
      future account leases; the clock-skew sweep repaired 415/418/419 within one
      30s cadence; catch-up 418 resumed from its cursor (180 preserved → 300 saved,
      `target-reached`); startup catch-up 420 sealed the wedged window (380 saved,
      `target-reached`); profile-syncs 415/419 completed and re-queued daily
      successors 421/422; heartbeats/leases fresh; audit query shows only
      legitimate +24h schedules; zero open crawl-session gaps.

---

# Follow-up: close inferred `any` gaps at typed boundaries

**Date:** 2026-07-15 · **Branch:** `dev`

## Goal

Remove inferred `any` variables and contextually untyped callback parameters
from the checked backend, frontend, and E2E TypeScript projects without
changing runtime behavior.

## Implementation steps

1. [x] Type uninitialized locals, `Array.isArray` results, JSON parsing, and
       PostgreSQL query rows with domain or `unknown` types.
2. [x] Type promise rejection/error callback boundaries as `unknown`.
3. [x] Validate test JSON response/request objects before narrowing them.
4. [x] Preserve unrelated dirty-worktree changes and commit only this task's
       files and hunks.

## Verification

- [x] Compiler API scan: zero direct `any` variables/parameters in `src/`,
      `frontend/src/*.ts`, and `frontend/e2e/*.ts` (Vue's external handler generic
      defaults remain outside application-owned types).
- [x] `npm run typecheck`.
- [x] `npm run build`.
- [x] `npm test` — 419 passed / 0 failed.
- [x] `git diff --check`.

---

# Review: obvious bugs in the current codebase

**Date:** 2026-07-15 · **Branch:** `dev`

## Goal

Inspect the current backend and frontend for clear correctness defects, with
priority on the 14 commits currently ahead of `origin/dev`, and report only
actionable findings supported by file/line evidence.

## Background

- The current change range is `origin/dev...HEAD` (106 files, primarily
  collector recovery, history-job integrity, notification-admin UI, and
  type-boundary cleanup).
- Existing verification commands are declared in `package.json`: `npm test`,
  `npm run typecheck`, and `npm run build`.
- The review must preserve the user's unrelated dirty worktree files and must
  not make product-code changes unless explicitly requested after findings are
  reported.

## Review steps

1. [x] Run automated tests, TypeScript checks, and the production build to
       catch immediate regressions.
2. [x] Inspect the current diff and high-risk backend paths (job claiming and
       reconciliation, collector scheduling, time handling, profile scraping,
       route validation) for correctness and concurrency bugs.
3. [x] Inspect changed frontend/API integration paths for stale state,
       validation, and request/response mismatches.
4. [x] Reproduce or otherwise prove each candidate finding; discard purely
       stylistic or speculative concerns.
5. [x] Report findings by severity with precise file/line anchors and note
       verification coverage and remaining review limits.

## Guardrails

- Do not overwrite or clean existing untracked/modified files.
- Treat tests passing as evidence, not proof; focus manual inspection on
  uncovered edge cases.
- Do not report an issue unless the affected runtime path and failure mode are
  concrete.

## Verification

- [x] `npm test` — 449 passed / 0 failed.
- [x] `npm run typecheck`.
- [x] `npm run build`.
- [x] `git diff --check`.
- [ ] `npm run test:frontend` — 37 passed / 2 failed because
      `admin-operations.spec.ts` still looks for the removed `关键词提醒` and
      `Telegram 配置` top-level tabs after they were consolidated into `通知系统`.

## Confirmed findings

1. Channel enable/disable PATCHes omit `label`, but the route substitutes
   `Bot`/`Discord`; both repositories always persist the supplied label. A
   toggle therefore renames the channel. Reproduced through Fastify injection:
   `Original Label` became `Bot` after `{ enabled: false }`.
2. Rule writes accept a `targetId` owned by a different platform/channel. The
   schema only foreign-keys the target id and neither the route nor repository
   verifies the target scope. Reproduced by creating a channel-A rule pointing
   at channel-B's target; the API returned 200 and persisted the mismatch.
3. Silent hours use the matcher process's local timezone rather than the
   configured IANA timezone. The provided Docker service has no `TZ`, so an
   Asia/Shanghai 23:30 instant is evaluated as UTC 15:30 and a 23:00-07:00
   silence window incorrectly allows the push.
4. `rangeBoundaryEpoch` validates only `day <= 31`; JavaScript normalizes
   impossible dates. Reproduced: `2026-02-31` was accepted as
   `2026-03-03 00:00:00`, and `2026-04-31 12:00` as May 1.
5. The frontend E2E suite contains two obsolete admin-operation tests and is
   currently red (37/39), even though unit tests, typecheck, and build pass.

---

# Fix: confirmed notification, timezone, date, and E2E defects

**Date:** 2026-07-15 · **Branch:** `dev`

## Goal

Fix all five defects confirmed by the preceding review, add regression coverage
at their public seams, run the complete verification suite, review the resulting
diff, and commit only this task's tracked changes.

## Background

- `src/viewer/routes/notify.ts:236-277` synthesized `Bot`/`Discord` labels for
  PATCH omissions, while `src/db/repo/telegram.ts:94-106` and
  `src/db/repo/discord.ts:84-97` always persisted the supplied label.
- `src/viewer/routes/notify.ts:448-470` accepted any numeric `targetId`, and
  `src/db/schema.ts:457-480` only foreign-keyed that id without ensuring its
  platform/channel matched the rule.
- `src/notify/rules.ts:176-190` evaluated silent hours through process-local
  `Date` fields even though `src/services/matcher-service.ts:13-17` already
  loads the configured IANA timezone.
- `src/time.ts:80-97` bounded a day at 31 but allowed JavaScript date
  normalization to roll impossible dates into the next month.
- `frontend/e2e/admin-operations.spec.ts:19-47` still targeted the removed
  top-level keyword-alert and Telegram-config tabs instead of the consolidated
  notification center.

## Test seams

- **Admin HTTP API:** Fastify injection in `src/viewer/routes/api.test.ts` for
  partial channel PATCH behavior and scoped notification-rule writes.
- **Repository invariant:** `RulesRepo` through `src/db/repo/notify.test.ts`, so
  non-HTTP callers cannot persist a cross-channel target either.
- **Push-strategy domain function:** `evaluatePushStrategy` in
  `src/notify/rules.test.ts`, using a fixed epoch and configured IANA timezone.
- **Time parser:** exported `rangeBoundaryEpoch` / day helpers in
  `src/time.test.ts`, using known leap/non-leap calendar examples.
- **Admin browser flow:** Playwright in `frontend/e2e/admin-operations.spec.ts`,
  updated to the consolidated notification center and current API routes.

## Implementation steps

1. [x] Red: add API/repository regression tests proving state-only channel
       PATCHes preserve labels and rule targets cannot cross platform/channel
       boundaries (create, reassignment, and import preview/apply paths).
2. [x] Green: make channel labels truly optional on updates; enforce the
       `(platform, channelConfigId, targetId)` invariant in `RulesRepo`; translate
       scope failures into HTTP 400 responses and import-preview row errors.
3. [x] Red→green: add configured-timezone silent-hour coverage, thread
       `config.timezone` from the matcher into push-strategy evaluation, and resolve
       wall-clock minutes with `Intl.DateTimeFormat` rather than process-local time.
4. [x] Red→green: reject impossible calendar dates (including non-leap Feb 29
       and 30-day-month day 31) in both range and date-only helpers while retaining
       valid leap days and sub-day semantics.
5. [x] Replace the two obsolete Playwright cases with current notification-rule
       and channel-create flows; run the targeted E2E file until green.
6. [x] Run targeted tests after each slice, then full backend tests, typecheck,
       production build, full frontend E2E, and `git diff --check`.
7. [x] Review `HEAD` versus the pre-fix commit, address review findings, update
       this plan, and commit only the intended tracked files.

## Design decisions and guardrails

- The rule-target scope check belongs in the repository as a final invariant;
  route checks exist only to return a useful 400/preview error.
- PATCH omission means "preserve existing value". Empty user-supplied labels
  remain an input-validation concern and must not be synthesized during update.
- Silent hours follow `AppConfig.timezone`, matching rendering and range-query
  semantics; tests must not depend on the host/container `TZ`.
- No schema migration is required: the target invariant is enforced before
  writes because PostgreSQL cannot express the current cross-table composite
  relationship with the existing columns alone.
- Preserve `.dockerignore` and all pre-existing untracked files. Do not stage
  generated `public/` or `test-results/` artifacts.

## Verification

- [x] Targeted backend regression tests — 49 passed / 0 failed across the
      notification repo, rule engine, matcher event path, time parser, and viewer API.
- [x] Targeted `frontend/e2e/admin-operations.spec.ts` — 3 passed / 0 failed.
- [x] `npm test` — 454 passed / 0 failed.
- [x] `npm run typecheck`.
- [x] `npm run build`.
- [x] `npm run test:frontend` — 39 passed / 0 failed.
- [x] `git diff --check`.
- [x] Post-implementation code review — Spec axis found no correctness or scope
      issues. Standards findings were addressed by adding anchored background,
      completing task state, and centralizing rule-scope HTTP error translation.
- [x] Focused commit created and amended after review; unrelated `.dockerignore`
      and untracked artifacts remain outside the commit.

## Post-implementation review

- **Spec:** no findings; all five confirmed defects and their named test seams
  are implemented.
- **Standards:** the missing anchored background and stale checklist state were
  corrected. Repeated `RuleTargetScopeError` catch blocks were consolidated into
  `runRuleWrite`. The remaining data-clump/shared-channel-adapter suggestions are
  optional structural refactors rather than correctness defects and were not
  expanded into this focused bug-fix change.

---

# Audit: 2026-07-16 message-capture completeness

**Date:** 2026-07-16 · **Branch:** `dev`

## Goal

Determine whether every message currently visible from the Weibo group API for
today (2026-07-16, using the application's configured timezone) is present in
PostgreSQL, and separately check whether collector/catch-up health indicates any
unresolved ingestion gap.

## Background

- `src/tools/verify-range.ts:129-326` provides an API-to-database message-ID
  comparison, but its date-only boundaries are UTC and it defaults to only the
  most recently updated account and first tracked group.
- `README.md:327` exposes persisted coverage and open-gap state through the
  groups API, while `history_jobs`, `crawl_sessions`, and worker logs provide the
  durable catch-up/health evidence.
- The current local date is 2026-07-16 in `Asia/Singapore`; the configured
  application timezone and tracked group/account set must be confirmed before
  interpreting "today".

## Investigation steps

1. [x] Inspect runtime configuration, tracked accounts/groups, and database
       coverage for the exact configured-timezone day boundary.
2. [x] Inspect collector heartbeat/log tail, crawl-session gaps, and active or
       failed history jobs for evidence of an unresolved ingestion window.
3. [x] Run an API-to-database ID comparison for every tracked group over today's
       exact time window (or document any verifier/runtime limitation and use the
       strongest available direct API evidence).
4. [x] Re-query the database after verification to account for messages arriving
       during the audit, then report counts, latest timestamps, missing IDs, and the
       confidence/limitations of the verdict.

## Guardrails

- Do not mutate message, crawl-session, or history-job data while auditing.
- Do not alter or stage pre-existing `.dockerignore` or untracked artifacts.
- Distinguish "all messages visible from the API at check time" from future
  messages that may arrive later in the calendar day.

## Verification

- [x] Exact configured-timezone boundary: `2026-07-16 00:00:00` through
      `2026-07-16 18:25:00`, `Asia/Shanghai` (UTC+08:00).
- [x] Every tracked group checked rather than relying on the verifier default.
- [x] API-visible IDs compared with stored IDs through the logged-in browser
      profiles: `要开心鸭14群` 16 API / 16 DB, and `茧房建筑师协会`
      648 API / 648 DB. Both had `missingCount=0` and `dbOnlyCount=0`.
- [x] Runtime and durable gap/job health checked: zero open crawl-session gaps,
      zero queued/running catch-up jobs, both worker heartbeats `active` with closed
      breakers and successful polls at 18:27 local time.

## Result

- No message visible from either tracked group's Weibo API was missing from the
  database at the 18:25 cutoff.
- A post-verification database read found three newer messages in
  `茧房建筑师协会` (651 total for the day, latest 18:27:02); the restarted
  collector had already persisted them. `要开心鸭14群` remained at 16 messages,
  latest 16:13:26.
- The cookie-only verifier returned a malformed response for both accounts, so
  the definitive comparison used the same logged-in persistent Chromium
  profiles as production, page size 50, and walked to before midnight. The
  temporary verifier was removed afterward.

---

# Feature: reply to a message from the viewer context menu

**Date:** 2026-07-16 · **Branch:** `dev`

## Goal

Add a “回复该消息” action to each message's right-click menu. Selecting it should
open a visible reply target above the composer, focus the text box, and send the
typed text using the quote/reply format already produced by Weibo group chat.

## Background

- `frontend/src/viewer/ViewerApp.vue:274-293` currently builds the message
  context menu with copy-only actions and owns the active account/group state.
- `frontend/src/viewer/Composer.vue:1-53` owns the text draft and invokes
  `useComposer`; it has no reply target or imperative focus behavior today.
- `frontend/src/composables/useComposer.ts:12-38` posts a single `content`
  string to the existing send endpoint, which already accepts arbitrary text up
  to 5000 characters (`src/viewer/routes/v1.ts:15,363-383`).
- Persisted real replies use ordinary message content in the form
  `「quoted message」`, a dashed separator, then the reply text; their raw JSON
  contains no reply/quote key. Sender/mention variants are plain client-generated
  text rather than reply metadata. No backend or schema change is therefore
  needed.

## Test seam

- Browser-visible viewer behavior in `frontend/e2e/viewer.spec.ts`: right-click
  a rendered message, choose Reply, observe the reply preview and focused
  composer, send a draft, and assert the public POST payload contains the exact
  known-good Weibo quote format.
- Pure reply-format coverage in `frontend/e2e/models.spec.ts` protects the
  5000-character send limit. The mock browser API stubs the external Google
  Fonts stylesheet so this user-behavior seam does not depend on public network.

## Implementation steps

1. [x] Red: make the viewer harness independent of the external font CDN, add a
       focused Playwright case for the message-menu Reply flow, and run only that
       case to prove the action/preview/payload are absent.
2. [x] Green: keep the selected reply message in `ViewerApp`, add the context
       menu action, pass the target into `Composer`, and clear it on group/account
       navigation or explicit cancel.
3. [x] Render an accessible compact reply preview, focus the textarea when a
       target is selected, and compose the outbound text as the observed quote +
       separator + user draft without injecting a mention.
4. [x] Add synchronized Chinese/English labels, then run the focused E2E case,
       frontend typecheck, production build, full backend tests, and full frontend
       E2E suite.
5. [x] Review the feature diff against this plan, address findings, update this
       checklist, and commit only the intended feature files.

## Design decisions and guardrails

- This is a viewer/composer feature; retain the existing send API and do not add
  reply metadata that Weibo itself does not persist.
- The draft remains separate from the quoted target so users can cancel Reply
  without losing what they typed.
- Clear the reply target only after a successful send, explicit cancel, or a
  change of account/group; a failed send must retain both target and draft.
- System/media messages remain replyable. Missing content gets a localized media
  fallback; sender metadata is display-only and is never injected into content.
- Preserve the pre-existing `.dockerignore` change and all untracked artifacts;
  do not stage generated `public/` or `test-results/` output.

## Verification

- [x] Focused reply E2E was red on the missing “回复该消息” menu item, then
      green after implementation; the full viewer file passes 6/6 cases.
- [x] `npm run typecheck`.
- [x] `npm run build`.
- [x] `npm test`.
- [x] `npm run test:frontend` — 41/41 passed.
- [x] `git diff --check` and post-implementation review.
- [x] Rebuilt and restarted the Docker `viewer`; `/health/ready` returned
      `{"ok":true}` and the deployed asset bundle contains “回复该消息”.

## Post-implementation review

- **Spec:** final re-review found no missing, incorrect, or extra user-visible
  behavior. Re-selecting Reply for the same message now focuses the composer on
  every invocation, and failed sends retain both the reply target and draft.
- **Standards:** reply normalization and length budgeting were moved into
  `frontend/src/utils/messageReply.ts`; the 5000-character API contract is a
  single shared constant in `src/types.ts`, consumed by both backend validation
  and frontend composition. The external-font E2E stub is documented as test
  isolation, and the temporary failed-request diagnostic was removed.
- Long quoted messages are truncated with an ellipsis while preserving the user
  draft and keeping the final payload within the API limit. Focus, cancel,
  success, failure, exact wire text, and maximum-length behavior are covered.

---

# Review: reply feature after deployment

**Date:** 2026-07-16 · **Fixed point:** `2503180` · **Commit:** `45be467`

## Goal

Perform a fresh correctness and standards review of the deployed right-click
Reply feature, including localized UI behavior and non-destructive live smoke
coverage, and report any remaining defects or risks.

## Background

- Reply normalization, quote budgeting, and image-placeholder handling live in
  `frontend/src/utils/messageReply.ts:11-48`.
- The composer turns a selected target into preview and outbound content in
  `frontend/src/viewer/Composer.vue:28-65`; both locale dictionaries carry the
  reply labels/fallbacks at `frontend/src/i18n/locales/zh-CN.ts:38-46` and
  `frontend/src/i18n/locales/en.ts:38-46`.
- Browser-visible focus, cancel, failure, localization, and payload behavior are
  exercised in `frontend/e2e/viewer.spec.ts:61-130`, backed by the fixtures at
  `frontend/e2e/support/mock-api.ts:20-57`.

## Review steps

1. [x] Re-review `2503180...45be467` independently against repository standards
       and the user-facing Reply specification.
2. [x] Inspect reply formatting, focus/state transitions, length boundaries,
       i18n, and API-contract sharing for uncovered edge cases.
3. [x] Smoke-test the deployed viewer without sending a real group message:
       verify health, Chinese/English context-menu labels, reply preview, focus,
       cancel behavior, and account/group navigation cleanup.
4. [x] Record findings by severity and distinguish confirmed defects from
       residual product limitations.

## Guardrails

- Do not send a message to a real Weibo group during review.
- Do not modify or stage the pre-existing `.dockerignore` or untracked files.
- Do not change code unless a confirmed issue is found; report clean results as
  such rather than manufacturing refactors.

## Review result

- The structural/spec review found no missing UI or i18n behavior, but the live
  product semantics were wrong: the formatter automatically appended
  `@原发送者` after the separator. The user-provided known-good reply omits that
  mention, and the native web UI never puts automatic sender context there.
- The failed smoke assertion initially reflected a fresh browser choosing
  English from its locale, not an i18n defect. Both locale labels are present.
- Review also identified small formatter/test duplication that can be removed
  while fixing the confirmed reply-text defect.

---

# Fix: do not auto-mention the original sender in replies

**Date:** 2026-07-16 · **Parent commit:** `45be467`

## Goal

Match the user's known-good persisted reply content: `「quoted message」`, the
dashed separator, then only the user's draft. Keep the sender name in the
composer preview, but never insert `@sender` into the outgoing message
automatically.

## Background

- The deployed formatter inserted `@sender` while building the envelope in
  `frontend/src/utils/messageReply.ts:31-48`; the composer consumes that result
  at `frontend/src/viewer/Composer.vue:28-65`.
- The viewer's server-side send client posts ordinary text through
  `src/viewer/services/weibo/client.ts:135-146`. The live Playwright capture
  confirmed no separate reply ID/annotation is required.
- Exact text/image payloads and the 5000-character boundary are locked down in
  `frontend/e2e/models.spec.ts:67-88` and
  `frontend/e2e/viewer.spec.ts:61-107`; synchronized UI fallback labels live in
  `frontend/src/i18n/locales/zh-CN.ts:38-46` and
  `frontend/src/i18n/locales/en.ts:38-46`.

## Feedback loop and test seam

- `frontend/e2e/viewer.spec.ts` asserts the public POST payload after selecting
  Reply from the rendered message context menu.
- `frontend/e2e/models.spec.ts` asserts the pure reply formatter's exact output
  and 5000-character boundary.
- User-provided known-good example is the source of truth; it contains no
  automatic mention after the separator.

## Native Weibo Playwright probe

- Stopped the collector, launched Chromium with `/app/profiles/chnut`, opened
  `https://api.weibo.com/chat#/chat`, selected `茧房建筑师协会`, right-clicked
  the real message `真好看`, and clicked the native `回复` action.
- Entered a unique probe draft, intercepted
  `POST https://api.weibo.com/webim/groupchat/send_message.json`, and aborted the
  request before it reached Weibo. The collector was then restarted and resumed
  successful latest polls for both accounts. A database search for the unique
  probe text returned zero rows, confirming the optimistic browser bubble was
  never delivered.
- The form contains ordinary send fields (`content`, `id`, `media_type`,
  `annotations`, `is_encoded`, `source`, and `setTimeout`) and no reply message
  ID or reply annotation. Reply semantics are therefore entirely encoded in
  `content`; the existing backend send route remains the correct integration
  seam.
- The current web client placed sender context inside the quoted block
  (`「@ScaryLeopard419:真好看」`), not after the separator. Persisted replies
  show multiple client variants, including the user's required no-sender quote,
  so this viewer follows the explicit known-good example and injects no mention.
- Native/persisted image replies quote `图片`; `分享图片` is the incoming
  message's display placeholder and must not be copied into the reply envelope.

## Implementation steps

1. [x] Red: change both expected payloads to omit `@sender` and run the focused
       cases to reproduce the current incorrect insertion.
2. [x] Green: remove sender mention generation from the reply envelope while
       retaining normalized sender data for the visible preview.
3. [x] Centralize reply-envelope budgeting and keep the separator private;
       deduplicate the repeated E2E “start reply” interaction, normalize image
       placeholders to localized `图片` / `Image`, and cover both locales.
4. [x] Run focused tests, typecheck, build, complete backend/frontend suites,
       and review the diff against both standards and the requested behavior.
5. [x] Commit the fix and redeploy the viewer.

## Guardrails

- Do not remove the sender name from the reply preview.
- Do not strip or rewrite an `@mention` that the user typed in their own draft.
- Preserve draft/cancel/failure behavior and the shared 5000-character limit.
- Do not stage the pre-existing `.dockerignore` or unrelated untracked files.

## Verification

- [x] Correct no-mention payload was red before the fix and green afterward.
- [x] Image reply regression was red on `「分享图片」` and green on
      `「图片」`; focused text/image/i18n Playwright cases pass 4/4.
- [x] `npm run typecheck`, `npm run build`, and `npm test` (454/454).
- [x] `npm run test:frontend` (42/42).
- [x] Post-fix standards/spec review.
- [x] Committed as `fix: match native Weibo reply format`, rebuilt/restarted
      `viewer`, and verified Docker health plus `/health/ready` = `{"ok":true}`.

## Post-fix review

- **Spec:** no findings. The final worktree preserves sender-only preview data,
  user-written mentions, cancel/failure state, and the 5000-character limit
  while producing the requested no-auto-mention text and image envelopes.
- **Standards:** the first pass found missing `task.md` background anchors and a
  stale mock admin message total. Both were corrected; the final re-review found
  no documented-standard violations or remaining baseline smells.
- **Deployment:** the rebuilt `weibogroup-viewer-1` container reached `healthy`;
  the collector remained online and continued polling both configured accounts.

---

# Match the native Weibo web send request exactly

**Date:** 2026-07-16 · **Parent commit:** `6418fac`

## Goal

Make viewer text replies use the same quote envelope, endpoint URL, form fields,
field order, and WebIM `clientid` source as the current Weibo web chat request
captured by the user.

## Background

- The native web client builds text replies as
  `「@sender:original content」`, then the 15-part dashed separator and the
  user's draft. The current formatter retains `sender` but omits it from the
  quote at `frontend/src/utils/messageReply.ts:6-48`.
- The current server request adds `source`/`t` to the URL and posts `fids=0` plus
  empty annotations at `src/weibo/urls.ts:66-70` and
  `src/viewer/services/weibo/client.ts:134-149`.
- The official `app.fcf62844.js` constructs the text body in this order:
  `setTimeout`, `content`, `id`, `media_type`, `annotations`, `is_encoded`; its
  Axios interceptor appends `source=209678993`. `annotations.clientid` is the
  server-issued Bayeux/CometD client ID returned by the WebIM handshake, the same
  mechanism already implemented in `src/weibo/realtime.ts:176-198`.
- Formatter behavior is covered at `frontend/e2e/models.spec.ts:67-88` and the
  browser payload seam at `frontend/e2e/viewer.spec.ts:61-107`. The backend send
  seam is characterized in `src/viewer/services/weibo/client.test.ts:74-97`.

## Implementation steps

1. [x] Red: update formatter/E2E expectations to include `@sender:` inside the
       quoted block, including a nested-reply fixture, and add a backend assertion
       for the exact native URL/body/header contract.
2. [x] Green: make reply budgeting include the sender prefix and preserve the
       original message verbatim inside the outer quote.
3. [x] Obtain a real WebIM client ID through the authenticated Bayeux handshake,
       then post exactly the native text fields in native insertion order; remove
       `fids`, URL `source`, and URL timestamp parameters.
4. [x] Run focused tests, typecheck, build, all backend tests, and all frontend
       Playwright tests; perform standards/spec review and fix all findings.
5. [x] Commit the correction, rebuild/restart `viewer`, and verify health.

## Design decisions and guardrails

- Treat the user's captured successful request and the official current web
  bundle as the source of truth; older mobile/persisted variants do not override
  the requested web-client parity.
- `clientid` must be server-issued, not a fabricated random string. Reuse the
  authenticated cookies and the same Bayeux handshake payload as the collector.
- The WebIM host currently omits its intermediate certificate. Pin that
  intermediate only in the one-shot handshake transport, combine it with
  Node's normal roots, close the dispatcher after reading the response, and
  never disable TLS verification.
- Preserve both the quoted message and the user-entered textarea value verbatim;
  use trimming only to reject an all-whitespace send.
- Account for the handshake and message POST as two external Weibo requests at
  the shared fetch boundary so collector governance sees the real request load.
- Match the normal text/reply request shown by the user. Do not add media-only
  fields (`fids`, `return_detail`, `video_pic_fid`) to text sends.
- Keep image quote normalization, i18n preview labels, draft retention, failed
  send behavior, and the shared 5000-character content limit.
- Do not send another live group message during verification. Do not stage the
  pre-existing `.dockerignore` change or unrelated untracked files.

## Verification

- [x] Exact native nested reply content is red before the change and green after.
- [x] Backend test proves exact URL and ordered form entries, including a real
      handshake-derived `annotations.clientid`.
- [x] `npm run typecheck`, `npm run build`, `npm test`,
      `npm run test:frontend`, and `git diff --check`.
- [x] Final review, commit, deployment, and `/health/ready` check.

## Result

- Exact native reply envelope, nested quote preservation, ordered form body,
  RFC3986 encoding, clean POST URL, and handshake-issued `clientid` are covered
  by focused browser/backend assertions.
- `npm run typecheck`, `npm run build`, all 454 backend tests, all 42 frontend
  Playwright tests, and `git diff --check` pass.
- Standards and spec reviews report no remaining findings.
- The scoped TLS transport succeeds against WebIM from both the host and the
  Node 22 viewer container without disabling certificate verification.
- The rebuilt viewer is healthy and `/health/ready` returns `{\"ok\":true}`;
  no additional group message was sent during verification.

---

# Harden the AI REST API and add API-token lifecycle

**Date:** 2026-07-18 · **Parent commit:** `b0c46a3`

## Goal

Make `/api/v1` a strict, typed, bounded API suitable for AI tool use; repair
non-authentication correctness defects; and add one-time API-token creation,
listing, revocation, destruction, expiration, and read/write scope enforcement.

## Background

- Date parsing and account/group scope checks were inconsistent at
  `src/viewer/routes/v1.ts:418-795`; malformed filters could silently become broad
  queries.
- Message keyset order at `src/db/repo/messages.ts:381-540` and
  `src/db/utils.ts:104-124` did not
  include every unique ordering component and treated nullable timestamps
  inconsistently.
- Production and tests used different Swagger options at
  `src/services/viewer-service.ts:85-115` and `src/viewer/routes/api.test.ts:35-60`; schemas
  exposed an underspecified surface to AI clients.
- Account aggregation at `src/db/repo/accounts.ts:136-180` joined two one-to-many
  tables, and the asset proxy at `src/viewer/services/weibo/asset-proxy.ts:209-295` lacked
  redirect revalidation, a body limit, and an end-to-end timeout.
- No durable API-token model or Bearer hook existed in `src/db/schema.ts:15-33`,
  `src/db/index.ts:55-95`, or `src/viewer/routes/api.ts:17-29`.

## Implementation steps

1. [x] Add failing API/repository regressions for invalid dates, ambiguous or
       blank filters, account/group scope, complete message cursors, timezone
       buckets, deterministic pagination, and explicit sampling/truncation.
2. [x] Implement strict date/query validation, stable machine errors, complete
       keyset ordering, cursor/filter binding, nullable-time handling, strict wire
       schemas, and configured-timezone aggregation.
3. [x] Add the `api_tokens` migration/repository and one-time `wg_ai_...` token
       generation; store SHA-256 only; implement list/revoke/destroy, expiration,
       last-used tracking, and `api:read`/`api:write` Bearer enforcement.
4. [x] Share one AI-focused OpenAPI configuration between tests and production,
       hide state-changing/internal routes, add stable operation IDs, relative
       server metadata, Bearer security, and typed 400/401/403 responses.
5. [x] Bound the asset proxy, remove account aggregation amplification, fix
       Boolean string handling, global/account word-cloud sampling, export
       truncation disclosure and CSV formula injection, and redact logged
       connection credentials.
6. [x] Run focused red/green tests, `npm run typecheck`, all backend tests, and
       `git diff --check`.
7. [x] Run the two-axis standards/spec review and repair every correctness
       finding, including forged cursor timestamps, blank identifiers, strict notify
       queries, and canonical realtime-state ordering.
8. [x] Stage only this work, inspect the staged patch, and commit it on the
       current branch.

## Design decisions and guardrails

- Existing route authentication gaps are intentionally outside this pass; API
  tokens protect `/api/v1` when `API_TOKEN_REQUIRED=true`, while the default
  stays `false` for development. Supplying an invalid token always fails.
- Raw token material is returned only from creation and never persisted or
  listed. Revocation keeps audit metadata; destruction permanently deletes it.
- The AI OpenAPI surface remains read-only. Admin token-management and binary
  export routes are deliberately hidden from tool discovery.
- Unknown or whitespace-only filters fail instead of broadening a query. Group
  IDs are account-scoped, and message cursors are opaque, versioned, and bound
  to their normalized filter/order tuple.
- Keep every in-memory export, word-cloud sample, upstream body, redirect chain,
  and external request bounded.
- Do not stage the pre-existing `.dockerignore`, architecture report, backups,
  scratchpad, review notes, or `verify-range-*.json` files.

## Verification

- [x] Focused API/OpenAPI/token/resource/order regressions pass.
- [x] `npm run typecheck` passes for backend, frontend, and frontend E2E types.
- [x] `npm run build` produces the production frontend bundles.
- [x] `npm test` passes (487/487).
- [x] `npm run test:frontend` passes (42/42).
- [x] JSON/YAML examples parse and `git diff --check` reports no whitespace errors.
- [x] Final Standards review has no hard violations or new high-value smells;
      final Spec review has no remaining findings after corrections.
- [x] Staged commit contains only files owned by this task; pre-existing user
      files remain unstaged/untracked.

## Result

- `/api/v1` now has strict typed inputs/outputs, stable errors, bounded queries,
  complete cursors, application-timezone analytics, and an AI-oriented OpenAPI
  document with a read-only discoverable surface.
- Durable one-time API tokens support listing, expiration, last-use tracking,
  independent read/write scopes, audit-preserving revocation, and permanent
  destruction without storing raw secrets.
- Both review passes are resolved; 487 backend tests, 42 frontend tests,
  typecheck, production build, example parsing, and staged diff checks pass.

---

# Add the admin AI API-token management UI

**Date:** 2026-07-18 · **Parent commit:** `33c6faf`

## Goal

Add a discoverable, localized admin page where an operator can create, inspect,
copy once, revoke, and permanently delete the API tokens used by AI clients, and
record the completed AI API/token work in `CHANGELOG.md`.

## Background

- The token lifecycle already exists at
  `src/viewer/routes/api-tokens.ts:49-125`, but no frontend client or admin view
  calls it.
- Admin navigation and route/history synchronization are centralized in
  `frontend/src/admin/AdminApp.vue:20-105`; the current `TabId`, path map, tab
  labels, and render branches do not include API tokens.
- Browser-level admin behavior is exercised through the public UI seam in
  `frontend/e2e/admin-core.spec.ts:1-95`, backed by the HTTP mock boundary in
  `frontend/e2e/support/mock-api.ts:72-270`.
- All visible admin strings live under `admin.tabs` / `admin.ui` in both
  `frontend/src/i18n/locales/zh-CN.ts:90-220` and
  `frontend/src/i18n/locales/en.ts:90-220`.
- `CHANGELOG.md:1-27` has no 2026-07-18 entry for the hardened AI API, API-token
  lifecycle, or its admin management page.

## Public test seam

- Use Playwright against the admin page and the public
  `/api/admin/api-tokens` HTTP contract. Verify rendered records, submitted
  typed payloads, one-time secret handling, revoke/delete state transitions,
  confirmation dialogs, navigation paths, and locale switching. Do not couple
  tests to Vue component internals.

## Implementation steps

1. [x] Add an in-memory typed token lifecycle to the Playwright mock API.
2. [x] Add one browser tracer test for opening the token tab and rendering the
       existing token metadata; run it red, then add the minimal admin tab/page.
3. [x] Add browser tracer coverage for creation, exact epoch-second expiry and
       scopes payload, one-time full-secret display/copy affordance, and list
       refresh; run red, then implement it.
4. [x] Add browser tracer coverage for revoke and permanent delete, including
       localized confirmation prompts; run red, then implement it.
5. [x] Add English-locale coverage for the token page and complete matching
       Simplified Chinese / English translations.
6. [x] Add a strict TypeScript API client with explicit token scope/status and
       request/response types. Keep timestamp conversion explicit and reject
       impossible/expired local expiry values before issuing a request.
7. [x] Add a 2026-07-18 changelog entry covering the AI-focused REST hardening,
       one-time scoped token lifecycle, and the new admin token-management UI.
8. [x] Run focused Playwright cycles, typecheck, production build, all frontend
       tests, all backend tests, and `git diff --check`.
9. [x] Run Standards and Spec reviews from `33c6faf`, repair findings, stage
       only task-owned files, inspect the staged patch, and commit on `dev`.

## Design decisions and guardrails

- Full token material is held only in transient component state after creation,
  is never put back into the list model, and is cleared when the one-time panel
  is dismissed or another token is created.
- The list shows only the server-provided prefix plus metadata. Active tokens
  can be revoked; every record can be permanently deleted after confirmation.
- `api:read` is selected by default. `api:write` is independently selectable;
  creation always sends at least one scope and never widens scopes implicitly.
- Convert a valid `datetime-local` value to Unix epoch seconds with an explicit
  finite/integer check. Omit `expiresAt` only when the field is actually blank;
  malformed or non-future values remain visible validation errors.
- Use semantic table/form/status markup, keyboard-operable controls, live status
  regions, responsive overflow, and existing admin visual tokens/classes.
- Every user-visible string, including statuses, confirmations, field hints,
  errors, and copy feedback, must exist in both locale files.
- Do not expose the raw token in URLs, logs, HTML attributes, list responses, or
  changelog examples. Do not change the backend token/auth contract in this UI
  task unless a verified integration defect requires it.
- Do not stage or modify the user's pre-existing `.dockerignore`, architecture
  report, backups, scratchpad, review notes, or `verify-range-*.json` files.

## Verification

- [x] Token admin E2E tests demonstrate red → green behavior at the browser/HTTP
      seam.
- [x] `npm run typecheck`, `npm run build`, `npm run test:frontend`, `npm test`,
      and `git diff --check` pass.
- [x] Standards and Spec reviews have no unresolved findings.
- [x] The scoped commit contains only the token-management UI, tests, i18n,
      changelog, and this plan update.

## Result

- `/admin/api-tokens` is now a dedicated admin tab and direct route whose token
  data loads independently from unrelated account/statistics endpoints.
- The typed frontend client and localized page support list, create with strict
  local-time-to-epoch validation, copy-once secret display, revoke, and permanent
  deletion. Full secrets never enter the list model and are cleared on dismissal.
- Every page label, status, confirmation, validation message, copy result, and
  API failure state has matching Simplified Chinese and English translations;
  backend error text is not exposed as untranslated UI.
- Browser tests cover navigation, metadata, direct loading, exact payloads,
  clipboard behavior, lifecycle actions, validation, failures, and English UI.
  All 49 frontend tests and all 487 backend tests pass; typecheck, production
  build, and diff checks pass.
- Final Standards and Spec re-reviews report no remaining in-scope findings, and
  the staged change excludes all pre-existing user files.

---

# Deploy the AI API-token admin page to Docker

**Date:** 2026-07-18 · **Parent commit:** `b6da7d0`

## Goal

Build the committed admin Token-management frontend into the viewer image,
recreate the running viewer container, and verify that the deployed service is
healthy and serves the new `/admin/api-tokens` page assets.

## Background

- `docker-compose.yml:54-82` defines the `viewer` service and its readiness
  healthcheck on `http://127.0.0.1:8787/health/ready`.
- `docker/viewer.Dockerfile:1-10` runs `npm run build` in its builder stage and
  copies the generated `public` directory into the runtime image.
- The current `weibogroup-viewer-1` container predates commit `b6da7d0`, so its
  bundled admin JavaScript cannot contain the new Token-management page.
- Nginx depends on the viewer healthcheck and proxies the externally visible
  service on ports 8080/8443.

## Implementation steps

1. [x] Build only the `viewer` Compose image from the current working tree.
2. [x] Recreate only the `viewer` service with its existing dependencies and
       environment; do not restart the collector or notification workers.
3. [x] Wait for the replacement container to report healthy.
4. [x] Verify `/health/ready`, `/admin/api-tokens`, and the deployed admin bundle
       contains the Token-management route/translation marker.
5. [x] Record the image/container result, keep unrelated files untouched, and
       commit this deployment record on `dev`.

## Guardrails

- Preserve PostgreSQL, Redis, collector, matcher, and notification-worker
  uptime; only the stateless viewer container should be replaced.
- Do not use `docker compose down`, remove volumes, prune images, or alter
  runtime environment values.
- Do not stage the user's pre-existing `.dockerignore`, reports, backups,
  scratchpad, or `verify-range-*.json` files.

## Verification

- [x] `docker compose build viewer` completes successfully.
- [x] `docker compose up -d --no-deps viewer` recreates the viewer and it becomes
      healthy.
- [x] Direct and nginx readiness probes return success.
- [x] The deployed admin HTML/bundle includes the `/admin/api-tokens` feature.

## Result

- Built `weibogroup-viewer:latest` (`sha256:b0b985d48150…`) and recreated only
  `weibogroup-viewer-1`; PostgreSQL, Redis, collector, matcher, Nginx, and both
  notification workers retained their existing containers.
- The replacement viewer reached `healthy`, and both direct port 8787 and Nginx
  HTTPS port 8443 return `{"ok":true}` from `/health/ready` (HTTP port 8080
  redirects to HTTPS as configured).
- `/admin/api-tokens` returns HTTP 200 through Nginx. The deployed admin chunks
  contain `/admin/api-tokens`, `AI API Tokens`, `生成 API Token`, and
  `永久删除 API Token`, confirming the new localized page is live.
- Viewer startup logs show PostgreSQL, Redis asset caching, event subscription,
  realtime broadcasting, and port 8787 initialization completed without errors.

---

# Verify a newly generated AI API token

**Date:** 2026-07-18 · **Parent commit:** `ed00725`

## Goal

Confirm that the operator-provided Token is recognized by the deployed viewer
and can call a read-only `/api/v1` endpoint, without persisting or printing the
raw credential.

## Plan

1. [x] Pass the supplied secret to a short-lived process over standard input,
       not as a command-line argument, file, task note, or console output.
2. [x] Call `GET /api/v1/accounts` on the local viewer with the Token in the
       `Authorization: Bearer` header; retain only status and a non-secret response
       shape summary.
3. [x] Call the same route with a syntactically invalid Token and require 401,
       proving the first result was not merely the development-mode anonymous path.
4. [x] Record only the redacted result and leave all unrelated files untouched.

## Verification

- [x] Supplied Token returns HTTP 200 and an `accounts` array.
- [x] Invalid-token control returns HTTP 401 with `INVALID_API_TOKEN`.
- [x] No raw Token appears in tracked changes, process arguments, or captured
      response output.

## Result

- The supplied Token successfully called `GET /api/v1/accounts`: HTTP 200,
  `ok=true`, and a valid `accounts` array containing two records.
- The same deployed endpoint returned HTTP 401 and `INVALID_API_TOKEN` for a
  deliberately malformed control credential, confirming the successful request
  passed Token validation rather than merely using anonymous development mode.
- The credential was passed through a no-echo standard-input channel. Only the
  redacted response shape was printed; the raw Token was not added to any file,
  process argument, test artifact, or tracked change.

---

# Audit and mature the AI-facing REST API

**Date:** 2026-07-18 · **Parent commit:** `2b77af4`

## Goal

Re-audit the deployed `/api/v1` surface for critical correctness defects,
implicit TypeScript conversion hazards, AI-tool usability, and OpenAPI/reference
documentation completeness. Reproduce and fix every confirmed non-auth defect,
then give an evidence-based readiness verdict.

## Background

- Public REST registration and AI-token enforcement meet in
  `src/viewer/routes/api.ts:17-31`; authentication-policy completeness remains
  intentionally outside this development-phase review.
- The AI surface and most query parsing live in
  `src/viewer/routes/v1.ts:1-900`, with reusable wire schemas in
  `src/viewer/routes/v1-schemas.ts:1-260`.
- OpenAPI assembly is centralized in `src/viewer/openapi.ts:1-85`, while the
  production Swagger registration is in `src/services/viewer-service.ts:85-120`.
- Contract behavior is primarily tested through Fastify injection at
  `src/viewer/routes/api.test.ts:100-950`; repository correctness sits under
  `src/db/repo/*.ts`.
- Browser clients declare parallel wire contracts in `frontend/src/api/*.ts`;
  unsafe assertions, implicit number/date conversions, and optional fallbacks at
  this boundary can mask server drift even when backend schemas are strict.
- The human reference currently spans `README.md` and generated `/api/docs`;
  AI users additionally need deterministic operation IDs, explicit auth/errors,
  pagination and limits, filter semantics, examples, and a stable way to obtain
  the machine-readable document.

## Audit axes

1. **Critical behavior:** trace each discoverable operation from query/body
   schema through route normalization to repository call and response envelope;
   check account/group isolation, date boundaries, cursor binding, null ordering,
   limits, truncation disclosure, and state-changing scope selection.
2. **Type boundaries:** inventory explicit `any`, broad assertions, unchecked
   `unknown`, string-to-number/boolean/date conversions, optional response
   fallbacks, duplicated wire unions, and database JSON parsing in API-adjacent
   code. Prioritize runtime boundary safety over cosmetic annotation counts.
3. **AI usability:** verify that the discoverable surface is coherent,
   read-oriented, bounded, deterministic, consistently enveloped, and usable
   from operation metadata without guessing hidden defaults.
4. **Documentation:** validate OpenAPI 3 structure, unique operation IDs,
   path/schema references, security, tags, parameter/response descriptions,
   examples, error contracts, cursor/range semantics, rate/size limits, and the
   README quick-start/token workflow against the live implementation.

## Public test seams

- Fastify `inject()` is the behavior seam for REST input/output and stable error
  codes; repository tests are used only where ordering/filter behavior cannot be
  observed unambiguously through the route.
- `/api/docs/json` (or the shared generated OpenAPI object in tests) is the
  documentation seam. Tests should inspect the document as a client would, not
  private schema constants.
- `npm run typecheck` plus targeted static inventories are the TypeScript seam;
  browser E2E is added only for a confirmed frontend contract defect.

## Implementation steps

1. [x] Generate a route/OpenAPI inventory and compare registered `/api/v1`
       operations with documented, uniquely named AI operations.
2. [x] Run focused contract tests and static type/conversion inventories; trace
       suspicious paths into repositories and reproduce each plausible defect.
3. [x] Add one red regression per confirmed defect before changing production
       code; avoid tests coupled to helpers or schema implementation details.
4. [x] Repair correctness and type-boundary defects with explicit domain types,
       parsers, discriminated results, and stable machine error codes.
5. [x] Complete AI-facing OpenAPI descriptions/examples/error/limit metadata and
       update the README API reference where generated docs alone are insufficient.
6. [x] Run focused tests, full backend/frontend suites, all TypeScript checks,
       production build, OpenAPI structural checks, and `git diff --check`.
7. [x] Run Standards and Spec reviews from `2b77af4`, repair findings, stage only
       task-owned files, and commit on `dev`.

## Guardrails

- Continue excluding missing/unfinished API authentication policy from findings;
  evaluate only whether the existing Token contract behaves as documented.
- Do not broaden the discoverable AI surface merely to expose every internal or
  state-changing admin route. A smaller complete API is preferable to a large
  ambiguous one.
- Do not claim that every local variable needs an explicit annotation: inferable
  locals are type-safe. Report `any`, assertions, unchecked wire/database data,
  implicit coercion, and lossy domain primitives that can cause runtime bugs.
- Preserve opaque cursor compatibility unless a versioned migration is required;
  never silently reinterpret old cursors.
- Keep queries, exports, proxying, and response bodies bounded. Do not introduce
  examples that expose live account IDs, raw Token material, or credentials.
- Do not stage the user's `.dockerignore`, reports, backups, scratchpad, or
  `verify-range-*.json` files.

## Verification

- [x] Every confirmed finding has a failing-then-passing public-seam regression.
- [x] OpenAPI inventory and structural/semantic checks pass.
- [x] `npm run typecheck`, `npm run build`, `npm test`,
      `npm run test:frontend`, and `git diff --check` pass.
- [x] Final Standards / Spec reviews have no unresolved in-scope findings.
- [x] Final report distinguishes fixed defects, intentional constraints, and
      remaining non-auth readiness gaps.

## Audit result

- The generated read-only AI contract contains 14 uniquely named operations;
  every operation and parameter now has behavioral metadata, security, bounded
  input schemas, defaults, safe non-live examples, and stable 400/401/403/500
  response contracts with explicit response descriptions.
- Regressions reproduced and fixed: path identifiers decoded twice, control/NUL
  characters reaching PostgreSQL, oversized offsets and onboarding IDs reaching
  incompatible database parameters, unexpected 500 details leaking through the
  wire, unstable user-profile offset ordering, and non-numeric verification
  coordinates being coerced into valid clicks.
- The browser date jump now distinguishes a successful null result from a failed
  request, with matching Simplified-Chinese/English strings and first-message
  terminology.
- Backend and frontend projects remain in TypeScript `strict` mode. The
  AI-facing boundary contains no explicit `any`; request params/bodies and the
  shared verification-action union are typed, while untrusted cursor/JSON values
  are narrowed from `unknown` before use.
- Verification passed: 495 backend tests, 50 Playwright tests, full backend +
  frontend type checking, production Vite build, and `git diff --check`.

---

# Expose the mature AI REST surface through MCP

**Date:** 2026-07-19 · **Parent commit:** `3bb1e46`

## Goal

Finish the remaining AI-integration work by compiling the live read-only
OpenAPI contract into local MCP stdio tools, documenting the complete scaled
REST/MCP workflow, deploying all current migrations/images, and verifying the
operator-provided AI Token against both REST and MCP.

## Background

- The generated AI contract is assembled in `src/viewer/openapi.ts:160-258`
  and served at `/api/docs/json`; visible `/api/v1` operations already have
  stable unique `operationId` values and strict Fastify schemas.
- The canonical route schemas in `src/viewer/routes/v1.ts:40-119,490-1175`
  include account/group cursor pagination, relevance metadata, semantic/hybrid
  search, and typed user/message/asset batch reads.
- AI credentials are created/audited in
  `src/viewer/routes/api-tokens.ts:77-190` and enforced/audited per request in
  `src/viewer/api-token-auth.ts:42-107`; an MCP adapter must never print or
  persist the raw credential and must reserve stdout exclusively for framing.
- Production topology is defined in `docker-compose.yml:1-179`; pgvector and
  `drizzle-pg/0028_management_lifecycle.sql` through
  `drizzle-pg/0030_semantic_search.sql` must be live before verification.

## Public test seams

- OpenAPI document → MCP tool catalog (`src/mcp/openapi-tools.ts:1-415`), tested
  through exported catalog output and the real generated Swagger document.
- MCP tool call → bounded HTTP request (`src/mcp/bounded-fetch.ts:1-120` and
  `src/mcp/http-tools.ts:1-250`), tested through a local TCP server that observes
  method/path/query/body/Bearer behavior and returns bounded JSON/errors.
- Full stdio protocol, tested by the official MCP client spawning the real
  `src/app/mcp.ts` entry point.
- Production readiness, tested through full backend/DB tests, Playwright,
  TypeScript, Vite build, Docker health, live REST calls, and a live MCP call.

## Implementation steps

1. [x] Pin stable `@modelcontextprotocol/sdk` 1.x and add `npm run mcp`.
2. [x] Compile only AI-visible `/api/v1` OpenAPI operations, using
       `operationId` as the tool name and flattening typed path/query/JSON-body
       inputs into strict schemas.
3. [x] Reject missing/duplicate operation IDs, unsupported serialization,
       unresolved/cyclic references, placeholder mismatches, and argument-name
       collisions at startup.
4. [x] Forward calls with a Bearer Token, preserve reverse-proxy path prefixes,
       validate inputs without coercion, bound header/body time and response size,
       and preserve stable REST error codes as MCP tool errors.
5. [x] Return successful JSON as text plus `structuredContent`; keep all server
       diagnostics on stderr so stdout remains valid MCP framing.
6. [x] Update OpenAPI info version, README REST/MCP guidance, semantic/batch
       calling rules, admin lifecycle/token-audit documentation, and CHANGELOG.
7. [x] Upgrade direct/transitive Undici and Discord client versions out of the
       audited vulnerable Undici range.
8. [x] Run focused and complete regression suites, build production assets,
       rebuild every Docker application image/container, and verify live migrations.
9. [x] Call REST discovery/search/batch and MCP `listAccounts` with the supplied
       Token, then verify aggregate and per-operation audit rows without recording
       the raw Token.
10. [x] Run final Standards and Spec reviews from `3bb1e46`, repair findings,
        and commit only task-owned files.

## Guardrails

- Keep all state-changing/admin routes hidden from MCP; the generated read-only
  OpenAPI document remains the single tool-discovery source of truth.
- Do not infer or coerce path/query/body values. Invalid values fail locally or
  through the stable REST error envelope rather than broadening a query.
- Never decode opaque cursors, silently change semantic ranking, or send a Token
  to an unrelated origin.
- Keep OpenAPI and tool responses bounded, and do not expose stack traces,
  database details, raw credentials, or live secrets in docs/tests/log output.
- Preserve both Simplified-Chinese and English UI text; this MCP slice adds no
  new user-visible frontend strings.
- Do not stage the user's `.dockerignore`, reports, backups, scratchpad, or
  `verify-range-*.json` files.

## Verification

- [x] `npm run typecheck`
- [x] `npm test` — 541 passed
- [x] `npm run test:frontend` — 54 passed
- [x] `npm run build`
- [x] MCP focused tests — 20 passed, including stdio success/error smoke
- [x] Generated production OpenAPI compiles to 17 MCP tools
- [x] Docker viewer `/health/ready` returns `{"ok":true}`
- [x] PostgreSQL retains 246,779 messages; pgvector 0.8.5 and audit/embedding
      tables are present; public migration journal contains 32 applied migrations
- [x] Supplied Token remains active after the final HEAD deployment: 27 audited
      calls total, with 24 successful calls and three intentional `INVALID_DATE` 400s
      used to verify MCP error-code preservation and upstream-detail sanitization.
      REST batch and MCP data calls succeed; hybrid mode explicitly reports lexical
      fallback because the embedding provider is currently disabled.
- [x] Every application image/container was rebuilt from current HEAD; the live
      viewer contains the dot-segment identifier pattern and is healthy.
- [x] `git diff --check`

## Review result

- Standards and Spec review findings for route normalization, dynamic dot
  segments, raw upstream error relaying, OpenAPI log leakage, duplicated bounded
  fetch logic, stale verification counts, and post-fix deployment coverage were
  repaired and reverified.
- No unresolved current-code Standards issue remains. Historical note: this
  `task.md` section was backfilled after the first implementation commit even
  though a thread plan existed before execution; future work must record the
  file-backed plan before implementation as required by `CLAUDE.md`.

## Final spec-review follow-up

### Goal

Close the remaining OpenAPI/MCP boundary gaps found by the final independent
Spec review, without changing the generated 17-tool production contract or its
REST behavior.

### Background

- `src/mcp/openapi-tools.ts:394-411` reads Path Item objects before resolving a
  possible local `$ref`, so an unresolved/cyclic referenced AI operation can be
  skipped instead of failing startup.
- `src/mcp/openapi-tools.ts:223-239` merges parameters with `Map.set`; duplicate
  entries inside one Path Item/Operation parameter list silently keep the last
  declaration. OpenAPI's valid operation-level override of a path-level
  parameter must remain supported.
- `src/mcp/openapi-tools.ts:180-213` validates `style`/`explode` but not query
  `allowReserved=true`, which the executor's `URLSearchParams` serialization
  cannot represent faithfully.
- `src/mcp/http-tools.ts:130-135` maps an empty successful body to `{}`, turning
  non-JSON into a false structured success.

### Implementation steps

1. [x] Add red catalog tests for unresolved/cyclic Path Item references,
       duplicate parameters within one declaration scope, valid operation-level
       parameter override, and unsupported `allowReserved` serialization.
2. [x] Resolve every AI-visible Path Item before method discovery; reject an
       invalid resolved object and thread it through operation compilation.
3. [x] Reject duplicate `(in,name)` entries within each parameter list while
       preserving the OpenAPI-defined operation-over-path override.
4. [x] Accept only supported query serialization and reject
       `allowReserved=true` (plus malformed/non-query uses) at startup.
5. [x] Add a red HTTP execution test for an empty 2xx body and map it to the
       stable `UPSTREAM_INVALID_JSON` MCP error instead of `{}`.
6. [x] Run focused MCP tests, typecheck, full backend tests, production build,
       `git diff --check`, final Standards/Spec review, rebuild/restart affected
       Docker services, and repeat live REST/MCP verification without exposing the
       raw Token.

### Guardrails

- Path-level and operation-level parameter inheritance must follow OpenAPI:
  operation declarations may override the same path `(in,name)` parameter;
  duplicates inside either individual list are invalid.
- Do not add coercion, decode cursors, broaden the route namespace, or send the
  Token to another origin.
- Keep startup/error diagnostics sanitized and stdout reserved for MCP framing.
- No new user-visible UI strings; existing Simplified-Chinese/English i18n is
  unchanged.

### Verification

- [x] Focused MCP/API contract suite: 76 passed, including 20 MCP tests.
- [x] `npm run typecheck`; `npm run build`; `npm test` — 541 passed;
      `npm run test:frontend` — 54 passed; `git diff --check`.
- [x] The generated production OpenAPI document still compiles to 17 tools.
- [x] All five application images/containers were rebuilt from `8c05ba7`; the
      viewer is healthy and `/health/ready` returns HTTP 200 with `{"ok":true}`.
- [x] Live REST discovery/search/batch and MCP `listAccounts` pass with the
      supplied Token. Hybrid search explicitly reports lexical fallback because no
      semantic provider is configured; the intentional invalid-date MCP call keeps
      `INVALID_DATE` while discarding upstream details.
- [x] The Token remains active with 27 audited calls: 24 successful and three
      intentional `INVALID_DATE` 400 responses. PostgreSQL contains 246,779
      messages, 32 public migrations, and pgvector 0.8.5.
- [x] Final Standards review reports no unresolved current-code issue. Final
      Spec review confirms all four boundary findings are fixed; its only initial
      follow-up finding was the then-unrecorded deployment verification completed
      above.

---

# Code map and LLM-facing REST API audit

**Date:** 2026-07-30 · **Branch:** `dev`

## Goal

Create a durable source-code map that explains the responsibility of every
maintained code file, then independently audit and exercise the REST API as an
LLM/tool-call boundary: route design, schemas, authentication, pagination,
errors, OpenAPI discoverability, and runtime behaviour.

## Background

- Backend entry points live under `src/app/`; the HTTP server is assembled by
  `src/services/viewer-service.ts:45-149` and route modules under
  `src/viewer/routes/`.
- The public, token-authenticated API is mounted from
  `src/viewer/routes/v1.ts:453-1155`, with shared JSON/OpenAPI schemas in
  `src/viewer/routes/v1-schemas.ts:1-455` and API-token enforcement in
  `src/viewer/api-token-auth.ts:42-103`.
- The same public contract is exposed to models through the MCP bridge in
  `src/mcp/openapi-tools.ts:411-441`, so the audit must check both the REST
  representation and how the OpenAPI document is converted into model tools.
- The repository already has unit/integration coverage and prior API/MCP work
  recorded in `task.md`; this pass reviews the current tree rather than assuming
  those conclusions still hold.

## Design decisions

1. The code map covers every maintained source/config/test/deployment file, but
   groups generated/runtime artifacts instead of listing them file by file.
2. The REST audit treats executable schemas and tests as the contract, and
   separates the 17 AI-visible `/api/v1` operations from browser/admin routes.
3. Confirmed defects may be fixed with focused regression coverage; broader v2
   redesign suggestions remain documented rather than expanding this audit.

## Implementation steps

1. [x] Inventory maintained source, test, migration, deployment, and frontend
       files; read their exports/call graph and record each file's responsibility.
2. [x] Write `docs/CODE_MAP.md` as the first-read guide for future agents,
       including architecture flow, entry points, per-file descriptions, generated
       artifacts, and recommended reading order.
3. [x] Enumerate every REST route and OpenAPI operation; review resource naming,
       HTTP semantics, request/response schemas, pagination, filtering, batching,
       error envelopes, auth scopes, side-effect safety, and LLM usability.
4. [x] Run focused API/OpenAPI/MCP tests, full type checking and backend tests;
       add targeted regression coverage or fixes for confirmed defects.
5. [x] Record findings and verification in `docs/REST_API_AUDIT.md`, update this
       checklist, and run `git diff --check`.

## Guardrails

- Do not modify or remove the user's unrelated working-tree changes and
  untracked artifacts.
- Treat the checked-in OpenAPI schemas and executable tests as the contract;
  do not infer success from documentation alone.
- Prefer deterministic, bounded model-facing operations. Preserve opaque
  cursors, structured error codes, explicit limits, and same-origin token use.
- Separate public `/api/v1` findings from browser/admin/internal routes so an
  internal convenience endpoint is not accidentally recommended to models.
- Documentation must describe maintained code, not `node_modules`, runtime
  profiles, logs, database dumps, built `public/` output, or generated reports
  file by file.

## Verification

- [x] Focused REST/OpenAPI/MCP contract tests — 77 passed (57 REST/OpenAPI + 20 MCP)
- [x] `npm run typecheck`
- [x] `npm test` — 566 passed
- [x] `npm run build`
- [x] `git diff --check`

## Review result

- Added `docs/CODE_MAP.md`, covering every maintained code/config/migration/test
  file and the recommended reading paths for backend, frontend, REST and MCP work.
- Added `docs/REST_API_AUDIT.md`, including the 17-tool inventory, live health/
  OpenAPI probes, design strengths, unresolved auth/deployment findings and v2
  recommendations.
- Fixed one confirmed contract defect: `listGroupMembers.total` counted raw
  membership rows while `members` contained only scraped profiles. It now counts
  the same joined profile result domain, with a regression test.
- Live probes confirmed the current containers are healthy and expose 17 tools;
  they also confirmed anonymous `/api/v1` access when `apiTokenRequired=false`
  and the unauthenticated `/api/history/*` boundary recorded in the audit.

---

# Split browser UI sessions from the external AI API

**Date:** 2026-07-30 · **Branch:** `dev`

## Goal

Make the external `/api/v1` contract unconditionally Bearer-token protected
without breaking the built-in Viewer. Browser traffic moves to a separate,
cookie-authenticated `/api/ui` boundary; state-changing history controls move
under the existing admin boundary; the Viewer never receives or stores an AI
Token. The existing Admin → AI API Token creation page remains the deliberate
one-time secret-display flow for operators.

## Background (file:line anchors)

- `src/viewer/api-token-auth.ts:42-50` currently permits anonymous `/api/v1`
  requests whenever `apiTokenRequired=false`; `src/config.ts:102-105` and
  `docker-compose.yml:94-95` make that the default deployment behavior.
- Viewer clients call `/api/v1` directly from `frontend/src/api/accounts.ts` and
  `frontend/src/api/messages.ts`, while `frontend/src/utils/api.ts` sends only
  same-origin cookies. Simply forcing the current Token hook on would make the
  Viewer unusable.
- The existing signed `wg_admin` cookie is created in
  `src/services/viewer-service.ts:123-139`, but signing/parsing/validation are
  private functions in that service and cannot be reused by a UI auth hook.
- `src/viewer/routes/v1.ts` mixes the 17 AI-visible read operations with hidden
  UI-only message sending, export and onboarding mirrors. `src/viewer/openapi.ts`
  hides the latter, but they still share the external namespace.
- `src/viewer/routes/history.ts:47-210` exposes job creation and operator
  mutations under unauthenticated `/api/history/*`; the Viewer only needs the
  bounded one-page request, while the admin Jobs page owns backfill/cancel/
  pause/resume/retry.
- Media proxy requests are currently made through anonymous
  `/api/assets/proxy` from `frontend/src/utils/assets.ts`.

## Design decisions

1. **External boundary:** `/api/v1/*` always requires a valid API Token. The
   runtime bypass and `apiTokenRequired` configuration are removed. Only the 17
   read operations are registered there and remain the sole OpenAPI/MCP source.
2. **Browser boundary:** the same read handlers are also registered, hidden
   from OpenAPI, below `/api/ui/*`. UI routes require a valid signed HttpOnly
   `wg_admin` session. Message sending is registered only on `/api/ui`.
3. **One implementation, two registrations:** `registerQueryRoutes` accepts an
   `external`/`browser` boundary mode and derives the namespace/write capability,
   so an external registration cannot accidentally enable UI writes. Route/business
   logic is not copied. An encapsulated
   Fastify plugin marks the `/api/ui` registration `hide=true`.
4. **Shared session primitive:** extract constant-time admin-token comparison,
   cookie parsing, session creation and validation into
   `src/viewer/session-auth.ts`. Admin and UI hooks consume the same primitive.
5. **UI login:** Viewer renders a small ADMIN_TOKEN login gate on a 401, calls
   the existing `/api/admin/login`, and then reloads through `/api/ui`. The raw
   token is submitted once and never stored in localStorage or a readable
   cookie.
6. **State routes:** bounded Viewer history-page submission moves to
   `/api/ui/history/jobs`; backfill/cancel/pause/resume/retry move to
   `/api/admin/history/jobs/*`. Old `/api/history/*` routes are removed.
7. **Media:** the protected proxy moves to `/api/ui/assets/proxy` so message and
   avatar bytes follow the same browser session boundary.
8. **Deployment:** remove the known fallback admin secret from Compose. An empty
   `ADMIN_TOKEN` environment value falls back to the configured file token; no
   checked-in default credential is injected.

## Implementation steps

1. [x] Add session/auth contract tests first: valid/expired/tampered cookie,
       anonymous v1 rejection, Token success, anonymous UI rejection, session UI
       success, and OpenAPI containing only `/api/v1` reads.
2. [x] Extract shared session helpers; wire admin auth/login and a new UI/WS
       session hook to them; make the API Token hook unconditionally required.
3. [x] Parameterize query-route registration; mount reads at `/api/v1` and
       `/api/ui`, keep message send only at `/api/ui`, and remove unused hidden v1
       export/onboarding mirrors.
4. [x] Move history and asset routes to their protected namespaces; update
       backend tests and reject every old `/api/history/*`/`/api/assets/proxy` path.
5. [x] Change frontend API clients, mocks and E2E expectations to `/api/ui` or
       `/api/admin`; add the Viewer login gate and bilingual strings.
6. [x] Remove `apiTokenRequired` from config/examples/Compose/README; document
       the two auth boundaries and migration behavior in `CODE_MAP` and the audit.
7. [x] Run focused backend/E2E tests throughout, then typecheck, all backend
       tests, production build, complete frontend E2E, and `git diff --check`.
8. [x] Run the required Standards/Spec code review, repair findings, rerun the
       affected verification and commit only this task's files plus the preceding
       code-map/API-audit work; preserve unrelated user artifacts.

## Guardrails

- Never use `wg_ai_*` values as Viewer credentials or place them in Viewer
  source, HTML, localStorage, URL parameters or JavaScript-readable cookies.
  The existing admin token-management page may display a newly generated raw
  token once, but must not persist it beyond that in-memory operator flow.
- Keep `/api/v1` paths, operationIds, query semantics and MCP tool count stable
  for authenticated external clients.
- Browser/UI schemas must be hidden from Swagger so duplicate operationIds do
  not enter the generated AI document.
- The UI session may authorize browser operations, but it must not create an API
  Token audit record; API Token calls retain the existing audit semantics.
- Preserve the user's existing `.dockerignore`, Docker logging change, reports,
  backups, scratchpad and verification JSON files.
- Do not deploy/rebuild running containers until source, full tests and review
  are green.

## Verification

- [x] Focused backend auth/REST/OpenAPI/MCP — 85 passed / 0 failed.
- [x] Focused frontend Viewer/admin/model routes — 37 passed / 0 failed.
- [x] `npm run typecheck`.
- [x] `npm test` — 573 passed / 0 failed.
- [x] `npm run build`.
- [x] `npm run test:frontend` — 56 passed / 0 failed.
- [x] `git diff --check`.
- [x] Standards/Spec review; all findings repaired and re-reviewed clean.

## Post-implementation review

- **Standards:** initial plan-state, stringly HTTP-error, duplicated history
  request, route naming and boundary-option findings were repaired. Final
  re-review found no remaining `CLAUDE.md` violation or reportable smell.
- **Spec:** preserved `GET /api/admin/history-jobs`, hardened canonical session
  parsing and fixed-length secret comparison, added runtime session-expiry login,
  locked the OpenAPI/MCP count to exactly 17, and proved UI/WS calls do not create
  API Token audit records. Final re-review found no remaining requirement,
  correctness or scope issue.

---

# Crawler scheduling, verification, and persistence amplification fixes

## Goal

Remove the retry/scanning/write amplification visible in collector production
logs while making range verification and durable database errors fail closed.

## Background

- Catch-up requeue delays can legitimately reach six hours
  (`src/services/collector/history.ts:36-55`), but history job
  clock-skew repair previously treated schedules beyond one hour as invalid.
- Matcher compensation scanned all eligible messages on the five-second hot
  path (`src/services/matcher-service.ts:61-116`), and overlapping timer
  callbacks were not coalesced.
- Re-polled API pages repeatedly rewrote identical messages, users, and groups
  (`src/weibo/persist.ts:60-130`, `src/db/repo/messages.ts:134-300`,
  `src/db/repo/groups.ts:65-95`); signed avatar query parameters and raw response
  metadata are volatile.
- `verify-range` accepted counts above the upstream API limit and could report a
  successful zero-missing result after skipping or interrupting work
  (`src/tools/verify-range-cookies.ts:41-420`).
- ORM errors could persist/log full SQL and bound parameters, producing large
  `history_jobs.error` rows (`src/services/collector/history.ts:720-780`,
  `src/db/repo/groups.ts:920-980`).
- Every fallback message poll refreshed contacts
  (`src/services/collector-service.ts:230-320`), and
  `idx_messages_search(sender_name, sender_uid)` did not serve actual query
  shapes (`src/db/schema.ts:180-190`).

## Design decisions

- Keep compensation and message delivery as separate single-flight loops: the
  former is an integrity net, while the latter remains latency-sensitive.
- Treat stable relational columns as the message update contract; refresh raw
  JSON only when such a field changes, while assets continue through their own
  normalized upserts.
- Make verification fail closed: only observing a message older than the range
  start can return success; empty pages, lease/interruption/cursor failures are
  inconclusive.
- Sanitize at the operational boundary and cap again at the repository boundary
  so both logs and durable rows remain bounded if a caller misses wrapping.

## Implementation steps

1. [x] Share one future-schedule grace horizon between history claiming and
       clock-skew repair, covering the maximum catch-up requeue delay.
2. [x] Move matcher outbox reconciliation to a configurable low-frequency loop
       and single-flight both matcher timers.
3. [x] Deduplicate per-page user upserts and add idempotent update predicates for
       messages, users, and groups while ignoring volatile avatar signatures.
4. [x] Enforce the upstream `query_messages` count limit, make inconclusive
       verification non-zero, support graceful interruption, and atomically write
       filter-specific results.
5. [x] Summarize database failures into bounded structured fields and cap
       durable history-job errors at 2,048 characters.
6. [x] Refresh contacts every 15 minutes by default with bounded failure retry,
       document the setting, and drop the unused message-search B-tree in migration
       `0031`.
7. [x] Run focused tests, full TypeScript checking, the complete backend suite,
       `git diff --check`, and independent Standards/Spec review.

## Guardrails

- Preserve original message content/type when Weibo emits recall placeholders.
- Raw JSON may refresh when stable fields change, but raw-only churn must not
  create a write.
- Contact-sync failure must not prevent fallback message polling.
- Verification must never crawl without the account lease or return success for
  leased, interrupted, stalled, or lease-lost groups.
- Do not retain raw ORM causes that may embed SQL, message bodies, or credentials.
- Do not stage the user's `.dockerignore`, reports, backups, scratchpad, or
  `verify-range-*.json` files.

## Verification

- [x] `npm run typecheck`
- [x] `npm test` — 565 passed
- [x] focused database + matcher regression suite — 107 passed
- [x] `git diff --check`

## Review result

- Standards review findings around the file-backed plan, fail-closed result
  typing, duplicated validation/SQL expressions, and matcher shutdown draining
  were repaired.
- Spec review findings around legacy counts, repeated recall placeholders,
  premature empty pages, bounded user/asset/group errors, contact retry timing,
  volatile group metadata, avatar/raw consistency, and timer overflow were
  repaired with regression coverage.
- Final Spec review reports no unresolved gap against the six requested fixes.

---

# Ground MCP usage and make AI daily summaries evidence-safe

**Date:** 2026-08-01 · **Branch:** `dev`

## Goal

Improve the prompts and execution logic behind the OpenAPI-driven MCP tools and
the built-in time-range AI assistant. Summaries must remain readable like the
provided daily-report sample while treating every chat-derived value as
untrusted evidence, preserving valid structured evidence under character
limits, respecting the selected summary range, and disclosing known archive
gaps. MCP clients must receive correct cursor guidance, high-risk output
semantics, and actionable server-level usage instructions.

## Background

- `src/llm/conversation.ts:68-76` declares chat data untrusted, but the report
  title at `:340` interpolates `groupName` into an instruction, and mapped model
  digests at `:314-321` are inserted as raw text inside a block labelled JSON.
- `src/llm/conversation.ts:133-151` clips already-serialized records. A long
  first message can bypass `maxChunkCharacters` and leave malformed JSON.
- `src/viewer/routes/ai.ts:219-220` gives summaries and questions the same search
  tool. The route test currently demonstrates a summary retrieving a message
  outside its selected date range; only questions with an explicit historical
  date should be able to extend the range.
- `src/viewer/routes/ai.ts:78-129` loads stored messages but not the group's known
  crawl-gap count, so `src/llm/conversation.ts:185` can overstate completeness.
- `src/viewer/routes/ai.ts:159` permits one tool round while the prompt/tool
  description advertises cursor continuation; one round can also contain an
  unbounded number of parallel calls.
- `src/viewer/contracts/v1/routes.ts:124-172` reuses the message cursor schema and
  example for `listAccounts` and `listGroups`. Those examples are invalid for
  the resource-specific cursor decoders in `src/viewer/routes/v1.ts:130-190`.
- `src/mcp/server.ts:181-182` omits prompt-injection, partial-pagination,
  citation-verification, fallback, and bounded-raw guidance from the MCP
  initialization instructions. Several high-risk response fields in
  `src/viewer/contracts/v1/resources.ts` also lack units or completeness
  semantics.
- `src/mcp/http-tools.ts:225-235` publishes `structuredContent` without checking
  it against the advertised MCP `outputSchema`.

## Design decisions

1. The service, not the model, owns the report title, disclaimer, and known-gap
   warning. The model receives group/range metadata only inside escaped JSON and
   generates the report body beginning at `核心讨论话题`.
2. Raw records remain JSONL; mapped digests use a separate escaped JSON envelope
   and are explicitly labelled derived, untrusted evidence. Truncate field
   values before serialization and expose `contentTruncated`, never slice JSON
   syntax.
3. Summary search is locked to the selected range. Question search may override
   dates only when it contains valid `YYYY-MM-DD` values; the server approves
   the earliest/latest explicit dates and rejects one-sided or out-of-range tool
   arguments. An explicit historical question may run even when the selected
   range is empty. Allow bounded refinement/pagination with at most two total
   tool executions and two rounds; every budget/error result remains valid JSON.
4. Carry `openGapCount` into AI context and prompts. A known gap means the UI and
   generated report disclose possible incompleteness; zero known gaps is not
   described as proof that the upstream archive is perfect.
5. Keep all `/api/v1` paths, operation IDs, tool count, auth boundaries, and
   response resource shapes stable. Cursor schema/example fixes and field
   descriptions only make the existing contract truthful. New message cursors
   use timezone-neutral day strings while the decoder continues accepting v1
   epoch-key cursors.
6. Validate successful MCP payloads when an output schema exists. Schema drift
   becomes a bounded `UPSTREAM_INVALID_RESPONSE` tool error and the malformed
   payload is not exposed as evidence.

## Implementation steps

1. [x] Add focused red tests for safe long-record evidence, second-order prompt
       injection, server-owned report headers, known-gap disclosure, fixed summary
       search scope, historical question search, and bounded multi-call behavior.
2. [x] Refactor conversation evidence/prompt construction and the internal chat
       search tool to satisfy those tests; align the route and UI range semantics.
3. [x] Add red MCP contract tests for resource-specific cursors, initialization
       instructions, high-risk output descriptions, and output-schema validation;
       then implement the contract/server/adapter changes.
4. [x] Update README, code map, changelog, examples, and this plan with the final
       behavior and verification results.
5. [x] Run focused tests after each slice, then typecheck, all backend tests,
       production build, frontend tests, migration consistency, and `git diff --check`.
6. [x] Run the required Standards/Spec code review, repair findings, rerun the
       affected checks, and commit only files belonging to this task.

## Guardrails

- Preserve the user's existing `.dockerignore`, `docker-compose.yml`,
  `simple.png`, and `茧房日报260730.pdf`; the attachments are read-only output
  references and must not enter the commit.
- Never send MCP/API tokens, provider keys, raw SQL diagnostics, or unbounded
  upstream bodies into prompts, test output, docs, or tool errors.
- Keep chat content, names, mapped digests, and tool results in data positions;
  none may alter system/task instructions.
- Do not claim a selected range or archive is complete when sampling,
  character truncation, an open crawl gap, unconsumed pagination, or a search
  fallback says otherwise.
- Preserve exact message IDs in evidence so citations remain traceable; prefer
  dropping/clipping message content over clipping identifiers.

## Review result

- Standards review found duplicated time formatting and independently-derived
  history-mode switches. Both now use shared `formatZonedMinute` and one
  fail-closed range policy. Follow-up smells around duplicated binary searches,
  test polling/harnesses, and the message-cursor constant name were also
  repaired.
- Spec review found unenforced historical authorization, unbounded parallel
  error results, escaped derived evidence exceeding its budget, a misleading
  message cursor example, and incomplete group time/count semantics. Each item
  now has a regression test and was independently re-reviewed as resolved.
- The final audit reproduced the original adversarial cases: the escaped
  derived block is 995/1000 characters and valid JSON; a 100-call parallel
  batch is rejected before execution; no-date, approved-date, and out-of-range
  questions take distinct server-enforced paths.

## Verification

- [x] Focused LLM/AI/time/policy tests — 27 passed.
- [x] Focused OpenAPI cursor/semantics tests — 5 passed after the timezone-neutral v2 repair.
- [x] `npm run typecheck`.
- [x] `npm test` — 664 passed.
- [x] `npm run build`.
- [x] `npm run test:frontend` — 60 passed.
- [x] `npm run db:check` — 41 migrations, latest `0040_robust_magik`.
- [x] `git diff --check` after final review repairs.

# Add: market quote tools and provider-backed market data

**Date:** 2026-08-01 · **Branch:** `dev`

## Goal

让群聊 AI 在讨论股票、黄金、期货或加密货币时，能够调用只读的
`market_quote` 工具获取有来源、时间戳和 freshness 的行情，再基于证据解释；
同时提供管理员可操作的 Provider/API Key 配置和 MCP/OpenAPI 工具注册。

## Background

- `src/viewer/routes/ai.ts:155-159` 已有群聊内部函数工具链，本轮需要把行情能力接入同一
  bounded tool-round，而不是让模型直接访问任意 URL。
- `src/viewer/contracts/v1/routes.ts:784-787` 是 AI 可见 OpenAPI/MCP 工具的注册入口；
  新工具必须拥有严格 query/response schema、唯一 operationId 和只读 `api:read`
  边界。
- Provider API Key 属于服务端秘密；后台只显示脱敏提示，留空保存时复用已保存
  密钥，并支持显式清除。
- `docs/research/market-data-tools.md:1-20` 记录开源 MCP、Provider 覆盖范围和
  数据许可边界，用于解释为何实现采用只读的三家 Provider 路由。

## Implementation steps

1. [x] 增加统一的股票、XAU/USD 现货、期货合约和加密货币 quote 类型，以及
       Twelve Data、Massive、Binance Provider 适配器；限制超时、响应字节、缓存和
       并发重复请求。
2. [x] 增加 `market_data_settings` 单例表、迁移和 repository；支持配置文件/环境
       变量 bootstrap 与后台 PATCH 持久化，并确保非法 PATCH 事务回滚。
3. [x] 增加 `market_quote` 内置 AI tool、`GET /api/v1/market/quote` 和 OpenAPI
       operation `marketQuote`，让现有 MCP 自动发现该只读工具。
4. [x] 增加管理员市场数据设置页、Provider 路由兼容性筛选、API Key 复用/清除、
       中英文文案和 Playwright mock。
5. [x] 按官方 Provider 文档修正 Massive Bearer 认证、期货快照字段和保守的
       freshness 语义；黄金路由固定为 XAU/USD 现货，期货使用带月份的合约符号。
6. [x] 增加 Provider、tool、AI 群聊证据链、REST/OpenAPI/MCP、配置、后台交互和
       密钥脱敏回归测试。
7. [x] 最终运行 `npm run db:check`、`npm run build`、`npm test`、前端 E2E、
       `git diff --check`，完成 Standards/Spec review 后提交。

## Design decisions / guardrails

- AI 只能读取单个报价；不暴露下单、账户或交易能力，也不把第三方 MCP 的任意
  工具集合直接接入本项目。
- `gold` 表示 Twelve Data 的 XAU/USD 现货/OTC 报价；`future` 表示 Massive
  期货合约，结果明确携带 `instrumentType`、`source`、`asOf`、`receivedAt` 和
  `freshness`，不把现货、LBMA 基准和期货混称。
- 兼容路由为 stock→Twelve Data/Massive、gold→Twelve Data、future→Massive、
  crypto→Twelve Data/Massive/Binance；Provider 认证和数据许可由部署方负责。
- API Key 存在数据库配置中但不进入响应、审计详情、Provider URL 或模型证据；
  管理页只显示 masked hint，空白保存复用已有 key，明确点击清除才删除。
- 出站响应使用共用 bounded fetch；Provider 错误不把上游原文转发给浏览器或 AI。

## Verification

- [x] `npm run db:check` — 43 migrations, latest `0042_brave_nightmare`
- [x] `npm run typecheck`
- [x] focused market/config/API/contract/tool tests
- [x] `npm run build`
- [x] `npm test` — 712 passed / 0 failed
- [x] `npm run test:frontend` — 63 passed
- [x] `git diff --check`
- [x] independent Standards/Spec review

# Fix: make AI group summaries consume complete paginated history

**Date:** 2026-08-04 · **Branch:** `dev`

## Goal

修复“总结昨天的群内发言”只读取默认 100 条消息后就生成阶段性总结的问题。需要让总结链路在生成结论前自动完成消息分页，在达到安全资源上限或归档本身不完整时明确披露状态，不能把未读完的第一页当作全天总结。

## Background

- `src/viewer/contracts/v1/routes.ts` 的 `searchMessages` 是通用分页 REST/MCP 工具，默认每页 100 条；它本身不会替 AI 自动继续 `nextCursor`。
- `src/mcp/server.ts` 目前只能向外部模型提供使用说明，无法保证模型遵循分页说明。
- `src/viewer/services/ai-search-tool.ts` 与 `src/llm/conversation.ts` 已有受限搜索和工具调用预算，但仍将是否继续分页交给模型决定。
- `src/viewer/services/ai-analysis-conversation.ts` 已能按 `llm.maxMessages` 读取所选范围，适合作为内置 Viewer 总结的完整历史入口；外部 MCP 总结需要一个服务端分页汇总入口，避免依赖模型自行循环。

## Implementation steps

1. [x] 建立至少覆盖 101 条消息的红色回归测试，证明一次总结请求不能只使用第一页。
2. [x] 选择并实现服务端自动分页边界，保留账号/群组/日期/所有权/响应大小和 AI 输入预算约束。
3. [x] 在达到消息/页数/响应大小安全上限时返回结构化完整性状态；已知开放抓取缺口继续由 `listGroups`/内置 Viewer 总结的 gap 规则披露，MCP instructions 强制模型检查它。
4. [x] 更新 MCP/AI 使用说明和相关测试，避免把通用分页接口误当成完整历史摘要接口。
5. [x] 运行聚焦测试、类型检查、全量后端测试、生产构建和 `git diff --check`。
6. [x] 完成 Standards/Spec review，修复发现后提交当前分支改动。

## Guardrails

- 不跨账号、群组或用户读取消息；分页游标必须绑定原始筛选条件。
- 不取消 `llm.maxMessages`、`maxInputCharacters`、工具输出和请求并发预算；“完整分页”表示完整读取到服务端安全上限，再由既有证据预算处理。
- 不把有已知抓取缺口的归档描述为绝对完整。
- 保持现有 OpenAPI/MCP operationId 和既有客户端游标兼容性，除非回归测试证明必须扩展合同。

## Verification

- 101+ 条固定日期消息的 MCP 总结证据输入回归测试断言第一页和第二页消息都进入 structured content，且完成标志为 true。
- 分页上限、端到端 deadline、游标错误、开放缺口指引和超出 AI 输入预算的边界必须保持结构化 partial/error 状态；本次分页边界测试覆盖消息上限与 relevance 分支，gap 和内置 AI 输入预算沿既有测试套件验证。
- `npm run typecheck`
- `npm test`
- `npm run build`
- `git diff --check`

## Final verification

- [x] Focused MCP/API/contract tests — 90 passed, then final MCP pagination suite — 13 passed.
- [x] `npm run typecheck`
- [x] `npm test` - 729 passed / 0 failed
- [x] `npm run build`
- [x] `npm run db:check` - 48 migrations, latest `0047_fine_mandroid`
- [x] `git diff --check`

---

# Feature: 提升日报总结详细度

**Date:** 2026-08-05 · **Branch:** `dev`

## Goal

让 AI 生成的日报达到参考 PDF（茧房日报260803、260730）的详细程度。

## Background

参考 PDF 的结构特点（对比当前 prompt `src/llm/conversation.ts:677-710`）：

1. **核心信息字段**：参考 PDF 用 起因→主要观点→证据/细节→结果，当前 prompt 有 决定/当前状态、待办与责任、风险/分歧 三个字段，容易产生空话和凑数。
2. **证据/细节**：参考 PDF 用 ◦ 子弹点列出具体数据、链接、引用；当前 prompt 无子弹点引导。
3. **话题数量**：参考 PDF 有 7-10 个核心话题；当前 prompt 限制 1-6 个。
4. **讨论过程**：参考 PDF 有 2-5 段详细叙述，包含具体用户名、引用原话、时间线（上午/下午/晚间/深夜）、分享的链接；当前 prompt 限制 1-3 段。
5. **背景解释**：参考 PDF 内联在话题末尾；当前 prompt 作为独立章节放日报末尾。
6. **其他分享与讨论**：参考 PDF 有分类子标题（投资理财、健康养生等），每条有详细摘要；当前 prompt 每条仅"标题：摘要"。
7. **maxOutputTokens**：当前默认 3,000 tokens（`src/config.ts:246`），远不足以生成参考 PDF 级别的详细内容（约需 12,000-16,000 tokens）。

## Implementation steps

1. [ ] 修改 `src/llm/conversation.ts` 中 `summarize()` 的 prompt 结构：
   - 核心信息字段改为：起因→主要观点→证据/细节（含◦子弹点）→结果（+TK老师观点）
   - 话题上限从 1-6 提至 1-10
   - 讨论过程从 1-3 段提至 2-5 段，增加详细度引导（用户名、引用、时间线、链接）
   - 背景解释改为内联在话题末尾
   - 其他分享与讨论增加分类子标题和详细摘要引导
2. [ ] 添加 `maxSummaryOutputTokens` 选项到 `ConversationAiOptions`，在 `summarize()` 中传给 `complete()`
3. [ ] 在 `src/viewer/routes/ai.ts` 的 `createConversationAiService()` 中设置 `maxSummaryOutputTokens`
4. [ ] 更新 map-reduce chunk digest prompt，保留更多细节（用户名、引用、链接、数据）
5. [ ] 更新测试以匹配新 prompt 结构
6. [ ] 运行测试和 lint 验证

## Guardrails

- 不改变安全、证据、引用和范围规则
- 不添加记录外事实
- 保持 citation sanitization 逻辑不变
- maxOutputTokens 不超过 API 限制（32,000）

## Verification

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run lint`
- [x] Standards/Spec review; deadline, pagination-state, audit-doc and task-tracking findings repaired.

---

# Feature: expose message sending to MCP and AI conversation tools

**Date:** 2026-08-05 · **Branch:** `dev`

## Goal

让 MCP 客户端和 AI 对话（LLM 工具）也能发送群聊消息（文本 + 图片），从当前 browser-only 扩展为 external `/api/v1` 认证接口 + LLM 对话工具。

## Background

- `sendGroupMessageContract` / `sendGroupImageContract` 目前 `hide: true` 且只在 browser 边界注册（`src/viewer/routes/v1.ts:589-621`）。
- MCP 只编译 `/api/v1/*` 且隐藏操作不进 OpenAPI（`src/mcp/openapi-tools.ts:423-439`）；AI 对话工具是只读的 `search_chat_messages` / `count_chat_messages` / `market_quote`（`src/viewer/routes/ai.ts:222-232`）。
- `/api/v1` 用 Bearer API token 认证（`api-token-auth.ts`），principal 含 userId。

## Design decisions

1. 外部边界同时注册文本/图片发送路由（去掉 browser-only 限制），API token 必须属于拥有该 account 的 owner。
2. MCP 工具标注改为写操作：readOnlyHint=false、destructiveHint=false、idempotentHint=false。
3. 新增 LLM 对话工具 `send_chat_message`（文本）——图片发送不适合 LLM 调用（无文件输入），不暴露给对话工具。
4. 发送后沿用 `syncLatestGroupMessages` + broadcast，与 browser 路径一致。
5. 保持安全：AI/MCP 发送只允许操作 token 所有者名下的 account/group。

## Implementation steps

1. [ ] `sendGroupMessageContract`/`sendGroupImageContract` 注册到 external 边界（v1.ts 去掉 boundary 限制），API token 认证自动生效。
2. [ ] MCP openapi-tools 标注写操作（非只读）。
3. [ ] ai.ts 新增 `send_chat_message` 对话工具（文本发送，owner 校验）。
4. [ ] 更新测试：auth-boundaries（允许 /api/v1 POST messages）、api.test 工具计数、ai.test 工具列表。
5. [ ] 更新文档：README、REST_API_AUDIT、CODE_MAP、CHANGELOG。

## Guardrails

- API token 只能发送其 owner 名下 account 的消息。
- 对话工具发送消息必须确认 account/group 属于当前用户。
- 不在对话工具里暴露图片发送（无文件输入通道）。

## Verification

- [ ] `npm run typecheck`
- [ ] `npm test`（相关测试）
- [ ] `npm run build`

---

# Refactor: Telegram monitor rules and multi-Bot delivery routes

**Date:** 2026-08-08 · **Branch:** `dev`

## Goal

支持关键词和指定微博用户监控；一条监控规则可通过多个 Telegram Bot 投递到多个群组；
接收目标、Bot 命令权限和持久化投递相互独立。

## Design decisions

1. `monitor_rules` 只保存匹配条件；`monitor_rule_destinations` 保存 Target、模板和投递策略。
2. 关键词列表内部 OR、发送者列表内部 OR，两组同时存在时 AND；发送者 UID 是规范身份。
3. 一次消息/规则只写一组 `rule_hits`，再按 Destination 生成 `push_jobs`。
4. Push Job 使用 `(alert_event_id, destination_id)` 去重，策略按 Destination 独立计算。
5. Target 与 Grant 分离：接收通知不自动获得命令权限。
6. REST 兼容旧 `targetId`，新增 `targetIds`/`destinations`；历史规则迁移保留 ID 和 hit。
7. 消息存在 UID 时不回退昵称匹配；共享规则的 Rule/Hit 总览按 Rule ID 去重。
8. 共享规则的全局字段和启停由 owner 管理，admin 只能修改当前会话 Destination 的模板。

## Implementation steps

1. [x] 新增多 Destination schema 和兼容迁移，回填旧规则及历史 Push Job。
2. [x] 重构规则 Repository 和 matcher，支持跨 Bot 扇出且不复制 hit。
3. [x] 扩展规则 REST，验证 owner/platform 作用域和多目标写入。
4. [x] 管理后台改为跨 Bot 多选投递目标并展示路由。
5. [x] 增加 Telegram `/watchuser <UID> [关键词]` 命令并复用权限/规则领域模块。
6. [x] 更新 README、CHANGELOG、代码映射和 Telegram 通知设计文档。
7. [x] 完成全量测试、build 和 Standards/Spec 双轴代码评审。
8. [x] 提交通知重构（保留用户现有的 `src/db.test.ts` 改动）。

## Verification

- [x] matcher 多 Destination 集成测试。
- [x] REST 跨 Bot 规则集成测试。
- [x] Bot 命令权限/指定用户测试。
- [x] 通知管理页面 18 个 Playwright 用例。
- [x] 通知领域定向回归。
- [x] `npm run typecheck`
- [x] `npm run db:check`
- [x] `npm test`（829/829）
- [x] `npm run build:all`
- [x] Standards/Spec code review（双轴 PASS）。

---

# 微博表情图片渲染（2026-08-08）

## Goal

前端消息/引用/表情面板中渲染微博原生表情图片（主清单 545 条记录、538 个唯一文件名，合并旧索引 2004 条记录、总计 2509 个资源和 2521 个映射），替代当前未映射的裸文本/Unicode 近似；同时兼容微博历史 `[/<filename>.png|gif]` 表情 token。

## Background

- 前端已有 `[xxx]` → Unicode emoji 解析：`frontend/src/utils/weibo-emoji.ts:36`（`parseWeiboEmoji`）。
- 消费方：`MessageItem.vue:37`、`QuoteBlock.vue:26`（字符串替换 + URL 分段）；`Composer.vue:246`（表情面板插入 `[xxx]` 文本）。
- 二哈不在 Unicode 映射表中，目前显示为 `[二哈]` 原样文本。
- 微博真实图片 URL（多仓库验证）：`https://img.t.sinajs.cn/t4/appstyle/expression/ext/normal/22/2018new_erha_org.png`（36×36 PNG）；旧版 `convert_emoji=1` 还会返回 `[/ee8c92.png]` 等文件名 token。

## Design decisions

1. 图片本地化到 `frontend/public/emoji/`，不依赖外网 CDN；主清单和旧索引按文件名去重，重复短语保留主清单映射。
2. 不引入 v-html（XSS 风险）；改为 token 分段：`parseWeiboEmojiSegments()` 一次完成 URL/图片表情/文本切分，模板按 segment 类型渲染。
3. 图片表情走独立映射表 `WEIBO_EMOJI_IMG_MAP`，unicode 映射保持不动。

## Implementation steps

1. [x] scripts/fetch-weibo-emojis.mjs 下载主清单 545/538 unique 与旧索引 2004/1986 unique，合并为 2509 个本地资源并生成 2521 条映射；支持 `WEIBO_EMOJI_INCLUDE_SECONDARY=0` 的主清单-only 模式
2. [x] weibo-emoji.ts：新增图片映射 + 分段函数；weiboEmojiList 携带 img 字段
3. [x] MessageItem.vue / QuoteBlock.vue 改用分段渲染（<img class="weibo-emoji">）
4. [x] Composer.vue 表情面板显示图片表情
5. [x] 解析器支持 `[/<filename>.png|gif]`，仅渲染已下载的本地文件名别名，未知文件名保留文本；别名不进入 Composer 选择器
6. [x] 安全校验：HTTP(S) URL、解码后文件名、控制字符/路径分隔符/dot segment/不安全扩展名均拒绝；下载前再次确认目标是 `frontend/public/emoji/` 直接子项
7. [x] 验证：`node scripts/weibo-emoji-files.test.mjs`、`npm run typecheck`、`npm run build`；主清单/旧索引资源下载 0 失败

---

# 移动端适配：群聊页面 + 管理后台（2026-08-08）

## Goal
Viewer 聊天页在手机宽度（≤640px）下变成"聊天 App"形态：固定高度 + 抽屉导航；Admin（≤960px）侧栏改为汉堡抽屉。

## Background / 现状问题
- Viewer `ViewerApp.vue:701` ≤640px 全部堆叠成自然滚动：账号栏(264px) → 群列表 → 消息(70dvh) → AI 面板，三层导航各占整屏，不是聊天体验。
- `TopBar.vue:100` 桌面布局（标题 + 日期跳转/ID 跳转/搜索/语言），手机放不下。
- 右键菜单 `MessageItem.vue` @contextmenu 在 iOS 长按不触发。
- Admin `AdminApp.vue:947` ≤960px 侧栏堆在内容上方，几十个导航项占满首屏。

## Design decisions
1. Viewer 手机端恢复 `height:100dvh` 固定聊天布局（消息列表内部滚动），账号栏/群列表改为左侧抽屉（`translateX` 过渡 + 背景遮罩），顶栏加汉堡按钮。
2. AI 面板手机端默认隐藏，改为底部滑出面板（顶栏按钮切换），不做 3 栏并存。
3. 日期跳转/ID 跳转手机端隐藏（保留搜索），降低顶栏复杂度。
4. 消息长按（500ms，touchmove 取消）触发右键菜单，兼容 iOS。
5. Admin ≤960px 侧栏改抽屉：汉堡按钮 + 遮罩 + 选中即关闭。
6. iOS 安全区 `env(safe-area-inset-*)`。

## Implementation steps
1. [x] ViewerApp.vue：mobileNav 抽屉状态（accounts/groups）、AI 面板开关、遮罩、手机端布局 CSS
2. [x] TopBar.vue：汉堡按钮 + AI 按钮 + 手机端紧凑布局
3. [x] MessageItem.vue：长按手势
4. [x] AdminApp.vue：汉堡抽屉 + 遮罩 + 手机端 CSS
5. [x] 验证：typecheck / build / e2e（viewer 16 过 / 3 既有 auth 失败与本次无关；admin 24 过）

---

# build.sh 强制全新构建（2026-08-08）

## 背景
镜像内打包旧前端：Docker 构建时才会 `npm run build:all`，只跑宿主 `npm run build` 不生效。
## 改动
build.sh：宿主 `build:all` 后，`docker compose build --no-cache viewer`（web 服务每次强制全量重建），再 up -d + restart nginx。

---

# Safari 下载 document.txt：静态缓存头修复（2026-08-08）

## 根因
@fastify/static 默认 `cacheControl: true` 会把 `Cache-Control` 覆盖成 `public, max-age=0`，static.ts 里给 HTML 设的 `no-store` 不生效。Safari 缓存旧 index.html（旧资源 hash）→ 请求旧 assets → 404 的 text/plain 正文被 Safari 存成 document.txt。

## 改动
1. viewer-service.ts：fastifyStatic 加 `cacheControl: false` + `setHeaders`（HTML → no-store；其余 assets → immutable 长缓存）。
2. static.ts：302 跳转也带 no-store。
3. build.sh：`--no-cache viewer` 强制每次全新构建。

## 验证
- /login 与 302 响应头均为 no-store；assets 为 immutable。
- static.test.ts 4/4；typecheck 通过。
- 部署后 WebKit 实测：8787/8443 无下载、无 JS 错误；iPhone 13 Chrome + Safari 完整登录→聊天页流程通过。

---

# build.sh 全组件强制重建（2026-08-08）

原 build.sh 只 `--no-cache viewer`；collector/matcher/telegram-worker/discord-worker 的代码更新不会被强制重新编译。改为对全部 5 个可构建服务 `--no-cache` 构建后统一 up -d。

---

# 移动端抽屉 display:contents 覆盖修复（2026-08-08）

## 根因
手机端 `.drawer-slot` 媒体查询只设 `position: fixed`，未覆盖桌面端的 `display: contents` —— 该属性下元素不生成盒子，fixed/transform 全部失效，账号栏/群列表仍堆在聊天上方。

## 修复
`.drawer-slot` 手机端规则补 `display: block`（`display: contents` 时 width/height 也为 0，实测截图显示 rail/group 曾以整列内联渲染）。

## 验证（iPhone 13 视口，Chromium + 真 WebKit 双引擎）
- 主界面：topbar 135 + 消息 384 + composer 145 占满 390px；accountRail/groupColumn 均在屏外 x=-315（hidden）；AI 面板隐藏。
- 点按钮：群组抽屉 x=0 展开；AI 底部面板 y=212 h=451 弹出。
- 部署：build.sh 全组件重建完成。

---

# AI 总结导出保留可点击消息引用（2026-08-09）

## Goal
日报/问答总结导出的 Markdown 与 PDF 中，`[msgid]` 引用应渲染为指向 Viewer 消息的可点击链接，而非纯文本。

## Implementation
- `src/utils/message-links.ts` 新增 `renderMessageReferencesMarkdown(content, buildHref)`：单个引用 `[123]` → `[123](url)`，成组 `[123, 456]` 拆成多个链接（保留原始分隔符，去掉外层方括号）。
- `frontend/src/utils/message-links.ts` 重导出该函数。
- `frontend/src/admin/AiJobsLog.vue`：Markdown 导出分支用 `buildMessageUrl`（当前部署 origin，绝对 URL）构造链接后交给 `buildAnswerMarkdown`；`answer-export.ts` 保持零依赖纯函数，供后端测试直接 import。
- `src/viewer/services/pdf-export.ts`：`parseInlineMarkdown` 按 citation segment 切分，命中 `messageId` 的段经 `buildHref` 生成 PDFKit `link` 注解；`createAiSummaryPdfStream` 新增可选 `options.publicBaseUrl`。
- `src/viewer/routes/admin.ts` 的 PDF 导出路由传入 `context.config.publicBaseUrl`（与 Telegram HTML 链接同一配置来源）。

## Verification
- `message-links.test.ts` 新增单引用/成组引用/非引用括号三组用例，全部通过。
- `npm run typecheck`（后端 + frontend + e2e 三套 tsconfig）通过。
- PDF 冒烟验证：生成的 PDF 内三个 messageId 均出现对应 `messageId=` URL 注解。
- 完整后端测试套件按需重跑（本次改动只触及 message-links、pdf-export、AiJobsLog）。

---

# 导出最新数据库结构（2026-08-09）

## Goal

提供一个单命令脚本，从仓库中的完整 Drizzle 迁移链构建并导出当前最终
PostgreSQL 结构，供全新环境直接恢复，且不读取现有业务数据。

## Background

- `src/db/index.ts:118-146` 会在服务启动时读取 `drizzle-pg/` 并自动迁移。
- `drizzle-pg/meta/_journal.json` 是迁移顺序与时间戳的唯一来源。
- `docker-compose.yml:2-18` 提供带 pgvector 的 PostgreSQL 16 服务，能够
  执行包含扩展、函数、索引和约束的完整迁移链。

## Implementation

- [x] 新增 `scripts/export-latest-schema.sh`：校验迁移元数据，在 Compose
      PostgreSQL 中创建临时数据库，顺序重放迁移并用 `pg_dump` 导出结构。
- [x] 在导出中加入最新 Drizzle 迁移标记，使恢复后的数据库跳过历史迁移、
      但仍能继续执行未来迁移。
- [x] 加入失败清理保护、CLI 帮助、可选输出路径和 npm 命令。
- [x] 更新 README 与代码地图，并增加隔离脚本测试。

## Design decisions / guardrails

- 从迁移文件构建临时库，而不是复制当前业务库，避免 schema drift 和业务数据
  进入导出文件。
- 只有 `createdb` 成功后才允许清理临时库，避免创建失败时误删碰巧同名的库。
- 输出只面向空数据库；恢复通过 `psql` 完成，应用随后沿用正常自动迁移机制。

## Verification

- [x] 脚本单元测试：成功路径重放 55 个迁移并写入 marker；创建失败不 dropdb。
- [x] 在真实 Compose PostgreSQL 中导出并恢复到空数据库。
- [x] 恢复后通过 `ChatDatabase.open()` 验证 Drizzle 接受该基线。
- [x] 导出文件和建议的恢复命令均启用 `ON_ERROR_STOP`，防止部分恢复被标记完成。
- [x] `npm run typecheck`、`npm run db:check` 与完整后端套件（852 项）通过。

---

# AI 群内主题问答使用完整历史搜索（2026-08-09）

## Goal

当用户问“你能分析一下群里的养生的东西吗，给我总结一下”这类没有指定日期、
但明确要求分析“群里/群内”某个主题的问题时，内置 AI 必须先调用
`search_chat_messages`，以主题词检索当前账号、当前群的已归档历史，而不是只总结
界面当前选中的当天记录。

## Background

- `src/llm/conversation.ts:774-775` 只强制人物、精确日期、原文关键词或抽样不足时
  搜索，没有把“群里某主题”定义为跨当前展示时段的检索意图，模型容易直接使用
  已注入的当天证据。
- `src/viewer/services/ai-question-range.ts:166-187` 对没有日期的问法返回
  `model-resolved`；这保留了历史搜索能力，但没有区分普通的当前时段问答与明确的
  全群主题回顾。
- `src/viewer/services/ai-search-tool.ts:249-258` 在 `group-history` 模式省略
  `from/to` 时仍回退到当前选择时段。因此即使模型调用 `{"query":"养生"}`，也只能
  搜索当天。
- `/api/ui/ai/ask` 的 route 测试已有真实 Job、LLM function calling 和数据库搜索
  链路，适合锁定用户报告的完整症状。

## Design decisions

1. 新增一个服务端识别的“全群归档主题”范围意图，只匹配明确的群范围词与分析/
   总结/查找主题语义组合；普通“今天谁说了什么”以及未声明群范围的问答继续默认
   使用所选时段。
2. 全群归档意图只扩大时间范围，不扩大 owner/account/group 边界。工具仍由服务端
   固定当前用户、账号和群，关键词搜索仍受 50 条、两轮/调用预算及输出字符预算约束。
3. 为该意图让省略 `from/to` 的工具调用表示“当前群全部已归档时间”；工具描述必须
   明确要求模型提取精简主题词填入 `query`，并说明结果是有界相关性命中而非完整归档。
4. 保留明确日期、相对日期、歧义日期和普通当前时段问题的现有 fail-closed 行为。

## Implementation steps

1. [x] 在 `/api/ui/ai/ask` 增加用户原句回归：当天没有养生消息，历史中有养生消息；
       断言模型收到全群主题搜索指导、调用 `query=养生`、工具结果命中历史消息且有效
       时间范围为空边界（完整当前群归档）。先观察测试失败。
2. [x] 在问题范围解析器中增加最小的全群主题意图分类及单元测试，避免把普通当前
       时段问答泛化为全历史。
3. [x] 扩展内部搜索工具的范围策略，让该分类可以安全地默认搜索同群完整归档；同步
       问答 prompt，明确主题分析必须先搜索。
4. [x] 运行范围解析、搜索工具、AI route 聚焦测试，随后运行 typecheck、完整后端测试、
       `git diff --check`，并确认本功能不依赖用户另行修改的 `build.sh` 构建策略。

## Guardrails

- 不允许跨 owner、账号或群搜索，不修改总结任务的锁定范围。
- 不把所有无日期问题都升级为全历史；只有明确声明群范围的主题分析才触发。
- 不声称相关性搜索覆盖了全部归档；继续暴露分页、候选集截断和检索 fallback 元数据。
- 本功能不改变 `build.sh` 构建语义；其缓存复用修改按用户后续要求记录并随工作区提交。

## Verification

- [x] 用户原句端到端回归由红转绿。
- [x] `ai-question-range`、`ai-search-tool` 和 `ai` route 聚焦测试通过。
- [x] `npm run typecheck`、`npm test`、`git diff --check` 通过。

## Verification result

- 用户原句回归先稳定失败：prompt 未要求群内主题检索，工具描述也把省略日期解释为
  当前分析时段；修复后实际调用 `{"query":"养生"}` 并命中所选日期之外的同群历史。
- `resolveQuestionHistoryRange` 14/14 通过，包含昨天、前天、这两天、最近人物发言、
  群内话题搜索/总结及“日期 + 话题”组合。
- `conversation search history policy` 12/12 通过；全群主题模式 schema 强制 `query`，
  服务端拒绝空 query，并确认 owner/account/group 固定且有效时间范围为完整群归档。
- AI route 13/13 通过；“这两天”直接覆盖两日完整证据，“tombkeeper 最近”调用
  `sender=tombkeeper` 与成对日期，全群养生主题调用 hybrid query。
- 完整后端套件 858/858 通过；三套 TypeScript typecheck、生产构建、i18n contract、
  migration check 与 `git diff --check` 通过。
- 用户原有的 `build.sh` 缓存复用行为保持不变；文档收尾时仅同步了脚本注释和变更记录。

---

# 按模型预设扩大 LLM 上下文并拒绝半截回答（2026-08-09）

## Goal

配置 ceiling 可容纳 1,050,000 个保守的序列化字符和 384,000 tokens；已知
DeepSeek V4 预设使用 1,000,000/384,000，GPT-5.6 Luna/Terra/Sol 预设使用
922,000/128,000，custom/unknown model 继续使用用户配置值。Provider 因长度
限制返回半截正文时不得再把任务标记为成功。

## Implementation

1. [x] 将 `llm.maxInputCharacters` 默认 ceiling 和允许上限设为 1,050,000。
2. [x] 将 `llm.maxOutputTokens` 默认 ceiling 和允许上限设为 384,000。
3. [x] 将输入/输出预算的默认值、最小值和最大值收口到 `src/llm/config.ts`，
       配置加载、校验和分析阶段预算统一读取，业务流程不再设置第二套上下文上限；
       对 custom/unknown model，YAML/JSON/环境变量显式下调后，reasoning、map、summary
       和重试均不得突破该值。
4. [x] 移除原始证据和派生证据路径中残留的 60,000 字符硬上限。
5. [x] 解析 Chat Completions 的 `finish_reason=length`、Responses 的
       `incomplete/max_output_tokens` 和 Anthropic 的 `stop_reason=max_tokens`，统一返回
       `LLM_PROVIDER_OUTPUT_TRUNCATED`，不持久化为成功任务。
6. [x] 在 DeepSeek 工具调用后回传 `reasoning_content`，保持思考模式多轮契约。
7. [x] 工具循环降级的最终请求若被 Provider 截断，继续抛出截断错误而非返回成功提示。
8. [x] 工具输出预算耗尽后不再追加错误 JSON，确保多轮累计字符数也不突破统一上限；
       分段摘要与最终回答统一使用活动模型的输入/输出 ceiling，不再设置额外的 2K/4K 或 8K 阶段上限。
9. [x] 在 `src/llm/config.ts` 集中维护 DeepSeek V4 与 GPT-5.6 Luna/Terra/Sol
       预设；匹配时忽略大小写并去掉 `opencode-go/`，活动 saved profile 切换模型时
       重新解析预算，未知模型保持配置 fallback。
10. [x] 运行完整后端套件、三套 TypeScript typecheck、生产构建和迁移检查。
11. [x] 完成最终双轴代码审查：Standards 与 Spec 均无发现。

## Guardrails

- 输入预算仍以序列化字符数衡量，不伪装成精确 tokenizer 计数。
- YAML/JSON 和环境变量字段是 custom/unknown model 的 fallback；已知模型使用集中
  预设，运行时不向 Admin UI 暴露额外上下文字段。
- 不根据 `/models` 猜测能力；该通用接口不提供可靠的上下文/输出限制字段。

## Verification result

- 配置、模型预算、LLM transport、证据预算、AI route 和 LLM settings 聚焦测试 80/80 通过。
- 模型预设改动后的完整套件 869/869 通过；三套 TypeScript typecheck、生产构建、
  migration check 与 `git diff --check` 通过。
- 最终 Standards / Spec 双轴复核均无发现。

# Feature: batch evidence for daily AI reports

**Date:** 2026-08-10 · **Branch:** `dev`

## Goal

让定时/手动 AI 日报直接使用后端收集的选定时段聊天记录：几百条日常消息在
输入预算允许时一次性提交给模型，不通过搜索、计数、行情或发送 tool call
逐页读取；交互式问答仍保留按需工具检索能力。

## Background

- `src/llm/conversation.ts:590-650` 原先固定以 20,000 字符切段，因此普通一天的
  记录也可能进入 map/reduce；`summarize()` 最终请求还允许工具调用。
- `src/viewer/services/ai-analysis-runtime.ts:174-189` 为 summary job 注册了
  搜索和计数工具，导致日报和问答共用同一套工具能力边界。
- `src/viewer/routes/ai.test.ts` 已有真实 summary/ask job 链路，适合验证日报不暴露
  工具、问答继续进行 function calling。

## Implementation

1. [x] 以活动模型的输入 ceiling 作为默认 transcript chunk 上限；输入在 ceiling
       内时保持一份完整批量证据，超过时才使用受控 map/reduce。
2. [x] 为普通 `summary` job 不注册任何 conversation tool，并让日报最终请求使用
       普通 completion；问答式 summary (`ask`) 显式保留工具能力。
3. [x] 增加 ConversationAiService 和 Viewer AI route 回归测试，覆盖日报单次提交、
       无工具以及问答搜索不回归。

## Design decisions / guardrails

- “日报”由 durable job 的 `kind === 'summary'` 判定；带自然语言“总结”的 ask
  仍属于问答入口，允许搜索/计数等工具按现有策略工作。
- 日报工具禁用是服务端能力边界，不只依赖 prompt 指示；聊天字段仍作为不可信证据
  数据处理，引用校验和输入/输出预算保持原有保护。
- 记录超过输入 ceiling 时只按证据分段，不通过 tool call 分页；结果继续标记
  `truncated` 或派生证据状态。

## Verification

- [x] `src/llm/conversation.test.ts`、`src/viewer/routes/ai.test.ts` 及 AI runtime/
      submission 相关测试通过。
- [x] `npm run typecheck` 通过。
- [x] `npm run build:all` 通过；双轴代码审查未发现本功能问题。
- [x] `npm test` 完成：871/872 通过；唯一失败为既有
      `src/db.test.ts` profile pagination fixture 的 equal-`updatedAt` 断言，
      与本功能无关。

# Refactor: reduce coupling in the LLM provider transport (2026-08-10)

## Goal

在不改变 OpenAI、DeepSeek、OpenCode Go、Volcengine 和 Anthropic-compatible 请求行为的
前提下，降低 provider 相关代码的耦合：协议适配只依赖统一 transport seam，客户端只
负责重试、工具循环和统一错误边界。

## Background

- `src/llm/chat-client.ts` 同时负责 provider/model 路由、endpoint 解析、三种 wire body
  转换、三种响应解析、HTTP 错误映射、重试、工具循环和模型列表，约 800 行。
- 协议分支散落在 `requestOnce()`、`responsesInput()`、`anthropicMessages()` 和响应
  parser 中；一个 provider 的变化容易牵连其他协议。
- `OpenAiChatClient`、`LlmCompleter` 和 `listOpenAiCompatibleModels` 保持稳定调用接口；
  protocol 字段本次贯穿配置、数据库 profile、后台 API、前端设置和运行时。

## Implementation

1. [x] 抽出小而深的内部 transport seam，集中 endpoint、wire request 构造、response
       解析、协议 operation name 和协议专属 header。
2. [x] 将协议类型和严格校验集中到 `src/llm/protocol.ts`，移除 provider/model 名称
       猜协议；运行时 `llm.protocol`/`LLM_PROTOCOL` 必须显式提供，模型预设只保留预算和
       数据库 bootstrap 元数据，未知模型不得隐式选择协议。
3. [x] 让 `OpenAiChatClient` 只编排重试、工具循环、超时和统一错误边界；保持公开
       构造参数、`complete()`/`completeWithTools()` 和错误码不变。
4. [x] 将显式 protocol 贯穿 LLM 配置/环境变量、预算 preset、DB JSON/profile 列、
       migration、运行时、后台 API、模型列表/连接测试和管理端下拉表单。
5. [x] 按 transport seam 整理测试，覆盖三种请求体、响应解析、工具续接、截断和 header，
       不增加真实 provider 网络调用。
6. [x] 运行 focused tests、typecheck、完整测试、`git diff --check` 和双轴 code review。

## Design decisions / guardrails

- 这是内部重构，不改变 provider 默认路由或 wire schema。
- 调用方不感知 `input`/`messages`、`output`/`choices` 或 `tool_use`/`function_call` 的差异。
- protocol 字段是不兼容升级：旧 profile/config 必须由 migration/显式配置填充，运行时
  不再从 provider/model 名称猜测，也不接受缺失或非法 protocol。
- 不增加 fallback 重试协议切换；provider 错误仍按现有错误码传播。

## Verification

- [x] LLM/config/settings transport 和 AI runtime focused tests 通过（49/49）。
- [x] `npm run typecheck`、`npm run db:check` 和 `git diff --check` 通过。
- [x] `npm test` 通过：878/878；未发现本次回归或既有失败。
- [x] `npm run build:all` 与双轴 code review 通过。

# Refactor: consolidate LLM configuration and preserve recalled raw payloads (2026-08-10)

## Goal

让 provider bootstrap、模型预算、协议元数据和运行时 LLM 类型由一个深模块统一拥有，
并避免 Weibo 撤回占位消息覆盖原消息的 `raw_json`。

## Implementation

1. [x] 将 `src/config.ts` 与原 `src/llm/limits.ts` 的 LLM 定义合并到
       `src/llm/config.ts`；provider 列表、preset、API key 环境变量、协议、预算和默认
       ceiling 不再分散，后端 repository/contract 复用同一 provider catalog。
2. [x] 保留前端独立 bundle 所需的 provider/protocol API 类型镜像，并明确这是跨 bundle
       的接口副本，不在后端维护第二份 provider 目录。
3. [x] 撤回占位 upsert 只更新撤回状态，已有消息的 `raw_json` 保持不变；后续普通重轮询
       仍可刷新真实 payload，不会把撤回 envelope 当成原始消息。
4. [x] 增加撤回 raw payload 回归测试，并先复现红测再修复。

## Verification

- [x] LLM/config、transport 和撤回聚焦测试通过（43/43）。
- [x] `npm run typecheck`、`npm run db:check`、`npm run build:all` 和 `git diff --check` 通过。
- [x] `npm test` 通过：878/878。

# Fix: preserve raw content when replying to nested Weibo messages (2026-08-10)

## Goal

修复 Viewer 回复“已经是回复的消息”时发送人层级反转的问题。目标格式应保留
Weibo 原始回复内容，例如外层使用被引用原作者，内层保留当前目标回复人的昵称，
最后只追加新的回复分隔线和草稿。

## Background

- `frontend/src/utils/messageReply.ts:21-87` 负责引用内容选择、发送人前缀和长度预算；
  这里必须区分展示用 `content` 与回复目标的 `rawJson.content`。
- `frontend/src/viewer/ViewerApp.vue:361-392` 负责从消息右键菜单启动回复；消息窗口默认
  不携带 raw JSON，因此嵌套目标需要通过 `messages/context?raw=1` 补取一次原始消息。
- `frontend/e2e/models.spec.ts:100-178` 和 `frontend/e2e/viewer.spec.ts:262-287`
  是纯格式与真实 Viewer 发送请求的回归 seam。

## Root cause

回复格式化器把目标消息的 `senderName` 当成了最外层引用发送人，并直接复用展示用
`content`。对于嵌套回复，这会生成 `@教皇: ... @陈陈 ...`，而不是原生的
`@陈陈: ... @教皇 ...` 层级。

## Implementation

1. [x] 回滚前一版在前端重建结构化 quote 树的实现。
2. [x] 回复嵌套消息时通过现有消息上下文接口获取 `raw=1` 的 `rawJson.content`；
       普通消息不增加额外请求，获取失败时回退已加载消息。
3. [x] 优先使用 raw 内容，并从 quote/raw envelope 中确定外层发送人；保留普通消息、
       媒体占位符和 5000 字符预算行为。
4. [x] 增加用户案例、完整 raw envelope、移动端消息 `5330469241753292`/其上一层
       envelope 和 Viewer 发送请求回归测试。

## Design decisions / guardrails

- `rawJson.content` 是嵌套回复的发送依据，不再从 `quote.nested` 重新序列化；如果
  raw 文本已经带有一个完整的 `「@sender:...」` 外层 envelope，前端只剥掉这一层
  边界用于回复预览，再由统一格式化器添加新的边界，内层原文和回复顺序保持不变。
  后端引用解析器保持不变。
- 只为已有 `quote` 且尚未携带 raw JSON 的目标补取单条上下文，普通消息不增加请求；
  账号/群组切换期间丢弃过期请求结果。
- raw 内容获取失败时保留原有回复能力；媒体占位符、草稿内容和 5000 字符总长度预算
  的既有行为不变。
- 不提交工作树中既有的 LLM 配置、迁移和设置路由改动。

## Verification

- [x] 回复格式前端聚焦测试通过（11/11：models 8/8、Viewer 3/3），覆盖移动端
       raw payload `5330469241753292` 与其上一层 envelope。
- [x] 后端引用回归测试通过（20/20）；未修改后端引用解析器。
- [x] `npm run typecheck` 和 `git diff --check` 通过。
- [x] 完整前端套件 74/77；剩余 3 个为既有认证页密码选择器/登录时序失败，
       不属于本修复。
- [ ] `npm test` 878/879；唯一失败是既有 `client.test.ts` collector 同步时序断言，
       单独重跑该测试通过。

# Fix: repair persisted LLM provider profiles (2026-08-10)

## Goal

让启用显式 transport protocol 后的 LLM 设置在旧数据库上可安全升级：补齐 provider
profile 默认值、保留管理员已经填写的字段，并让管理 API 跟随统一 provider catalog
序列化，避免新增 provider 时遗漏响应字段。

## Background

- `src/db/repo/llm-settings.ts:80-112` 现在要求已有 `llm_settings` 行包含完整的
  `LLM_PROVIDERS` 集合；旧行可能只保存当时存在的 provider。
- `config/config.yaml:26-29` 是当前 Compose 配置，显式 protocol 是启动校验的必填项，
  不能再依赖 provider/model 推断。
- `src/viewer/routes/llm-settings.ts:78-105` 现在从共享 catalog 生成五个 provider
  响应，替代原先容易漏项的手写映射。

## Implementation

1. [x] 新增 `drizzle-pg/0056_llm_profile_defaults.sql`，为 singleton LLM 设置行补齐
       openai、deepseek、volcengine、opencodego、custom 五个 profile；已有 profile
       字段和 API key 优先保留。
2. [x] 注册 migration journal 和 PostgreSQL snapshot，保持新旧数据库升级路径一致。
3. [x] 在 `llm-settings` 管理路由中遍历 `LLM_PROVIDERS`，统一生成 public profile，
       保持 API key 只返回配置状态和掩码。
4. [x] 为部署配置和 README 示例补上 `llm.protocol: responses`，明确协议必须显式配置。
5. [x] 增加 migration 回归测试，验证不完整旧行会失败、迁移后恢复，并且 operator
       的 custom URL/model/protocol/API key 不被默认值覆盖。

## Design decisions / guardrails

- migration 只更新 `llm_settings.id = 1`，不创建第二份运行时 provider catalog。
- JSON 合并顺序是“默认值在前、已有 profile 在后”，未知扩展字段也会随已有 profile 保留。
- migration 不写入 API key；环境变量只用于首次初始化或运行时 fallback。
- public settings 继续只暴露 `apiKeyConfigured` 和 `apiKeyHint`，不会返回密钥原文。
- 不修改已经提交的嵌套回复修复；本提交只包含本节列出的 LLM 配置、迁移、路由和文档，
  其他工作树改动仍保持未提交。

## Verification

- [x] LLM migration/config/routes 聚焦测试 23/23 通过。
- [x] `npm run typecheck`、`npm run build`、`npm run db:check` 和 `git diff --check` 通过。
- [ ] 完整后端套件此前为 878/879；唯一失败是既有 collector 同步时序断言，单独重跑通过。

# Fix: recover malformed runtime sessions without a restart (2026-08-10)

## Goal

当运行期 Weibo 会话探测返回 `WeiboApiError` code `malformed`，自动、受控地复用
启动阶段的 Weibo 登录刷新流程；刷新后同步 cookies，并以 `queryPrimaryInfo` 验证
profile。只有刷新、cookie 同步和 profile 验证全部成功，才把 governor 恢复为
`sessionStatus=active`、`breakerState=closed`，让正常拉取继续进行。明确的 auth 或
risk-control 失败不得被伪装成 active；刷新失败不得形成每秒一次的浏览器导航循环。

## Confirmed background and evidence

- 陈陈账号运行期 `queryPrimaryInfo`、`queryContacts`、`queryMessages` 连续返回
  malformed，governor 进入 `session=degraded` / `breaker=open`；进程重启后，
  `waitForLogin` 的启动刷新依次访问 `weibo.com` 与 chat URL、更新 cookies，随后
  profile 验证成功并恢复 `active/closed`。这是本修复要复用的实证流程。
- `src/services/collector/session.ts:105-110` 现在导出不吞错的
  `refreshLoginSession`（Weibo 首页 → chat URL），而
  `src/services/collector/session.ts:137-174` 的 `waitForLogin` 仍保留启动时单次
  静默刷新和登录确认路径。
- `src/services/collector-service.ts:114-167` 的
  `recoverSessionAfterProbeFailure` 负责运行期恢复 seam；
  `src/services/collector-service.ts:408-448` 在 governor probe failure 分支接线，
  包含 refresh、cookie sync、profile probe 和状态发布。
- `src/services/collector/governor.ts:157-209` 提供显式
  `beginSessionRecovery`、`recoverSession`、`recordProbeRecoveryFailure` 生命周期；
  `setSessionStatus('active')` 会清理 breaker/cooldown/degraded/breakerTrips，但不
  清理独立的 rate-limit 窗口。
- 回归 seam 位于 `src/services/collector-service.test.ts:133-330`，覆盖 malformed
  成功恢复、refresh/cookie/profile 失败退避、错误状态边界拒绝恢复、并发 auth/risk
  失效恢复令牌，以及 rate-limit 窗口保留。

## Implementation

1. [x] 从启动登录流程抽出并导出会抛出导航错误的 refresh helper；保留启动调用方的
       容错包装，避免运行期复用会吞错的 `refreshSessionViaWeibo`。
2. [x] 在 collector-service 增加可注入的运行期恢复 helper，按
       refresh → sync cookies → queryPrimaryInfo/profile 校验顺序执行。
3. [x] 在 probe failure 分支只对 malformed（且未锁定 needs-login）调用恢复 helper；
       成功后显式恢复 governor 并更新 DB/account-status；失败保留 degraded/open 状态
       并记录不含 cookie 值的结构化 cooldown 日志。
4. [x] 在 governor 增加恢复期间的 paused/open seam、失败重开指数 cooldown，以及
       成功时 active/closed 和 breakerTrips 清零语义。
5. [x] 增加 malformed 成功/失败、profile 无效、明确 auth/risk 拒绝恢复的回归测试。

## Design decisions

- **仅 malformed：** 运行期自动登录刷新只由 `WeiboApiError.code === 'malformed'`
  触发；明确 `auth`、`risk-control`（以及其它非 malformed 传输失败）沿用原有
  governor 状态，避免把需要人工处理的会话问题伪装为 active。
- **refresh 期间 pause：** malformed probe 将 governor 置为 half-open 后，恢复 helper
  首先调用 `beginSessionRecovery()` 把 breaker 置为 open/paused；该动作本身不增加
  breaker trip，避免恢复过程与后台请求竞争同一会话。
- **profile 验证后 active：** refresh 完成后必须同步 cookies，并通过
  `queryPrimaryInfo` 返回带 `profile.id` 的结果；验证前不调用 `recoverSession()`。
- **失败使用 cooldown：** 任一 refresh、cookie sync 或 profile 验证失败都会调用
  `recordProbeRecoveryFailure()` 重开 breaker，并沿用 governor 的指数退避；因此同一
  breaker cooldown/probe 周期最多有一次浏览器刷新尝试。
- **auth/risk 不触发：** probe 的显式 auth/risk code 不进入恢复 helper，保留
  `needs-login` 或 degraded/open 语义与原有告警路径。
- **rate-limit 独立：** active 恢复只清 session breaker、cooldown、degraded 和
  breakerTrips，不清除 `rateLimitUntil`；上游限流窗口仍独立生效。

## Guardrails

- 运行期 refresh 使用启动时同一 page 的导航 helper，不复用吞错的后台
  `refreshSessionViaWeibo`；失败必须可见并阻止 active 假象。
- `syncAccountCookies` 的日志仅包含 cookie 数量/名称差异，不打印 cookie 值；恢复
  失败日志仅包含 `sessionStatus` 与 `breakerState`。
- profile 验证、状态迁移和 cooldown 由窄 seam 负责，避免无关 collector 重构；显式
  auth/risk 和 existing rate-limit 行为保持不变。
- 本节包含完整套件验证与最终双轴复核结论，并随本次修复统一提交。

## Verification

- [x] Focused collector/governor/session command：
      `node --import tsx --test --test-concurrency=1 src/services/collector-service.test.ts src/services/collector/governor.test.ts src/services/collector/session.test.ts`
      —— 38/38 通过。
- [x] `npm run typecheck` —— 后端、frontend 与 frontend/e2e TypeScript 检查通过。
- [x] Full test suite：`npm test` —— 885/885 通过（0 failed，718978ms）。
- [x] Final Standards/Spec review：双轴复核通过，无未解决 blocker。
- [x] Commit：修复、回归测试与文档已准备并纳入本次提交。

## Review follow-up: guard runtime recovery against concurrent failures (2026-08-10)

### Goal

防止运行期 malformed 恢复期间并发的 realtime/session auth 或 risk-control 失败被
成功 profile 验证覆盖为 `active`。恢复必须绑定 governor recovery token：只有发起本次
恢复时的唯一 token 仍有效、且仍处于本次 recovery 边界，才允许关闭 breaker；否则保留并发
失败后的状态/cooldown。

### Plan

1. [x] 在 `AccountSessionGovernor` 增加唯一 recovery token；普通 session-bearing
       auth/risk outcome 与 probe auth/risk failure 都会使该 token 失效。
2. [x] 让 `beginSessionRecovery` 仅在 enforce、degraded/half-open 的正确边界发放 token
       并暂停 breaker；helper 拿不到 token 时不导航、不同步 cookies、不探测 profile。
3. [x] 让 token 校验保护 `recoverSession`；token 失效时返回失败且不覆盖并发 failure
       的现有状态或 cooldown。
4. [x] 补回归测试：错误 governor 边界不刷新；refresh 中并发 auth/risk 后 profile 成功
       仍不 active；先记录 rate-limit 后成功恢复仍保留限流节奏。
5. [x] 在 `design.md` 增加 2026-08-10 dated inline deviation/completion note，并
       同步本节验证结果；运行 focused tests 与 typecheck，full suite/review/commit
       仍交由主代理完成。

### Verification

- [x] Focused collector/governor/session tests：38/38 通过。
- [x] `npm run typecheck`：后端、frontend 与 frontend/e2e TypeScript 检查通过。
- [x] `git diff --check`：通过。
- [x] Full test suite：`npm test` —— 885/885 通过（0 failed，718978ms）。
- [x] 最终 Standards/Spec 双轴复核：通过，无未解决 blocker。
- [x] Commit：并发保护、测试和文档已准备并纳入本次提交。

# Maintenance: safe cleanup and deep cursor module (2026-08-12)

## Goal

删除已确认无运行时引用的根目录样例二进制与可重建产物；把历史设计资源移出
`frontend/src` 生产源码树；将 `src/viewer/routes/v1.ts` 内分散的游标 envelope、
filter binding、版本兼容与 PostgreSQL 范围校验集中到一个 deep cursor module；提供
默认只预览、显式执行的安全清理命令。

## Background

- `simple.png` 与 `茧房日报260730.pdf` 只来自提交 `afb6f64`（提交信息“例子”），
  生产代码与文档均无引用；它们不是运行资产。
- `frontend/src/design-preview.css` 只被 `docs/archive/frontend-designs/*.html` 引用，
  但当前位置让生产 TypeScript/CSS 源码树承载历史设计素材。
- `src/viewer/routes/v1.ts:82-241` 同时实现 message/account/group 三类 opaque cursor，
  route 需要知道 envelope version、resource tag、filter key、旧 message cursor 兼容、
  relevance 字段约束与 PostgreSQL integer 范围，interface 与 implementation 几乎等宽。
- `public/`、`dist/`、`test-results/` 与根级日志是 `.gitignore` 中明确的可重建产物；
  `data/`、`backups/`、`captures/`、`profiles/`、`.weibo-profile/` 可能包含业务数据、
  登录状态或诊断证据，不应由一般清理命令触碰。

## Implementation

1. [x] 新增 `src/viewer/services/cursors.ts`，以 typed encode/decode interface 封装
       message/account/group cursor；保持现有 token 格式、v1 message cursor 兼容、
       filter binding、relevance/searchMode/embeddingModel 约束和错误响应语义不变。
2. [x] 新增 `src/viewer/services/cursors.test.ts`，直接通过新 module interface 覆盖
       round-trip、resource/filter 误用、malformed base64/JSON、PG integer 范围、
       relevance shape 和 legacy message cursor。
3. [x] 精简 `src/viewer/routes/v1.ts`，只负责 query/range 组装、调用 cursor module 和
       把 decode failure 映射为现有 `INVALID_CURSOR` 响应。
4. [x] 新增 `scripts/clean-workspace.mjs` 与 `npm run clean`：默认 dry-run；仅接受
       `--apply` 执行；只清理 `dist/`、`public/`、`test-results/`、`playwright-report/`
       中的文件，同时保留目录；收集时跳过 symlink，apply 前逐段复查路径；不触碰
       `logs/`、数据、备份、captures、scratchpad、profiles、浏览器登录 Profile、config、
       `node_modules`。本地维护要求清理期间工作区不被并发改写。
5. [x] 为清理 interface 增加 `scripts/clean-workspace.test.mjs`，在临时目录验证
       dry-run 无写入、apply 精确删除允许目标、保留目录/不在 allowlist 的数据和
       symlink target，以及 plan→apply ancestor replacement；更新 README 的维护命令说明。
6. [x] 将 `frontend/src/design-preview.css` 移至 `docs/archive/frontend-designs/` 并更新
       归档 HTML 引用；删除无引用的 `simple.png` 与 `茧房日报260730.pdf`。
7. [x] 执行一次旧版 `npm run clean -- --apply`：删除 2,543 个可重建文件（69,947,526
       bytes），当时范围为 dist/public/test-results、playwright-report 与 3 个根级旧日志；
       当前命令不再清理 logs，所有目录、Docker service 日志和不可重建/可能有取证价值的数据均保留。

## Design decisions and guardrails

- Cursor module 是 in-process seam；不引入 speculative adapter，也不改变 REST contract。
- Deletion test：删除 cursor module 会把版本、filter 和范围约束重新复制到三类 route
  调用点，因此该 module 提供真实 locality 与 leverage。
- 清理命令采用固定 allowlist，没有任意路径参数；`--apply` 是唯一写入开关；收集时跳过
  symlink，apply 前逐段 lstat 复查路径。Node 没有原子 openat2 seam，因此清理期间应避免
  工作区并发改写。
- `public/` 是 Vite 输出，`dist/` 是 esbuild 输出，均可通过 `npm run build:all` 重建。
- 清理命令完全不遍历/删除 `logs/`，Docker 日志原样保留。
- 不删除 `node_modules`，避免为了验证重新联网安装；不删除 PostgreSQL dump、SQLite、
  captures、scratchpad 或浏览器 Profile。
- 不改 Weibo transport、history job lease、ingest policy、Application User ownership 或 ADR。

## Verification

- [x] Cursor module focused tests pass：`node --import tsx --test --test-concurrency=1 src/viewer/services/cursors.test.ts` —— 7/7 通过。
- [x] Cleanup script focused tests pass；dry-run/apply、symlink 及 plan→apply ancestor replacement behavior in temporary roots —— 4/4 通过；`logs/default.log` 与 `logs/collector/active.log` 均不在 targets，apply 后保留。
- [x] Existing Viewer cursor integration tests pass：`node --import tsx --test --test-concurrency=1 src/viewer/routes/api.test.ts` —— 71/71 通过。
- [x] `npm run typecheck` —— 通过；`git diff --check` —— 通过。
- [x] `npm run build:all` —— 通过；`npm run db:check` —— 57 个 migration metadata
      完整，latest 为 `0056_llm_profile_defaults`。
- [ ] Full `npm test`：runner 在最初两个 PostgreSQL 文件只报告 file-level failure、
      无断言细节，随后终端会话未正常回收；单独复跑 `src/db-admin.test.ts` 24/24、
      `src/db.test.ts` 107/107，且 Viewer API 71/71、新增 cursor 7/7、cleanup 4/4
      均通过。没有发现本次改动的断言回归，但不把异常 runner 记作 full-suite pass。
- [x] Standards and Spec 双轴复审：active logs、symlink safety wording、共享 PostgreSQL
      integer 常量分层和测试计数均已修正；两轴均未发现新 blocker。

---

# Fix: exclude system notices from per-user exports

## Goal

Remove lifecycle/system notices such as `5264310289827704 qq爱小明 加入了群`
from the specified-user PDF/ZIP exports while keeping them available in the
normal message viewer and existing general exports.

## Background

- `src/weibo/message-types.ts:101-107` classifies genuine lifecycle notices as
  system messages.
- `src/db/repo/messages.ts:1354-1380` is the dedicated query used only by the
  per-user export and currently filters by sender but not `isSystem`.
- `src/viewer/services/user-export.ts` consumes those rows for both Markdown/ZIP
  and PDF output.

## Implementation

- [x] Add `eq(messages.isSystem, 0)` to `listUserMessagesForExport`.
- [x] Add a regression test proving a sender-matching `system_notice` is absent
      while ordinary messages from the same sender remain exported.

## Guardrails

- Do not change the normal Viewer query or the existing CSV/XLSX/JSON export.
- Keep ownership, sender, date-range, deletion, asset hydration, and truncation
  behavior unchanged.

## Verification

- [x] Focused user-export and DB tests.
- [x] `npm run typecheck`.
- [x] `git diff --check`.

---

# Fix: preserve user Markdown and quoted Markdown as literal text

## Goal

用户消息本身可能是 Markdown/提示词。导出 Markdown 时必须保护正文和引用正文，避免 `#`、
列表、代码块、链接等被导出文件再次解释；PDF 也应按原文文本显示。

## Implementation

- [x] Markdown 导出使用 fenced code block 或等效转义保护用户正文。
- [x] 引用层级仍使用 `>` / `>>`，但引用内容本身按原文保护。
- [x] PDF 继续按纯文本渲染，不解析用户 Markdown。
- [x] 增加消息 `5251801630114835` 类型正文和引用正文回归测试。
- [x] 增加多行引用和嵌套 `图片` 引用的层级回归测试。

## Verification

- [x] 用户导出测试。
- [x] `npm run typecheck`。
- [x] `git diff --check`。

---

# Fix: preserve user Markdown and quoted Markdown as literal text

## Implementation

- [x] Markdown 正文使用动态 fenced code block，避免用户 `#`、列表、链接和代码语法被二次解析。
- [x] 引用内容保持 `>` / `>>` 层级，同时转义 Markdown 特殊字符。
- [x] PDF 使用纯文本渲染，不解析用户 Markdown。
- [x] 增加 Markdown 正文回归测试。

## Verification

- [x] 用户导出测试 13/13 通过。
- [x] `npm run typecheck`。
- [x] `git diff --check`。

---

# Audit: quote source attribution and backtracking

## Goal

全面审查 Weibo 引用从原始解析、数据库持久化、网页 API 到用户导出的 sender/messageId
回溯逻辑，确认多层引用、历史昵称和未解析引用的行为是否一致。

## Scope

- `src/weibo/quote-parser.ts`
- `src/weibo/quote-tree.ts`
- `src/db/repo/messages.ts`
- `src/utils/helpers.ts` / Viewer API compacting
- `src/viewer/services/user-export.ts`
- 生产 PostgreSQL 中的 quote 节点

## Verification

- [ ] 全库引用树统计：已链接、未链接、sender/source 不一致、重复源候选。
- [ ] 真实案例回放。
- [ ] 聚焦测试、typecheck、diff check。

---

# Fix: make quote backtracking tolerant of historical sender names

## Finding

`sourceMatchesNode()` currently invalidates a persisted `messageId` when the quote
sender differs from the source row's current nickname. For unresolved nodes,
`findQuotedMessage()` applies the quote sender as a hard SQL filter. A historical
or stale Weibo nickname therefore prevents an otherwise unique content match
from being linked.

## Plan

- [x] Treat a chronologically valid, content-matching persisted `messageId` as
      authoritative; use sender only to prefer a duplicate candidate.
- [x] For unlinked quotes, fall back to an exact/prefix content match without
      sender only when the bounded candidate set contains exactly one row.
- [x] Add regressions for renamed source senders and unique content with stale
      quoted sender; preserve ambiguity safety.
- [x] Scan production quote statistics after the fix.

---

# Performance: batch quote backfill source lookup

## Goal

优化 `scripts/backfill-quotes.ts` 的全库历史回填，避免每个引用节点调用一次
`findMessageSource` / `findQuotedMessage`，保持现有时间边界、昵称优先、唯一候选和 CAS 安全写入语义。

## Plan

- [ ] 每个 account/group 一次加载可用消息源索引。
- [ ] 使用内存索引完成 messageId/content/visibleText 候选查询。
- [ ] 保留数字 messageId 排序、同秒边界、前序约束和重复文本安全。
- [ ] 保持显式 messageId 源校验和媒体占位符规则。
- [ ] 运行脚本测试并重新执行剩余历史回填。

# Feature: keyword-filtered message export

**Date:** 2026-08-27 · **Branch:** `dev`

## Goal

在现有管理员群组消息导出中增加关键词筛选，让操作员可以导出选定账号/群组和日期范围内，正文包含指定关键词的全部可见消息。

## Background

- `src/viewer/routes/admin.ts` 的 `/api/admin/export` 已负责日期范围、格式和所有权边界，但没有正文关键词条件。
- `src/db/repo/messages.ts` 的 `exportMessageConditions()` 是 CSV/XLSX/JSON 导出的统一查询入口；关键词统计已经采用字面量 `LIKE` 匹配。
- `frontend/src/admin/ExportPanel.vue` 与 `frontend/src/api/admin.ts` 是管理员导出表单和下载请求的边界。

## Implementation

- [x] 为导出查询契约、数据库选项和前端 API 增加可选 `keyword` 参数。
- [x] 使用转义后的字面量正文匹配；逗号、中文逗号、分号或换行分隔的多个关键词按 OR 处理，并保持软删除和账号/群组所有权过滤。
- [x] 在导出面板加入关键词文本框、中英文提示和安全长度限制；关键词导出文件名带有清洗后的关键词片段。
- [x] 对空关键词、仅分隔符和控制字符请求返回稳定的 `INVALID_KEYWORD` 错误。

## Design decisions / guardrails

- 关键词只匹配 `messages.content`，不把发送者昵称或 UID 当作正文命中；大小写和现有关键词统计一致，保持敏感匹配。
- 多关键词命中任意一个即可导出；留空保持原有“导出全部消息”行为。
- 继续使用现有 100,000 行导出上限和截断响应头，避免宽范围导出导致内存失控。

## Verification

- [x] 增加数据库字面量/多关键词回归测试、管理员路由筛选/校验测试和前端端到端请求断言。
- [x] `npm run typecheck`、`npm run build`、聚焦导出测试和关键词端到端测试通过。
- [x] 运行完整 `npm test`：957 项通过；3 项既有 OpenAPI 工具数量断言仍报告 22 实际值与 21 期望值不一致。

# Polish: export panel interaction and responsive layout

**Date:** 2026-08-27 · **Branch:** `dev`

## Goal

让关键词导出在桌面和窄屏下更容易理解和操作，同时保持已有下载接口和筛选语义不变。

## Plan

- [x] 为普通导出和按用户导出增加统一的标题层级、说明文字和状态标识。
- [x] 展示已解析的关键词标签，提供一键重置筛选，并为下载中的按钮补充忙碌状态和旋转指示。
- [x] 优化卡片宽度、标题操作区和 420px/720px 断点下的布局，补充浏览器断言。

## Verification

- [x] `npm run typecheck`、`npm run build` 和导出相关 Playwright 测试；完整前端套件 80/80 通过。

# Feature: expression-based message search and UI keyword highlighting

## Goal

扩展 Viewer/API 的消息搜索语法：保留直接搜索和现有 `from:`/`msgtype:`
过滤，同时支持带转义双引号的短语、AND/OR/NOT（以及 `&&`/`||`/`!`）表达式；
查询必须在单条消息范围内求值，并在搜索结果正文/发送者字段中高亮实际匹配的关键词。

## Background

- `src/db/utils.ts:14` 当前按空白切词，所有文本词被隐式 AND，不能表达 OR/NOT，也不能解析 `\"`。
- `src/db/repo/messages.ts:834` 将解析后的数组逐项追加 SQL 条件，无法保留表达式分组。
- `src/viewer/services/search-presentation.ts:42` 已产生安全的纯文本 highlight offset，可复用解析出的正向字面量。
- `frontend/src/viewer/SearchBox.vue:81` 与 `frontend/src/viewer/MessageItem.vue:112` 当前使用纯文本插值，搜索 API 返回的 highlights 尚未渲染。

## Design decisions / guardrails

- 采用大小写不敏感的符号和单词操作符：`AND`/`&&`、`OR`/`||`、`NOT`/`!`；优先级为 `NOT > AND > OR`，支持括号；相邻词默认 AND，以保持旧语法兼容。
- 双引号表示一个字面量短语，内部双引号用 `\\"` 表示；反斜杠仅在引号内转义双引号，未闭合/非法表达式返回稳定的 `INVALID_SEARCH`，避免静默扩大结果集。
- 短语与其他裸词必须用空白或运算符分隔（`&&`/`||` 可无空格）；`from:"..."` 与 `msgtype:"..."` 过滤器保留紧邻前缀形式，未知 `msgtype` 值视为非法表达式。
- `from:<sender>` 和 `msgtype:<type>` 作为原子过滤器参与同一表达式；裸词匹配正文、senderName、senderUid。NOT 原子不会用于高亮；OR 只高亮消息中实际出现的分支。
- 解析器输出 AST 与用于 embedding/highlight 的正向字面量列表；词项使用 SQL 参数和 LIKE 转义，避免 SQL 注入及 `%`/`_` 被误解释。
- 前端优先使用 API 的结构化 offsets 生成 escaped HTML/DOM 文本节点，不把用户消息或匹配文本直接当 HTML，覆盖下拉结果和已加载消息正文/发送者。

## Implementation steps

- [x] 为搜索 AST、tokenizer/parser、错误类型和正向 highlight terms 增加纯函数实现与单元测试。
- [x] 将 AST 编译到 lexical SQL 条件和 relevance score；让 semantic/hybrid 仅使用正向文本词生成 embedding，并保留 sender/media 过滤。
- [x] 更新 API 描述/错误映射和 Viewer 搜索请求，返回并渲染对应字段的 highlights；处理 quote/system/fallback 文本不破坏安全性。
- [x] 增加数据库、展示层和前端 helper 测试；已运行 focused tests、typecheck、build。

## Verification

- [x] 直接词、短语、转义引号、AND/OR/NOT、括号、隐式 AND、`from:`/`msgtype:` 组合及非法语法回归测试。
- [x] API/UI 结果中的正文/发送者命中高亮和 XSS 安全测试。
- [ ] `npm test`、`git diff --check`（完整套件待最后运行）。

---

# Audit: explicit variable types and operational logging

## Goal

扫描 `src/` 与 `frontend/src/` 的 TypeScript/Vue 边界，优先为公共接口、异步 I/O、
复杂集合和动态数据转换补充显式类型；为必要的异常/降级路径增加结构化日志，且不记录
搜索原文、消息正文、令牌、Cookie 或其他敏感数据。

## Guardrails

- 不机械改写所有可由 TypeScript 推断的局部变量；保留 strict 类型检查和现有代码风格。
- 不改变业务语义、API 契约、权限边界或分页行为。
- 日志只记录稳定的操作类型、范围 ID、数量、耗时/错误类别等最小诊断字段。
- 保留工作区中与本审计无关的用户改动，并将本轮改动单独提交。

## Verification

- [ ] `npm run typecheck`。
- [ ] `npm run build`。
- [ ] 相关单元/端到端测试与 `git diff --check`。
- [ ] 复核日志没有敏感查询内容，复核 diff 未混入无关文件。

# Bug: UI message search returns no results

**Date:** 2026-08-29 · **Branch:** `dev`

## Goal

Restore message search for the browser request to
`GET /api/ui/messages?accountId=…&groupId=…&q=…`, including Chinese queries
such as `辅`, while preserving owner/session isolation and existing pagination
and highlighting behavior.

## Background

- `frontend/src/composables/useSearch.ts` constructs the browser search URL and
  passes the selected account/group and query text to `frontend/src/api/messages.ts`.
- `src/viewer/routes/api.ts` mounts the browser boundary, while
  `src/viewer/routes/v1.ts` validates and executes the shared message query.
- `src/db/repo/messages.ts` builds lexical conditions and search ranking used by
  both browser and external routes.
- Existing integration coverage in `src/db.test.ts` and route coverage in
  `src/viewer/routes/api.test.ts` provide the seams for a deterministic
  regression test.

## Implementation

- [x] Build and run a focused red-capable reproduction for the exact UI query
      shape (`accountId`, `groupId`, Chinese `q`, descending order, limit).
- [x] Rank 3–5 falsifiable hypotheses and probe each against the failing seam;
      distinguish authentication/route validation from database search and
      frontend result handling.
- [x] Add a regression test at the narrowest correct seam before changing code.
- [x] Implement the smallest fix, keeping API contracts, owner scoping,
      pagination cursors, and search highlighting unchanged.
- [x] Re-run the original reproduction plus focused and full relevant tests;
      remove any temporary diagnostics.

## Design decisions / guardrails

- Treat the user's browser request as the acceptance contract; do not change
  credentials policy or broaden account/group access to mask an empty result.
- Preserve support for boolean/search syntax and non-ASCII text; only normalize
  query text where the existing parser/database contract requires it.
- Keep browser and external query behavior aligned unless a boundary-specific
  defect is proven.
- Do not modify unrelated historical sections or pre-existing dirty files.

## Verification

- [x] Focused regression command is red before the fix and green afterward.
- [x] `npm run typecheck`.
- [x] Relevant database/viewer tests and the frontend search test(s).
- [x] `npm run build` and `git diff --check`.

# Fix: inherit nested quote trees when Weibo sends visible reply text

**Date:** 2026-09-05 · **Branch:** `dev`

## Goal

让回复一条本身带有引用的消息时，继续展示并持久化完整引用链。Weibo 有时只在
新的引用信封中携带上一条消息的可见回复文本；如果该来源消息自身还有引用，系统应
从已归档来源的 `quote` 树补齐发送者、来源 ID 和后续层级，并保持重复采集幂等。
修复后回填已有历史消息，核验 `5339789886489154` 的完整链路。

## Background

- `src/weibo/quote-tree.ts:164-250` 当前只解析当前消息携带的树，并在直接来源上补 ID/昵称，未继承来源消息自己的 `quote`。
- `src/db/repo/messages.ts:618-707` 与 `scripts/backfill-quotes.ts:118-231` 的来源查询只返回正文/可见文本，无法完成树继承。
- `src/utils/helpers.ts:56-63`、`frontend/src/viewer/MessageItem.vue:149-158` 会保留并递归渲染已有树，因此修复应集中在共享持久化/回填路径。
- 真实消息 `5339759262043538` 已保存多层引用，而 `5339789886489154` 只保存了指向前者的一层可见文本节点。

## Implementation steps

- [x] 在 `persist.test.ts` 增加“来源消息自身带引用、二次回复只携带可见文本”的失败回归，并覆盖重复采集的 `saved=0` 幂等要求。
- [x] 扩展共享 `QuoteSource` 和 Viewer/回填来源索引，携带规范化来源 `quote`；兼容旧行从原始正文重新解析。
- [x] 在有边界和深度限制的情况下合并来源 quote 树，保留当前信封的显式昵称/正文，并保留已有完整子树。
- [x] 修正 upsert 的 quote 合并，避免完整继承树被下一次一层原始 payload 覆盖。
- [x] 保持回填索引在同一轮更新后最新，确保按时间顺序处理时后续父消息能看到刚修复的来源树。
- [x] 运行聚焦测试、完整测试、类型检查、构建和代码审查；提交本次代码变更。
- [x] 先按消息 ID 回填并核验真实案例，再执行全库历史回填；记录扫描、更新、链接数量和代表性引用树。

## Design decisions / guardrails

- 来源消息的 `quote` 只用于文本引用继承；图片、文件、视频、表情等媒体占位符继续保持不可确定链接。
- 继承遵循已有时间边界和 `MAX_QUOTE_TREE_DEPTH`，不允许跨群组、跳到未来消息或构造无限树。
- 当前消息中 Weibo 明确提供的 sender/text 优先；来源树只补齐缺失的结构、身份和子节点。
- 回填使用现有行锁与 quote compare-and-swap 条件，遇到并发采集时不覆盖较新的正文/引用树。
- 保留工作区中已有的 `122.png` 与 `Snipaste_2026-09-05_14-59-07.png`，不把它们纳入本次变更。

## Verification

- [x] 新增回归先在旧实现上失败，再在修复后通过；现有引用/媒体/删除/重复文本测试继续通过。
- [x] `npm run typecheck`、`npm run build:all`、`npm test`、`git diff --check`。
- [x] Viewer 与 Collector 镜像使用修复后的代码重建并健康检查通过。
- [x] 定向回填后 `5339789886489154` 至少包含 `5339759262043538`、`5339753136259223`、`5339744030163769` 的连续来源信息。
- [x] 全库回填扫描 113,586 条，首次更新 23,592 条并建立 22,442 个链接；后续稳定复跑更新 0、链接 0。

# Fix: nested reply attribution reverses the visible reply author (2026-09-08)

## Goal

When replying to a message that is itself a quote, keep the direct target
message's sender as the new outer quoted sender and preserve the target's raw
envelope verbatim. The visible text of that target must not be relabeled with
the nested quoted author.

## Background

- The former implementation in `frontend/src/utils/messageReply.ts` derived
  `sender` from the raw envelope's `@sender:` prefix and then stripped that
  prefix with `unprefixRawEnvelope()`.
- That prefix identifies the *nested source being quoted*, not the direct reply
  target. In the reported case, a reply from `Ars_404` was rewrapped as
  `@陈陈想吃西瓜`, so `Ars_404`'s visible text appeared to be sent by
  `陈陈想吃西瓜`.
- `frontend/e2e/models.spec.ts` is the deterministic model-level seam for the
  outgoing reply text.

## Implementation steps

- [x] Add a red regression test using the reported nested-reply shape.
- [x] Make the direct message sender (`senderName`/`senderUid`) own the new
      outer reply prefix.
- [x] Keep raw nested content, media fallback behavior, and the 5000-character
      budget unchanged.
- [x] Update affected legacy tests that encoded the reversed attribution.
- [x] Run focused frontend model tests and typecheck.

## Verification

- [x] Focused model test fails before the fix and passes afterward.
- [x] `npm run typecheck`.
- [x] Review the final diff and ensure no temporary instrumentation remains.
- [x] Focused Viewer E2E request assertion passes.
- [x] Full frontend suite: 91 passed; the mouse-selection clipboard test timed
      out twice; it does not exercise this reply-formatting path to this reply-format change.
- [x] Final diff review and temporary Playwright config cleanup.
- [x] `./build.sh` rebuilt and deployed the updated Viewer; both HTTPS and
      direct Viewer health checks return `{"ok":true}`.
- [x] Read-only production verification on the reported message now shows the
      composer reply target as `Ars_404`, not `陈陈想吃西瓜`. No message was
      sent during verification.

# LazyCat LPK packaging and staged data migration (2026-10-01)

## Goal

Produce a locally installable `chestnut.app.weibogroup` LPK v2. Runtime
containers carry compiled application bundles and runtime assets only. The
user installs the LPK manually, then authorizes access for the final migration;
do not publish the LPK to the application store.

## Background and decisions

- `docker-compose.yml:1`: PostgreSQL 16 + pgvector 0.8.5, Redis 7, and five
  application services. LazyCat supplies the HTTPS reverse proxy, so nginx is
  unnecessary there.
- `scripts/build-server.mjs:48`: esbuild already bundles server entry points;
  release builds must disable source maps and minify the generated code.
- `docker/viewer.Dockerfile:20`: the certificate currently creates a runtime
  `src` directory. Load this asset from a configurable runtime resource path.
- `src/db/index.ts:139`: startup runs database migrations, so imported data
  must be restored before business services start.
- Read-only production inspection found a 4.1 GB PostgreSQL database and
  3.4 GB of browser profiles in the collector's named volume. PostgreSQL,
  local data, credentials/configuration, and profiles require migration;
  Redis is a rebuildable cache and starts empty on the target.
- Use a single compiled runtime image for the five services, with Chrome and
  ffmpeg available. Preserve `/app/profiles` paths referenced by the database.
- Keep all durable data under `/lzcapp/var`. Default to a fresh installation;
  enable the migration deployment option only when importing an existing app.
  Separate readiness markers allow reviewing the viewer before activating
  collectors and notification workers.

## Implementation

- [x] Add a release build option and a compiled LazyCat initializer.
- [x] Add validated LazyCat OAuth/OIDC sign-in. Fresh installs initialize with
  a verified platform administrator; migration installs link existing app
  users after a one-time password proof, preserving IDs, roles, and ownership.
- [x] Build a runtime image without application sources, maps, or credentials.
- [x] Copy runtime images to the LazyCat registry and generate v2 package,
  runtime manifest, build configuration, and installation parameters.
- [x] Add snapshot-consistent database backup and guarded restore tooling;
  preserve browser profiles/configuration/local data for the final cutover.
- [x] Make an online rehearsal backup without stopping the existing app.
- [x] Restore into an isolated database and compare snapshot row counts.
- [x] Verify compiled viewer readiness, static assets, browser launch, and
  migration gates using isolated containers.
- [x] Build the LPK, inspect it with `lzc-cli lpk info`, and report its path.
- [x] Document installation, final freeze/export/import, validation, rollback,
  and the later authorization boundary.
- [x] Commit the verified packaging, OAuth, and migration implementation.

## Results

- `npm run typecheck` and `npm run db:check` passed.
- 16 focused authentication/build tests passed against an isolated PostgreSQL
  database and a local OIDC provider, including fresh administrator setup,
  ordinary users, concurrent provisioning, imported account linking, disabled
  users, signature/claims/state/nonce/PKCE verification, and existing logins.
- Restored rehearsal snapshot `backups/lazycat/rehearsal-20261001-r4` with
  503,506 messages; exact counts matched all 46 tables and extension versions.
- Runtime image inspection passed: no application sources/maps/credentials or
  development tools; browser launch, PDF fonts, and certificate assets worked.
- Container rehearsal passed for migration waiting, viewer activation,
  unchanged imported message counts, and a still-gated collector. All five
  compiled business services also started against a fresh database.
- `lzc-cli project lint` reported no warnings. LPK v2 verified with `lpk info`:
  `release/weibogroup-1.0.0.lpk` (20,480 bytes), no embedded private content.
- `lazycat-images.json` records the Docker Hub source and all three returned
  LazyCat registry references. The LPK was built locally and was not published.
- Real-device OAuth callback/deployment environment validation and final
  offline data/profile import remain for the user's installation and access
  authorization. The original source deployment remains running.

## Guardrails and verification

Keep the source system running during packaging and rehearsal. Never restore
over its database, ship credentials in an image/LPK, enable duplicate workers,
or import an old live PostgreSQL data directory into a new server. Use logical
`pg_dump`/`pg_restore`, verify checksums and exact row counts from the same
snapshot, and retain the source deployment as a rollback option. Final stop,
transfer, restore, and target activation follow the user's later authorization.

# Install the verified LPK on chestnut (2026-10-01)

The user authorized installation through lzc-cli. The connected default box
is `chestnut`, using administrator account `chestnut`; project info confirmed
the app is not installed. Keep the original source deployment running and
wait for data import on the target.

- [x] Inspect the connected box, developer-tool access, and current app state.
- [x] Prepare a local installation variant with migration mode enabled by
  default and optional parameters, preserving the distributable package's
  fresh-install defaults (`lzc-deploy-params.yml:1`).
- [x] Correct `services.command` to strings after the real platform rejected
  command arrays that the local lint accepted.
- [x] Verify the actual target architecture directly: Docker reports x86_64,
  kernel uname reports x86_64, and developer tools report linux/amd64. The
  `invalid platform: linux/arm64` error concerns package metadata parsing,
  not the target CPU. Retain the existing verified amd64 runtime.
- [x] Remove unsupported_platforms CPU strings. The real platform uses this
  field for client operating systems (ios/android/linux/windows/macos/tvos),
  not container CPU architectures, as confirmed by the platform guide.
  Rebuild both distributable and migration packages using the amd64 images.
- [x] Account for the real platform's missing optional parameter defaults:
  the generic manifest renders an explicit true/false, and this historical
  migration installation pins the five business services to true.
- [x] Install locally with `lzc-cli app install --apk n`.
- [x] Verify application status, service images, migration mode, the empty
  target database, persistent mounts, and the waiting page.
- [x] Report the application address and migration-ready state.

The target reports `Installed` / `Status_Running`, PostgreSQL and Redis are
healthy, and all five business services run the waiting initializer. Device
verification confirmed x64, `WEIBOGROUP_MIGRATION_MODE=true`, an HTTP 200
waiting page, zero public database tables, no source directory, and neither
readiness marker present. OAuth client variables are populated and discovery
returns HTTP 200 with issuer `https://chestnut.heiyu.space/sys/oauth`.
Application URL: `https://weibogroup.chestnut.heiyu.space`.

No LPK store publication, source-service stop, or final production-data import
is part of this installation step. Real-device compatibility fixes needed for
successful installation are included in the authorized work.

# Final data cutover to chestnut (2026-10-01)

The user requested continuing after the installed application was verified in
migration mode. Continue the previously described final stop/export/import,
validation, and activation workflow. Target: `chestnut.app.weibogroup` on the
default box `chestnut`; source: this repository's Docker Compose project.

Background: `scripts/lazycat/backup.mjs` already supports a quiesced final
snapshot; `scripts/lazycat/restore.mjs` currently transports through local
Docker or host SSH. The authenticated device connection available here is
lzc-cli, so add that transport while retaining its empty-database, checksum,
row-count, and migration-gate safeguards.

- [x] Check target free space, empty database, persistent mounts, and gates.
- [x] Add and verify lzc-cli streaming transport for the restore script.
- [x] Stop source business services and create the final complete backup.

Final snapshot: `backups/lazycat/final-20261001-1948`, 503,550 messages,
approximately 3.6 GiB including database, data files, and browser profiles.
All five source business services were gracefully stopped before export.
- [x] Restore PostgreSQL; verify snapshot counts and extension versions.

PostgreSQL import committed successfully. All 46 table counts and extension
versions matched the final snapshot before application startup. File transfer
uses gzip over lzc-cli. A local checksum manifest covers 245,221 regular files,
including both configurations, for verification before worker activation.
- [x] Restore configuration, local data, and browser profiles; verify files.
- [x] Release the viewer and validate readiness, imported ownership/data,
  static resources, OAuth discovery and callback redirect.

File verification checked 245,221 regular files (3,178,123,842 bytes), with zero
mismatches. Report: `backups/lazycat/final-20261001-1948/target-file-verification.json`.
Viewer readiness returns HTTP 200; imported administrator setup is preserved,
SSO is enabled, and the authorization redirect uses the correct application
callback and PKCE S256. Source business containers remain stopped before
creating the target workers-ready marker.
- [x] Release workers with source services still stopped; verify browser
  startup, account sessions, heartbeats, and notification processing.

Real profile startup exposed a missing runtime HOME override after the root
initializer drops to uid 1000. Set HOME=/home/node for application services
and extend image verification to reproduce the root-to-node transition. The
corrected environment successfully launches Chrome on the target; apply this
configuration without replacing any persistent data.
- [x] Record backup location and results. Retain the source volumes and final
  backup for rollback; do not delete existing source data.

Cutover results: both migrated Weibo accounts logged in successfully with the
restored profiles, session state returned to active, and new messages were
ingested (503,554 observed after the 503,550-message snapshot). Telegram's
poller started and reports an active/closed heartbeat. Matcher and Discord
worker processes are running. Viewer health, login HTML, and branding assets
return HTTP 200. All 19 application users (one administrator, 18 ordinary
users) and all four groups were preserved. The original five business
containers remain stopped; source PostgreSQL, Redis, volumes, and final backup
are retained. Real-user SSO account linking still uses the documented first
login with the original password; no identities or passwords were reassigned.

# Whole-code review with AI configuration and prompt focus (2026-10-01)

## Scope and evidence

The user requested a review of the current overall code, especially AI settings
and prompts. Review the complete `dfabca9` snapshot, with recent changes as
context, rather than limiting the review to a branch diff. Behavior references
are README.md, CONTEXT.md, docs/CODE_MAP.md, docs/TELEGRAM_NOTIFICATIONS.md,
docs/REST_API_AUDIT.md, and docs/adr/0001-registered-users-and-resource-ownership.md.

Important boundaries: src/llm/config.ts (defaults/budgets),
src/llm/chat-{client,transport}.ts (provider protocols and retries),
src/llm/prompts/ (system policies and task prompts), src/llm/conversation.ts
(evidence/chunking/tools), src/viewer/services/ai-analysis-runtime.ts (jobs),
src/db/repo/llm-settings.ts (persistent profiles), and frontend/src/admin/LlmSettings.vue.

## Execution

- [x] Map settings, prompts, provider calls, evidence retrieval, and ownership.
- [x] Run the code-review skill's independent Standards and Spec reviews,
  adapting its diff scope to the user's explicit whole-code scope.
- [x] Run static checks and relevant tests using an isolated test database.
- [x] Reproduce suspected defects without making paid AI calls or sending
  Telegram/Weibo messages; verify live configuration only with redacted reads.
- [x] Report confirmed issues with severity, trigger, file/line evidence,
  practical impact, and remediation direction; distinguish remaining questions.

This is a review. Do not change application behavior or deploy fixes. Keep the
source Compose stack stopped as requested. No issue-tracker configuration or
external issue publication is needed for this local review.

Results are recorded in `docs/CODE_REVIEW_2026-10-01.md`: one Standards-axis
finding and five Spec-axis findings, including two P1 cases. Full suite:
1,010/1,015 passed; three fresh-test-DB extension failures passed a focused
11-test auth rerun after public extension initialization. Two remaining
regressions concern OAuth contract registration and an obsolete quote-index
assertion. Typecheck and migration metadata checks passed. Runtime, cursor,
scheduler, and provider-budget findings were reproduced locally without paid
provider requests or actual message sends. No application behavior was edited.

# Fix the AI review findings (2026-10-01)

## Goal and seams

Implement all six confirmed findings from `docs/CODE_REVIEW_2026-10-01.md`,
the OAuth contract/index assertion regressions, and self-contained test DB
extension initialization. The user approved fixing the reported behavior;
regression tests use the same public seams as the review reproductions:
provider budget/request construction, LLM settings HTTP routes, conversation
search/send tools, AI job repository/runtime, and daily schedule submission.

## Design

- `ai-analysis-runtime.ts:370` / `ai-send-tool.ts:64`: persist a claim-fenced
  write-start marker before sending to Weibo. A marked job must never replay
  automatically after provider failure or stale-lease recovery. Treat an
  uncertain send outcome explicitly instead of silently retrying it.
- `ai-summary-scheduler.ts:107` / `ai-analysis-jobs.ts:181`: persist the logical
  schedule-run identity with the submitted job, reuse that job even after it
  becomes terminal, and preserve publication deduplication on recovery.
- `llm/config.ts:240`: recognize the default GPT-4o mini family and its official
  16,384 output-token ceiling; preserve explicitly configured unknown-model
  behavior and the existing DeepSeek/GPT provider presets.
- `llm-settings.ts:184`: select a configured key from the requested profile or
  provider at the same endpoint, skipping empty candidates.
- `llm-settings.ts:327`: distinguish a valid budget-truncated connection probe
  from connectivity/protocol failures, without accepting truncated analyses.
- `ai-search-tool.ts:449`: normalize cleared archive dates for both cursor
  construction and validation.
- Move OAuth paths/wire schemas to the contract layer, update the obsolete
  quote-index assertion, and initialize shared test extensions in public.

## Implementation and verification

- [x] Add a failing regression and fix default model budgets.
- [x] Add failing settings regressions and fix key reuse/connection probes.
- [x] Add a failing archive-pagination regression and fix cursor scope.
- [x] Add durable side-effect protection and its error/recovery regressions.
- [x] Add durable schedule-run job identity and interruption regressions.
- [x] Restore OAuth contract registration and index/test-DB invariants.
- [x] Generate/review migration SQL and schema snapshot; run migration checks.
- [x] Run focused tests and typecheck throughout; full suite once at the end.
- [x] Review the final diff through independent Standards and Spec agents.
- [x] Commit verified changes and report deployment status explicitly.

Keep the paused source Compose stack stopped. Use a separate disposable
PostgreSQL database and mocked providers/Weibo requests. Preserve production
data, existing prompt profiles, and current DeepSeek configuration. No real
model requests, test messages, or production updates are required for code
verification.

Independent review identified follow-up cases before final verification:

- [x] Require provider matching for explicit profile IDs when reusing keys.
- [x] Abort the entire tool loop after an uncertain send acknowledgement or
      write-lease loss, retaining recoverable validation errors.
- [x] Detach failed summary jobs from the logical schedule run only within
      the explicit manual-retry transaction; keep automatic recovery deduped.
- [x] Recheck both review axes after the regressions and fixes pass.

Focused regressions passed after reproducing each failure. Final typecheck,
release build, migration metadata check (67 migrations), and diff whitespace
check passed. Both review agents confirmed all follow-up findings resolved
with no new required changes. The full backend suite passed all 1,029 tests
(154 suites; no failures, skips, or cancellations; 348.5 seconds) against the
dedicated `weibogroup-fix-postgres-20261001` container. The eight original
Compose containers remain stopped. LazyCat production has not been updated.
The dedicated test container and its anonymous data volume were removed after
verification; all test/build terminal sessions completed.

# Follow-up: repair inherited malformed nested reply chains (2026-09-08)

## Goal

Replying to a message that was already produced by the old attribution bug must
not preserve that bug in the inherited quote chain. The new reply should use the
direct target author for the outer quote and authoritative source rows to repair
only suspicious/missing nested sender prefixes.

## Background

- The 10:51 message was produced before the first fix. Its direct author is
  `陈陈想吃西瓜`, so a later reply correctly uses `@陈陈想吃西瓜` as the outer
  sender, but its inherited raw envelope still labels `Ars_404`'s visible reply
  as `陈陈想吃西瓜`.
- The raw chain contains a mobile double-opening envelope and a prefix equal to
  the direct target's own author; both are repairable when the referenced source
  row is available.
- A valid historical nickname embedded in a quote must remain untouched.

## Implementation steps

- [ ] Add a model regression using the actual four-message source chain.
- [ ] Canonicalize only suspicious nested prefixes using fetched source rows.
- [ ] Fetch the target plus expanding quote-source chain through the batch API.
- [ ] Keep valid historical quote nicknames and plain replies unchanged.
- [ ] Update Viewer E2E plumbing and run focused tests/typecheck.

## Verification

- [ ] Model regression is red before the follow-up fix and green afterward.
- [ ] Focused Viewer E2E passes.
- [ ] Typecheck and production build/deployment pass.
- [ ] Read-only production verification no longer preserves the wrong inherited
      attribution; no message is sent.

# Release and deploy AI fixes to LazyCat (2026-10-01)

## Goal and context

The user authorized building a new LPK and deploying it to the existing
`chestnut.app.weibogroup` application on box `chestnut`. Release version 1.0.1
contains the verified AI fixes from commit `1ac3ea7` (1,029 passing tests).
The current deployment is version 1.0.0 with imported historical data.

Packaging seams: `docker/lazycat.Dockerfile:1` builds only compiled runtime
bundles into the final image; `scripts/lazycat/verify-image.mjs:1` verifies
source exclusion and browser startup; `lzc-manifest.yml:10` owns persistent
binds and service images; `docs/LAZYCAT.md:24` requires migrated installations
to retain migration mode and readiness markers. New migrations are 0065/0066.

## Execution and decisions

- [x] Confirm the connected box, installed app, amd64 CPU, current containers,
      persistent paths, and migration mode without exposing credentials.
- [x] Bump package version, build an amd64 runtime, verify no application
      sources/maps/private data, push the runtime and copy it to LazyCat.
      Keep the existing PostgreSQL/Redis image references and app identity.
- [x] Produce and inspect a distributable 1.0.1 LPK and, if needed, a migration
      variant preserving this installation's existing authentication mode.
- [x] Save a pre-upgrade target database backup and configuration, with
      checksums and restricted permissions; quiesce application workers before
      final snapshot/migrations, retaining all persistent directories.
- [x] Upgrade in place through lzc-cli, preserving historical records and
      existing settings. Use the saved previous image/package for rollback
      if startup verification fails; never restore over live newer data.
- [x] Verify migrations, row counts, compiled running images, HTTP/OIDC,
      browser/account state and worker health without synthetic messages or
      paid AI calls; confirm the source Compose stack remains stopped.
- [x] Record package hash, deployed version, backup location and results;
      commit release metadata and documentation, and close all terminals.

The LPK remains a local artifact installed directly on the authorized box;
do not publish it to the application store. Preserve the source Compose data
and all previous cutover backups. This upgrade does not re-import the old
source database, which would overwrite newer production data.

Completed on 2026-10-02 (Asia/Shanghai). Installed version 1.0.1 with runtime
`registry.lazycat.cloud/u85917247/cqys/weibogroup:21afda8069555afd`. Generic and
migration LPKs are recorded with checksums in docs/LAZYCAT.md. The target's
older Docker CLI requires `stop -t`; the migration variant retains optional
deployment parameters with a true default. After correcting those two CLI
compatibility details, installation and startup succeeded.

Backup: `backups/lazycat/upgrade-1.0.1-2026-10-01T15-58-42-227Z`, with complete
persistent-files archive under the same directory name in target
`/lzcapp/var/upgrade-backups`. Both migration hashes matched; all 46 table
counts matched with only the migration journal increasing by two. Preserved
503,606 messages, 19 application users, two accounts, four groups and settings
file hashes. HTTP readiness/login, OIDC PKCE redirect, active account sessions,
collector/Telegram heartbeats, matcher and Discord startup passed. Ongoing
collection increased the message count to 503,616. Source Compose stays stopped.

# Diagnose intermittent LazyCat login database errors (2026-10-02)

## Goal and boundaries

The user reports that clicking “使用懒猫微服账号登录” sometimes displays
“Internal Server Error / Database error.” Diagnose the actual failing hop,
repair the confirmed cause within the authorized application/deployment scope,
and verify the same login flow. Current code/release: `267d714`, LPK 1.0.1.

The relevant public boundaries are `/auth/lazycat/login` and
`/auth/lazycat/callback` (`src/viewer/routes/auth.ts:114`), the OIDC client
(`src/auth/lazycat-oidc.ts`), and the platform issuer
`https://chestnut.heiyu.space/sys/oauth`. The quoted error string does not
occur in this project's source. Establish its origin before changing code.

## Investigation and implementation

- [x] Correlate the failing URL with narrowly scoped application, database,
      and platform authentication logs; keep credentials/cookies out of output.
- [x] Build and run a bounded repeatable HTTP/login probe that detects the
      exact error; use an isolated fixture for any stateful application repro.
- [x] Rank falsifiable hypotheses from the captured failure and distinguish
      application/PostgreSQL errors from issuer/platform errors.
- [x] Apply the smallest evidence-backed fix, with a failing regression where
      a real application seam exists; preserve all user identities and data.
- [x] Run targeted verification and relevant checks, deploy a compiled-only
      patch if needed, then rerun the original feedback loop.
- [x] Record the cause, validation, remaining limits and commit any code changes.

Keep the original Compose stack stopped. Do not reset identity mappings,
sessions, databases or platform credentials to mask an intermittent error.
Do not disable OAuth state, nonce, PKCE or token validation. Production probes
must be bounded and must never send model requests or test chat messages.

Outcome: the supplied platform approval URL consistently returned HTTP 500
with both exact reported error strings. Reproduction used a bounded curl GET
of that URL and a response summarizer (authorization query values deliberately
omitted here): `{status:"500",databaseError:true,internalServerError:true}`,
exit 1. A read-only journal probe tied the matching failures to
`CONTAINER_NAME=lzc-runtime-dex`, `failed to get auth request`, `err="not found"`.
Thus the failed hop is the platform's lookup of missing temporary authorization
state. Logs alone do not distinguish expiry, previous consumption, or a reset.

Three hypotheses were ranked and checked: stale/consumed request, repeated
approval, and storage latency. The user confirmed a freshly initiated login
works. Six fresh authorization-start probes returned 302 in 2–105 ms, and
application readiness returned 200. Renewal of the login flow resolves this
reported incident; the old consumed/expired request must remain invalid.
Application code cannot repair the platform's generic error page. No code
change, regression at a false seam, database reset, or new LPK is warranted.

Separately observed PostgreSQL checkpoint sync delays and host I/O pressure
(about 41% full I/O stall over 10 seconds, with about 16 GiB memory available).
These are performance observations, not evidence that this OAuth `not found`
was caused by a database timeout. No unrelated services were changed.
Read-only journal containers used --rm; no production instrumentation was
installed. The recovery procedure is documented in docs/LAZYCAT.md.

## 2026-10-03 — Admin performance and architecture implementation

User-approved scope: implement the architecture review in dependency order and
reduce future code debt. Baseline: `1ac62c247ce7f6b5fa6b95a61e89d5f2f3d16a7b`.
The prior uncommitted time-format cache, bounded image workers and lazy admin
imports belong to this same user task and are included.

Evidence and seams:
- `src/viewer/ws/realtime.ts`: slow DB reconciliation overlapped six times.
- `src/db/repo/messages.ts`: 22,000 key lookup failed against PostgreSQL;
  quote sender lookup hydrated full messages and attachments unnecessarily.
- Admin statistics and notification scope changes allowed stale responses;
  onboarding and UserStats refreshes accumulated in-flight reads.
- `src/viewer/routes/notify.ts`: batch import committed each row separately.
- AI recovery resolved configuration for every queued task when capacity was full.
- Export serialization blocked the web thread; image retention lacked a total cap.

Implementation order and decisions:
- [x] Protect realtime reconciliation from overlap and test failure recovery.
- [x] Add a shared latest-read/coalesced-refresh lifecycle, use it in admin views,
  and stop onboarding polling after cancellation or completion.
- [x] Chunk full message-key reads and add lightweight quote sender projection.
- [x] Move rule-import preview into notification domain code and commit each
  imported batch atomically, preserving final repository ownership checks.
- [x] Refresh notification data by entity/section; lazily load account group data.
- [x] Reduce ranking fallback reads, AI list payloads, schedule-run N+1 queries,
  and saturated recovery admission/configuration calls.
- [x] Add transactional visible group counts (including system messages), with
  migration backfill and indexed extrema; verify delete/restore/purge semantics.
- [x] Put large tabular serialization and rich document rendering in workers;
  admit one export per Viewer process and add cancellation/image retention limits.
- [x] Move shared AI modules out of Viewer and narrow actual Weibo/export contexts.
- [x] Complete focused regression cases and full backend/frontend suites.
- [x] Verify production bundles include runnable export workers and schema checks.
- [x] Review both standards and accepted scope, resolve findings, and commit changes.

Guardrails: maintain ADR-0001 owner scope, soft deletion visibility, PostgreSQL
cross-process AI admission, claim fencing and no replay after external sends.
No production migration or deployment is part of this turn. Export admission
is deliberately process-local; a distributed durable export queue is not added.
Group count trigger owns derived counts; no application-side duplicate cache.
Worker-based exports still collect bounded row sets and image buffers; this is
not a claim of constant-memory streaming. Unavailable images remain reported.

Verification: existing HTTP/repository interfaces, delayed browser response
scenarios, large key lookups, worker responsiveness/cancellation, build:all,
db:check, typecheck, npm test, and Playwright. Use an isolated local PostgreSQL
container on 35432; no live application data is changed.

Verification results:
- Full backend suite: 1040 passed. Full browser suite: 124 passed.
- After review fixes: 42 focused backend tests and 50 affected browser tests
  passed; final migration/order-query checks passed 8 tests. Typecheck passed.
- Production XLSX and PDF workers executed successfully; both Viewer and
  LazyCat Dockerfiles now include them, covered by packaging tests.
- Standards review issues (AI detail races, failed-refresh feedback, unloaded
  account state) resolved. Spec review issues (worker packaging, account-rename
  count duplication, cancellation while waiting for asset slots) resolved.
- Added migrations 0067 (backfilled transactional counts) and 0068 (partial
  visible-message time/order indexes). Isolated 10,001-message EXPLAIN confirms
  realtime reads use both new indexes and the count summary primary key.
- Same 100,000-row Excel fixture: total generation about 1721 ms; caller timer
  delay fell from 1456 ms to 31 ms. This measures web-thread responsiveness,
  not a promise that total file generation becomes faster or production p95.
- Migration backfill/index creation cost scales with history size. No live
  database migration or deployment was performed.

## 2026-10-03 — Release and deploy 1.0.2 to LazyCat

User explicitly requested final testing, a new LPK, and deployment to the
existing microserver. Target confirmed via lzc-cli: `chestnut`, package
`chestnut.app.weibogroup`, currently running the 1.0.1 runtime. Runtime source
is commit `d996d13`; use `cqys/weibogroup:1.0.2-lzc-d996d13`.

- [x] Rerun final backend/browser tests and verify the actual production image (1046 backend, 124 browser tests; XLSX/PDF workers and Chrome pass).
- [x] Rehearse upgrade with the previous database backup on an isolated network (old messages and external identities preserved; all five fresh services start).
- [x] Publish runtime image and copy it to LazyCat registry; preserve the current
  PostgreSQL and Redis images, mounts, OAuth wiring and migrated-instance mode.
- [x] Build/inspect generic and migration-mode 1.0.2 LPKs.
- [x] Pause only this application's business services, preserve readiness markers,
  back up the live database/configuration/files, and validate the backup.
- [x] Install migration-mode LPK, apply and validate migrations while workers wait.
- [x] Verify counts, indexes and export workers, open Viewer, then resume workers.
- [x] Record package/image hashes, backup location, and post-upgrade health.

Rollback: before enabling writers, retain the previous LPK/runtime and exact
pre-upgrade backup. Do not start the old local Compose services or run old/new
collectors simultaneously. Never log runtime credentials or OAuth query values.


Release result: 1.0.2 installed on chestnut using the migration-mode LPK.
Migrations 0067/0068 and their hashes verified; all pre-existing table counts
preserved (504,019 messages). Group counts and persistent config hashes match.
Viewer, static assets, OIDC PKCE, unauthenticated export protection, and live
XLSX/PDF/ZIP workers verified. Both collectors have fresh active heartbeats;
new messages observed. Database backup SHA-256 matches locally and remotely.
Chrome rebuildable caches were excluded from the file archive after diagnosing
slow cache-file reads; authenticated browser state remains included. Details,
artifact hashes and recovery paths are recorded in docs/LAZYCAT.md.

## 2026-11-02 — Diagnose and repair LazyCat crash

Goal: identify the production failure on chestnut, restore the affected service,
and prevent recurrence with a regression test and appropriate runtime recovery.
Evidence: deployed version 1.0.18 (docs/LAZYCAT.md:714); matcher container is
Exited (1), while PostgreSQL and Redis report healthy. Public HTTP only reaches
the login gateway and is not sufficient proof of application readiness.

- [x] Capture matcher exit/error logs, dependency status and restart policy.
- [x] Reproduce the exact failing path with a small agent-runnable regression.
- [x] Fix the verified cause, preserving ownership, queue delivery and data.
- [x] Run focused regression, typecheck and required build/packaging checks.
- [x] Restore/update the deployed application and verify internal readiness,
  worker progress and stable restart counts; document remaining limitations.

Guardrails: never print credentials; preserve persistent mounts, database and
migration mode; do not replay externally sent messages or change other apps.
Choose the smallest recovery/deployment supported by the incident evidence.

Findings: PostgreSQL backend PID 221 exited with code 2 at 17:09:44 CST;
PostgreSQL terminated its other backends and recovered at 17:11:49. The initial
matcher query propagated the disconnect and exited at 17:09:46. Docker restart
policy was `no`. PostgreSQL cgroup OOM counters were zero and the data volume
had 802 GiB free. The underlying PostgreSQL backend exit remains unexplained;
application recovery is the verified fix, not a claim to repair the host/storage.

Regression: the startup rule-read/reconcile/claim cases failed with the exact
connection-terminated error before the fix and passed afterwards. Added a slow
reconcile case. 33 focused matcher/notification/database/supervisor tests passed,
plus typecheck, migration metadata, LPK lint and packaged runtime checks.
Isolated compiled-image fault injection verified child SIGKILL recovery in 2s,
continued matching after a database outage, and clean SIGTERM exit without retry.

- [x] User-requested cleanup: removed 2,606 generated files (70,009,031 bytes)
  and 95 obsolete release/staging files (11,511,413,678 bytes). Retained 1.0.18
  rollback and 1.0.19 artifacts, deployment records, data, credentials and backups.
- [x] Commit the verified fix and incident documentation after deployment checks.

Deployment: 1.0.19 installed and resumed on chestnut; all five business services
use the new runtime with zero container restarts, viewer readiness is 200, and
matcher refreshes rules immediately and on subsequent ticks. PostgreSQL/Redis
are healthy. Retained 19 users, 2 accounts and 4 groups; summary count 521,861.

## 2026-11-02 — Remove confirmed historical test users

User authorized deleting test artifacts while preserving formal production data.
- [x] Confirm the 18 historical test login records and audit every user-related
  column for attached business resources. All counts were zero except 17
  self-registration audit entries belonging exclusively to these test users.
- [x] Delete the explicit 18-account set and 17 exact audit IDs in a serializable
  transaction, with row locks, association/count assertions and rollback guards.
- [x] Assert the complete formal admin record is unchanged and preserve both
  Weibo accounts, all four groups, 521,872 maintained messages and the SSO link.

## 2026-11-02 — Diagnose recurring large-group profile synchronization failures

The reported jobs 1448/1449/1468/1469 each exhausted five attempts in the members
phase with a 60-second deadline. Groups have 929 and 1,064 stored members, while
the two-member group succeeds. The 451-second duration matches five deadlines
plus retry backoff. Inspect the upstream request and persistence separately.

- [x] Measure member endpoint response and reproduce the failure at the actual
  syncGroupMemberList/runProfileSyncBatch boundary.
- [x] Identify whether the bottleneck is network/governor waiting or serial DB
  persistence; retain cancellation and history-job lease guarantees.
- [x] Apply the smallest verified repair and test large and small group paths,
  existing profile fields, cancellation and retry consistency.
- [x] Verify the real runProfileSyncBatch entry point with an isolated database and report evidence.
- Production deployment of this follow-up fix remains pending; the current installed package is 1.0.19.

Observed member endpoints returned HTTP 200 in 292 ms and 223 ms, with current
rosters of 915 and 1,000 UIDs. Existing membership tables additionally retain
past members. The sync performed approximately two SQL round trips per detailed
member, plus cancellation queries, under one 60-second deadline. Each retry
restarted the roster phase. A 1,000-member test with 2 ms per-query latency and a
scaled 1-second deadline reproduced the same DeadlineExceededError.

Changed roster persistence to batches of 100, checked cancellation between writes,
and retained idempotent retries, all existing memberships and full profile fields.
Roster seeds now preserve the original full-profile scrape age, so seeding cannot
hide a stale complete profile. Added safe fetch/persist duration logging.

Verification: 52 profile/history tests and 7 relevant repository tests passed,
including the original deadline regression, duplicate/bare UIDs, retained full
profile data and scrape age, plus cancellation and retry. Typecheck and migration
metadata checks passed. No schema change or production data mutation was needed
for this investigation. Temporary probe and isolated test database were removed.

## 2026-11-14 — Deploy latest release and verify production workflows

Goal: deploy commit 816a99e and validate search, bounded history collection, and
OpenAPI on chestnut. Existing production is 1.0.30.
References: docs/LAZYCAT.md:175 (embedded image release),
docker/lazycat.Dockerfile:1 (compiled runtime),
release/upgrade-1.0.30/lzc-manifest.yml:1 (production upgrade configuration),
scripts/qa/ai-api-probe.mjs:1 (bounded API checks).

- [x] Confirm target OS/CLI and calibrate official LPK specifications.
- [x] Capture production version, mounts, configuration hashes, counts and health.
- [x] Bump package to 1.0.31; build complete runtime and verify packaged contents.
- [x] Build a production upgrade LPK preserving auth, migration mode, mounts,
      PostgreSQL and Redis; install to chestnut and confirm readiness.
- [x] Validate authenticated/unauthenticated OpenAPI, search metadata and pagination,
      collection status, and a bounded history job on the tt test group.
- [x] Capture after snapshot, document actual results and commit release metadata.

Guardrails: no external image registry upload, no message sends or archive
removals, no unbounded backfill, no secrets in logs/evidence. Preserve existing
active jobs. Compare count/config/mount evidence without claiming full data hashes.

Calibration: actual target /lzcsys/etc/version = v1.6.2+fix.4; CLI 2.0.9.
All five official core pages fetched successfully (raw source); hashes recorded in
release/spec-calibration/lzc-spec-20261114-101817-bji0rqi4/calibration.json.
The official build table omits builder; installed CLI 2.0.9 explicitly supports
local/remote and the existing local-build configuration passed lint and release.
Runtime layer hashes and runtime configuration match the verified image.

Result: 1.0.31 installed; seven services running with zero restarts.
16 targeted API checks and 54 read-only probes passed. Jobs 1527/1528 succeeded
with exhausted upstream history (zero fetched/saved; no insertion-path claim).
Counts 1 user / 2 accounts / 4 groups / 79 migrations retained; messages grew
529643 to 529646. Config hashes/mounts/database images retained. Platform OIDC
secret changed; login redirect passed, complete SSO callback not exercised.
Known limits: first relevance search 20.649s and user stats 17.283s after restart;
subsequent requests were faster. Telegram degraded/timeouts predate this release.
Detailed evidence and rollback package are recorded in docs/LAZYCAT.md.

## 2026-11-14 — Diagnose first-search latency after deployment

Goal: explain the observed 20.649-second first relevance search using recorded
HTTP timings, current query plans, and PostgreSQL I/O evidence. References:
release/workflow-read-1.0.31.json (slow request), release/search-repeat-1.0.31.json
(warm repeats), src/db/repo/messages.ts:578 (lexical relevance query).

- [x] Re-run the exact read-only search with a latency threshold and retain the
      recorded slow run as the incident baseline.
- [x] Compare ranked hypotheses against SQL plans, cache/I/O settings, startup
      timestamps and request logs; distinguish confirmed facts from inference.
- [x] Record cause, practical impact and an appropriately scoped remedy.

No production restart, cache eviction, configuration changes, or archive writes.
Diagnosis-only: cold-start reproduction is not forced on production; historical
slow evidence and current read-only plans constrain the conclusion. No fix will
be claimed without a reproducible regression signal.

Findings: API audit recorded 20,525ms server duration against 20,649ms client
latency, ruling out network transit as the dominant cost. PostgreSQL started at
10:26:37; the slow request completed at 10:27:45. shared_buffers=128MB,
track_io_timing was off, and pg_stat_statements is not installed. The lexical
path directly calls the repository and does not invoke an embedding provider.

An EXPLAIN ANALYZE of the current generated repository query (same owner/account/
group/term/end date/page size) took 246.215ms with warm OS caches. The sender-name
and sender-UID strpos branches inspected 483,943 and 508,937 rows respectively,
returned zero matches, and accounted for about 191ms; content trigram lookup
returned 121 rows in 1.524ms. Total shared-buffer reads were 11,796 blocks
(~92MiB), with 199,150 buffer hits. JIT added 38.173ms, not 20 seconds.

A read-only REPEATABLE READ comparison replaced only the four sender strpos
predicates with equivalent escaped LIKE predicates for the literal API probe.
Existing trigram indexes eliminated the broad sender scans; execution fell to
7.693ms, shared reads to 436 blocks, and JIT was not triggered. Ordered full-row
result digests matched in the same snapshot. This is a diagnostic query only;
application code and production configuration were not changed. Broader nickname,
short-term, escaping and pagination regressions need coverage before a fix.

Conclusion: confirmed avoidable query read amplification; the post-restart cold
cache is the strongest explanation for its one-time 20-second amplification.
The original statement-level I/O breakdown was not recorded, so exact cold-disk
and concurrent-startup contributions cannot be reconstructed. Optimizing the
sender candidate predicates is better supported than merely adding warm-up.
Evidence: release/search-plan-1.0.31.json,
release/search-plan-summary-1.0.31.json,
release/search-alternative-plan-1.0.31.json. Diagnostic harnesses remain clearly
named under ignored release/; no production instrumentation persists.

## 2026-11-14 — SQL correctness and performance audit

Goal: repair confirmed SQL defects across search, statistics, collection/queues,
notifications, ownership and pagination while retaining API semantics.
References: src/db/utils.ts:350 (sender candidate predicates),
src/db/repo/messages.ts:1360 (date-scoped user aggregation),
src/db/repo/groups.ts:1000 (history lifecycle), src/db/repo/rules.ts (delivery),
src/db/testing.ts:1 (isolated PostgreSQL regression fixtures).

- [x] Inventory repository reads/writes and schema indexes; audit ownership,
      deterministic ordering, bounded enrichment, lock/lease and atomicity rules.
- [x] Add failing query-plan regression for sparse sender substring searches,
      preserving short/escaped/Unicode/long-name and ranking semantics.
- [x] Diagnose date-scoped analytics and other confirmed hotspots using bounded
      read-only plans; implement only measured, semantics-preserving improvements.
- [x] Reproduce and fix any additional SQL correctness issues with focused tests.
- [x] Run affected tests, full backend suite, typecheck, migration checks/build;
      document coverage, remaining limits and commit reviewed changes.

Use local isolated test schemas for mutations, preserve current production data,
configuration and running jobs. Production probes are bounded and read-only.
No claim that all possible bugs are absent; record actual audited areas and tests.

Audit inventory: 27 repository modules (~10.8k lines), SQL generation helpers,
current schema/migration metadata and the database startup/transaction root.
Reviewed query parameter binding/constant SQL fragments; ownership and account/
group scopes; search and pagination; sender/time/keyword analytics; ingestion,
quote lookup and retained counts; history/command leases and diagnostics;
notification/channel delivery fences; AI job/schedule claims and embedding reads;
auth/session/token persistence. Kept existing correct atomic update, SKIP LOCKED,
claim-generation and transaction boundaries. This is a source and regression
review, not proof that every workload has optimal plans or no undiscovered bugs.

Confirmed repairs and evidence:
- Sender search: indexable word literals now use escaped LIKE against existing
  trigram indexes; short/punctuation-only terms retain covering-index strpos.
  The regression originally inspected 60,040 rows for 20 matches. Production
  read-only plans for generated fixed SQL inspect 248 message rows in 8.646ms;
  original warm plan was 246.215ms. Ordered complete-row hashes match inside one
  REPEATABLE READ read-only snapshot. No cold-cache performance claim.
- Date rankings: aggregate narrow UID/time keys through a new partial covering
  index, enrich the ranked page, and evaluate historical nickname fallback only
  when needed. Long UIDs retain a separate exact path to avoid B-tree size limits.
  Regression: 20,000 archived heap rows before, zero after for known profiles.
  Range/owner/system/blank UID/long UID/fallback/pagination cases pass.
- Collection diagnostics: filter completed/irrelevant history before aggregation;
  count only unexpired pending commands. Regression previously inspected 10,002
  task rows for one active task and included an expired command; fixed tests pass.
- Command terminal updates now atomically choose expired when the deadline has
  elapsed, preserving owner/status fences and suppressing stale result payloads.
  Both late success/failure and timely JSON result cases are covered.
- Migration connection: reproduce a pool-max=1 startup connection timeout; run
  migrations on the same dedicated client holding the advisory lock. Targeted
  test passes and asserts the client and session lock are released.
- Migration generator initially proposed dropping market_data_settings because
  runtime no longer references it. Retain its descriptor in a migration-only
  schema inventory. Migration 0078 creates only the sender-stats index; a second
  generation reports no changes. No tables/settings are removed.

Validation artifacts are under ignored release/sql-audit-*. Production probes
were bounded read-only SQL. No deployment, cache flush or production data/schema
change was performed. New index applies on the next deployment via migration
0078_sender_stats_range; production remains 1.0.31 until that release.

Final validation: 1,184 backend tests passed (153 suites, zero failures), plus
one separate single-connection migration regression added after the full run
started. Focused query/queue suites passed; typecheck, 79-migration metadata
validation, migration generation parity, full production build and the final
server rebuild after the migration-connection fix passed. Frontend behavior was
not changed. No production deployment was performed in this SQL repair task.

## 2026-11-14 — Deploy SQL repair release 1.0.32

Goal: deploy f27697f to chestnut and verify the SQL repairs in production.
References: docs/LAZYCAT.md:175 (embedded release),
drizzle-pg/0078_sender_stats_range.sql:1 (additive index),
release/upgrade-1.0.31/lzc-manifest.yml:1 (preserved production configuration),
release/verify-workflows-1.0.31.mjs:1 (bounded workflow probes).

- [x] Confirm platform/CLI, calibrate specs and capture pre-upgrade evidence.
- [x] Bump version, build and verify full embedded runtime/upgrade LPK.
- [x] Install and wait for readiness, new image IDs and valid applied index.
- [x] Measure first post-upgrade search/statistics; verify OpenAPI, bounded
      tt backfill, data counts/config/mounts and sustained collector health.
- [x] Save deployment evidence, update documentation and commit release metadata.

Preserve databases/auth/mounts and existing jobs. Migration adds one index only;
keep the 1.0.31 package for rollback. No cache eviction or external image upload.

Deployment outcome: 1.0.32 installed and ready. Index migration applied, catalog
marks idx_messages_sender_stats_range valid (34,168,832 bytes), migration rows
79→80, retained settings digest unchanged. First search 381ms, repeats 78/141ms;
first date-scoped statistics 131ms, repeats 128/127ms. 16 directed checks and
54 API probes passed. tt jobs 1529/1530 succeeded/exhausted with no fetched rows.
Seven services running, zero restarts, DB/Redis healthy; two collectors active.
Config hashes/mounts/commands preserved, platform-injected OIDC secret rotated.
Counts retained 1 user/2 accounts/4 groups; messages 529667→529669. Existing
Telegram degraded state persists. Evidence: release/weibogroup-1.0.32-deployment.json.


## 2026-11-17 — Bound Harness message output and explain pagination

Goal: prevent repeated tool-result spills observed in session-082e2397 by
adding explicit context pagination, small default pages, compact model-facing
message records and actionable continuation guidance. Plugin source lives in
/srv/data/code/dshplugin/dsh-weibogroup. No backend deployment is required.

Background: plugin src/api/client.ts:23 currently delegates raw REST envelopes;
src/harness/register.ts:26 only explains search pagination;
src/harness/instructions/query.ts:6 advertises a default of 100 messages.
Backend src/viewer/contracts/v1/routes.ts:543 bounds context by before/after
but has no model-facing page cursor. A 121-message result was 106,064 bytes.

- [x] Add a plugin-owned message query adapter, preserving backend contract and
      validation. Search/window default to 10, at most 20 messages per call.
      Context supports pageSize/pageCursor over a bounded anchored window.
- [x] Compact list records without truncating message text; preserve identifiers,
      sender/time/status, quote anchors and attachment keys. Keep full single
      message retrieval for detail. Emit readable multiline JSON and pagination
      metadata that distinguishes partial pages from complete evidence.
- [x] Bind context cursors to normalized request and exact context snapshot;
      reject stale/mismatched cursors rather than skipping/duplicating messages.
- [x] Update tool schemas/descriptions and system prompt with exact continuation
      examples, mutually exclusive window anchors and read-only spill recovery.
- [x] Add regression coverage for paging, validation, cancellation, details,
      long-message budgets and native Harness execution; replay captured spills.
- [x] Run typecheck and full plugin suite, build an installable package, verify
      current installed profile and make the local plugin update available.

Guardrails: retain REST/OpenAPI vendor files unchanged; never invent or silently
truncate evidence. Preserve credential ownership, API authorization, deadlines
and query scope. No production data writes, session interruption or remote
publishing. Any inherently oversized single message is explicitly identified.

Outcome: plugin 0.6.3 built and packaged; typecheck and all 50 plugin tests
passed. Captured context replay: 121 messages across 13 pages, largest 9,790
bytes; search replay: 100 messages across 10 pages, largest 10,039 bytes.
Message ID order matches both originals exactly. Live read-only context probe:
7 messages across 3 pages, largest 3,397 bytes, no duplicates.

Desktop installation must go through the Electron plugin UI: dsh CLI refused
the managed desktop profile before changing it. Local tarball is available at
/srv/data/code/dshplugin/dsh-weibogroup/dsh-weibogroup-0.6.3.tgz. No profile
dependency, remote release or production data was changed. Desktop restart
after UI installation is required to load the new tool schemas/instructions.

## 2026-11-18 Viewer 导航、搜索契约与成员同步重构

- [x] 针对 frontend/src/viewer/ViewerApp.vue 的 onJumpToDate，覆盖旧日期请求在切群后才完成的时序，确保消息窗口、提示与 URL 都属于当前导航。
- [x] 调整 src/viewer/contracts/v1/routes.ts 的搜索分页说明和对应契约断言，复核 src/mcp/server.ts 自有的自动分页说明与执行测试。
- [x] 从 src/services/collector/history.ts 的 profile-sync 分支提取成员资料同步模块，沿用进度载荷、任务租约、取消、重试和定时续排。保留消息补抓的事务语义。
- [x] 运行类型检查、Viewer 浏览器回归，以及搜索和历史任务相关测试。

验证通过：npm run typecheck；使用临时 PostgreSQL/pgvector 验证 169 项相关后端测试；Viewer Chromium 套件 30 项通过。新增切群竞态用例在旧代码上复现了错误请求，修复后另行连续通过三次。

## 2026-11-18 清理已淘汰的实现与开发文件

- [x] 核对 package.json 命令、src/tools 和 frontend/src 的引用，检查动态入口、部署脚本以及是否有替代实现。
- [x] 删除已确认冗余的受版本控制文件及相应引用，更新仍在使用的说明，保留上一轮工作区修改。
- [x] 验证类型、前后端构建与涉及的测试。

结果：删除 4 个文件，移除 verify-range:legacy 的命令和构建入口。类型检查、前后端构建、16 项范围校验与构建测试、3 项搜索浏览器用例通过。

## 2026-11-18 退役内置 TypeScript MCP

- 删除 src/app/mcp.ts、src/mcp、npm 命令、SDK 依赖与构建入口。
- 将引用旧编译器的 Viewer 测试改为直接验证 OpenAPI；保留外部客户端使用的契约元数据。
- 更新当前部署和使用说明，验证类型、服务端构建、Viewer 回归和独立 Go MCP。

验证完成：后端构建与类型检查通过，92 项 Viewer API/契约测试及 3 项构建测试通过；独立 Go MCP 0.1.1 的工具发现与群列表读取通过。DSH 插件的 sync-api 已在临时目录验证可从当前后端生成契约。

## 2026-11-18 懒猫常驻进程内存

- 目标：用设备采样定位可独立替换的进程，比较相同子进程负载下的资源占用。
- [x] 在 chestnut 读取容器内存和进程内存。五个业务容器各有一份约 60 MiB RSS 的 Node 守护进程，采集容器中内存占用最大的是 Chrome。RSS 含共享页。
- [x] 将 src/app/lazycat-init.ts:146 的长期子进程监管移至 Go。在当前 Node 初始化完成后用 execve 交接 PID，继承降权身份、标准流和配置。保留退出、信号转发和退避语义。
- [x] 通过 docker/lazycat.Dockerfile 安装静态可执行文件，覆盖崩溃重启、正常退出、关闭时序，在隔离容器对比旧版和新版。生产环境只读采样。

设备实测（WeiboGroup 1.0.32）：collector 占约 2.20 GiB，22 个 Chrome 进程合计约 1.81 GiB PSS。五个旧守护进程的 RssAnon 合计约 69 MiB。

本地隔离 PostgreSQL 和同一测试子进程下，旧 / 新守护进程在三次采样中的 RSS 分别为 60,248 / 3,968 KiB，RssAnon 为 12,176 / 2,328 KiB。按匿名驻留量折算，每份约少 9.6 MiB。已验证 UID、运行时配置、崩溃后重启和正常关停。Go race 测试、go vet、TypeScript 类型检查、服务端构建及 3 个构建回归测试通过。

已在独立 pgvector 容器上启动真实 matcher，完成首次规则读取并响应 SIGTERM。最终本地懒猫运行镜像通过 scripts/lazycat/verify-image.mjs，包括降权执行 Go 二进制、导出和 Chrome 启动检查。

## 2026-11-18 Go matcher 与容器生命周期
- 核对 src/services/matcher-service.ts 的匹配、事件领取、补偿和引用修复职责，复用共享数据库行为，验证重放和并发。
- 将 npm、Compose、LPK 入口切至 Go；删除自写进程守护，核对 LPK 权限和构建产物，验证容器 init 与崩溃重启。
- 在隔离环境验证规则兼容性、数据库和容器生命周期。

完成：Go matcher 直接读取挂载配置，在共享 advisory lock 下执行内嵌 Drizzle 迁移，在独立事务中处理事件。常驻 collector 消费原有引用修复队列。移除自写子进程守护，五个容器启用 init 和 unless-stopped。LPK 通过 compose.override 声明重启策略。

验证：Go race 测试与 vet、TypeScript 类型检查、3 个构建测试和 37 个通知/数据库/租户隔离回归通过。两个 Go 实例在隔离 PostgreSQL 中处理同一批正常、过期和损坏的事件，结果与旧 TS 实现一致，重放后未重复入队。Go 独立建库生成的迁移时间戳和哈希与 Drizzle 完全相同。已解开最终 LPK 的 matcher OCI 图层，唯一文件为 /weibogroup-matcher。懒猫 chestnut 上独立临时容器验证崩溃重启、旧后代消失和手动停止。生产应用仍运行原版。

## 2026-11-18 Go Telegram worker
- 从 src/services/telegram-worker-service.ts:110 起核对命令、轮询心跳、配置热更新、授权和队列；以 src/notify/delivery.ts 和数据库租约为行为依据。
- 实现 Telegram Bot API 传输、代理、命令和交互、持久告警与 AI 发布投递。沿用数据库迁移和迁移门控，独立处理轮询和出站队列。
- 更新开发、Compose 和懒猫构建入口，用隔离 PostgreSQL 和模拟 Telegram 核对成功、重试、失效租约与权限；检查 scratch 镜像文件清单。
- 用户确认抽出共享 AI 分析服务。Go Bot 解析平台命令并授权，Viewer 和 Bot 通过本机 Unix socket 上的 gRPC Submit 提交 AI 任务；模型执行、恢复、通知都沿用持久队列。
完成：部署配置中 Viewer 和 Go worker 通过共享 Unix socket 上的 gRPC Submit 接入独立 analysis-worker。Telegram 命令和权限在 Go 处理，AI 请求使用只读任务。Alert 和 AI 发布各自轮询持久队列。
验证：模拟 Telegram 和模型、真实隔离 PostgreSQL、Viewer 未启动时覆盖 21 个命令、规则回调、问答和日报回帖；另验证 Viewer RPC 客户端、推送成功、429 重试和 403 死信。Go race/vet、TypeScript 类型检查、构建、40 项相关回归通过。最终 LPK 的 Telegram OCI 镜像内只有 /weibogroup-telegram-worker，UID/GID 1000:1000。测试期间生产服务未切换。

## Go analysis-worker
- 以 rpc/analysis.proto 和 src/ai-analysis/ai-analysis-runtime.ts 的队列状态、租约、模型协议和工具权限为基准实现独立 Go 服务。
- 保留 Viewer/Telegram 客户端和历史任务，接入开发脚本、Compose、懒猫镜像与迁移门控。
- 使用隔离 PostgreSQL、模拟模型和既有客户端验证提交、完成、失败与恢复；检查 scratch 镜像及最终包。

完成：Go gRPC 服务接管 Submit、入队、租约与恢复、三种模型协议、问答/日报和工具执行。开发命令、Compose 与 LPK 均使用原生入口。共享提示词由 catalog_gen.mjs 生成后嵌入，模型访问、数据库迁移、时区和证书均由独立二进制提供。懒猫/Compose 初次挂载的专用 socket 目录可由入口初始化，随后使用 UID/GID 1000 提供服务。

验证：Go race 测试与 vet、类型检查、前后端构建、1142 项后端测试、175 项 Chromium 测试全部通过。既有 Viewer 路由的 13 项场景经 gRPC 回放通过。实际 scratch 容器在隔离 PostgreSQL 和模拟模型下完成 Telegram 问答、日报、结果回帖及 Viewer 客户端提交。已检查最终 LPK 的所有 analysis-worker OCI 层，只含 /weibogroup-analysis-worker。全仓使用 gofmt、Prettier 和 shfmt 格式化项目源码；已发布的 SQL 迁移保留原内容与哈希。生产未切换。

## 2026-11-18 发布 1.0.33 到 chestnut
- 将 package.yml 的版本从线上 1.0.32 提升到 1.0.33，并提交 Go analysis-worker 和已验证的全仓格式化。
- 以提交的源码执行 LPK 构建，校验三个 scratch 镜像文件、包版本和校验和，再原位安装。
- 验证已部署版本、容器启动/重启策略、数据库和 Redis、网页 readiness、采集心跳以及私有 gRPC socket。
- 设备安装器拒绝 manifest binds 的第三段 :ro，1.0.32 继续运行。设备 inspect 确认应用持久化目录后，将只读模式放入同一来源和目标的 Compose override，用两段式 manifest binds 重试。
- 已部署并启动 1.0.33，采用这台已迁移实例原有的 migration_mode=true，安装包省略重新填写部署参数的表单。实际安装包 release/weibogroup-1.0.33-upgrade.lpk 的 SHA-256 为 6304f931cf80b49e2d125772a44c6d763411abee62aea3906d724560b380742b。
- 设备验收：六个业务容器均运行且重启计数为零，PostgreSQL 和 Redis 健康。Viewer readiness 成功，受保护 API 返回 401，Viewer 经私有 socket 调用 Go 分析服务成功。collector 两个账号 active，最近五分钟有 29 个完成的告警事件。三个 Go 服务的 /app/data 均为只读，collector 和 Viewer 为可写，analysis-worker 的 socket 目录可写。升级前后一致为 2 个账号、4 个群、80 条数据库迁移。Telegram Bot 的轮询在升级前后均为 degraded，未做外部投递测试。

## 单篇微博读取
- 由 Viewer 在 api:read 和账号所有权范围内处理链接或归档附件选择器。归档完整时直接返回；显式刷新、缺失正文或长文截断时交给 collector。
- 独立的账号级读取队列合并相同目标的在途请求，沿用账号会话与调度。短链逐跳校验，详情及转发分别核对身份和完整性，临时页面总是关闭。
- 同步 OpenAPI 与 Go MCP 工具，测试权限、重定向、超长正文、失败回退、任务合并和客户端调用。

完成：新增 api:read 接口 POST /api/v1/posts/read、账号级 post_reads 队列和 MCP 工具 weibo_readPost。短链仅匿名逐跳解析；归档缺失或显式刷新时，在 collector 现有账号会话中读取。返回原文、独立的转发原文、时间、来源与完整性。无法核实全文时返回 partial 证据或错误。
验证：类型检查、前后端构建、迁移检查及 107 个后端定向测试通过；DSH 插件 51 个测试和 Go MCP stdio 套件通过。真实 Go stdio 客户端、Viewer、隔离 PostgreSQL 和 Chromium 在模拟微博站点上完成长文及转发读取，成功和身份不匹配两条路径都关闭临时标签页并保留原页。线上微博账号和生产版本未参与该验证。

## API Key 客户端群聊实时通知

- 在 Viewer 注册聊天事件 WebSocket，复用 `src/viewer/api-token-auth.ts:46` 的 Bearer 鉴权。写操作沿用已有发送、撤回接口。
- 扩展 `src/viewer/ws/realtime.ts:49` 的账号归属检查。向客户端推送群变更前复验 Key 所有者、读取权限和有效期。
- 配置 Nginx 和 Vite 的 WebSocket 升级，记录连接、事件和重连后补读消息的流程。
- 通过真实握手、隔离 PostgreSQL 和现有会话回归测试验证权限、事件隔离、失效连接和消息补读。

完成：`/api/v1/chat/ws` 支持 Bearer 握手和按用户投递群更新，使用 HTTP 101 记录连接审计。已接入 Nginx、开发代理和客户端文档。Redis 不可用时，数据库轮询也会通知首次出现的群。

验证：107 项后端定向测试通过，包括真实 WebSocket 握手、权限拒绝、跨用户隔离、撤销后关闭、重新连接并补读消息。TypeScript 类型检查、Viewer 打包及 Nginx 配置检查均通过。验证使用临时 PostgreSQL，生产实例尚待部署。

## 跨平台桌面群聊客户端首版

- 建立独立的 Tauri 2 / Vue 桌面入口，沿用项目品牌和 src/types.ts 的消息、账号与群类型；提供本地示例会话和端点/API Key 连接设置。
- 由原生网络层携带 Bearer，使用 src/viewer/contracts/v1/routes.ts 的账号、群、消息窗口、搜索和发送接口，并接入 src/viewer/ws/routes.ts 的群更新提示。
- 验证切群、加载历史、消息归并、失败反馈、重连和示例发送；构建当前平台可运行的程序，提供预览。

完成：群笺 Linux x86_64 桌面程序和可离线交互的 HTML 预览已构建。桌面端支持文字、图片、引用、撤回、搜索和历史窗口。真实 Tauri 窗口已通过本机测试服务验证 Bearer 握手、WS 群变更后补读以及文字发送。浏览器预览通过切群、发消息、撤回、搜索和大图交互验证。Vue 类型检查通过。生产账号以及 Windows、macOS 发行构建仍待验证。

## 聊天搜索中的发送者与关键词（2026-11-21）

- 用 `from:tombkeeper 夏天` 核对普通搜索接口、聊天窗口的账号/群范围和返回行数。
- 从 `frontend/src/composables/useSearch.ts:21` 的下拉请求和 `src/db/utils.ts:610` 的候选选择入手，测量相同表达式的执行计划。
- 为复现的瓶颈或空结果路径补回归，在隔离 PostgreSQL 或浏览器中核对结果、范围、时间分页以及修复前后差异。

完成并验证：在茧房群浏览器下拉框、回车结果及外部 API 都核实了 8 条记录。线上 09:48–09:49 的消息接口有 9 次数据库不可用类 500，同时出现 pg-pool 等待连接超时。日志未记录搜索词，无法逐条对应到这条表达式。

- 发送者加文本的查询在发送者各分支分页前判断完整关键词条件。线上只读重放得到相同的 8 个有序消息 ID，热缓存 SQL 执行从 68.2 ms 降至 17.4 ms。
- 每个搜索框同时只执行一个预览，结束后处理最新输入。消息列表读取在数据库连接临时不可用时返回 503，聊天搜索等待一秒自动重试一次，失败和零结果分别显示。
- 在独立的十万条消息测试库中重启 PostgreSQL，清除该测试库的数据文件页缓存后，首次消息搜索 HTTP 200，439 ms 返回 8 条。占满真实连接池的接口回归、重试与连续输入浏览器回归均已验证。生产环境本次仅做读取与查询验证。

## 聊天页数据库查询优化（2026-11-21）
- 对照当前工作区 SQL，记录茧房群发送者加关键词、群列表和后台轮询的 PostgreSQL 实际执行计划。
- 在隔离数据库里验证子串索引、会话索引是否缩小扫描范围；对选定方案核对完整匹配语义、跨账号/群、双向游标和冷热缓存。

完成：迁移 0080 增加可见消息发送者双字 GIN 索引与历史任务 (updated_at, id) 索引。账号范围内的双字文本搜索同时使用正文、历史昵称/UID 及当前资料 UID 候选，按完整匹配和游标筛选后分页。群目录和群状态线上实测均低于 0.3 ms，本次保留原执行路径。

验证：在茧房群同一个线上只读事务里对照，上一轮优化和本轮最终 SQL 返回相同的 8 个有序消息 ID。十万条消息的独立 PostgreSQL 16 数据库中，每版各测三次，冷缓存执行中位数 65.467 ms 降到 16.921 ms，共享缓冲区读入块从 7,305 降到 149；热缓存执行中位数 17.965 ms 降到 1.143 ms。1,528 条历史任务的空轮询只访问了 2 个索引页。数据库与 API 回归、类型检查及迁移元数据检查通过。代码和索引尚未部署。

## 移除群笺桌面客户端（2026-11-21）

清理 desktop、release/client-preview、package.json 的三个桌面脚本以及 .dockerignore 的桌面目录规则。核对仓库引用，验证网页构建与类型检查。

已删除桌面源码、Linux 可执行文件、预览页面和截图，已移除专用 npm 命令及 Docker 忽略规则。项目类型检查和聊天页、管理后台的生产构建通过。

## 现有网页的桌面客户端（2026-11-21）
- 打包独立桌面程序，首次设置服务器网址，加载现有登录、Viewer 和管理后台（src/viewer/routes/static.ts、frontend/src/api/auth.ts）。
- 本地只保存服务器入口，按实例使用独立浏览器会话；提供切换、重试和无法连接时的恢复操作。
- 通过实际桌面程序核对登录、重启、切换实例、无法访问和聊天/后台导航，构建可运行的 Linux 发行文件。

完成：构建 WeiboGroup 0.1.0 Linux x86_64 AppImage。实际运行发行文件，在独立 Viewer 和 PostgreSQL 中用测试账号验证了登录、显示归档消息、进入管理后台、重启保留会话、两个服务器地址的会话隔离、切回与连接失败恢复。已在发行文件中验证生产懒猫地址能跳转到微服 HTTPS 登录页。Windows、macOS 暂仅提供构建配置。

## 归档消息分段读取（2026-11-23）

- 现有批量读取位于 `src/viewer/routes/query-messages.ts:215`。新增外部分段接口，复用消息所有者查询和公开消息结构，每次调用检查访问权限。
- 续读游标绑定消息、字段、读取模式和内容版本，按 UTF-8 字节返回完整字符。限制单次返回大小，保留现有批量读取接口。
- 用后台路由测试和 Go MCP 的 stdio 测试核对正文重组、修改后拒绝旧游标、跨用户读取、旧版后台兼容和实际传输量。

已完成。新增 `GET /api/v1/messages/part`。本地 Go MCP 通过 stdio 连接真实 Fastify 路由和临时 PostgreSQL，16 段读完 1 MiB 正文，JSON 响应体共 1,051,644 字节。版本变化后返回 `MESSAGE_PART_STALE`。后台契约、API、租户隔离共 100 个测试通过。

## 群聊提及成员与粘贴图片（2026-11-26）

- [x] 核对微博网页版群聊发送逻辑。客户端 app.15b59f04.js 中，atsomeone 在光标处插入 `@昵称 `，togroup 将正文放入 content。REA 静态分析记录为 `ev_d6461436e699c72b49e4008e590e961ff39345df84ebe37fdadb17b0d7e9c00b`。
- [x] 改进 `frontend/src/viewer/Composer.vue:78` 的候选列表，按当前账号和群调用成员搜索接口，处理换群、中文输入法、草稿选区和长度上限。
- [x] 在 `frontend/src/viewer/ViewerApp.vue:611` 的消息菜单中加入提及发送者，并在发送接口契约注明个人提及的正文格式。
- [x] 将输入框粘贴的图片接入选图预览、大小校验和发送流程，保留文字粘贴与已有草稿。
- [x] 使用本地模拟接口验证图片粘贴和提及的插入位置、键盘选择、实际 POST 正文与跨群隔离，运行类型检查及前端构建。

验证通过。Chromium 的 182 项前端测试覆盖了输入 UID 选择成员、菜单提及、中文输入法确认、切群后丢弃旧候选、实际剪贴板粘贴以及两种图片发送操作。图片用例核对了发往本地模拟接口的字节和原文字草稿。项目类型检查、生产构建和 11 项接口契约及国际化测试通过。

## 懒猫 1.0.34 原位升级（2026-11-26）

以设备上的 1.0.33 为基线，打包本次群聊提及和剪贴板图片功能。在本地构建 amd64 运行镜像，通过 lzc-cli 传到 chestnut，核验镜像 ID，再构建专用升级 LPK。使用线上 migration_mode，安装后验证版本、容器、就绪接口与前端功能。

已完成。目标 chestnut 运行 lzcos 1.6.2+fix.4，lzc-cli 2.0.9。核对官方六份打包与运行规范，本次使用的元数据、内嵌镜像与 Compose override 配置均兼容。构建基线为 92669c8，应用改动限于群成员提及和粘贴图片。生产镜像的三个 Chromium 用例通过，设备导入后的运行镜像 ID 为 `sha256:469ef3bfd46c96356795552ead71e675ea259a3ed25d65ff521999078f9c02fe`。

已原位安装并启动 `release/weibogroup-1.0.34-upgrade.lpk`（531.39 MiB），SHA-256 为 `73addfab19d7dff04e2c2678308a712686a37ec158a95f1669343be22968129b`。包内四个 OCI 镜像和所有层均校验通过。设备实读版本为 1.0.34，六个业务容器运行且重启计数均为零，应用入口、PostgreSQL 和 Redis 健康。Viewer 就绪，线上提供的 HTML 和入口 JS 与测试镜像字节一致。升级前后均有 2 个账号、4 个群及 80 条迁移记录。

## 群聊实时增量与未读定位

- 复用 /ws 做按群订阅，向活跃群发送归档消息，向侧栏发送群摘要。兼容现有通知客户端，重连与缺页通过消息窗口恢复。
- 在网页可见且浏览到消息时按登录用户、账号、群记录阅读位置。重新进入后保留上次阅读锚点，并提供跳到第一条未读的入口。
- 通过用户隔离的任务通知更新历史、AI 和导出视图，连接不可用时保留查询兜底。
- 扩展消息窗口支持时间与 ID 组成的续读位置，同步 Go MCP、DSH 插件的工具契约，验证旧调用、跨用户隔离、重连和返回定位。

完成。迁移 0081 按应用用户、微博账号和群保存单调前进的已读位置。群列表返回精确未读数和第一条未读 ID。网页只记录前台可见的归档消息，重新进入后保留锚点，侧栏显示非零未读数。当前群通过 WebSocket 接收增量，断线或批次不连续时按时间和消息 ID 补齐。后台历史、AI 和导出任务接入状态推送。新服务端 API 规范为 1.8.0，Go MCP 和 DSH 已同步工具和写权限声明。

验证通过。185 项 Chromium 测试、106 项接口与隔离回归、54 项 DSH 测试、5 项 MCP 测试通过。后端全量运行的 1157 项中，仅新增接口缺少 404 示例的断言初次失败，补齐示例后的完整 API 套件通过。Go 测试、项目类型检查、迁移校验和前后端构建通过。额外的 vue-tsc 模板检查仍报告既有后台组件问题，与 1.0.34 源码对照无新增诊断。本次交付为本地实现和插件构建。

## 提交与部署懒猫 1.0.35（2026-11-26）

提交已上线的 1.0.34 输入框改动、本次实时更新和阅读状态改动，并提交 DSH 与 MCP 对应工具。保持数据库 0079 至 0081 的既有顺序，在隔离数据库验证升级，从已提交源码构建 amd64 镜像和升级包。安装到 chestnut 后检查版本、就绪接口、数据库、未读统计和 WebSocket。

发布候选从 1.0.34 加入实时更新、已读位置与已有迁移链。修复 WebSocket 就绪与初次选群同时加载目录的竞态，同账号的并发读取共用一个请求。隔离 PostgreSQL 从 1.0.34 升级后新增三条迁移。发布源码通过 104 项接口及隔离测试，发送框、实时进度、未读计数与跳转用例重复执行共 12 次通过。

1.0.35 已安装到 chestnut（lzcos 1.6.2+fix.4，lzc-cli 2.0.9）。发布源码为 `25b57a5`，DSH 为 `19694e4`，MCP 为 `82f13f8`。完整升级包 `release/weibogroup-1.0.35-upgrade.lpk` 共 556,864,512 字节，SHA-256 为 `aec68820f192557aa4f37f5b682556f51109c9daab392e87c533c305deba515b`。四个 amd64 镜像与包内 OCI 层均已校验。发布版本通过 1,147 项后端测试、181 项浏览器测试、54 项 DSH 测试和 4 项 MCP 测试。

生产首次启动时，数据库创建 0080 索引的耗时超过 CLI 的启动等待时间。索引和 0081 已读位置迁移随后自动完成，设备最终状态为 Running。9 个容器均在运行，重启次数为零，入口、PostgreSQL、Redis 健康，Viewer 就绪。2 个账号、4 个群均保留，迁移记录由 80 条增至 83 条，新增 SQL 哈希匹配发布源码。两个插件实读到 4 个群的未读数，第一条未读可通过上下文接口定位，已鉴权 WebSocket 收到真实 group-updated 通知。两个采集器均为 active。独立 Telegram Bot 轮询验收时为 degraded，历史版本也记录过这一状态。


## 爬虫架构与实现缺陷修复（2026-11-28）

### 目标
修复静态代码审查发现的爬虫运行时高/中/低优先级缺陷，涵盖优雅停机、租约保活、页面并发隔离、Governor 取消与状态机、时钟一致性、消息 ID 口径统一、任务调度公平性、原子 Profile 替换以及后台富化队列稳定性。

### 背景与代码锚点
- 停机卡死长轮询：`src/services/collector/account-runtime.ts:424-436` 先等待 `realtimeDone` 再关闭 `realtimePage`，导致 65s Bayeux `/im/connect` 无法及时中断，触发 25s 强退跳过租约释放。
- 离线爬虫失租：`src/tools/history-crawl-core.ts:407-544` 拿到 120s 账号租约后无续约心跳，运行超 2 分钟会被在线 collector 抢占并杀掉 Chrome。
- 主 Page 导航冲突 & 阻塞：`src/services/collector/session.ts:109-115,285-312` 与 `src/services/collector/maintenance.ts:141-190` 共享主页面并同步阻塞 25~50s 浏览微博，导致并发 `latest`/`fid` 失败及 5s 交互命令 504 超时。
- Governor 等待阻塞与逃逸：`src/services/collector/governor.ts:228-274,530-543` 中 `acquire()` 不可中断、熔断打开后死等且 `needs-login` 下 `delayMs()` 冷却到期返回 0。
- 时钟源混用：`src/db/repo/commands.ts:37,96,137,158`、`src/db/repo/groups.ts:1608`、`src/services/collector/read-post.ts:191`、`src/services/collector/onboarding.ts:146` 混用宿主机 `Date.now()` 与 PostgreSQL `now()`。
- 消息 ID 口径分歧：`src/weibo/normalizer.ts:21` 仅读 `raw.id`，而 `src/services/collector/messages.ts:75` 与 `src/weibo/history-walk.ts:34` 优先读 `mid`。
- 调度饥饿与动态跟踪遗漏：`src/db/repo/groups.ts:1408-1410` 按 `created_at ASC` 排序导致 `manual` 与晚建群饥饿；`src/viewer/routes/accounts.ts:352-365` 开启群跟踪未入队 `initial-backfill` / `profile-sync`。
- 非原子换盘与弱指纹：`src/services/collector/onboarding.ts:218-234` 先 `rm` 后 `rename`；`src/viewer/services/weibo/client.ts:76,170` 与 `src/weibo/gateway.ts:61` 缺超时且硬编码 `Mozilla/5.0` UA。
- 细节缺陷：`session.ts:361-368` 吞掉明确 `auth` 错；`profile-sync-job.ts:193` 丢租约仍入队周期任务且未保留中途失败的已处理前缀；`quote-repairs.ts:34-119` 缺并发认领保护与指数退避；`avatar-prefetch.ts:19-29` 无界队列且停机不排空；`config.ts:262-265` 环境变量优先级反置。

### 实施步骤
- [x] P0：修复 `account-runtime.ts` 关闭顺序、失租本地栅栏、`waitForLogin` 可中断、主 `Page` 隔离与 `refreshSessionViaWeibo` 非阻塞化；修复 `governor.ts` 取消与熔断复查；修复 `history-crawl-core.ts` 租约续约。
- [x] P1：统一 DB 时钟（`commands.ts`、`groups.ts`、`post-reads.ts`/`read-post.ts`、`onboarding.ts`）；统一 `extractWeiboMessageId`；修复 `claimDueHistoryJob` 优先级与公平轮转；动态开启 `tracked` 自动入队初始化任务；`onboarding.ts` 复用 `account-profile.ts` 原子 stage/restore；补齐 `client.ts`/`gateway.ts` 超时与浏览器一致 UA。
- [x] P2：修复 `recoverSessionAfterProbeFailure` 显式 `auth` 切换 `needs-login`；修复 `profile-sync-job.ts`/`profile-scraper.ts` 丢租约越权入队、失败保留前缀进度与复用 `weiboPage`；修复 `quote-repairs.ts` 并发安全与指数退避；重构 `avatar-prefetch.ts` 有界队列与停机排空；修正 `config.ts` `WEIBO_CHAT_DB_URL` 优先级。
- [x] 为上述修复补充单测与回归测试，运行 `npm run typecheck` 及受影响测试套件验证。

已完成。`npm run typecheck`（后端 + 前端 + E2E 三套 tsconfig）通过；98 项非 DB 单元测试全绿；针对临时 pgvector 容器运行全部受影响的 PostgreSQL 集成测试（`commands`、`onboarding`、`quote-repairs`、`fid-queue`、`maintenance`、`messages`、`history.quantum`、`profile-scraper`、`history-crawl-core`、`client`、`read-post`、`gateway`、`persist`、`api`、`management`）全量通过，零失败。


## 其余模块缺陷排查与交互/UI 优化（2026-11-28）

### 目标
排查爬虫之外的后端实时推送、媒体代理、Discord Worker 及前端 Viewer/Admin 的隐藏缺陷，并针对高频交互与界面细节做一轮低风险、高体感收益的优化。

### 排查锚点
- 后端实时推送与服务：
  - `src/viewer/ws/realtime.ts:165-201,281-297,331-361`：WebSocket 缺少 ping/pong 心跳保活与死连接清理；`startTaskUpdates` 与 `refreshHistoryJobs` 直接以宿主机时间构造 1~2s 窗口查询 DB `updated_at`，存在时钟偏差漏推风险。
  - `src/viewer/services/weibo/asset-proxy.ts:428-429`：仍硬编码旧版 macOS Chrome 124 User-Agent，未复用 `defaultWeiboUserAgent()`。
  - `src/services/discord-worker-service.ts:138-148,196`：`refreshClients()` 无防重入保护，`shutdown()` 等待 `pump.isRunning()` 无超时上限。
- 前端功能缺陷：
  - `frontend/src/viewer/Composer.vue:96-100,309-327,341-353,632`：切换账号/群聊未清理 `pendingVideo` 和关闭 `showEmojiPicker`；回车/发送按钮忽略 `pendingVideo`；`insertEmoji` 未校验 `draftMaxLength`；缺少 `Escape` 关闭表情面板或取消回复。
  - `frontend/src/viewer/TopBar.vue:104-108,301`：移动端顶栏错误使用 `env(safe-area-inset-bottom)` 而非 `safe-area-inset-top`；切换群聊时 `jumpMessageId` 与 `SearchBox` 输入框残留旧值。
  - `frontend/src/viewer/AiPanel.vue:499-504,773-798`：`.ai-success` 缺少外边距与字号样式，且接续任务完成时与 `.ai-notice` 叠放两行。
  - `frontend/src/admin/AddAccountModal.vue:65-69`：`resendCooldownSeconds` 在 `computed` 内读取非响应式 `Date.now()`，倒计时卡顿/跳秒；弹窗缺少 `Escape` 关闭。
  - `frontend/src/admin/AdminApp.vue:407-417`：`onDeleteMessages` 缺少异常捕获与忙碌态保护。
- 交互与 UI 体验优化：
  - `frontend/src/viewer/ViewerApp.vue` + `AiPanel.vue`：复制操作（消息、选中文本、ID、链接、群名、AI 总结/回答）增加轻量浮层反馈 Toast，并为 AI 卡片新增一键复制按钮。
  - `frontend/src/viewer/MessageList.vue` + `ViewerApp.vue`：在查看历史上下文（`browsingContext`）时提供一键「回到最新消息」按钮；增加按天分组的日期分隔线（保持 `.message-row` 与 `messages` 1:1 对应，兼容未读观测与多选模式）。
  - `frontend/src/viewer/SearchBox.vue` + `frontend/src/composables/useSearch.ts`：下拉候选支持 `ArrowDown` / `ArrowUp` / `Enter` 键盘选择（默认不选中首项，直接回车仍执行全文搜索）与输入框内加载指示器。
  - `frontend/src/viewer/Composer.vue`：支持拖放图片/MP4 附件、接近长度上限时的字数统计提示与自动增高输入框。
  - `frontend/src/viewer/GroupColumn.vue`：为 `●` / `◌` / `○` 状态符号补充语义 `title` 提示；群数量达到 6 个及以上时提供群内快速筛选框。
  - `frontend/src/viewer/TopBar.vue`：展示实时连接状态指示点（已连接 / 重连中）。
  - `frontend/src/viewer/ContextMenu.vue`：支持 `ArrowDown` / `ArrowUp` / `Home` / `End` 键盘导航，以及危险操作（如撤回消息）的警示样式。

### 实施步骤
- [x] 后端修复：`realtime.ts` 心跳保活与时钟偏差兜底、`asset-proxy.ts` 复用 `defaultWeiboUserAgent()`、`discord-worker-service.ts` 防重入与停机超时保护。
- [x] 前端缺陷修复：`Composer.vue`、`TopBar.vue`、`AiPanel.vue`、`AddAccountModal.vue`、`AdminApp.vue` 以及同步更新 `zh-CN.ts` / `en.ts` 双语词条。
- [x] 前端交互与 UI 优化：复制 Toast & AI 卡片复制、回到最新消息、日期分隔线、搜索框键盘导航与加载指示、输入框拖放/字数统计/自适应高度、群列表状态提示与快速筛选、顶栏实时状态灯、右键菜单键盘导航与危险样式。
- [x] 去除重复逻辑：抽离 `frontend/src/utils/clipboard.ts`（统一 Viewer/AI/Token 复制逻辑）、统一 `ViewerApp.vue` `clearSearchState`、`Composer.vue` `insertDraftText`、`format.ts` 日期格式化缓存、`AdminApp.vue` `runAccountLifecycleAction`、`realtime.ts` `deliverSessions` 以及 `history-crawl-core.ts` 复用 `renewAccountLeaseWithFence`。
- [x] 运行 `npm run typecheck`、`npm run build`、后端单元测试（含 `realtime.test.ts` 与 `i18n-contract.test.ts`）及 Playwright 前端 E2E 测试验证无回归。

已完成。`npm run typecheck`、`npm run build`、21 项后端与前端单测（含 `i18n-contract.test.ts`、`realtime.test.ts`、`account-runtime.test.ts`）以及 97 项 Playwright Chromium E2E 测试（`viewer`、`composer`、`unread`、`message-selection`、`responsive`、`ai-panel-layout`、`admin-core`）全部通过。


## 管理后台原生弹窗统一替换为 ModalDialog（2026-11-28）

### 目标
将管理后台全部 7 个页面中共 19 处阻塞式原生 `window.confirm` / `confirm` / `window.prompt` 统一替换为基于项目现有 `ModalDialog.vue`（原生 `<dialog>` + 焦点捕获 + ESC 取消 + 统一视觉）的声明式确认/输入弹窗，避免重复样板代码，并更新相关 E2E 测试。

### 改动范围
- 新增共享弹窗状态与组件：`frontend/src/admin/confirm-dialog.ts`（`requestConfirm` / `requestPrompt`）与 `frontend/src/admin/ConfirmDialog.vue`（基于 `ModalDialog.vue`，支持危险操作配色与永久删除时的匹配值输入校验），在 `AdminApp.vue` 根部挂载一次。
- 双语词条：`frontend/src/i18n/locales/zh-CN.ts` 与 `en.ts` 同步补充 `common.confirm` / `common.cancel` / `common.confirmAction`。
- 替换全部 7 处后台视图的原生弹窗：`AdminApp.vue`、`ApiTokenManager.vue`、`ApplicationUserManager.vue`、`AiSummarySchedules.vue`、`LlmSettings.vue`、`TrashManager.vue`、`telegram/NotifyPhase1.vue`。
- 更新依赖 `page.once('dialog')` 的 Playwright 用例：`admin-core.spec.ts`、`admin-operations.spec.ts`、`notify-center.spec.ts`。

### 实施步骤
- [x] 新增 `confirm-dialog.ts`、`ConfirmDialog.vue` 并同步 `zh-CN.ts` / `en.ts` 词条。
- [x] 替换管理后台全部 19 处原生 `confirm` / `prompt` 调用并在 `AdminApp.vue` 挂载 `<ConfirmDialog />`。
- [x] 更新 E2E 测试并补充取消/确认/永久删除输入校验行为覆盖。
- [x] 运行 `npm run typecheck`、`npm run build`、`i18n-contract.test.ts` 与全部受影响的 Playwright E2E 套件验证。

已完成。全量检查 `frontend/src/` 已无任何 `window.confirm` / `window.prompt` / `confirm(` / `prompt(` 残留；`npm run typecheck`、`npm run build`、`i18n-contract.test.ts`（6/6）以及 72 项 Playwright Chromium E2E 测试（`admin-core`、`admin-operations`、`notify-center`、`responsive`、`exploratory`）全部通过。

## 懒猫 1.0.36 原地升级（2026-11-28）

以 dev 提交 `7b8ec2e` 为基线，按 `lzc-build.yml:6` 构建四个 amd64 镜像。按 `docs/LAZYCAT.md:30` 在隔离目录生成现有 chestnut 实例的升级包，沿用迁移模式与持久目录。安装前校验包内镜像、清单和版本，安装后核对实际运行镜像、服务健康、数据库迁移和采集状态。

已安装并启动 1.0.36。目标 chestnut 运行 lzcos 1.6.2+fix.4，CLI 为 2.0.9。官方 package、manifest、build、deploy-params、lpk-format 和 compose-override 六份原文校准成功，本次使用的功能与本地说明一致。升级包 `release/weibogroup-1.0.36-upgrade.lpk` 共 579,817,984 字节，SHA-256 为 `d4700f4349ecf44c2c44e1438b56e68efb60220c39f42b3a72de4ec4c0a85be0`。

构建使用锁定依赖的本地缓存。镜像检查、类型检查、迁移元数据检查和独立 PostgreSQL 下的三个 Go 服务测试通过。设备端 8 个容器运行且重启计数均为零，五个业务容器的镜像与升级包一致。数据库已完成 0082 迁移，保留 2 个账号、4 个群。Viewer 就绪和登录页均返回 200，未登录请求账号接口返回 401，微服入口返回 307。

## 未读消息跨页滚动（2026-11-30）

点击第一条未读后，向下跨分页边界时需要连续看到下一条消息。入口在 `frontend/src/composables/useGroupReading.ts:111`，分页触发与视口更新在 `frontend/src/viewer/MessageList.vue:89`、`:204`，续页请求在 `frontend/src/composables/useMessages.ts:336`。

- [x] 用 Chromium 和可控的分页响应复现滚轮跨页，记录响应前后同一条消息的位置。
- [x] 根据复现结果修正上下文阅读时的分页触发和定位，保留实时消息跟随、显式跳转和已读上报的语义。
- [x] 验证慢请求、连续翻页和最新消息跟随，运行相关端到端测试及类型检查。
- [x] 加入重复点击的回归测试，在阅读进度延迟保存时核对下一条未读的定位。

旧版在追加 80 条消息时将视口推到新页末尾，原先可见的最后一条移动了 6039 像素。历史窗口现在提前一屏请求续页，追加时保留当前位置。同时加载更早消息时，以插入前的消息位置补偿高度变化。重复点击未读按钮会即时读取可见进度，优先定位列表中的下一条。跨页时使用已读回执返回的消息 ID。

验证通过。57 项相关 Chromium 端到端测试通过，未读套件的 8 项测试另外连续运行两轮通过。类型检查与前端生产构建通过。

## 全仓 TypeScript 与 Vue 变量类型（2026-11-30）

范围覆盖自有 TypeScript、Vue 脚本、测试及构建配置。服务端、前端和端到端测试分别沿用现有 tsconfig；Vue 模板另行检查。保留当前工作区已有改动、声明的字面量和泛型信息。

- [x] 建立源码清单、当前诊断与运行时代码基线。
- [x] 用编译器推导并补充可读的显式类型，复用领域类型，为不确定的输入保留类型收窄。
- [x] 检查遗漏，对比生成的 JavaScript，验证类型、Vue 模板和构建。

共检查 579 个自有源码和声明文件，在 495 个文件中补充 9303 处类型标注或约束。已具备泛型参数、类型断言和函数签名的声明沿用原类型。473 个 for-of / for-in 循环绑定继续从迭代对象推导。

验证通过。项目类型检查、前后端构建、隔离 PostgreSQL 上的 1174 个测试、190 个 Chromium 端到端测试全部通过。对比修改前后的编译结果，577 个可执行源码文件的 JavaScript 语法树一致，显式 any 数量未增加。单独的 Vue 模板检查仍有原有的 21 条诊断，构建配置和工具脚本的额外严格检查从 11 条降至 10 条。

## 2026-12-16 群聊原文与玄武实验室文章核对

依照 CLAUDE.md:5–12 记录检索过程。目标是确认近期框架发言的原意及其与阿图因文章的关系。公开笔记只记录文章事实，群聊证据限会话内引用。

- [x] 用归档群名、成员及近期日期筛选，确认已知缺口与发言人。
- [x] 独立核读用户所给文章，记录原文位置、测试口径和限定条件。参照原文第 22、30–40、76、104–106 行。
- [x] 按消息上下文核对关键引文、回复对象和时间顺序，区分本人陈述、他人评论和推断。只读查询，保留未读状态。
- [x] 复核来源与记录变更，返回可追溯的对照结果。文章核读见 docs/research/atuin-cybergym-2026-12-16.md:3–7。

## 2026-12-16 翻译腾讯玄武实验室 7 月 2 日英文报告

以 docs/research/atuin-cybergym-2026-12-16.md:7 中引用的英文首轮报告为准。交付中文全文与可对照原文的离线阅读版，译文与既有研究笔记分开保存。

- [x] 核对官网标题、日期、正文层级及表格，排除站点导航和后续更新。
- [x] 逐段翻译，保留原文立场、术语、评测例外及修正说明。
- [x] 对照原文逐表核对数值，验证离线阅读版及文件链接。40 组中英内容的数字核对通过，离线浏览器在 360 和 1280 像素宽度下均通过三种语言视图和章节链接检查。

## 2026-12-16 AI 自动化漏洞研究文献导读

从 docs/research/atuin-cybergym-2026-12-16.md:5–11 的评测口径出发，整理可溯源的论文与一手资料，关注评测有效性、误报、闭源证据及真实修复记录。

- [x] 比对论文摘要、会议记录和项目方数据，区分预印本、同行评议论文与报告。
- [x] 按是否提供漏洞线索、是否有源代码、结果如何确认分类，注明证据局限与阅读顺序。
- [x] 核验引文、题名、链接、数量和文件，交付中文导读。12 篇文献与题录逐项匹配，BibTeX 编译通过。导读另含 5 组项目证据与 2 份技术报告。

## 2026-12-18 GitHub Actions 自动构建 Windows 安装包

目标是在公共 GitHub 仓库中自动完成 Windows x64 安装包的编译、依赖校验、NSIS 打包和 Release 资产上传。现有本地流程入口是 scripts/windows/build.py:1，远端 Windows 主机流程在 scripts/windows/build.py:98，pgvector 编译脚本在 scripts/windows/vector.cmd:1，NSIS 安装脚本在 scripts/windows/installer.nsi:1。

- [x] 审查现有 Windows 构建链路，确认前端、六个 Go 服务、PostgreSQL、pgvector、FFmpeg、NSIS 和服务安装脚本的输入与输出。
- [x] 为 scripts/windows/build.py 增加 `--local` 模式，在 Windows runner 上直接调用 vector.cmd 和 makensis，保留现有远端模式。
- [x] 新增 `.github/workflows/windows-release.yml`，在 tag 或手动输入 tag 时触发，使用 Windows runner 编译并上传安装包。
- [x] 运行语法检查与本地可验证测试，推送后触发一次 Actions，确认安装包进入 Release。

## 2026-12-18 多平台安装包与双语 README

目标是让 Release 同时提供 Windows x64、Windows ARM64、Windows x86、Ubuntu 和 macOS 安装包，并补充中英文 README 的功能介绍。桌面端现有入口在 desktop/package.json:1，Windows x64 完整离线安装器仍由 scripts/windows/build.py:1 生成；Electron 45 支持 Windows x64/ARM64、Linux x64/ARM64 和 macOS，Electron 43 仍支持 Windows ia32，可用于 32 位安装包。

- [x] 确认 Electron 45 与 43 的架构支持，以及 Go/Zig 对 Windows ARM64、Windows x86、Linux、macOS 的交叉编译可行性。
- [x] 更新 desktop/package.json 的版本和产物命名，补 Windows ARM64、Windows x86、Ubuntu、macOS 的 Actions 矩阵。
- [x] 为 Release 增加准备步骤，避免多个构建任务并发上传时竞争创建 Release。
- [x] 新增 README.zh-CN.md，并在英文 README 顶部互相链接；两边都包含功能介绍、安装和构建说明。
- [x] 本地验证 YAML、Python、TypeScript 和桌面构建入口，推送后触发一次工作流并确认新增资产进入 Release。

## 2026-12-18 补充 Electron 独立客户端

目标是在现有多平台 Release 里补一个 Windows x64 的纯 Electron 客户端安装包，并说明它不依赖系统浏览器，但仍需要连接一个已部署的 WeiboGroup 服务。现有桌面端入口是 desktop/package.json:1，Electron 自带 Chromium 运行时。

- [ ] 在 Release 工作流的 desktop 矩阵中加入 Windows x64 目标。
- [ ] 更新中英文 README，明确 Electron 客户端不是系统浏览器外壳，也不内置服务端。
- [ ] 触发一次工作流，确认新增的 x64 客户端安装包进入 Release。

## 2026-12-18 Windows all-in-one 安装器

目标是保留现有“服务 + 浏览器”的 Windows x64 安装器，同时新增一个包含全部爬虫服务和 Electron 客户端的 all-in-one 安装器。现有服务安装入口在 scripts/windows/build.py:1，NSIS 脚本在 scripts/windows/installer.nsi:1，Electron 启动逻辑在 desktop/app/main.cjs:1。

该方案已被下方的 Docker 版跨平台 all-in-one 方案取代：Windows x64 继续保留现有服务安装器，Electron 与服务栈不再塞进同一个 NSIS 包。

## 2026-12-18 跨平台 all-in-one 便携包

目标是在 Windows x64 完整安装器之外，继续提供 Windows x64、Windows ARM64、Windows x86、Ubuntu 和 macOS 的 all-in-one 交付。包内包含各平台服务二进制、前端资源、Electron unpacked 客户端、配置样例、启动脚本和 Docker Compose 文件；PostgreSQL/Redis 由 Docker 提供。

- [x] 新增脚本按目标平台构建服务二进制、Electron unpacked 目录和发布压缩包。
- [x] 为 Windows x64、Windows ARM64、Windows x86、Ubuntu、macOS 生成对应 all-in-one 包，并在 Release 中上传。
- [x] 包内提供启动脚本和说明，明确 Docker、PostgreSQL/Redis 依赖与浏览器访问入口。
- [x] 更新工作流矩阵和 README，说明各平台 all-in-one 包的使用边界。
- [x] 本地验证脚本语法、前端类型检查、Electron 冒烟测试、Docker Compose 健康检查和 Linux x64 打包产物。

---

# Feature: Viewer Search Box Syntax Validation & Clickable Query Builder (2026-12-23)

## Goal

1. Prevent submitting syntactically invalid queries from the top-right Viewer search box (and prevent debounced previews from firing HTTP 400 requests).
2. Display clickable query builder controls (`from:`, `msgtype:`, `AND`, `OR`, `NOT`, `()`, `""`, plus contextual `)`) and a direct Submit button so users can compose and execute valid search queries by clicking.

## Background

- Backend parser source of truth: `internal/viewer/search.go` (`lex`, `parseSearch`, `mediaTag`) and `internal/jsvalue/scalar.go` (`jsWhitespace`).
- Frontend helpers: `frontend/src/utils/search-syntax.ts` (already has `MSG_TYPE_CATALOG`, `isValidBackendMsgType`, `detectMsgTypeToken`, `detectFromToken`, and completion helpers).
- Viewer search UI: `frontend/src/viewer/SearchBox.vue`, `frontend/src/components/MsgTypeSuggestPopover.vue`, `frontend/src/composables/useSearch.ts`, `frontend/src/viewer/ViewerApp.vue`.
- Locales: `frontend/src/i18n/locales/zh-CN.ts`, `frontend/src/i18n/locales/en.ts`.
- Existing E2E tests: `frontend/e2e/viewer.spec.ts` (lines 793-909) assert `.search-dropdown [role="status"]`, `.search-dropdown`, Escape/focus retry, and debounce behavior.

## Implementation Steps

1. [x] Record plan in `task.md`.
2. [x] Add `validateSearchQuery`, `formatSearchSyntaxError`, `getQueryBuilderState`, and `insertSearchBuilderToken` to `frontend/src/utils/search-syntax.ts` matching `internal/viewer/search.go` pass/fail semantics.
3. [x] Add zh-CN and en i18n keys for syntax validation errors and query builder buttons/tooltips.
4. [x] Add optional `inline` mode to `frontend/src/components/MsgTypeSuggestPopover.vue` (preserving default behavior for admin rule editors) and add a syntax validation guard in `frontend/src/composables/useSearch.ts`.
5. [x] Update `frontend/src/viewer/SearchBox.vue` with a compact syntax toggle button in the input shell, unified floating assistant panel containing the clickable query builder bar (`from:`, `msgtype:`, `AND`, `OR`, `NOT`, `()`, `""`, contextual `)`, Search button), inline syntax error alert, and upgraded filter popover syntax chips; block Enter, Apply, and debounced previews when invalid.
6. [x] Add safety validation guard in `frontend/src/viewer/ViewerApp.vue` (`onSearchQuerySubmit`).
7. [x] Add unit tests (`frontend/e2e/search-syntax.spec.ts`) and verify `npm run typecheck`, `npm run build`, and Playwright tests.

## Guardrails

- Keep `MsgTypeSuggestPopover.vue` default `position: absolute` behavior unchanged so Telegram admin modals continue working.
- Keep `.search-dropdown` and `.search-dropdown [role="status"]` selectors intact and never fire HTTP requests for invalid syntax.
- Keep topbar height unchanged when the search box is unfocused and valid.
- Match backend `lex`/`parseSearch` rules strictly (including ECMAScript whitespace, code-point iteration, `\"`-only escapes inside quotes, and all Chinese/English `msgtype` aliases).
