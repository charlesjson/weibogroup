# Go 采集器复核记录

## 第六轮投递去重复核

基线为 `df7b40adcae32206d4c4a0af1edc95a380776cfb`，实现提交为 `3fec7b84bc15ceb99ea90e68ff26c40d0efe1615`。本轮修复历史撤回通知升级后可能向同一目的地再次投递的问题。

**复现。** 在独立连接上开启事务并读取 `now()`，随后用 0082 归档的采集器和 matcher 生成 MID 20 的撤回通知。旧 worker 向本机提供方发送成功，测试触发器使 `sent` 回写失败。将丢失回写的租约设为到期，旧 worker 重新领取。此时用最早开启的事务执行 0082 的频道停用代码并提交。数据库中任务重新变为 queued、attempts 为 0、无领取时间和发送时间。频道更新时间早于事件创建时间，任务更新时间也早于其创建时间。基线上的 0082、0084、已运行旧 0085、旧 0086 及旧 0087 路径均在回环提供方观测到同一事件和目的地第二次发送。

**修复。** 0086 对已有的历史投递行只接受已记录的成功作为送达证据，其余保留为 `unknown`。0087 的原文恢复仍使用原事件 ID。0088 在同一数据库事务内停掉以往误释放的槽位所对应的任务及其可运行替代，保留旧判定、状态、载荷和原事件/目的地的唯一键。已有任务占键时继续保留该行，键空闲时用原有任务重新占键。历史 0085 的精确任务标记、迁移哈希和账户所有者也可用于找回载荷已损坏的槽位。已确认发生的投递保留 sent 和回执时间。

| 隔离 PG 输入 | 提供方与数据库结果 |
| --- | --- |
| 来自 0082、0084 的旧任务。冻结 `c0fd9d9` 的 0085、`d48c91e` 的 0086，以及 `df7b40a` 的 0086/0087 | MID 20 在升级前收到一次。升级后启动并重启生产 Go matcher、重开 Node 数据库、恢复频道，实际消费两次。该目的地总计一次，原文规则恰好命中一次，旧任务审计为 unknown。 |
| 旧 0087 已释放唯一键，替代任务尚未创建、已经排队，或旧 0085 标记仍在但任务载荷已不可读 | 升级后恰有一行占据同一事件/目的地唯一键，可运行的重复任务为 0。失去内容的载荷按原样留存。 |
| 旧版本已经把替代原文发出，分别模拟确认成功，以及成功回写失败后重领 | 两次外部副作用都发生在升级之前。升级后提供方新增请求为 0。已确认的替代任务为 sent，丢失回写的替代任务为 cancelled、审计为 unknown。 |
| 同一目的地的 MID 21 在旧 matcher 解析阶段以 `invalid alert payload` 终止，原文随后由 catchup 取得 | 旧终态及空载荷有持久审计，旧匹配没有创建该消息的投递任务。正确原文命中后，提供方收到一次 MID 21，数据库保留对应规则、原文和 sent 状态。 |

旧投递格式没有覆盖全部领取代际的外部请求记录。对于已存在的历史任务，时间排序、领取字段、失败次数或 queued 状态均无法证明此前每一次都未发送。部分确实从未投递的旧任务因此会保守停发。旧版本在升级前已向提供方发出的通知无法撤回。正式升级时应先停旧投递进程并等待在途请求结束。当前部署的锁持有时间仍需在部署阶段观测。

### 独立复跑

使用含上述 Git 历史的检出，设置 `WEIBO_CHAT_TEST_DATABASE_URL` 指向专用 PostgreSQL 16 测试库，启用 pgvector。每个路径创建并清理自己的 schema，提供方只监听本机回环。

```sh
node --import tsx --test src/services/collector/round-six.test.ts
node --import tsx --test --test-concurrency=1 src/services/collector/{publications,round-two,round-three,round-four,round-five,round-six}.test.ts src/notify/*test.ts src/db/migration-{metadata,connection}.test.ts
npm test
npm run db:check
```

11 个旧库路径分别验证业务结果，Node 连同父用例报告 **12/12**。升级、通知和迁移专题 **127/127**，后端全量 **1229/1229**，均无跳过。Go 全模块测试、matcher 和投递 worker 竞态检测及 vet、TypeScript 检查、完整构建与 89 项迁移检查均通过。两套专用 PG 退出前剩余测试 schema 均为 0，临时实例已移除。

## 第五轮升级修复（历史版本）

以下记录描述 `df7b40a` 的验证结果。历史投递的判定以第六轮为准。

本轮基线为 `d48c91ee37c7ea853ed1ea704ff7b136630bd175`。实现提交为 `cab54b65f48004d08870e397d332b8287859c154`。复现使用已部署的 0082 采集代码、历史升级 SQL、独立的 PostgreSQL 16、生产 Go matcher 和仅监听回环的模拟投递服务。

| 旧数据和操作 | 升级与重放的业务结果 |
| --- | --- |
| 0082 实际采集入口先收到含 `template`、无 `content` 的撤回，matcher 将空载荷记为 dead。catchup 随后写入 MID 20 的原文。 | 0087 按同一账户、群和 MID 修复原事件。审计保存旧载荷、错误和状态。matcher 看到原文、作者 42 和原发送时间，记录一次不限来源规则命中，排一项正确推送。原文来源保留为 `unknown`，realtime-only 和 catchup-only 规则命中数均为 0。软删除对照和普通 dead 对照推送数为 0。另一例在升级后经正常重读才补齐原文，事务回滚时事件和审计同时回滚。 |
| 历史写入器将含转义 `\u0000` 的消息与一条可用消息放入 WebIM 收件箱，均有一次退避。冻结的 0086 在 PostgreSQL 返回 `22P05` 时整次迁移回滚。 | 0085、0086 在提取旧文本字段前检查 PostgreSQL 能否转换为 jsonb。Node 的 `ChatDatabase.open` 和生产 Go matcher 各从 0085 起连续启动两次，账本均到达 0087，共 88 项。坏行的 ID、原始文本、摘要、计数和期限逐项一致，健康目标重置异常预算后实际写入消息并确认。另测旧告警载荷和投递载荷相同的 Unicode 边界。 |
| 旧投递 worker 向回环提供方发出成功请求，数据库触发器故意使发送结果回写失败。租约重领后分别收到 403、429，另有成功、原始排队和重领时停用频道的对照。 | 前两项各发生过一次外部成功。即使末次为 dead 且 attempts=0，或 failed 且只留一条 429，升级仍保留事件/目的地唯一键并记 `unknown`。重领后退回 queued 同样保留。确认送达项保持 sent。满足未送达证据的原始排队项释放一次，由 matcher 创建正确原文任务，当前 worker 连续消费两次，模拟提供方只收到一次正确原文。 |

0086 在升级途中保存旧投递状态。0087 还会校正已执行旧版 0086 的判断，保留原判定和旧载荷。如果错误释放的目的地已有替代任务，迁移会停止尚可取消的任务；已经在旧版本实际发出的请求是外部副作用，已确认送达的替代任务和审计都会保留。测试覆盖直接从 0084 升级、先执行冻结的 `c0fd9d9` 版 0085，再执行或跳过旧 0086，以及完整执行冻结的 `d48c91e` 版 0085、0086。

对可能被重领的任务，单次 HTTP 拒绝、空发送时间和尝试数均不能还原此前的外部结果。旧未发送对照同时具有原始 queued 状态、空错误和租约、零尝试、无失败记录，以及频道最后变更早于此事件的数据库时间。冻结 0085 曾解除关联的任务另核对该版本的迁移哈希和任务上的原事件标记。频道停用可使已重领任务返回 queued；当频道时间与事件同秒或更晚时保留为 `unknown`。投递历史缺证的代价是部分目的地无法自动补发。无法解析的历史文本仍可供排查。

### 独立复跑

在含上述提交历史的本地检出中安装仓库依赖，设置 `WEIBO_CHAT_TEST_DATABASE_URL` 指向专用、支持 pgvector 的 PG16 测试实例。每例独立建 schema 并在结束时删除，历史 TypeScript 和投递 worker 在临时目录从 Git 归档运行。以下命令从仓库根目录执行。

```sh
node --import tsx --test src/services/collector/round-five.test.ts
node --import tsx --test --test-concurrency=1 src/services/collector/{publications,round-two,round-three,round-four,round-five}.test.ts src/notify/*test.ts
npm test
go test -count=1 ./...
go test -race -count=1 ./collectorapi ./matcher ./telegramworker
go vet ./collectorapi ./matcher ./telegramworker
npm run typecheck
npm run build:all
npm run db:check
```

新增第五轮回归 **13/13**，包含此前返回错误判定的两条频道重领用例。上述升级与通知专题 **113/113**，后端全量 **1217/1217**，均无跳过。Go 全模块、三个相关包竞态检测及 vet、TypeScript 类型检查、完整构建和迁移检查均通过。两套隔离 PG 最终的临时测试 schema 计数均为 0，测试实例已移除。

本轮使用历史版本代码与合成数据演练升级。生产规模下的迁移锁持有时间、真实提供方的历史投递结果及实际运行库升级仍待部署阶段核对；真实手机号扫码不在本轮验证范围内。

## 第四轮修复与复核入口（历史版本）

本节投递分类记录提交 `efdacd8` 的当时结果。部署和复核请使用上方第六轮的分类。

本轮基线为 `c0fd9d9865ecf737c58a21e1e0675e028d32917e`，实现提交为 **`efdacd868d44761f2a71066f31955d7c77961238`**。后续文档提交补充验收结果。可复跑的行为断言见 [第四轮回归](../src/services/collector/round-four.test.ts)。

| 项 | 已验证的行为 |
| --- | --- |
| 1 · 回收站原文 | 0084 中 MID 20 的原文为 `original origin_keyword`，旧事件载荷是无作者的撤回通知。用应用的删除方法将原文移到回收站，推送数为 0。升级后事件为 `suppressed-deleted`，matcher 不创建任务。另将事件分别设置为旧的 pending、awaiting-original 并重放上游原文，验证 matcher 的消费事务和入库时的资格检查都能挡住它。相同内容的未删除 MID 21 作为正对照。 |
| 2 · 原文来源 | 对需要重建的事件，原消息行上的占位首次写入来源不能证明原文从何处取得。无独立依据时，消息和事件的来源写为 `unknown`。只有允许全部八种可选采集来源的规则能消费这种事件。实时限定、补采限定各自不能命中；产品原本无效的空选择仍然无效。另测已有独立原文 outbox 记录能保留 catchup 来源，以及新原文分别经过 realtime、catchup 时各自只命中对应规则和不限来源规则。用旧版 0085 先跑一次 matcher，能观察到错误的 realtime-only 命中；0086 重评后正确任务只有一份。 |
| 3 · 精确补读退避 | 在真实 consumePush 循环中，目标 20 连续 11 次只查到 19，记录为 11 次可见性退避、0 次连续异常。一次超时后变为 11 和 1。另开数据库连接后成功取得 20，原文与 outbox 各一条，收件箱得到确认。有效的未命中清除连续异常，新的 12 次连续异常仍会保留记录并停止自动消费。 |
| 4 · 从静默到可告警 | 已有 0085 waiting 槽由独立运行的历史 CLI、真实 Go 采集子进程和本地 HTTP 服务补到原文。CLI 查询游标 0、30、30 后退出，原文已入库、资格仍为 0、没有推送。让正常入库在提交前回滚时，同时启动另一 matcher 也看不到可消费事件。随后走实际 latest-poll 流程，资格晋升与原事件 ID、正文、作者 42、发送时间及来源在同一事务提交；重放后只有一条正确命中和任务。软删除对照始终没有任务。 |
| 5 · 原目的地被旧任务占用 | 使用真实 Go 投递 worker 的 `finish` 写入永久拒绝、可重试 429、超时和成功结果及其活动审计，另保留正在投递的对照。一个目的地的同一规则同时含“撤回”和原文关键词。升级后只有确定未送达的两条旧任务释放唯一键；实际 matcher 各排一条新的 `origin_keyword` 任务，内容、规则、作者、原时间及关键词完全对应原文。重复 matcher 和采集重放不再增加任务。 |

### 投递审计和升级边界

| 旧任务的持久证据 | 0086 如何处理 |
| --- | --- |
| 从未发送的 queued、首次永久拒绝的 dead、此前所有失败都有逐次 429 拒绝记录且次数吻合 | 旧任务保留为 cancelled，释放事件/目的地槽，由正确原文重新过规则。 |
| sent 或已有 sent_at | 保留已送达状态及该目的地槽，不自动再投。 |
| delivering、超时、失败履历缺失、先超时后收到永久拒绝，或其他无法排除已送达的情形 | 停止错误载荷的自动投递，为该目的地保留去重槽。记录的判断为 unknown。 |

`push_jobs.recall_repair` 保留修复时可见的原事件 ID、状态、错误、尝试次数、发送时间、命中 ID 和旧规则命中快照；旧任务 ID 和通知载荷保留。需要重评的实时规则关系由真实 matcher 按正确原文重建。旧 worker 已经发到外部的内容无法撤回。对于旧 0085 已清空的字段，报告只使用仍然存在的活动日志、任务标记和原文证据，不重造被覆盖的审计。

新走 0085 的升级仍创建原来的结构并隔离旧的撤回事件，将原版尾部会清除失败证据的操作推迟到 0086。已经执行过历史 0085 的库无需重跑它。0086 对两种前态均可前向升级，包括旧 matcher 已重评过错误来源、旧不确定任务已被解除绑定的情况。旧迁移的字节级副本及其 SHA-256 有回归约束。旧状态若从未留下能辨识先后顺序的独立记录，无法还原当时真正的采集来源或外部投递结果。升级时应先停止旧投递进程，避免迁移与已经发出的外部请求交叉。

旧收件箱的单一计数无法区分目标未出现和处理异常。0086 对已有合法目标 MID 的积压记录保留其到期时间，给它们一次新的、有上限的异常预算；没有目标 MID 的异常记录保留原异常计数。此后两项分别持久化，重复包不重置等待时间。有效未命中的退避最高为 1024 秒；前一轮的 12 次异常人工恢复边界继续生效。

### 隔离验收范围

只读检查本机 Viewer 和 Collector 的镜像修订标签，均为 `2b50a9ec8d97570035a5c612ec8a9ba32b7f007d`，该提交的最后一个模式版本为 0082。基于实际 0082 迁移序列新建数据库、写入合成账户和群，通过编译出的生产 Go matcher 入口执行升级，最终 journal 为 87 条，存在 0086 的两个新字段，账户保留，SIGTERM 正常退出。另分别从真实 0084 模式及冻结的历史 0085 SQL 实跑迁移。真实 matcher 运行 backfill、claim 和 process；外部提供商只模拟响应，不发 Telegram 或 Discord 消息。本轮没有连接实际账户、运行库或执行部署。

### 第四轮验证结果

在实现提交 `efdacd868d44761f2a71066f31955d7c77961238` 上，两个隔离 PG16 实例分别运行全量和专题用例。最终 `npm test` **1204/1204**、专题 **48/48**，均无跳过。专题包括第三轮原来的五项复现、0084 与历史 0085 的正反例、独立历史 CLI、当前部署版本的模式升级，以及真实 Go matcher 和投递结果事务。以下命令从仓库根目录运行，数据库地址指向临时实例。

```sh
node --import tsx --test --test-concurrency=2 \
  src/services/collector/{round-four,round-three,round-two,go-integration,publications}.test.ts \
  src/notify/{rules,match-event}.test.ts
go test -count=1 ./...
go test -race -count=1 ./collectorapi ./matcher ./telegramworker
go vet ./collectorapi ./matcher ./telegramworker
npm run typecheck && npm run build:all && npm run db:check
```

Go 测试、竞态检查、vet、类型检查、完整构建和迁移检查全部通过。第四轮覆盖范围止于数据库中的规则命中与投递任务，未发送外部通知。独立复核通过后再由协调者决定部署。

## 第三轮修复与复核入口

分支为 `admin/go-api-collector`。精确基线为 `04ad2de682a25617fe8a6cdc46d80d601a4118c7`，其直接子提交 **`c2ac975c3319197911ca11b8d693fc4be627be2f`** 包含实现、0085 迁移和回归测试。随后的文档提交记录验收结果。

在基线上运行新增的五项复现时，Go matcher 消费了 MID 20 的撤回正文和时间，MID 22 的作者仍为 NULL，精确补读失败后收件箱为空，MID 23 只有网页链接，持续进入的新行和重启使旧事件得不到处理机会。

| 评审项 | 修复后的持久结果与断言 |
| --- | --- |
| P1 · 原文告警 | 同 MID 占位的 `alert_eligible=0`。生产 Go matcher 的 backfill、claim、process 在原文之前运行一次，事务写入原文但尚未提交时又运行一次，两次均读不到可消费的告警。注入回滚后，库中仍只有撤回占位。重开采集连接，并发写入原文、撤回与重复原文后，MID 20 的唯一 outbox 载荷为正文 `original origin_keyword`、作者 `42 / Author`、原发送时间 `1711111111`。先收原文的 MID 21 结果相同。实际 matcher 重启后再次处理，两条 MID 各有且仅有一条 `origin_keyword` 规则命中和一条指向模拟目的地的推送任务，任务正文、作者、时间、关键词均相符。 |
| P1 · 撤回目标 | 外层 331 的明确目标列表决定事件自己的 MID 是否为占位。数字 `id=22, ids=[22]` 缺少内层类型时，随后 321 原文可补全该行。8 个组合覆盖同 MID、独立事件 MID、两种到达顺序及内层类型缺失或为 344。核对了原文 JSON、作者、原时间、撤回标记、FID 996 和原文告警。独立事件保留自己的撤回正文、事件时间和独立告警。原有 16 组 REST / 推送与 sub_type 组合逐组核对了实际附件与告警的来源和载荷。同页同时含两种版本时也覆盖了两种顺序。 |
| P1 · 定点重试 | 已有 REST 区间 18–22 但没有 MID 20。模拟精确游标 21 只返回 19，游标 0 只返回 99、100。实际收件箱仍保留同一条目标 20 和退避时间，重复包不会重置它。重新打开连接，只重读 21。持续不可见时退避饱和在 1024 秒，期间没有可消费行。上游随后返回 20，提交正确载荷后才删除收件箱行。再次收到相同提示可从本地精确消息确认，无额外上游请求。无 MID 提示仍触发普通刷新，实际保存了 MID 101。 |
| P2 · 图片附件 | MID 23 的图片说明含普通网页 URL，精确页暂时为空。随后两次推送同一 FID 后，PG 中只有一条图片原文，原始 JSON 含 `fids=['996']`。附件分别为 `content_url` 和 `fid=996`，只有一份告警和一次群更新。另测已由 REST 归档的说明行，可由迟到的推送补入 FID 997，保留已存正文及告警。其他 MID 的 FID 不能充当本条的附件证据。原有 `voice.fid`、`url_objects`、顶层 FID 三种推送均验证了各自的附件键。 |
| P2 · 公平调度 | 数据库记录每个群最近获选的时间和上次获选的队列。就绪群轮流取得处理机会。同群两类都就绪时，到期重试和新事件各占每两个群内轮次的一次。回归在每轮投递两个群的新消息，交替重开连接，并让事件 1 持续失败且重新到期。12 轮中两群各获 6 轮，忙群完成新 MID 2、3、4，另三轮处理事件 1。另一群完成 102–107。恢复后继续加入新行，事件 1 在至多四个全局轮次内取得原文并写出正确告警。原有 256 条失败积压、健康群及重启恢复用例也通过。 |

完整断言见 [第三轮采集回归](../src/services/collector/round-three.test.ts)、[原 16 组及满载回归](../src/services/collector/round-two.test.ts) 和 [Go matcher 测试入口](../matcher/collector_fixture_test.go)。目标页、重放与到达顺序由脚本上游控制。专题套件还运行账户 worker、独立 Go 采集进程和本地 HTTP/WebSocket 上游。通知验证截至数据库中的推送任务。

### 0084 升级边界

0085 根据旧行保存的明确目标，校正同 MID 占位、独立事件和撤回标记。旧占位上已经存在的 outbox 转成 `awaiting-original` 并撤销领取。原文抵达时，在消息事务中复用原事件 ID。对于原文已恢复、旧告警仍存无作者撤回正文的可识别情形，迁移从消息行重建载荷。隔离库从实际 0084 模式升级，覆盖已消费和已领取的槽位。最终三个 MID 各有一个正确载荷、一条作者 42 的原文命中和一条正确待推任务，三条旧撤回任务保留为已取消。

历史上已经交给外部渠道或已经送达的通知无法撤回。库内缺少可识别撤回证据时，无法自动重建当时的告警。旧版已经删除的收件箱行也需要再次看到目标 MID 才能恢复。真实账号、运行库、线上自然推送与外部送达均未参与本轮验证。

### 第三轮验证结果

在实现提交 `c2ac975c3319197911ca11b8d693fc4be627be2f` 上，使用两个临时 PostgreSQL 16.14 实例分别复跑专题和全量。采集专题 **27/27**，TypeScript 后端全量 **1196/1196**，两次均无跳过。Go 全模块测试、collectorapi 和 matcher 的竞态测试及 vet、前后端类型检查、完整构建和迁移检查均通过。构建出的独立 matcher 还在一个空测试库上正常启动并退出，库中实际存在 86 条迁移记录和 0085 的两个群调度字段。本轮五项的隔离验收均已完成。

### 隔离复跑

从仓库根目录使用当前分支的锁定依赖。`npm ci` 可在无依赖的检出目录安装它们。下面的命令在 Bash 中启动一个全新 PG16，随机分配本机回环端口，并将测试与子进程的数据库连接都指向该实例。

```bash
set -euo pipefail
review_pg=$(docker run -d --rm --tmpfs /var/lib/postgresql/data:rw,size=3g \
  -p 127.0.0.1::5432 -e POSTGRES_DB=collector_test -e POSTGRES_HOST_AUTH_METHOD=trust \
  pgvector/pgvector:0.8.5-pg16-bookworm)
trap 'docker stop "$review_pg" >/dev/null' EXIT
review_port=$(docker port "$review_pg" 5432/tcp)
export WEIBO_CHAT_TEST_DATABASE_URL="postgres://postgres@${review_port}/collector_test"
export WEIBO_CHAT_DB_URL="$WEIBO_CHAT_TEST_DATABASE_URL"
until docker exec "$review_pg" pg_isready -h 127.0.0.1 -U postgres -d collector_test >/dev/null; do sleep 1; done

node --import tsx --test --test-concurrency=1 \
  src/services/collector/{round-three,round-two,go-integration,publications,messages}.test.ts
npm test
go test -count=1 ./...
go test -race -count=1 ./collectorapi ./matcher
go vet ./collectorapi ./matcher
npm run typecheck
npm run build:all
npm run db:check

review_head=$(git rev-parse HEAD)
review_ref=$(git -C /opt/code/weibogroup rev-parse refs/heads/admin/go-api-collector)
printf 'workspace %s\nmain ref  %s\n' "$review_head" "$review_ref"
test "$review_head" = "$review_ref"
```

## 第二轮修复

本轮从 `d151274acc7894f371ca837fed35ad7c8d327b4f` 开发，完整实现提交为 **`41fd2c2b736b215a19abf74350470094b433546a`**。首次开发基线仍为 `882ee8388895be28ac9069198bbef397afe664d2`。后续提交仅记录验收结果。

| 项 | 复现、修复与实际断言 |
| --- | --- |
| 1 · 同 MID 撤回 | `messages.ts` 将 344 撤回占位写为单独的来源标志。遇到已有 MID，撤回只升级撤回标志和告警资格；普通推送可以补全占位。测试组合两种到达顺序、原文来自 REST 或推送、撤回来自 REST 或 331/344 推送、存在或缺少 sub_type=101。16 组 PG 行均保留作者 42、原始发送时间、正文、原始 JSON 和已撤回状态；每个账户/群/MID 只有一个 outbox 事件。 |
| 2 · MID 0 | `message-id.ts`、`api.ts`、`history-walk.ts` 和范围持久化统一使用正整数消息 ID。字符串大整数保持精确，0 只作请求哨兵。90–92 与 110–112 中间回填收到 [0,108,109]，PG 仍有原缺口和可重试任务，消息数仍为 6，未报告 target-reached。 |
| 3 · 别名与 UID | 手动新建与扫码新建共用 `AccountsRepo.insertNewAccount`。同一事务按序锁定账号 ID 和 UID 并检查两列；旧别名通过相同规则刷新。0082 先存 alias/91001，升级后经实际管理路由从同主和异主创建 91001 均返回 409。另测手动创建与扫码并发、数值账号与不同主键的别名并发。每次只产生一条绑定；原账号仍能通过身份 API 恢复并定向重扫。 |
| 4 · 重扫取消 | `AddAccountModal.vue` 在显式关闭时等待创建完成，停止旧轮询，等待服务端返回与尝试 ID 匹配的终态。真实 Chromium 弹窗接隔离 PG 的 onboarding 路由，第一次取消返回 503，弹窗保持可见、Cookie 不变，异主取消返回 404。第二次请求在途时重复 Escape 不会再发取消；成功取消后迟到的同 UID 确认被拒。另一次测试让手机先完成确认，界面明确显示会话已更新。 |
| 5 · 历史 CLI | `history-crawl-core.ts` 两次读到空页后查询已知缺口。0082 升级测试先生成两个真实 REST 区间，再从独立 CLI 进程只读到 90、90；输出 `{"outcome":"incomplete-gaps","openGaps":1}`，退出 3。继续由已有 catch-up 任务补齐；没有误报全部完成。 |
| 6 · 旧空群 | 0082 直接插入 (0,0)，运行实际迁移与编译路径对应的 collector --once，受控服务返回 90–92，覆盖下沿成为 90、缺口数为 0。0084 将目标明确为 0 的旧活动任务标为失败并解除租约，不再重试。启动快照和普通轮询都忽略空覆盖前驱。 |
| 7 · 满载与恢复 | `webim-inbox.ts` 在 PG 保存受跟踪群的原始事件，再由 `webim-stream.ts` 按群轮转处理，每次只取一个载荷。重复包按账户、群、规范化事件摘要去重；入库提交后才确认消费。首包 256 个持续失败事件、次包含 4 条重放和一条健康群消息；健康群先取得进展，积压记录 256 条。重开 DB 与消费循环后逐条恢复，先前积压的撤回真正作用于稍后到达的 MID 42。单条连续失败 12 次后保留记录并写入错误日志，停止自动尝试；已暂停的记录不会进入可消费索引。 |
| 8 · 媒体完整性 | 直接复用 `normalizer.ts` 的附件提取器检查推送证据，检查时关闭仅供展示的占位。无正文 url_objects、voice.fid 和顶层 FID 均直写，实际 PG 附件键匹配链接或对应 FID。仅有 annotations.unread_count 的图片走目标 MID 的 REST 补读，再保存取得的 FID。 |
| 9 · 身份页 | `collectorapi/session.go` 在 primary-info 响应解析失败时，针对有限前缀识别登录 HTML 或验证页面。实际账户 worker 分别收到 200、403 的明确登录页，均写入 needs-login；未知 HTML、额外验证、临时 502 分别保留 malformed、risk-control、http，并写入 degraded。 |

上述后端复现在 [round-two.test.ts](../src/services/collector/round-two.test.ts)；浏览器与 PostgreSQL 组合测试在 [account-rescan-cancel.spec.ts](../frontend/e2e/account-rescan-cancel.spec.ts)。运行浏览器组合测试时必须显式指定测试数据库。

### 第二轮验证结果

临时 PG16 上的 `npm test` **1189/1189**，无跳过；专题 collector 回归 **24/24**。显式指定测试库运行 `npx --no-install playwright test frontend/e2e/admin-core.spec.ts frontend/e2e/account-rescan-cancel.spec.ts --workers=2`，Chromium **31/31**。另行复跑取消竞态与 PG 交互测试 **1/1**。`go test -count=1 ./...`、`go test -race -count=1 ./collectorapi`、`go vet ./collectorapi`、`npm run typecheck`、`npm run build:all` 和 `npm run db:check` 均通过。构建完成后未部署。

### 升级与运行边界

- **无法从 0083 中既有的非零下沿推断过去已经误封的缺口。** 0084 不会依据消息行最小值、相邻 MID 差值或单条推送猜测连续性，也不改写这类历史区间。有独立上游证据时才可针对相应账号和群核对或补读。只有明确无效的零目标任务会自动终止。
- WebIM 收件箱依赖可写的 PostgreSQL。数据库暂时不可用时，在内存内保留当前受上游帧大小限制的包，等待提交。已提交事件可跨进程恢复；断电前尚未交给数据库的事件仍依赖重连及周期 REST 对账。
- 对已保留的失败事件，查 `webim_inbox` 的 `account_id`、`group_id`、`id`、`attempts` 与 `next_at` 即可定位，无需打印消息载荷。确认原因修复后，可在目标实例用参数化 SQL 定向重排一条记录：`UPDATE webim_inbox SET attempts=0,next_at=0 WHERE account_id=$1 AND group_id=$2 AND id=$3 AND attempts=12`。重放仍走原有幂等事务。
- 这轮没有连接本机运行库或线上部署。真实手机扫码、上游额外验证、真实自然推送及撤回仍待用户在通过独立复核的版本上验收。上一版的实机结果只适用于当时送审提交。

## 首轮修复（历史记录）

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

本轮使用模拟手机确认和本地 HTTP/WebSocket，真实手机扫码、额外验证及真实自然推送入库仍属人工验收。上一轮在原送审提交验证过真实已有 Cookie 恢复、目标群读取和订阅；本轮没有访问该部署或运行库。首轮版本的 WebIM 失败事件即时重试保存在当前进程内，已提交的撤回、消息、断点和通知 outbox 保存在 PostgreSQL；进程重启后的漏推补读依赖原有 REST 对账。

## 验证命令

- `WEIBO_CHAT_TEST_DATABASE_URL=<临时 PG16> npm test`。另用独立数据库复跑上述评审相关测试。
- `go test -count=1 ./...`、`go test -race -count=1 ./collectorapi`、`go vet ./collectorapi`。
- `npm run typecheck`、`npm run build:all`、`npm run db:check`。
- `npx --no-install playwright test frontend/e2e/admin-core.spec.ts --workers=2`。

最终后端全量 **1184/1184**，无跳过。专题复跑 **101/101**，其中包含可控 HTTP/WebSocket、真实 Go 子进程与 PG 的一体化验收。补强跨连接撤回恢复及空轮询时间断言后，相关文件 **9/9**。管理页 Chromium **30/30**。Go 全模块测试、采集器竞态检测、vet、类型检查、完整构建和迁移检查均通过。早期一次排名性能测试在另一临时数据库出现 20,000 行堆读取；在默认参数的独立 PG16 实例单测为 0 行堆读取，最终全量复跑通过。未更改排名查询。
