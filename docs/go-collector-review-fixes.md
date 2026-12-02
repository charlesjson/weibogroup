# Go 采集器复核记录

本地分支 `admin/go-api-collector`。原始开发基线为 `882ee8388895be28ac9069198bbef397afe664d2`，本轮修复从首轮送审提交 `2b50a9ec8d97570035a5c612ec8a9ba32b7f007d` 开始。复核时可以分别查看首轮提交至新 HEAD 的修复差异，以及原始基线至新 HEAD 的完整差异。

## 逐项核对

下表中的路径以仓库根目录为起点。测试数据、模拟服务和数据库均独立于运行中的应用。

| 评审项 | 实现位置与行为 | 复现与断言 |
| --- | --- | --- |
| P1-1 历史起点 | `src/db/repo/groups.ts` 的 `historyCursor` 读取已保存 REST 区间的下沿。手动、初始、深度、命令和两种历史 CLI 都从该边界读取；无区间时用 0 读取最新页。每个回填量子重新解析边界，覆盖旧任务携带的孤立 MID。裁剪会话保留最深区间，回填只扩展实际提供游标的区间。 | `publications.test.ts` 在旧推送 20、REST 90–92、再次推送 20 的序列后，三类任务和新 CLI 进程均从 90 开始；把已有任务游标写回 20 后仍读到 87–89。 |
| P1-2 坏行 | `src/weibo/api.ts` 校验消息正文类型；`src/weibo/persist.ts` 将规范化错误传回整页事务。 | `publications.test.ts` 把 91 的正文改为对象。入口拒绝，绕开入口直接入库也会回滚，未写入 90、92 或范围。修正后整页成功。 |
| P1-3 撤回乱序 | `src/db/repo/messages.ts` 保存账户、群、MID 组成的撤回目标。消息写入与撤回按群在事务中串行，首次入库应用已记下的撤回；没有原文时不会创建虚构消息。 | `publications.test.ts` 在原文前发送标量和数组目标、重放撤回，再通过 REST 补原文。目标消息保持已撤回，同 MID 的别群和别账号不受影响，告警计数不增加。 |
| P1-4 资料会话 | `src/services/profile-scraper.ts` 分别处理批次自己创建的页、可复用页、借来的账户 reader；超时时中止该批次。 | `go-integration.test.ts` 使用非空成员清单，完成真正的资料 REST 和 PG 写入后继续收推；`profile-scraper.test.ts` 挂起读取至超时，共享 reader 的关闭次数为 0。 |
| P1-5 辅助 401 | `collectorapi/main.go` 在辅助请求被拒时重新读取聊天身份，`src/weibo/go-session.ts` 只接受后端确认的失效标志。 | `go-integration.test.ts` 令正文接口 401，确认身份请求计数增加、后续 verify 到达上游且成功；随后使聊天身份也失效，账户进入 needs-login。 |
| P1-6 403 与恢复 | `collectorapi/session.go` 读取有界的错误正文，识别登录失效、额外验证、限流及未说明原因的拒绝。恢复阶段的临时错误使账户进入 degraded，`supervisor.ts` 按类别退避并重试。 | `collectorapi/session_test.go` 覆盖 403 登录 JSON/文本、验证、限流、普通禁止和 502；Go 联测使用仓库已有 auth fixture；`publications.test.ts` 验证退避下限和上限。 |
| P2-7 同包失败 | `src/services/collector/webim-stream.ts` 按事件隔离异常，失败项进入独立退避重试循环。静默连接期间仍可重试；积压达到上限时暂停读下一包。 | `publications.test.ts` 第一条暂时失败，同包第二条撤回立即处理，随后重放第一条；顺序为 321、331、321。 |
| P2-8 媒体与系统类型 | `webim-stream.ts` 用附件字段判断非文本消息是否完整，用外层码分派事件、内层码规范化消息。 | `publications.test.ts` 比较无正文 FID 图片、323/322 退群、331/344 撤回的推送和 REST 规范化结果，并验证缺附件仍需补读。 |
| P2-9 单次结果 | `collector-service.ts` 列出全部启用账户并记录逐账号结果，`src/app/collector.ts` 返回相应退出码。0 表示全部成功，1 表示有失败，2 表示没有失败但存在未执行或中断。 | `publications.test.ts` 启动真实 CLI，覆盖无账号、缺 Cookie、此前已标记重扫、多账号及重复启动。 |
| P2-10 健康巡检 | `src/services/collector/maintenance.ts` 区分例行身份请求和熔断恢复探测。 | `maintenance.test.ts` 用假时钟越过 20 分钟，确认巡检只执行一次，状态 active、断路器 closed、节奏倍数 1。 |
| P2-11 探针租约 | `src/tools/probe-history.ts` 恢复会话前取得账户租约，执行期间续租，退出时关闭会话并释放租约。Cookie 轮换同时校验租约、会话代际和旧值。 | `publications.test.ts` 在真实 PG 预占租约，探针拒绝运行，没有启动读取操作或写入 Cookie。 |
| P2-12 末页 FID | `account-runtime.ts` 在有界 FID 排空之后关闭 Go 会话，再等待 WebIM 结束。排空超时、丢弃或获取失败对单次结果可见；未完成附件保留在 PG，下一次重新排队。 | `go-integration.test.ts` 延迟真实 HTTP FID 响应，单次退出前已存文件名。`fid-queue.test.ts` 验证失败和超时信号、再次启动补齐，`account-runtime.test.ts` 验证关闭顺序。 |
| P2-13 空页 | `groups.ts` 的 `touchLastPoll` 更新群时间和已有会话时间。成功空页同样更新；只有收到有效非空 REST 页才新增覆盖。 | `publications.test.ts` 同时检查首次空页和已有范围后的空页，前者无范围，后者保持 90–92。 |
| 追加的按账户重扫 | `frontend/src/admin/{AccountCard,AdminApp,AddAccountModal}.vue` 展示独立入口及目标名称/UID。后端 `onboarding.ts` 创建时绑定 owner、账户和预期 UID，完成事务再次校验。新绑定撞上已有 UID 时提示从原卡片重扫。同 UID 成功只更新会话及代际，旧 worker 的迟到轮换和状态写回失效。 | `src/services/collector/onboarding.test.ts` 覆盖跨用户、错号、碰撞、取消、过期、旧码迟到、并发申请、在线租约和旧代际写回。`go-integration.test.ts` 模拟手机确认并恢复新会话。`frontend/e2e/admin-core.spec.ts` 验证按钮、目标、请求正文和原添加入口。 |

## 数据升级和人工验收

迁移 `drizzle-pg/0083_collector_sessions_and_coverage.sql` 增加撤回目标表、群最近成功轮询时间、扫码目标与会话代际。已有账号从代际 0 开始。回退之前先停止新扫码申请并取消正在进行的尝试，避免旧采集器接手只能由新版解释的重扫请求。旧镜像可以使用原数据库及配置卷。

本轮使用模拟手机确认和本地 HTTP/WebSocket，真实手机扫码、额外验证及真实自然推送入库仍属人工验收。上一轮在原送审提交验证过真实已有 Cookie 恢复、目标群读取和订阅；本轮没有访问该部署或运行库。WebIM 失败事件的即时重试保存在当前进程内，已提交的撤回、消息、断点和通知 outbox 保存在 PostgreSQL；进程重启后的漏推补读依赖原有 REST 对账。

## 验证命令

- `WEIBO_CHAT_TEST_DATABASE_URL=<临时 PG16> npm test`。另用独立数据库复跑上述评审相关测试。
- `go test -count=1 ./...`、`go test -race -count=1 ./collectorapi`、`go vet ./collectorapi`。
- `npm run typecheck`、`npm run build:all`、`npm run db:check`。
- `npx --no-install playwright test frontend/e2e/admin-core.spec.ts --workers=2`。

最终后端全量 **1184/1184**，无跳过。专题复跑 **101/101**，其中包含可控 HTTP/WebSocket、真实 Go 子进程与 PG 的一体化验收。补强跨连接撤回恢复及空轮询时间断言后，相关文件 **9/9**。管理页 Chromium **30/30**。Go 全模块测试、采集器竞态检测、vet、类型检查、完整构建和迁移检查均通过。早期一次排名性能测试在另一临时数据库出现 20,000 行堆读取；在默认参数的独立 PG16 实例单测为 0 行堆读取，最终全量复跑通过。未更改排名查询。
