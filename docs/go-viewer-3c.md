# Go Viewer 3c：入口、验证与切回

## 事项 42：瞬时验证与中断后重跑（a100d98 接续）

固定 base 为 `a100d98df523f3ddc5a3d652831f19f6f948d4dc`，冻结业务端仍为 4562a69，阶段回退点仍为334a6b0。本节更新以下历史记录的相应边界；没有新增业务迁移入口或进入3d。原反例保留在 `/var/tmp/wg-review-a100-joyCCx`，本轮证据在 `/var/tmp/wg-3c-r7`。

业务媒体连接的身份验证发生临时错误后，保持未获准状态，并在同一连接上以100ms起步、上限1秒退避重新执行 INFO/CLIENT INFO。每次验证仍有配置的 Redis 超时，关闭/新连接代次会撤销旧定时器；不会重试业务写命令。缓存命令在真正入队时及回复时核验已批准的连接代次，覆盖中间等待 PG 的窗口。实例/DB不符同样拒绝操作，自动复验不意味着接受新的目标。

是否需要缓存不再只按主机判断。已有有效 PG 图片缓存的读取/刷新仍要求已核验 Redis；PG 无记录的资源可以继续请求源站，由冻结处理链根据实际 Content-Type 与 partial 状态决定是否写图片缓存。真实图片写入始终需要缓存批准和原有事务/条件发布，失败不降级为 PG-only；不入缓存的视频 Range 在只有业务 Redis 离线时可返回原206、范围及字节，不产生 PG/L1 缓存体。尚无缓存记录的新图片在识别响应类型之前可能访问源站，之后缓存不可用则拒绝完成，不能声称所有离线媒体请求都零上游调用。

私有探针在 Docker 创建前，把项目scope、原交接operation、独立探针名和service写入0700私有目录下的0600记录并同步；相同身份也写在容器labels。正式重跑取得原项目锁后只回收记录与labels完全匹配且已停止的one-off，使用容器ID、非force删除并确认消失；活跃探针、其他项目或身份不能确认的资源不会误删。真正服务的选择明确排除one-off，失败收尾停止所有实际服务容器并核对非运行、非OOM、退出0，不能把“未找到容器”或stop失败说成已排空。记录不含配置；结果仍只经私有文件/docker cp传输，不进入探针stdio或Docker日志。

探针记录与未完成journal应随同一私有状态目录保存。清理失败会保留可重跑记录；运行中的探针待停止后在下一次正式重跑回收。项目锁与旧控制器队列排空前提不变：不能让另一个控制器或尚可能执行的旧Docker创建/部署命令在交接期间重新创建写者。旧版本未登记身份的one-off不会仅凭名字被自动删除；升级前须按既有旧控制器排空条件核实其归属并清理，不能伪造新记录扩大回收范围。

退休分页与公开守卫使用相同的同代判断：裸legacy代际及其带事务号的fence均已封存。同一pending操作重试继续验证，但不回写裸代际或删除已经由批准TS填入的L1。已accepted记录在所有相关容器（包括已停止容器）移除、无挂载/operation引用后可以保留历史journal而归档旧快照，下一交接建立新操作；pending或仍被引用的资源继续完整性校验。脚本不会自动删除任何快照，归档前仍须核查引用。

独立复跑（先静态构建候选，沿用已有专用镜像、Docker与回环测试要求）：

```sh
CGO_ENABLED=0 npm run build:viewer:go
export WEIBO_CHAT_TEST_STATIC_VIEWER_BIN="$PWD/dist/bin/weibogroup-viewer"
node --import tsx --test --test-concurrency=1 contracts/pr3b/docker/cache-revalidation.test.ts contracts/pr3b/docker/cache-transport.test.ts
node --import tsx --test --test-concurrency=1 contracts/pr3b/docker/probe-interrupt.test.ts contracts/pr3b/docker/retirement-token.test.ts contracts/pr3b/docker/completed-archive.test.ts
node --import tsx --test --test-concurrency=1 contracts/pr3b/docker/cache-lifecycle.test.ts contracts/pr3b/docker/publication.test.ts
```

每个并行Compose批次应使用不同的 WG_HANDBACK_SUBNET 及配套 guard/ingress/trusted IP。运行实现固定为d9cac9d，之后a25132e/1391f59仅增强断言并修正Docker短ID故障匹配；缓存与私密性3/3、探针/token恢复批2/3（归档业务成功但故障夹具未命中）、修正夹具后的归档独立1/1，最终普通/race完整3c各18/18、旧套件87/87通过，首次网络变化失败及独立复跑详见task.md，不合并批次计数；进程与同步故障测试不等于物理断电、生产负载或真实提供方验证。回退继续保留守卫、批准目标、pending操作及回执，不直接开放裸冻结写口。

---

## 事项 42：业务缓存连接与持久资源发布（a7ee72c 接续）

固定 base 为 `a7ee72c9d46d00d438575e6fac4516920aabef3e`；本节覆盖以下历史说明中的对应行为，冻结业务仍为 4562a69，阶段回退点仍为 334a6b0。没有增加原生业务入口或开始 3d。

冻结 TS 的批准启动适配现在替换实际 asset-cache 工厂，业务 Redis 客户端命名为 `weibogroup-approved-media`；每次连接与重连在该客户端核验实例和逻辑 DB。初次验证失败不启用 PG-only 降级，运行中连接不可用时缓存图片刷新返回 503，账号授权与 URL 检查仍先执行，非缓存媒体保持原处理链。恢复后先以 PG 为准核对/修复 L1，再提供缓存响应。每次写入先在 PG 键锁内取得单调事务令牌，并确认 Redis 条件失效，再提交 PG、条件发布 L1；过期发布不能覆盖新令牌。与 Go 一样使用现有精确账号/URL 键和内容格式，master/fence 仍为 noeviction 下的永久交接元数据。

这不是允许裸冻结 TS 绕过守卫运行：正式 handback 使用固定 bundle 摘要、批准 PG/Redis、运行时适配及私有配置快照。初次实际业务连接失败可能留下退出 1 的私有 TS；原命令不会把它冒充正常排空。恢复连接后可用正式 native overlay 恢复受保护原生服务，再以同一 pending 操作重试交接；不得删除 journal 或裸开旧写口。Redis 实例更换仍需新的批准流程，不因为网络恢复就忽略身份变化。

配置探针通过容器内 0700 目录中的 0600 文件返回结果，协调器经 Docker 文件复制通道读取后移除探针容器；配置及其可逆编码不经 stdout/stderr，冻结探针子进程的输出也被抑制。YAML 快照保留实际加载文件的原始字节及扩展格式，合法的无关 `.nan` 不再经过 JSON 重编码。私有目录仍含凭据，不能作为普通日志归档。

恢复原生后的停接门槛使用当前 Viewer 报告的未结算数；原始排空证明只用于保持操作身份，不覆盖当前的准入事实。原生初始化另用短期 initializer advisory lock 排队；同代写者可共同就绪，真正退休仍须取得原媒体代际的独占租约。

发布顺序为逐文件写入/fsync/关闭，完成 compose 和运行时资源，核对资源摘要并同步资源目录及其祖先，然后写入/fsync 临时 journal、原子 rename、同步 journal 目录。恢复时验证 manifest，资源缺失或变化即拒绝。被引用的快照在成功后仍保留；仅在相关容器移除、操作不再 pending 且不存在引用后才能回收。旧版缺少 manifest 的 pending 操作不自动升级，须保留原候选完成或安全恢复，不能删除记录绕过校验。

独立入口（先静态构建候选，专用镜像与环境要求沿用下节）：

```sh
CGO_ENABLED=0 npm run build:viewer:go
export WEIBO_CHAT_TEST_STATIC_VIEWER_BIN="$PWD/dist/bin/weibogroup-viewer"
node --import tsx --test --test-concurrency=1 contracts/pr3b/docker/cache-lifecycle.test.ts contracts/pr3b/docker/current-receipt.test.ts contracts/pr3b/docker/native-cohort.test.ts contracts/pr3b/docker/publication.test.ts
node --import tsx --test --test-concurrency=1 contracts/pr3b/docker/retirement.test.ts
go test -count=1 ./internal/workerconfig ./internal/viewer ./internal/realtime ./cmd/weibogroup-viewer
```

本轮运行实现为 `b7f21bdbf8c49b0fe5cb1be735c4cc7f24e5c3eb`，bbb9561 只补强并发写者 HTTP 断言；证据在 `/var/tmp/wg-3c-r6`。完整生命周期5/5、退休5/5、私有发布1/1、干净检出选中场景3/3、迟到发布选中场景1/1；3c普通/race各18/18、受影响旧套件87/87通过，首次失败和独立执行批次见 task.md。故障覆盖实际进程终止、文件同步返回错误和引用资源损坏；没有进行真实断电、磁盘控制器失效或生产快照恢复实验，持久保证仍依赖文件系统兑现 fsync/rename。旧控制器队列排空、单主 PG/Redis、应用精确键范围和此前迟到命令边界不变。

---

## 事项 42：完整交接状态机补修（acf29cd 接续）

本节覆盖下方历史版本的对应行为，固定 base 为 `acf29cdb5c35624b00adc908dfd1484485f7193b`，冻结业务仍为 4562a69，阶段回退点仍为 334a6b0。此次统一修复初始化迟到、目标配置探测/执行窗口、容器替换后的操作身份和 BEGIN 等待；没有迁移新的业务入口或开始 3d。固定提交与首次/复跑记录见 task.md。

**初始化也是条件更新。** 调用方用一次 MGET 观察 master 与检查点的原值，初始化 Lua 先比较这对原值，只有完全一致才创建或恢复退休。迟到初始化不能根据执行时的新状态把已经完成的交接重新变为 retiring。原生新 cohort 取得独占资格后也以观察值 CAS 建立新代际，再降为共享租约；同 cohort 的其他写者只加入现有代际。该做法让正常原生恢复也改变旧控制命令赖以生效的状态。

**探测结果绑定实际执行。** 原生、候选守卫和冻结 TS 都核对实际 PG 的服务器/库/角色/schema/表身份，以及 Redis 实例 run_id 和连接所选 DB；开放旧 TS 前不再丢弃 PG 探测结果。一次加载观察到的配置文档被保存为私有只读快照：Go 复用同一配置解析结果，TS 捕获冻结 loader 真正读取的原字节和格式。Compose 已解析环境、镜像与启动向量同样固定，实际退休、守卫和旧 TS 都使用批准快照。原配置挂载若在探测后改变，不能重定向它们。

批准目标另存于私有文件。Go 在退休实际 PG 连接上检查身份，Redis 每次新连接的 OnConnect 都核验实例/DB；守卫执行进程也验证批准目标。冻结 TS 使用只适配已核准 bundle 的启动包装：原命令和业务 handler 不变，配置只加载一次，实际 pg.Pool 客户端交给业务前核验；主 Viewer 核验实际配置选中的 Redis。继承 NODE_OPTIONS 的导出 worker 仍可使用核准 PG，不要求它加载 Viewer 的主入口配置。新进程不会仅靠“另一个探针曾成功”获得写入资格。

为了明确处理用户仍在改变原配置的情况，终检也重新读取当前请求配置：分批期间只把 TS 的 PG 切到副本会被拒绝，公开入口不交出错误归档。即使修改恰好发生在该检查之后、实际 TS 启动之前，进程读取的也是批准快照，真实 HTTP 仍指向原库。使用副本中不同账号标签及两库摘要分别验证，不凭连接字符串相似作结论。

**原证明跨容器保留。** 每个项目有持久私有日志，保存原写者最终排空证明、原操作 ID、最近一次排空证明、批准的配置/启动快照及是否已确认 TS 接管。替换守卫带原操作标签；守卫重启，或同目标下恢复受保护原生后再次排空，都不替换未完成操作的原始身份。Redis 检查点关联该操作并保留目标 fence 代际，重跑不会因新容器的 instance 而删除已回填 L1。只有私有 TS 通过健康与启动身份检查、两处公开入口完成终检后，日志才标记 accepted；下一次正常交接才开始新周期。

设置 `WG_HANDBACK_STATE_DIR` 可指定持久目录；默认在当前操作用户的配置目录 `weibogroup-handback/<DOCKER_HOST与项目摘要>`。目录必须 0700，日志原子写入并 fsync；快照可能含配置凭据，不输出到普通日志。必须为每个 Docker daemon/context 与项目使用独立目录，原命令重试要保留它。容器仍会从快照启动，**成功后也不能立即删除快照**；只在相关容器已移除、没有 pending 操作后，才可按明确操作目录归档/回收。不通过删除 journal 或重建相同令牌来“修复”失败。

**BEGIN 的期限独立于整个退休。** 退休在固定连接上使用独立限时 BEGIN，再执行限时表锁、分页与 Redis 批次；不把 BEGIN 的 10 秒 context 作为长事务的总寿命。新增传输层看护先允许 lib/pq 发 CancelRequest，500ms 后仍等不到协议响应就关闭该步骤的连接；步骤结束即解除看护，不会误杀后续步骤。未知 BEGIN 结果也会清理/丢弃连接。文档中的 10 秒是取消触发点，退出还包括有界传输清理和 Docker 收尾，本轮实测约 11.1–11.3 秒。

运行证据包含实际 BEGIN 已执行、响应被扣留（PG 为 idle in transaction）：命令超时，后端和 advisory lease 消失，原命令可重试；另将每次 EVAL 延迟增加到 700ms，使整个 3201 条退休累计超过 30 秒仍成功，证明没有重新引入整库截止。规定的 3201 条/12ms 场景、迟到蓝图、原会话、另一账号及无关应用数据对照仍保留。

### 独立复跑

新用例使用正式 Compose 和 handback.sh，临时 PG/Redis、合成数据与本机提供方。共享夹具在 retirement-fixture/media，测试入口如下（需要已有专用镜像、Go、Node、Docker、ffmpeg、OpenSSL）：

```sh
CGO_ENABLED=0 npm run build:viewer:go
export WEIBO_CHAT_TEST_STATIC_VIEWER_BIN="$PWD/dist/bin/weibogroup-viewer"
node --import tsx --test --test-concurrency=1 contracts/pr3b/docker/retirement.test.ts
# 可分别选择：a delayed initialization / PG changes during /
# BEGIN has / approved snapshots
node --import tsx --test --test-name-pattern='BEGIN has' contracts/pr3b/docker/retirement.test.ts
```

源码发现也补了进程证据：Docker 调用包装器在退休执行和 TS 启动的最后一刻改原挂载，真实操作仍使用核准库；真实 CSV 导出/下载用于核验冻结 worker 兼容性。测试代理仅绑定本机 Docker bridge，源站在 loopback HTTPS；不接触真实微博。新日志在 `/var/tmp/wg-3c-r5`，原评审证据 `/var/tmp/wg-review-acf-KAGbFP` 未修改。

边界：只支持已核准冻结 bundle、固定单主 PG/Redis 拓扑和可读取身份的权限；没有声称对任意重写协议的代理或恶意篡改私有批准目录安全。身份/资源不能确认时保持关闭。旧版本发出的无条件控制脚本无法被新脚本追溯改写，升级前须处理那些旧控制命令；本轮迟到反例验证的是新候选较早调用被延迟后的行为。阶段回退仍须保留新的公开保护层、持久证明及原回执，不能恢复裸旧写口；3d 继续等待评审。

---


## 事项 42：Redis 三方绑定与可恢复批量退休（ed6f0c2 接续）

固定 base 为 `ed6f0c2aa80ad3f90f9289a0c39af824aec23c29`，行为对照仍为冻结 TS 4562a69。实现记录从 `402ed6a` 开始，最终候选为 `af5f370`（运行时代码最后修改在 `08433e0`）；本节覆盖之前只检查候选 Redis、逐键退休和固定整库 30 秒截止的描述。阶段业务回退点仍为 334a6b0，没有修改 SQL 迁移或开始 3d。

### 三个实际配置都要指向同一个缓存

比较项是 Redis `INFO server` 的 `run_id` 和同一实际连接的 `CLIENT INFO` 所选 DB，另外区分显式禁用 Redis。比较不依赖 URL 字符串、密码、DNS 名称或端口转发的表面一致：同实例别名和 `/0` 可通过，同实例 DB0/DB1、不同实例同 DB 都拒绝。

原生进程在启动时保存有效配置与 Redis 身份，控制报告使用该内存配置并核对身份仍一致；修改磁盘文件不能把正在运行的原写者冒充成新配置。候选守卫通过正式检查服务的真实命令、环境、UID、挂载加载配置。冻结 TS 的只读探针在固定 bundle 的实际 `loadConfig` 返回处捕获结果，仍在原 Pool 拦截点阻止迁移/监听/写业务数据，再用其镜像内 Redis 客户端查询所选实例/DB；没有另写一份配置优先级解析器。该适配固定校验 4562a69 bundle SHA-256 `4eef8a3017a37df2493900597f8349e94bc173ff383d1970ec8a849765119360`，其他 bundle 不猜测加载方式。

三方比较在停接前、排空后退休前、以及启动私有 TS 前执行；已启动候选守卫的控制报告也须与原写者一致。首次不一致不执行 stop、不退休任何键，既有会话/写者继续可用；排空期间发生不一致则保持入口关闭，不能启动旧写者。需要 Redis 允许只读的 INFO/CLIENT INFO 及既有 CONFIG GET 检查，无法证明身份就拒绝。实例重启/更换或读不到绑定同样不是可忽略的告警。

**旧原生进程没有运行期绑定报告时，不再重读其磁盘配置后猜测。** 交接会在停接前拒绝；先按既有排空约束正常停止旧进程，核退出与持久回执，以同一业务配置原位启动带绑定报告的新原生进程，再执行 handback。回归保留了真实 ad5cc97 Go 的超时蓝图命令：旧进程退出 0、受保护原生原位升级后，才由新流程核对三方并交给冻结 TS，旧命令直到 TS 绿图落定才放行。

### 分页、原子检查点和最终核验

每页最多 128 个精确 PG 缓存键，累计键字节达到 256 KiB 即提前切页；用原主键顺序推进，不把全库键加载进 Go map。每步 SQL/Redis 操作有 10 秒截止，不再给整库退休套一个会使大归档永远重跑的 30 秒总期限。Redis 一次 Lua 批量处理该页，同时推进检查点，已在当前目标 fence 中的键不会被重复删除 L1。

检查点位于本应用 master 的 `:retirement` 伴随键，保存原进程 instance 对应的操作 ID、目标 fence 代际、阶段、游标、计数及尝试 nonce。未完成时 master 为 `retiring:*`，旧媒体入口不获准开放。批次回包丢失后，下一次从已落定的检查点继续；每次尝试使用新 nonce，旧尝试的迟到脚本不能因为游标再次相同而重新生效。完成回复丢失也可恢复：保留目标 fence 代际，以新的临时退休令牌重新核验，不重复清掉已封存后回填的有效缓存。

Go 写者的进程/事务租约保留；每次退休尝试另外取得 `proxy_cache` 的 SHARE 表锁，暂时阻塞 collector 头像预取等 PG-only 缓存写入，不锁其他业务表。恢复游标之后始终再从头核验一遍稳定的当前归档，覆盖中断期间移到游标之前的新键；核验阶段若中断，下一次重新完整核验。全部当前键确认后，才原子发布 legacy master 和完成标记。未来新键仍由既有旧入口逐键封存保护。

`docker/handback.sh` 现在可直接恢复同一组**已正常退出的原容器**：保留 final drain proof，重新验证 PG、Redis 三方绑定、资源、未结算数和原容器状态，再以同一操作 ID 续跑。无需先重启原生、降延迟或手工重置单个键。若选择恢复原生服务，其新 instance/代际会使旧检查点失去资格；之后的交接按新操作安全开始。Redis 实例/PG 身份变更不能沿用旧证明。保留每个应用的一个 master、一个检查点和历史精确-key fence；完成状态被下一操作覆盖，不按批次累积永久记录，也不扫描账号前缀清理其他应用。

### 复验范围与边界

证据 `/var/tmp/wg-3c-r4`；事项 42 原反例保留在 `/var/tmp/wg-review-ed6-6AmkdD`，没有改写或把原评审控制组当成本轮实绩。新测试核对：六种停接前错配/运行后改文件、排空中 TS 改库、同实例别名和无效 REDIS_URL 环境变量不覆盖文件；前置拒绝时原容器/HTTPS 会话、原 PG 字节及两边缓存数据不变。两实例和 DB0/DB1 都是专用服务，探针只记录身份，不打印连接凭据。

3201 条与每个 EVAL 12ms 的代理条件始终保留。故障注入分别覆盖批次执行前拒绝、批次已提交但回复丢失、最终完成标记已提交但回复丢失；最终核对所有 fence、PG 摘要、同账号另一应用键、旧 TS 实际 GET 和源站调用。另在中断期间把一个未处理键移到游标之前，归档仍为 3201 条，恢复后仍全部封存。正常 fresh 操作及同条件重试都能完成；同配置的蓝→绿迟到写对照、另一账号红图和原生恢复仍保留。

```sh
CGO_ENABLED=0 npm run build:viewer:go
export WEIBO_CHAT_TEST_STATIC_VIEWER_BIN="$PWD/dist/bin/weibogroup-viewer"
# 各选中场景是独立运行，不与全文件计数混合。
WEIBO_HANDOFF_BINDING=1 node --import tsx --test --test-name-pattern='formal handback fences' contracts/pr3b/docker/handback.test.ts
WEIBO_HANDOFF_BULK=1 node --import tsx --test --test-name-pattern='formal handback fences' contracts/pr3b/docker/handback.test.ts
WEIBO_HANDOFF_BULK=1 WEIBO_HANDOFF_LOST_ACK=1 WEIBO_HANDOFF_ARCHIVE_MUTATION=1 node --import tsx --test --test-name-pattern='formal handback fences' contracts/pr3b/docker/handback.test.ts
WEIBO_HANDOFF_BULK=1 WEIBO_HANDOFF_LOST_FINISH=1 node --import tsx --test --test-name-pattern='formal handback fences' contracts/pr3b/docker/handback.test.ts
```

并行隔离项目必须配置不同的正式 handback 子网变量；浏览器干净检出宜单独运行，保留既有偶发注册等待问题的原失败与独立重跑。具体版本、实跑/未跑及计数见 task.md。本轮不宣称多主/负载均衡 Redis、任意未知 TS bundle、跨 Redis 重启沿用旧证明、外部未排空写者、真实生产快照恢复或未知冻结 TS 裸 SET 已获得新保证；这些情况不能绕过正常身份/排空步骤开放旧缓存口。

---


## 交接资源与缓存代际补修（ad5cc97 接续）

本节覆盖下方历史交付中对应的交接行为。固定 base 为 `ad5cc9750f407b0b7a289700441d0fc91a84c171`，冻结旧业务端仍为 `4562a69811a357ccfaeed47022d85ceba522f381`，阶段回退点仍为 `334a6b04846fd13d7e1b17481ac71401f06cd361`；最终实现树 `e868323`，送审 HEAD 在 task.md/交付回执核验。本轮没有迁移新业务入口、改迁移账本或启动 3d。

### 随守卫交付的请求 schema

正式 `compose.viewer-handback.yaml` 现在和 native overlay 一样只读挂载 `WG_VIEWER_DOCS_DIR` 到 `/app/dist/viewer-docs`，并显式指定 `-docs`。`scripts/build-viewer-docs.cjs` 同时生成请求 JSON 和编译进候选 Go 的摘要常量；正常启动与 `-check-resources` 使用同一 JSON/contract 解析函数，要求非空、合法且 SHA-256 与候选一致。不能只放一个能被 JSON.parse 接受的占位文件，也不能用另一版生成资源替代。

`docker/handback.sh` 在任何 stop 之前，以已固定镜像的实际 UID、环境、命令、配置和挂载运行检查容器；该容器不发布端口、没有依赖启动，只将网络地址改为临时地址，避免与正在服务的守卫固定 IP 冲突。检查记录实际 UID、schema SHA 和候选可执行文件 SHA。后者与协调程序自身 `/proc/self/exe` 的固定摘要比较，而不是在排空后重新接受已被替换的宿主文件；排空完成后再检查一次，正常守卫启动仍执行同一校验。资源缺失、权限不符、无效 JSON 或版本不符在预检时返回失败，原 HTTPS 和原生写者继续服务。

干净检出测试自行 `npm ci`、静态构建，从仓库的两个正式 overlay 准备并原地运行仓库的 handback.sh；没有夹具补加 schema 挂载。它分别移走文件、设为不可读、写入无效 JSON 和另一份合法 JSON，核对未进入 draining、原容器/HTTPS 会话继续可用、原生账号 PATCH 仍成功；恢复文件后正常交接，保留会话、旧写者提交和两向恢复。较广的 in-place 用例保留真实 HTTP/PG/文件结果，网络检查采用网络成员关系、IPv4 解析、nginx 配置、实际已建立的守卫 TCP 连接、私有 TS 地址不可达及公开入口的功能响应；不再把 Docker DNS 返回的某个外部 IPv6 AAAA 当成私有写者可达的证据。

### 正常交接中的媒体屏障

新 Go 媒体写者持有应用库/当前 schema 范围的 PG shared advisory lease；每次持久写入事务还取得 shared transaction lock。正式交接在原 HTTP/WS 停接且所有原进程 exit=0 之后、任何旧写者启动之前，运行同一个候选容器的 `-retire-media-generation`。它必须取得 exclusive lock：其他受保护的 Go 媒体写者仍在线或有事务未结束，就拒绝交接，旧刷新口不开放。专用连接失效后，原写者的 lease 检查失败，不可依靠连接池重连悄悄恢复旧资格。兼容 ad5cc97 的未注册旧 Go 仅按正式 Compose 原 writer 的退出证明处理；不能在项目外遗留未升级且未排空的旧媒体写者。

Redis 为该数据库/schema 保存一个随机代际键 `proxy_cache_generation:<sha256(database:schema)>`。Go 的失效与发布 Lua 都先校验自己的代际，再按 xid8 排序同代写入。交接用比较并替换切换到全新的 `legacy:<UUID>`，重复调用、结果未知后的重试都不重新使用旧令牌；恢复原生时再生成新的 `native:<UUID>`。旧版本只认识数字 xid 的命令，由每个原缓存键对应的长字符串 fence 封住，既无法等值发布，也无法用较短数字覆盖 fence。

批量交接只处理本库 `proxy_cache` 中精确列出的键，不使用 FLUSHDB，也不扫描账号前缀去碰同账号 ID 的其他应用数据。没有 PG 记录的首次失效命令也受保护：正式旧入口在通过鉴权和属主/资产校验后、交给 TS 之前，为该次实际缓存键建立当前代际 fence；只在第一次封存时失效 L1，后续热缓存仍按旧端顺序读取。外部归档图片使用既有资产来源解析取得精确键。若 master 代际缺失/改变、lease 不可用或 Redis 屏障无法确认，旧媒体入口返回 `503 MEDIA_HANDOFF_UNCONFIRMED`，不把请求交给 TS；普通会话/其他旧业务不据此伪报下线。裸 overlay 未建立代际时也不能直接开启不受保护的媒体写入。

Redis 必须允许预检读取 `maxmemory-policy` 并保持 `noeviction`，否则交接在停接前失败。当前缓存 JSON 仍为冻结 TS 的 `{ct,d,p}`，缓存值仍是一小时 TTL；代际与 fence 没有 TTL。每个数据库/schema 一个 master，每个实际受保护缓存键一个 fence，没有按代际累积整套键。本轮不自动回收这些永久小元数据：只删 fence 可能让仍在外部中转队列的旧数字命令复活。只有在旧客户端、其凭据/连接和所有可能保存旧命令的转发路径已彻底退役，且所有相关写者都已停止后，才可以按该应用的精确键清理；与其他应用共享 Redis DB 时更不能按账号前缀删键。两个应用若使用相同账号和同 URL，冻结 TS 原键格式本身不能隔离，必须使用不同 Redis DB/实例。

PG 快照恢复也必须先停止所有相关写者，用原数据库/schema 身份执行代际退休并保留 Redis 屏障，再恢复/核对目标并重新开启原生代际；不能把 xid 当作跨恢复的永久版本。改变数据库/schema 名或恢复 Redis 快照时，先封存原命名空间，重建屏障并重新运行正常检查，不能直接清空元数据后开放旧刷新。涉及私有 TS 的再次交接或反向从 TS 恢复 Go 时，先停公共准入、排空守卫和私有 TS，确认 TS 的异步缓存写入已完成，再启动 native overlay；本轮不声称冻结 TS 的未确认裸 Redis SET 已获得 Go Lua fencing，存在未确认 TS 外部队列时不得恢复竞争写者。

### 实际时序、复跑与记录

`contracts/pr3b/docker/handback.test.ts` 新增真实流程：从固定 ad5cc97 构建旧 Go，红图预热两个账号，再让蓝图发布超时（HTTP 503）；正常 handback.sh 等旧进程 exit=0，随后冻结 TS 经正式守卫刷新绿图 200，确认 PG/Redis 后才释放旧蓝图命令并等 Redis 实际回应。最终 PG、Redis、旧 TS GET 均为绿，另一账号仍红；源站总调用四次，恢复原生后的显式刷新成为第五次。重复交接换新代际、丢失代际时拒绝刷新、同账号另一应用的键以及普通无关数据不变均有断言。另一个选择器把迟到操作换成“从未落过 PG/fence 的首次失效”，单独复跑并单独记录。

测试源站只在本机回环 HTTPS 上提供合成 PNG，CONNECT/Redis 中转仅绑定本机 Docker bridge 以供隔离容器访问；没有真实微博外发。转发器必须保持 Node 事件循环可运行，真实 Compose 启停使用异步子进程；同步阻塞造成的探索失败不计入产品结论。provider preload 只代理合成主机，不劫持容器自身 healthcheck。旧 TS 异步写 L1 后，测试等待确认绿色缓存才放行迟到命令，没有用固定 sleep 假定其完成。

```sh
# 先提供专用 WEIBO_CHAT_TEST_DATABASE_URL / WEIBO_CHAT_TEST_REDIS_URL。
CGO_ENABLED=0 npm run build:viewer:go
WEIBO_CHAT_TEST_STATIC_VIEWER_BIN="$PWD/dist/bin/weibogroup-viewer" \
  node --import tsx --test --test-concurrency=1 contracts/pr3b/docker/handback.test.ts
# 单独时序；与全文件实绩分列。
WEIBO_CHAT_TEST_STATIC_VIEWER_BIN="$PWD/dist/bin/weibogroup-viewer" \
  WEIBO_HANDOFF_LATE_CACHE=invalidation node --import tsx --test \
  --test-name-pattern='formal handback fences' contracts/pr3b/docker/handback.test.ts
node --import tsx --test --test-concurrency=1 'contracts/pr3c/*.test.ts'
go build -race -trimpath -o /tmp/viewer-3c-race ./cmd/weibogroup-viewer
WEIBO_CHAT_TEST_VIEWER_BIN=/tmp/viewer-3c-race \
  node --import tsx --test --test-concurrency=1 'contracts/pr3c/*.test.ts'
```

正式 Compose 测试按文件串行运行，避免默认 handback 子网重叠；供应商资源可测试替换，schema/可执行文件/启动命令仍来自正式 overlay。设置 `WEIBO_HANDOFF_EVIDENCE_DIR` 保存干净构建日志。重启清空了早先 `/tmp/wg-3c-r3` 证据；重启后的实绩放在 `/var/tmp/wg-3c-r3`，与此前手工挂载/探索诊断分开，具体版本、全文件与单独复跑计数见 task.md。

回退仍以 334a6b0 为阶段业务回退点，使用当前资源完整且保留屏障的公开守卫承接冻结 TS；不得直接换成缺失 schema 或不识别代际的旧守卫而开放缓存/带键发送。保留回执、队列、缓存和 fence；无法完成介质屏障就保持入口关闭并恢复受保护原生服务。现有本机部署未切流，3d 继续等待本轮原评审放行。

---


## 第二轮独立评审修复（8bb5398 接续）

本节为当前行为，覆盖下面两轮历史记录中的同名部分。固定修复 base 是 `8bb53987f9fd33cfda3543a91afa826309bf3835`，最终实现树是 `a59078332a9ebc1ed265ba218ca0ca152555885d`；旧 TS 对照仍为 `4562a69811a357ccfaeed47022d85ceba522f381`，整批应用回退点仍为 `334a6b04846fd13d7e1b17481ac71401f06cd361`。三个实现提交分别为 `cd56d68`、`9b456e7`、`a590783`，其后只更新说明文档。没有改变原生入口归属（仍为 55 个 method/path）、0090 及此前账本，也没有接管导出执行或开始 3d。

### 发送：重试准入与原消息结果分开处理

公开入口仍以实际转发 URL（包括 base path）判断旧写口，但先按当前会话/token scope、同属主、同键、同操作/载荷摘要读取持久回执。成功时直接返回保存的原 200 响应；`accepted/unknown` 返回 `503 SEND_RESULT_UNKNOWN`，不再次调用提供方；不同载荷 409、外属主 404、只读 token 403。无已受理回执的新键、或确知未发送的键，才返回 `503 LEGACY_KEYED_SEND_UNAVAILABLE` 与 `X-Send-State: not-accepted`。查证失败返回暂不可查的错误，不能把它解释为未投递。守卫复用原请求校验、上传限制和两个并发槽；全旧路由组也需保留生成的 `requests.json`，以相同规则核对摘要。

发件箱保存条目重试前的状态：已有 unknown 的条目不会因本次被拒绝（包括凭据/冲突错误）变成 failed；已有 sent 同样不倒退。已知成功的原响应恢复 sent，并按精确 MID 对账；首次明确未受理的新键仍显示 failed，重试保持原键。本轮没有增加页面重载后恢复发件箱的持久存储；“重启”测试是服务进程重启、浏览器原条目和请求键继续存在。真正 unknown 仍需提供方历史/持久记录对账，不能换键盲发。

`media.test.ts` 的 Chromium 从动态 HTTPS 同源入口正常发送；两条合成消息由提供方接受且 PG 回执已经 succeeded，网关只把成功回包改为 504。浏览器先显示 unknown，再经全旧/混合入口同键重试恢复 sent；另一个真实断连 unknown 在两次切回和原生重启后仍 unknown。两条成功消息总共两次投递、两个合成 collector 回声，后续核对零新增投递；同时核对已有预算、缺 Cookie、归档重放、token scope、属主/载荷冲突、base path、SIGTERM/SIGKILL 和旧端接回。旧二进制反例见 `send-export-red.log`；全旧错误代码确为旧的 `LEGACY_KEYED_SEND_UNAVAILABLE`。前端另有拒绝重试保持 unknown 的直接回归。

### 导出：区分状态快照与持久轨迹

对于冻结 4562a69 的无轨迹 metadata，Go 按上次实际观察到的 `status` 去重，值变化即发帧，不再拿恒定的数组长度 1 当作进度。持续订阅能观察 queued 后的 ready，重复轮询不重复同一状态；没有观察到的 running 不会被猜测或补造。持久轨迹适配仍按轨迹偏移发送完整 queued/running/ready，属主及当前账号归属校验、重连只发当前状态、过期清理保持不变。

`export-progress.test.ts` 用冻结 TS 实际 HTTP 创建 CSV；只在测试进程的文件系统 rename 边界暂缓 queued→running 的原子替换，源码仍来自固定 4562a69，解除 I/O 门闩后使用原 renderer 生成并下载。Go 无需重连即见 queued/ready，两次以上轮询不重复、外属主零帧，下载字节与旧端一致。之后仅向同一旧源码树安装既有 metadata 适配，再核旧/Go 的三个完整阶段、CSV 字节、重连和清理。旧二进制 `export-red.log` 在已看到 queued 后明确等待终态超时；最初尝试用 messages 表锁阻塞 renderer 也阻塞了 WS 读模型，该夹具结果不作为此反例，记录在 `send-export-red.log`。Go 继续只观察可信共享目录，不执行导出。

### 媒体：PG 排序与 Redis 条件发布

刷新按账号+规范 URL 取得 PG 事务 advisory lock，持锁时才分配 `pg_current_xact_id()` 的 xid8 顺序号。Redis Lua 先比较十进制字符串顺序号，在独立 `proxy_cache_fence:<account>:<url>` 更新最新序号并失效旧 `proxy_cache`；成功后提交 PG，发布时仅在序号仍匹配的情况下写原 `{ct,d,p}` 格式与一小时 TTL。事务锁保证跨进程的持久写入顺序，条件发布保证较早的 Redis 命令即使晚到也不能覆盖新值；Lua 用长度/字典序比较，避免浮点数精度问题。被更新版本取代的发布是成功的空操作，HTTP 可以返回该请求自己的图，但最终存储以最后提交者为准。

- 失效未确认：事务回滚并返回 503；迟到失效若落在较新序号之后不再删除新图。
- PG 已提交而发布超时：返回 503，PG 保留已提交图；下一次正常刷新可重试，迟到旧发布不覆盖它。Redis 没有值时旧 TS 仍按原顺序回源 PG。
- fence 不设 TTL，以免任意迟到命令在 fence 到期后复活；每个曾写入的账号/URL 增加一个小的 Redis 元数据键，本轮未实现自动回收。恢复旧 PG 快照、整体清理 fence 或混用旧 Go 发布者时，需要先排空所有写者，再成对清理该环境的 L1/fence 并重新建立缓存；不能在活跃写入时只删除 fence。
- 验证范围是遵守本协议的一个或两个 Go 写者及随后重启的冻结旧 TS 读取。未声称冻结 TS 自身的异步缓存写入已获得 fencing；滚动交接需排空旧缓存写者，不能让未适配 TS/旧 Go 与新 Go 竞争刷新同一键。

`cache-handoff.test.ts` 先由旧 TS 为两个账号缓存红图，Go 蓝图刷新、重启旧端读取，基线仍为三次源站请求；然后以蓝图/绿图控制较早发布迟到，分别运行单进程、双进程、发布超时和失效超时。每种场景恰好两次源站请求，HTTP 分别为 200/200 或 503/200；等待 Redis 对迟到命令真正答复后，原始 PG/Redis 均为绿图，重启旧 TS HTTP 也是绿图，另一账号仍为红图，无额外源站请求。`cache-red.log` 和 `cache-two-red.log` 在固定旧 Go 上分别证明单/双进程会留下旧 Redis 图。测试转发器修正过断连后读取暂停的问题，中止的探索运行 `fixes-green-2.log` 不算全套通过。

### 独立复跑与回退

依赖/隔离要求沿用下文。使用专用 PG16/pgvector、Redis；下面所有命令都针对最终实现源码，普通/race 可串行运行。证据目录为 `/tmp/wg-3c-r2/`，固定二进制为 `viewer-final`、`viewer-final-race`；其构建版本记录在 `binary-final.log`，实现 SHA 记录在 `validated-source.txt`。

```sh
npm run build:viewer:go
node --import tsx --test --test-concurrency=1 'contracts/pr3c/*.test.ts'
go build -race -trimpath -o /tmp/viewer-3c-r2-race ./cmd/weibogroup-viewer
WEIBO_CHAT_TEST_VIEWER_BIN=/tmp/viewer-3c-r2-race node --import tsx --test --test-concurrency=1 'contracts/pr3c/*.test.ts'
# 三个反例均有单文件入口；缓存可单独选择一个乱序/故障场景。
node --import tsx --test contracts/pr3c/media.test.ts
node --import tsx --test contracts/pr3c/export-progress.test.ts
WEIBO_3C_CACHE_CASE=two-process node --import tsx --test contracts/pr3c/cache-handoff.test.ts
# WEIBO_3C_CACHE_CASE 另支持 one-process / publication-timeout / invalidation-timeout。
```

最终实现树的普通/race 3c 各 **18/18**、3b **70/70**、PR2 storage **5/5**、PR3a ports **20/20**、冻结/受影响旧套件 **17/17**、浏览器 E2E **44/44**，均零失败/取消/跳过；Go 目标包普通/race（count=1）和 vet 通过。具体日志和探索失败见 task.md 本轮表；根 typecheck 的三个既有 Promise.withResolvers / ES2023 lib 诊断保留，不把兼容 lib 检查冒充根脚本通过。没有改动现有本机部署、没有真实外发、没有生产容量/长时间 soak 验证。

切回先停新发送/WS/刷新并排空请求、已有 collector/worker 命令，保留 PG 回执和消息/任务记录；公开入口保留本轮回执核对和旧写口拒绝能力，浏览器继续携原键核对。直接换回 8bb5398 会恢复错误的客户端失败判定，直接换回 334a6b0 会失去发送保护；若必须全二进制回退，先停带键写口并完成持久对账，不开放裸旧写口。数据库无需倒迁 0090；缓存写者排空后才能停止 fencing 协议或清理 L1/fence，导出共享 metadata 保留。3d 仍待同一 PR 复核放行。

---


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
