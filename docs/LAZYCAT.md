# WeiboGroup 懒猫微服安装与迁移

此包支持分发给全新用户，也支持导入已有 WeiboGroup 数据。应用 ID 为
`chestnut.app.weibogroup`，入口子域名为 `weibogroup`，最低系统版本为
1.5.0，目前支持 amd64 微服。采集器使用 Google Chrome Stable，因此不
声明 arm64 支持。

`unsupported_platforms` 在实际微服中控制 iOS、Android、Linux 等客户端
操作系统的可用性，不用于填写 Docker CPU 架构。本包未限制这些客户端；
运行镜像仍为 amd64。服务 `command` 按微服规范使用字符串。

## 安装

在微服应用管理中手动安装 `release/weibogroup-1.0.22.lpk`。

| 安装场景 | “先导入已有数据” | 首次使用 |
| --- | --- | --- |
| 全新安装、分发给其他人 | 关闭（默认） | 微服管理员点击“使用懒猫微服账号登录”，自动初始化应用管理员，无需另设应用密码 |
| 导入现有数据库及登录状态 | 开启 | 显示等待导入页面；导入验证后，用原 WeiboGroup 账号完成一次关联 |

全新安装完成初始化后，其他微服用户可以通过懒猫登录创建普通应用账号。
应用原有的关闭注册设置仍然生效。新用户优先使用尚未占用的微服用户名，
重名时生成独立名称，避免接管同名的本地账号。

迁移安装导入后继续保持该选项开启，持久目录中的验证标记控制后续启动。
不要为了启动应用改成全新安装模式，也不要先创建新管理员或微博账号。

通过 CLI 安装历史迁移实例时，可使用单独的
`release/weibogroup-1.0.22-migration.lpk`：其五个业务服务明确设置
`WEIBOGROUP_MIGRATION_MODE=true`，且不包含安装参数表。这样 CLI 升级后
可直接恢复已迁移实例，无需重新填写参数。
通用分发包仍保留全新安装默认值。

## 单点登录

应用配置了 `/auth/lazycat/callback` 回调。微服为每次部署注入 OAuth
客户端 ID 和密钥，应用使用本机 `/sys/oauth` 提供的 OIDC。包中没有固定
OAuth 密钥、数据库密码、用户或历史数据。

登录使用 Authorization Code + PKCE（S256），校验 state、nonce、JWT
签名、issuer、audience、有效期及 authorized party。OAuth 身份通过
`external_identities` 表以 issuer + subject 关联原应用用户。

全新安装只允许经过验证的微服 `ADMIN` 初始化首个管理员；普通微服用户
不能通过密码注册接口抢先初始化。初始化后创建的新用户为普通应用用户，
已有角色由应用管理员管理。迁移模式要求先证明原账号密码，关联过程保留
原用户 ID、角色和数据归属。已禁用的应用账号不能通过 OAuth 重新登录。
切换懒猫账户时也应退出当前 WeiboGroup 会话。

### 授权确认页出现 Database error

若错误出现在微服主域名的 `/sys/oauth/approval` 页面、点击 **Grant access**
之后，先关闭该授权页，返回 WeiboGroup 登录页重新发起懒猫登录，在新授权页
单击一次确认。临时授权链接不能作为长期登录地址，也不要通过浏览器返回或
刷新已失效的授权页继续尝试。

2026-10-02 的现场诊断复现了旧授权页的 HTTP 500；平台容器
`lzc-runtime-dex` 同时记录 `failed to get auth request` / `err="not found"`。
这表明该临时授权请求已经不存在。用户重新发起登录后确认正常。
这些日志不足以进一步区分请求过期、已被处理或平台状态重置，不能仅凭页面的
“Database error”推断 WeiboGroup 的 PostgreSQL 数据损坏。

应用登录入口的 6 次检查均正常跳转，网页就绪检查返回 200。本次无需修改
应用认证逻辑或重新发布 LPK。若新的授权流程也立即失败，应记录发生时间、
域名和路径并检查微服认证服务日志；不要在公开日志或问题报告中附带 URL 的
`req`、`hmac`、`code`、`state` 参数或会话 Cookie。

本地模拟 OIDC 服务已验证登录流程；真实微服的回调和部署变量需要在安装
后联调。网页、管理后台及 `/api/ui/` 保留微服入口认证，没有暴露 TCP 端口。

### 外部 AI 客户端访问

从 1.0.23 起，`application.public_path` 仅放行 `/api/v1/` 和
`/api/docs/json`，让 Harness、MCP 等客户端直接读取 API 契约并调用业务
接口，无需携带懒猫网页登录 Cookie。`/api/v1/` 仍由应用层校验
`Authorization: Bearer <API Token>`：缺失、无效、过期或已撤销的 Token
返回 401；权限不足返回 403。问答客户端使用 `api:read` Token 即可。
网页、`/admin`、`/api/admin/`、`/api/auth/`、`/api/ui/` 和媒体接口未豁免。
官方 `public_path` 只跳过 HTTP 登录，客户端仍须能连通微服虚拟网络。

## 持久数据

| 微服目录 | 容器路径 | 内容 |
| --- | --- | --- |
| `/lzcapp/var/postgres` | `/var/lib/postgresql/data` | PostgreSQL 16 + pgvector 0.8.5 |
| `/lzcapp/var/redis` | `/data` | Redis AOF/RDB，可重建 |
| `/lzcapp/var/config` | `/app/config` | settings.json、运行配置和迁移的服务环境设置 |
| `/lzcapp/var/data` | `/app/data` | 本地数据、采集文件、验证标记 |
| `/lzcapp/var/profiles` | `/app/profiles` | 每个微博账号的 Chrome 登录状态 |
| `/lzcapp/var/logs` | `/app/logs` | 各服务日志 |

配置、数据库和浏览器状态都需要一并迁移。不要直接搬运正在运行的
PostgreSQL 数据目录；使用逻辑备份。Redis 从空缓存重建，不需要复制旧实例。

## 在线备份与恢复演练

在当前项目执行：

```bash
node scripts/lazycat/backup.mjs --output backups/lazycat/rehearsal
```

脚本精确定位本项目的 Compose 容器，使用同一个只读 PostgreSQL snapshot
导出数据库并记录全部业务表的精确行数。它排除 `test_*` 测试 schema，
保留扩展、迁移记录、账号、登录 Cookie、通知规则、任务和消息。配置与
环境中的 API 密钥保存在权限为 0600 的备份文件中，目录权限为 0700。

备份包含 `database.dump`、`settings.json`、`runtime-env.json` 和
`snapshot.json`。最后生成的 snapshot.json 记录行数、扩展版本和 SHA-256。
缺少此文件的备份未完成。在线备份仅用于演练，不能作为零遗漏切换的最终备份。

2026-10-01 的演练成功恢复 503,506 条消息，核对 46 张业务表行数和所有
扩展版本。源业务服务保持运行。演练备份在本机 `backups/lazycat/`，不在
LPK 或镜像中。

编译镜像的浏览器、证书和字体检查通过，迁移等待/网页开放流程通过，
五个业务服务在全新空库中启动通过。认证与构建的 16 个定向测试、类型检查、
迁移元数据检查及懒猫 manifest lint 通过。

## 正式切换（安装并授权访问微服后）

1. 在目标微服安装 LPK，开启“先导入已有数据”，确认页面显示等待导入。
2. 确认目标磁盘空间充足，目标 PostgreSQL 数据库为空，五个业务服务均
   等待导入。确认目标容器 ID；不能按名称模糊匹配所有 postgres 容器。
3. 在源端执行最终导出：

   ```bash
   node scripts/lazycat/backup.mjs --quiesce --include-files \
     --output backups/lazycat/final-cutover
   ```

   这会用 35 秒停止窗口停止源端五个业务服务，保持数据库运行，导出
   数据库及 `/app/data`、实际命名卷中的 `/app/profiles`。源业务服务保持
   停止，避免备份完成后产生未迁移的新消息或重复通知。
4. 使用目标微服的 SSH 授权导入（参数为精确容器 ID）：

   ```bash
   node scripts/lazycat/restore.mjs \
     --backup backups/lazycat/final-cutover \
     --ssh your-lazycat-host \
     --postgres TARGET_POSTGRES_CONTAINER \
     --app TARGET_VIEWER_CONTAINER
   ```

   脚本校验全部校验和，只允许空库，使用 `pg_restore --single-transaction
   --exit-on-error --no-owner --no-acl`，从不使用 `--clean` 覆盖已有库。然后
   验证逐表行数及扩展版本，恢复配置、本地文件、浏览器状态，并恢复 uid
   1000 所需权限。Chrome 的过期 Singleton 和调试端口文件不导入。
5. 脚本只创建 `.viewer-ready`，先开放网页。确认原管理员可登录并关联
   懒猫账号，检查群组、历史消息、附件、规则、AI 配置及消息链接域名。
   浏览器状态的有效性在目标端确认，必要时重新登录对应微博账号。
6. 保持源端业务服务停止，在目标 viewer 容器中创建
   `/app/data/.workers-ready`，再启用采集、匹配和 Telegram/Discord 通知。
   PostgreSQL 中的任务及租约记录完整保留；迁移后按其现有过期和重试机制
   恢复，不批量删除任务或重置发送状态。
7. 检查新消息采集、通知去重、服务健康及 PostgreSQL 持久目录。保留源端
   部署和最终备份，确认稳定后再安排清理。

使用已授权的 lzc-cli 连接时，将 `--ssh your-lazycat-host` 换成 `--lzc`。
导入脚本会通过 `lzc-cli docker -- exec -i` 传输备份。执行前确认
`lzc-cli box default` 是目标微服，容器参数仍使用精确名称或 ID。
本地数据和浏览器归档在传输时用 gzip 压缩，原始备份保持不变。若数据库
事务已成功完成、文件传输尚未完成，可在应用仍处于迁移等待时添加
`--verify-existing-database`；脚本要求所有表数量、逐表行数及扩展版本
与同一备份一致，验证成功后只继续文件恢复。

回滚时先停止目标业务服务，再启动源端原服务；如果目标已产生新数据，
先备份目标并评估差异，不能直接丢弃或把两端同时启动。源端恢复命令：

```bash
docker compose start viewer collector matcher telegram-worker discord-worker
```

## 重建 LPK

当前默认使用本地构建和内嵌运行镜像，直接部署到目标微服：

```bash
lzc-cli project lint
lzc-cli project release -o release/weibogroup-VERSION.lpk
lzc-cli lpk info release/weibogroup-VERSION.lpk
```

`lzc-build.yml` 的 `images.runtime.builder=local` 构建 amd64 多阶段镜像，
五个业务服务引用 `embed:runtime`。CLI 将 OCI 镜像和锁定摘要写入 LPK，
安装包直接发送到目标微服，不上传 Docker Hub 或外部镜像仓库。数据库和
Redis 保留已有的懒猫仓库镜像。生产升级使用无安装参数表的专用包，保留
既有迁移模式、认证环境和持久挂载，仅替换五个业务镜像。

`scripts/lazycat/release.mjs` 保留历史 Docker Hub/懒猫仓库发布流程，执行
前需要明确授权外部镜像上传；它不是当前内嵌镜像的默认发布入口。

运行镜像包含 minify 后的服务器 JavaScript、Vite 构建资源、生产依赖、
证书和 SQL 迁移；没有项目 `src`、前端源码、开发脚本、源码映射或生产
配置。LPK 包含元数据、运行清单、图标及内嵌 OCI 运行镜像，通用包额外
包含安装参数。LPK 在本地生成，可手动安装或用
`lzc-cli app install --apk n <文件路径>` 直接安装到已授权微服，不发布到商店。

应用服务显式设置 `HOME=/home/node`，保证初始化进程降低为 uid 1000 后
Chrome 使用可写的用户目录。镜像验证也覆盖这一 root → node 启动过程。

## 本次正式迁移记录（2026-10-01）

- 目标：`chestnut`，应用地址 `https://weibogroup.chestnut.heiyu.space`。
- 最终备份：`backups/lazycat/final-20261001-1948`，包含 503,550 条消息。
- 数据库导入后，46 张表的行数及扩展版本与同一快照一致。
- 245,221 个文件逐一核对 SHA-256，零差异；报告为备份目录中的
  `target-file-verification.json`。
- 保留 19 个应用用户、2 个微博账号、4 个群组。两个微博账号均通过恢复
  的浏览器状态登录，采集恢复后已观察到新增消息。
- 网页健康检查、登录页面、静态资源及 OIDC 跳转正常，Telegram 心跳正常。
- 源端五个业务服务保持停止，原数据库、卷和最终备份保留用于回滚。

首次使用“懒猫账号登录”时，使用原 WeiboGroup 账号密码完成一次关联。

## 1.0.1 原地升级记录（2026-10-02）

已通过 `lzc-cli` 将 `chestnut` 上的应用升级到 1.0.1（amd64），包含提交
`1ac3ea7` 的 AI 修复。LPK 未发布到商店，原数据库、Redis 镜像与持久目录
保持原配置。运行镜像经检查仅含项目编译产物，没有项目源码、源码映射或私有配置。

- 通用分发包：`release/weibogroup-1.0.1.lpk`，SHA-256：
  `dcb85f06843f1e62f7b1c10ba78963141218b5b6f9b042409e05a60f985d0d48`。
- 本次安装的迁移升级包：`release/weibogroup-1.0.1-migration.lpk`，SHA-256：
  `1b20385a9634d8a109619b5ce99264ab0271c0942ba06fba360aa5f5290bd8aa`。
- Docker Hub：`cqys/weibogroup:1.0.1-lzc-1ac3ea7`。
- 懒猫运行镜像：`registry.lazycat.cloud/u85917247/cqys/weibogroup:21afda8069555afd`。

升级前暂停了五个业务服务并暂存就绪标记，完成数据库导出与完整归档读取校验，
同时备份配置、应用文件和 Chrome 用户目录。备份位置：

- 本机：`backups/lazycat/upgrade-1.0.1-2026-10-01T15-58-42-227Z`，包含数据库、
  配置、校验和、逐表行数及升级核对报告。
- 微服：`/lzcapp/var/upgrade-backups/upgrade-1.0.1-2026-10-01T15-58-42-227Z`，
  包含 `database.dump` 和完整的 `persistent-files.tar.gz`。目录权限为 0700，
  归档文件为 0600。归档中的两个就绪标记带 `.upgrade-1.0.1` 后缀；若进行
  灾难恢复，应在数据验证完成后恢复标记原名，再开放业务。

安装后先保持业务等待，应用 0065/0066 两条迁移并核对 SQL 哈希。
46 张表的记录数量与备份一致（仅迁移记录增加 2 条），保留 503,606 条消息、
19 个应用用户、2 个微博账号、4 个群组、116 个历史 AI 任务与 3 个 AI 配置。
settings.json 和 runtime-env.json 的 SHA-256 不变。

验证后先恢复 Viewer，再恢复后台服务。网页就绪检查和登录页均为 HTTP 200；
OIDC 跳转使用正确回调与 PKCE S256。两个微博账号均为 active，采集器和
Telegram 心跳更新正常，matcher 与 Discord worker 正常启动。采集恢复后已
观察到消息数增加至 503,616。源端 8 个 Compose 容器保持停止，旧数据与备份保留。


## 1.0.2 原地升级记录（2026-10-03）

已将 `chestnut` 的 `chestnut.app.weibogroup` 升级到 1.0.2，运行代码来自
`d996d13`。应用地址仍为 `https://weibogroup.chestnut.heiyu.space`。
本次只更新业务运行镜像，保留 PostgreSQL、Redis 镜像、持久目录和迁移模式，
未发布到应用商店。

- 通用分发包：`release/weibogroup-1.0.2.lpk`，SHA-256：
  `01f3bf949e9c026e2733c7ecafb46fc7331bd735bfbeaef26b15bab0c55da995`。
- 实际安装的迁移升级包：`release/weibogroup-1.0.2-migration.lpk`，SHA-256：
  `8ae304f29e0f1387301ab625a0452e33ac1e3b39350b0205ebc42463e1bb59ac`。
- Docker Hub：`cqys/weibogroup:1.0.2-lzc-d996d13`。
- 懒猫镜像：`registry.lazycat.cloud/u85917247/cqys/weibogroup:271de3f56759771d`。
- 懒猫镜像 digest：
  `sha256:271de3f56759771dcf4c48efebb2dcf367d5341be2572e27c1ee5c79bc44b474`。

发布验证：最终后端 1046 项、前端 124 项测试通过；生产镜像内的编译产物、
字体、证书、Chrome 和 XLSX/PDF worker 验证通过。在隔离网络中恢复上一版
数据库，验证升级后消息和身份关联记录不减少；全新数据库的五个业务服务
也能正常启动。镜像保留编译产物，不包含项目源码、开发依赖或私有配置。

升级前暂停五个业务服务并暂存两个就绪标记，生成并完整读取校验数据库归档。
备份位置：

- 本机：`backups/lazycat/upgrade-1.0.2-2026-10-03T04-40-27-417Z`，包含
  `database.dump`、`config.tar.gz`、`snapshot.json`、升级前后计数与生产验证记录。
- 微服：`/lzcapp/var/upgrade-backups/upgrade-1.0.2-2026-10-03T04-40-27-417Z`，
  包含完整数据库归档、配置归档及应用文件/浏览器状态归档。
- 数据库归档为 748,508,906 字节；本机和微服的 SHA-256 均为
  `58a4eb81691d2881d3246f0721761a8134fa39e2162e2d87b967a31eb802c1ff`。

Chrome 的 `Default/Cache` 读取明显拖慢归档，因此文件归档仅排除了可重建的
`Default/Cache`、`Default/Code Cache`、`Default/GPUCache`、`ShaderCache`、
`GrShaderCache`；保留 Cookie、Local Storage、IndexedDB、Preferences、会话
状态和应用数据。未删除或修改运行中的浏览器缓存。归档目录权限为 0700，
备份文件为 0600。备份中的就绪标记带 `.upgrade-1.0.2` 后缀；恢复时仍需在
验证数据后恢复标记原名。跨设备复制较慢，先验证微服持久备份，再升级并恢复
服务，随后续传本机数据库副本并核对完整校验和，避免为复制延长停机时间。

安装后保持业务等待，手动应用并核对 0067/0068 迁移的 SQL 哈希：新增可见
群消息计数和消息时间/排序索引。原有表记录数不变，保留 504,019 条消息、
19 个应用用户、2 个微博账号、4 个群组；新增群计数与原始可见消息逐群核对
一致。迁移记录增加 2 条，settings.json 和 runtime-env.json 校验和不变。

验证后先恢复 Viewer，再恢复后台业务。健康检查、登录页及静态资源为 HTTP
200；OIDC 跳转使用正确回调和 PKCE S256；未登录导出请求返回 401。
微服中的 XLSX（1001 行）、PDF、ZIP worker 均成功生成产物。两个微博账号
为 active 且心跳恢复，Matcher、Telegram、Discord 正常启动，已观察到消息数
增加到 504,020。网页用户刷新页面即可载入新资源。

## 1.0.3 原地升级记录（2026-10-04）

已将 `chestnut` 的 `chestnut.app.weibogroup` 升级到 1.0.3，运行代码来自
`3ab842d`。版本号现在显示在消息页、管理页和登录页。此次没有数据库迁移，
仍使用原有 PostgreSQL、Redis、持久目录、OIDC 配置和迁移模式。

- 通用分发包：`release/weibogroup-1.0.3.lpk`，SHA-256：
  `63b5f6ac4e4eebe135c5677f0f0d0813a67d1c7e26d060b517c0c01a3c75048f`。
- 实际安装的迁移升级包：`release/weibogroup-1.0.3-migration.lpk`，SHA-256：
  `c6d73fbfc40756a7bd505d65ad5ceaa08ac9653852cd24d2bedebe7d59cae75c`。
  该包不含 `deploy_params.yml`，五个业务服务固定为迁移模式。
- Docker Hub：`cqys/weibogroup:1.0.3-lzc-3ab842d`。
- 懒猫运行镜像：`registry.lazycat.cloud/u85917247/cqys/weibogroup:4990db333b8c9273`，
  digest 为 `sha256:4990db333b8c9273d96531acca9cfb702b79e1ebb9d4ced0bc25024170a698c3`。

升级前测试：后端 1046 项、前端 124 项全部通过，类型检查和构建通过；
生产镜像内的编译文件、字体、证书、XLSX/PDF worker 和 Chrome 检查通过。
LPK 均经 `lzc-cli lpk info` 验证，升级包清单与 1.0.2 除业务镜像外一致。

设备本地备份在 `/lzcapp/var/upgrade-backups/upgrade-1.0.3-2026-10-04`。
`database.dump` 为 763,123,987 字节，SHA-256 为
`f61a8ca5bd5da407a5b69e0d257283f258c9e3037ef3df1f58a09f362bfa96c1`，
已用 `pg_restore -l` 检查；`config.tar.gz` 的 SHA-256 为
`57d7c30bbb21985cef78582f054dbf1b1f3de2fb2fc2502fbd9f32e76b280355`。
备份目录为 0700，备份文件为 0600。
本机副本位于 `backups/lazycat/upgrade-1.0.3-2026-10-04`，数据库和配置归档
与设备端的 SHA-256 均一致。

升级时先暂停五个业务服务并暂存就绪标记。首次生成的升级包仍带安装参数表，
懒猫因此要求重新设置部署参数，实例保持暂停；未恢复业务服务。
移除升级专用包中的安装参数表并重新安装后，`lzc-cli project start --release`
成功启动实例。确认版本为 1.0.3、消息数仍为 504,374、配置文件哈希不变后，
依次恢复 Viewer 和后台服务。健康检查与登录页均返回 200，实际提供的主脚本
包含 `1.0.3`；五个业务容器使用新镜像，PostgreSQL 和 Redis 健康。
随后消息数增长到 504,375，三个 worker 心跳均在 120 秒内更新。

## 1.0.4 微博分享卡片升级记录（2026-10-04）

本次以 `22ae544` 的代码构建 1.0.4，包含微博分享卡片、真实消息中作者博客
链接的识别，以及导出记录日期使用统一格式器的修正。应用已在 `chestnut` 原地
升级，入口仍为 `https://weibogroup.chestnut.heiyu.space`。没有新增数据库迁移。

- 通用分发包：`release/weibogroup-1.0.4-weibo-share.lpk`，SHA-256 为
  `e2cd873cf6e208000abbf9f5500dee5decba3a7d0264333d57593b840c703bbd`。
- 实际安装的迁移升级包：`release/weibogroup-1.0.4-weibo-share-migration.lpk`，
  SHA-256 为 `aa32ebb4c030cecd87188a67075a69ae5a6a46be7baf610820ff5d41724ddb9e`。
- Docker Hub：`cqys/weibogroup:1.0.4-lzc-22ae544`。
- 懒猫镜像：`registry.lazycat.cloud/u85917247/cqys/weibogroup:d32c56a8dfdc6068`，
  digest 为 `sha256:d32c56a8dfdc6068f4dcf07d1c462160f43aaafcf7515598687f1de3d9efa219`。
- 验证记录：`release/weibogroup-1.0.4-weibo-share-deployment.json`。

类型检查、镜像内的编译文件/字体/证书/Chrome/导出 worker 检查通过；前端全量
131 项、最终分享卡片 8 项及管理界面 25 项回归通过。后端全量 1050 项中，
1047 项初次通过；统一日期格式修正和本机构建字体补齐后，覆盖原先三项失败
的 22 项相关检查全部通过。LPK 的 lint 与 info 校验通过，迁移升级包只包含
图标、package 和 manifest，保留迁移模式，不包含安装参数表或私有数据。

升级期间暂停五个业务服务并临时移开就绪标记。安装后核对 504,532 条消息、
19 个应用用户、1 个外部身份、2 个微博账号、4 个群组均未减少，全部运行配置
文件的 SHA-256 保持一致。随后依次恢复 Viewer 和后台服务，网页就绪检查与
登录页返回 200，实际提供的主脚本包含 1.0.4、分享卡片及作者链接处理；OIDC
仍使用 PKCE S256。恢复后台业务后消息数量增至 504,533。

按用户本次要求，未创建数据库或配置备份，并已清理本机 `backups/lazycat/`、
旧的 `backups/weibogroup-20260715-232425.dump`、旧安装配置目录和备份索引，
合计约 7.69 GB；同时清理微服 `/lzcapp/var/upgrade-backups/` 下约 2.7 GiB 的
历史数据库/配置/浏览器状态备份，以及 `/lzcapp/var/data` 中不再被程序读取的
旧 SQLite 副本。当前 PostgreSQL、Redis、运行配置、浏览器登录状态、日志和
就绪标记保留。前文记载的历史备份路径均已清理，不再作为可用的恢复副本。

本次 LPK 使用 `weibo-share` 后缀保留，避免与同一天并行构建的导出重构包混淆。
随后同日的导出重构部署将业务镜像替换为
`registry.lazycat.cloud/u85917247/cqys/weibogroup:325e7c985c9e0b01`；最终再次
核对网页就绪检查为 200，1.0.4 分享卡片及作者链接处理仍存在，运行配置哈希
未改变，消息数量为 504,536，三个采集/通知心跳均在 24 秒内更新。历史备份
目录与旧 SQLite 副本未重新出现，最终检查已补入独立验证记录。


## 1.0.5 长图查看优化（2026-10-04）

已更新 `chestnut` 上的 `chestnut.app.weibogroup`，支持按图片实际宽高查看。
宽高比例达到 2.5 时识别为长图：竖向长图默认按窗口宽度展开并纵向滚动，
横向长图按窗口高度展开并横向滚动。预览显示长图标记；查看器显示像素尺寸，
提供放大、缩小、适应窗口、适应宽度/高度和原始尺寸。关闭后恢复键盘焦点。

- 通用包：`release/weibogroup-1.0.5.lpk`，SHA-256 为
  `f105634f5fd56b2186d5419a64b04a34502da0616d49f020442dbf5641b00115`。
- 实际安装的升级包：`release/weibogroup-1.0.5-migration.lpk`，SHA-256 为
  `90770e76fd48e824b0eb056ee35074c65cf69f488315a0cd99ba8445f43fa5d7`。
- Docker Hub：`cqys/weibogroup:1.0.5-lzc-0a33ac7-long-image`。
- 懒猫镜像：`registry.lazycat.cloud/u85917247/cqys/weibogroup:6bd987aacd053079`。

前端 138 项测试、类型检查、6 项国际化规范检查，以及运行镜像中的字体、
证书、Chrome 和导出 worker 检查通过。桌面和手机长图均验证可读宽度和末尾
滚动；普通图片的缩放、原始比例及关闭后的焦点恢复也已验证。

此次没有数据库迁移，未创建数据库或配置备份。七个运行配置文件的 SHA-256
保持一致；消息数从 504,556 增至 504,557，保留 19 个用户、2 个微博账号和
4 个群组。Viewer 健康检查及新图片查看器静态资源均返回 200。

## 1.0.6 转发微博引用层级修复（2026-10-06）

已原地升级 `chestnut` 上的 `chestnut.app.weibogroup`。转发评论优先显示，
原微博使用独立浅色引用区，并在引用区提供“查看全文”入口。修复附件存储
顺序造成正文倒置的问题，保留转发链的阅读顺序。接口缺失的作者和完整原文
不由前端猜填。

- 通用包：`release/weibogroup-1.0.6.lpk`，SHA-256 为
  `2644380c7d731fc44669f0a13a55947718b7322825582cc8f8e5ae22a8c28b4c`。
- 实际安装的升级包：`release/weibogroup-1.0.6-migration.lpk`，SHA-256 为
  `f3e6334a47dff54d7fcc97dbd632d2cb606493458b1ccb807f0e5ccae6b81342`。
- Docker Hub：`cqys/weibogroup:1.0.6-lzc-175cb45-share-quote`。
- 懒猫运行镜像：`registry.lazycat.cloud/u85917247/cqys/weibogroup:ec98ddf58ffa1fec`。
- 部署记录：`release/weibogroup-1.0.6-deployment.json`。

139 项前端测试、类型检查和运行镜像验证通过。五个业务服务均使用新镜像，
PostgreSQL 和 Redis 健康；实际提供的页面和静态资源返回 200，主脚本包含
1.0.6 和引用区组件。七个运行配置文件的 SHA-256 保持一致，消息数从
504,922 增至 504,923，保留 19 个用户、2 个微博账号和 4 个群组。

遵照用户要求，没有创建数据库或配置备份，没有新增数据库迁移。运行镜像
仅包含编译产物、生产依赖及运行资源，不包含项目源码、开发工具或备份。
持久目录保留现有数据库、Redis、运行配置、浏览器状态、数据和日志；检查
确认没有历史 `upgrade-backups` 目录。升级包相对 1.0.5 仅替换五个业务镜像，
保留数据库/Redis 镜像、挂载、OIDC 和迁移模式。

部署时 CLI 内置私有 DNS 超时，使用仅作用于本次 CLI 进程的解析适配，
采用系统解析器确认的设备地址恢复连接；没有修改系统 DNS 或安装的 CLI。

## 1.0.7 消息类型渲染增强（2026-10-06）

先提交消息类型增强代码 `d70f679`，再将 `chestnut` 上的
`chestnut.app.weibogroup` 原地升级至 1.0.7。支持移动端语音、collection
动图表情卡、位置地址与地图入口、AI 摘要和通用卡片、视频封面和时长、
文件大小及播放失败提示。历史附件在读取时提供有限的展示字段，包含
微博作者、已保存全文、引用层级和各帖子的图片/视频；多条分享分别展示。
完整范围与边界见 [消息渲染覆盖](MESSAGE_RENDERING.md)。

- 通用包：`release/weibogroup-1.0.7.lpk`，SHA-256 为
  `1027f4bd0ff25d6fd034433bda52b138606c13f41191b6c02d962afdb65cbad9`。
- 实际安装的升级包：`release/weibogroup-1.0.7-migration.lpk`，SHA-256 为
  `49c17fbf284f21055b13f0c2596a7644c6c2e0f2dfe661e400b568af5f4b7bd1`。
- Docker Hub：[`cqys/weibogroup:1.0.7-lzc-d70f679-message-types`](https://hub.docker.com/r/cqys/weibogroup/tags?name=1.0.7-lzc-d70f679-message-types)。
- 懒猫运行镜像：`registry.lazycat.cloud/u85917247/cqys/weibogroup:8eb79aea17b46dfd`。
- 验证记录：`release/weibogroup-1.0.7-deployment.json`。

1057 项后端与 144 项前端全量测试通过，最后修改的相关用例也通过；类型
检查、构建、LPK lint/info 及运行镜像验证通过。安装包仅包含元数据、运行
清单和图标；运行镜像没有项目源码、源码映射、开发依赖、私有配置或备份。
升级清单相对 1.0.6 仅替换五个业务镜像，保留 PostgreSQL/Redis 镜像、
持久挂载、OIDC 和迁移模式。

安装后五个业务容器均使用新镜像，数据库和 Redis 健康。实际提供的主脚本
包含 1.0.7 和新增渲染组件，后端包含展示字段处理；页面、健康检查和静态
资源均返回 200，未认证的消息 API 返回 401。七个运行配置文件的 SHA-256
不变，消息数从 505,007 增至 505,009，保留 19 个用户、2 个微博账号和
4 个群组。三个采集/通知心跳为 active，验证时距上次更新均不超过 13 秒；
采集器运行正常且没有容器重启。

遵照用户要求，未创建数据库或配置备份，没有新增数据库迁移或回填。
持久目录保留运行中的数据库、缓存、配置、浏览器状态、数据和日志，
没有历史 `upgrade-backups` 目录。本次镜像上传和设备连接曾短暂中断，
重试及自动重连后完成部署，没有修改系统 DNS 或安装的 CLI。

## 1.0.8 图片重试与微博视频播放（2026-10-06）

已将 `chestnut` 上的 `chestnut.app.weibogroup` 更新至 1.0.8。本次构建
包含基于 `83f6742` 工作区的图片重试及微博视频短链接播放改动，相关代码
和发布文件随后统一提交于 `416cb67`。图片失败后可手动重新加载，显式重试跳过缓存，加载
中防止重复请求。含明确视频标记的微博分享提供播放按钮，点击后使用
账号登录状态解析短链接并在卡片内播放；失败可重试或打开原视频。

- 通用包：`release/weibogroup-1.0.8.lpk`，SHA-256 为
  `8f8bc40b6d343832b517af02f7828659877a49749aa0a496534ff73b6b822396`。
- 实际安装的升级包：`release/weibogroup-1.0.8-migration.lpk`，SHA-256 为
  `e5afb2f34f0cb5fa1192280bcd9931e3f062ab293fe6ade07f7a3f20367b7aa0`。
- Docker Hub：[`cqys/weibogroup:1.0.8-lzc-83f6742-image-video`](https://hub.docker.com/r/cqys/weibogroup/tags?name=1.0.8-lzc-83f6742-image-video)。
- 懒猫运行镜像：`registry.lazycat.cloud/u85917247/cqys/weibogroup:8cf10ee8fb90a2c6`。
- 验证记录：`release/weibogroup-1.0.8-deployment.json`，包含改动源码指纹。

149 项前端测试、38 项媒体相关后端测试、76 项 API 测试、类型检查及构建
通过。使用用户给出的真实视频验证短链接解析、MP4 数据及 Range 206
响应。运行镜像中的编译产物、字体、证书、Chrome 和导出 worker 验证
通过，镜像不包含项目源码、开发依赖、私有配置或备份。LPK lint/info
通过，升级包仅包含图标、package 与 manifest。

升级清单相对 1.0.7 只替换五个业务镜像，保留数据库/Redis 镜像、挂载、
OIDC 和迁移模式。安装后网页、静态资源和健康检查均返回 200，实际主
脚本包含 1.0.8、图片重试和视频播放功能；新视频接口的匿名请求返回
401。五个业务容器正常运行，PostgreSQL 和 Redis 健康，三个采集/通知
心跳为 active，验证时均在 25 秒内更新。

七份运行配置的 SHA-256 不变，保留 505,148 条消息、19 个用户、2 个
微博账号与 4 个群组。没有数据库迁移或回填，没有创建数据库或配置
备份，持久目录中没有历史 `upgrade-backups` 目录。此次在修复 DNS 后
直接通过标准 lzc-cli 连接部署，没有使用进程内 DNS 适配。

## 1.0.9 分享分类与去重修复（2026-10-09）

代码提交为 `416cb67`，已将 `chestnut` 上的 `chestnut.app.weibogroup`
原地更新至 1.0.9。覆盖共用类型码 13 的用户、网页、群组、话题等分享，
修正红包筛选与高亮、资料字段误提取、坐标和媒体类别判断。重复微博附件
优先使用结构化数据和已保存全文，保留原始阅读顺序。图片重载和视频播放
功能一并包含。

- 通用包：`release/weibogroup-1.0.9.lpk`，SHA-256 为
  `741c45c2eee18341c6517b31414d9c7214b44f2e93d50461fc97ba40d35e931f`。
- 实际安装的升级包：`release/weibogroup-1.0.9-migration.lpk`，SHA-256 为
  `cf8c7cb62298c64104eadf842c391171c18183a607a021c98e93c70877d67cc5`。
- 内嵌运行镜像 ID：
  `sha256:6cbdcde996fa50149592b6529125179cb2c771958ca5638069f44a461c1d306f`。
- 部署记录：`release/weibogroup-1.0.9-deployment.json`；验证记录：
  `release/weibogroup-1.0.9-verification.json`。

153 项前端、62 项分类/搜索相关后端和 28 项媒体后端测试通过；类型检查、
构建、运行镜像验证和 LPK lint/info 通过。先前同一后端代码的数据库与 API
集成回归也已通过。运行镜像只包含编译产物、生产依赖和运行资源，不包含
应用源码、开发依赖、生产配置或备份。

本次使用本地构建、完整内嵌运行镜像的 LPK，约 549 MiB，直接传输至目标
微服。Docker Hub 上传因目的地未明确授权被自动审批拒绝；没有向 Docker
Hub 或外部镜像仓库上传应用镜像。两份包使用同一运行镜像，升级包保留
既有迁移模式和认证环境，相对 1.0.8 仅替换五个业务镜像；数据库/Redis
镜像与持久挂载保持不变。

安装后五个业务容器均运行上述镜像且无重启，PostgreSQL 和 Redis 健康。
实际页面、健康检查和静态资源返回 200，匿名视频接口返回 401。七份运行
配置的 SHA-256 不变，消息数从 506,271 增至 506,272，保留 19 个用户、
2 个微博账号和 4 个群组。三个后台心跳均为 active，验证时在 27 秒内更新。
没有新增数据库迁移或回填，没有创建数据库或配置备份；持久目录中没有
历史 `upgrade-backups` 目录。


## 1.0.10 实时采集引用反查修复（2026-10-09）

已将 `chestnut` 上的 `chestnut.app.weibogroup` 原地更新至 1.0.10，
代码提交为 `12f58ad`。新消息中的重复短回复曾触发数百条更早的历史
引用链查找，使实时刷新排队；此次按来源消息时间排除不可能引用它的
更早回复，保留无时间戳消息的 ID 顺序判断和正常历史补采引用解析。
撤回前已采集的正文仍按原有规则保留，未采集到的原文无法从撤回占位恢复。

- 通用包：`release/weibogroup-1.0.10.lpk`，SHA-256 为
  `0ed10f21528a112dd0c93c9f3130dae541662a6ff05c309f077f6f9969bf15f5`。
- 实际安装的升级包：`release/weibogroup-1.0.10-migration.lpk`，SHA-256 为
  `193cf0943ec7ae35f545af2c8adf491f4ed4e02f9fb4e35fa079ea79b7223ecb`。
- 内嵌运行镜像：`sha256:9d048de45d67318ede6f1c439093b0e503a3c39f79dc610bc65d00cd4e605e6a`。
- 发布与验证记录：`release/weibogroup-1.0.10-deployment.json`、
  `release/weibogroup-1.0.10-verification.json`。

68 项相关后端测试和类型检查通过；运行镜像的编译产物、字体、证书、
XLSX/PDF worker 与 Chrome 检查通过。两份 LPK 由 lzc-cli 构建，升级包
没有安装参数表，相对 1.0.9 仅替换五个业务镜像；未上传外部镜像仓库。

线上五个业务容器运行同一新镜像且无重启，PostgreSQL 与 Redis 健康。
应用内部健康检查、页面与静态资源均返回 200，主脚本包含 1.0.10，
编译文件哈希与已验证包一致；外部匿名请求仍由微服网关以 307 跳转登录。
七份运行配置哈希不变，消息从 506,661 条增至
506,707 条，保留 19 个用户、2 个微博账号和 4 个群组。两个账号
恢复实时订阅并观察到新增消息，自动补采已封闭启动缺口。没有新增数据库
迁移或人工回填，没有创建数据库或配置备份。

## 1.0.12 多选导出、AI 面板与搜索优化（2026-10-11）

已将 `chestnut` 上的 `chestnut.app.weibogroup` 更新至 1.0.12，包含消息
右键多选及 CSV/JSON 导出、可调宽度和收起的 AI 面板，以及搜索候选分页与
附件批量查询优化。真实页面验收发现悬浮滚动按钮会遮挡取消多选按钮，
修复后补发 1.0.12；1.0.11 的中间发布记录保留在 `release/`。

- 通用包：`release/weibogroup-1.0.12.lpk`，SHA-256 为
  `869d0dda9741a0122a65637be2f604ff8d48a31d601078e89612c27ddc808777`。
- 实际安装的升级包：`release/weibogroup-1.0.12-migration.lpk`，SHA-256 为
  `a8eb59f5e6e325cd9210161b6048cb709b014bdee3fa3a86ca2a79bd4e115611`。
- 内嵌运行镜像：`sha256:d5440ed53cb48f1073edcb3cf420c31d544c83b4be2c71bed37bc1d9d1e2cd67`。
- 发布、验收及截图：`release/weibogroup-1.0.12-deployment.json`、
  `release/weibogroup-1.0.12-verification.json`、`release/weibogroup-1.0.12-ui.png`。

50 项前端测试、138 项相关后端测试、类型检查和镜像检查通过。包使用
项目现有的本地内嵌镜像流程，升级清单仅替换五个业务镜像，沿用既有迁移
模式、认证环境、数据库/Redis 镜像和持久挂载。运行代码从当前工作区构建，
源码提交基线及未提交状态记录在发布报告中。

线上页面、静态资源与就绪检查返回 200，后台代码摘要与镜像一致，七份
配置摘要保持一致。验收时消息从 507954 条增至 507959 条，保留 19 个
应用用户、2 个微博账号和 4 个群组；三个后台心跳均为 active 且在 30 秒内
更新。实际回车搜索“阿尼亚是安妮亞”复测为 481 ms、250 ms；多选取消的
点击区域、AI 收起/展开及宽度调整在真实页面验证通过。CSV/JSON 文件下载
内容在本地浏览器端到端测试中验证。

## 1.0.13 多发送者 OR 搜索修复（2026-10-12）

已将 `chestnut` 上的 `chestnut.app.weibogroup` 更新至 1.0.13。
`from:tombkeeper OR from:阿尼亚是安妮亞` 的正向 OR 分支现在合并消息键
后分页，避免消息主表的完整 OR 扫描；布尔表达式整体加括号，修复范围
及游标只约束一侧所造成的重复翻页。详见
`docs/bug-2026-10-12-from-or-search-timeout.md`。

- 通用包：`release/weibogroup-1.0.13.lpk`，SHA-256 为
  `b949afcb17cba2076ddce0d755be22dc8f66041271b5fd75a03e52969b09cabd`。
- 实际安装的升级包：`release/weibogroup-1.0.13-migration.lpk`，SHA-256 为
  `158bc9b9f88032ab1425b05cdf72a7fdd4bb4cbd82eca18ba7452c68886dde9b`。
- 内嵌运行镜像：`sha256:aac02e80cb5ec6e7dbf9d387baaff17a403203f5739ba1672f3938bf95b6c6e3`。
- 发布、验收及截图：`release/weibogroup-1.0.13-deployment.json`、
  `release/weibogroup-1.0.13-verification.json`、`release/weibogroup-1.0.13-ui.png`。

141 项相关后端测试、类型检查和运行镜像检查通过。线上只读可重复读事务
核对了新查询与独立完整参考查询的前 121 条消息键及顺序，结果一致。
两份包沿用本地内嵌镜像流程，升级清单只替换五个业务服务的镜像，保留
既有迁移模式、认证环境、数据库/Redis 镜像与持久挂载。

重启后首轮搜索与后台任务曾等待数据库磁盘 I/O，首轮页面请求超时；待
服务恢复后真实回车搜索复测为 233、592 ms，返回两位发送者的消息，向前
翻页显示 200 条不同消息键且首条更早。部署后 SQL 重放为 149、84、83 ms。
页面、静态资源和就绪检查返回 200，五个业务容器运行新镜像且没有重启，
七份运行配置摘要和编译文件摘要核对通过。消息从 508159 条增至 508160
条，保留 19 个用户、2 个微博账号、4 个群组；三个后台心跳为 active 且
在 31 秒内更新。没有新增数据库迁移、人工回填或配置备份。

## 1.0.14 混合搜索、媒体与评分查询优化（2026-10-12）

已将 `chestnut` 上的 `chestnut.app.weibogroup` 更新至 1.0.14，包含混合
AND/OR/NOT 候选筛选、稀疏音频候选和评分资料关联优化。新增覆盖索引、
长昵称/UID 的精确匹配路径和长度表达式统计；避免优化器把空的长值分支
估成大量消息后选择全表扫描。实现和回归见
`docs/bug-2026-10-12-boolean-search-performance.md`。

- 通用包：`release/weibogroup-1.0.14.lpk`，SHA-256 为
  `3a995cda8adb2bdb605c8e3a1e16b1e9c9c3a72d98fa5437599f615c4ae12cad`。
- 升级包：`release/weibogroup-1.0.14-migration.lpk`，SHA-256 为
  `4c3fe827cfbb8d0d9f6e454928ed8ff7de75b62611eefcc8aef1cdba01e82ed8`。
- 内嵌运行镜像：`sha256:ccaf7eb2381d7b0a4944797964e02ac67054c858dc009935b00b459c40673a18`。
- 发布及验收：`release/weibogroup-1.0.14-deployment.json`、
  `release/weibogroup-1.0.14-verification.json`、`release/weibogroup-1.0.14-ui.png`。

159 项相关回归、类型检查和镜像检查通过，涵盖 1286 个组合/分页场景及
长字段写入。11 条线上查询用独立逐行谓词核对返回结果；能完成的原 SQL
另外核对了消息键、顺序和分数。索引先在线 CONCURRENTLY 构建，迁移
0069–0072 接续记录索引和统计，未改写历史消息、用户或业务配置。

页面、静态资源、健康检查均为 200，五个业务容器运行新镜像且无重启。
七份配置摘要不变、编译摘要与包一致，数据库/Redis 镜像和持久挂载不变。
消息从 508402 条增至 508416 条，保留 19 个用户、2 个账号、4 个群组。
后台心跳 active，验收时心跳和成功轮询在 29 秒内更新。

真实页面 AND/NOT、混合 OR、音频及双发送者查询分别为 1578、684、1009、
1866 ms；向前翻页返回 200 条不同消息且首条更早。重建后首轮 Linux AND
及相关性 SQL 在后台恢复期间曾超时；恢复后 11 条 SQL 全部完成，分别
核对采集心跳再结束验收。最终相关性 SQL 为 2543 ms，音频为 6 ms。


## 1.0.15 数据库读取优化（2026-10-22）

已将 `chestnut` 上的 `chestnut.app.weibogroup` 更新至 1.0.15。账号列表
和管理概览汇总事务维护的 `group_message_counts`；matcher 以独立轻量查询
加载启用规则及投递目标，不再每十秒聚合历史命中记录。新增
`idx_messages_visible_mid_order`，用于按账号、群和既有 ID 排序表达式读取
最大/最小消息 ID，保持空时间、超长数字 ID 及非数字 ID 的行为。

上线前保存了 `backups/lazycat/pre-1.0.15-20261022`，包含约 381 MiB 的
数据库逻辑备份、配置归档、校验和及同一只读快照的逐表行数。备份在隔离
PostgreSQL 中完整恢复，核对 48 张表、515,656 条消息及全部扩展版本；
随后演练并发建索引、迁移接续、账号计数、用户隔离和规则结果一致性。
隔离演练容器已删除，备份和旧版 1.0.14 升级包保留。

线上先执行 `CREATE INDEX CONCURRENTLY`，确认索引有效、定义与演练一致，
再安装升级包。迁移 `0073_nappy_monster_badoon.sql` 使用 `IF NOT EXISTS`
接续预建索引；正式迁移时间及 SQL SHA-256 均与包内文件一致。
新索引约 52 MiB，没有改写业务数据。

- 通用包：`release/weibogroup-1.0.15.lpk`，SHA-256 为
  `3c955555b920cbb7bd570cf6e6f6e380c89e5e4450282d78150b849bd556a23b`。
- 实际安装的升级包：`release/weibogroup-1.0.15-migration.lpk`，SHA-256 为
  `21ff1bc6a97aa06dd095a8b889e7203192ff202bc8d783d6fdd1f6112534b0d3`。
- 内嵌运行镜像：`sha256:fc11dfd7bc3ca9b1a5581eccec68a819be45414a550cfb7e5f824ab5f679f6e7`。
- 部署及验收记录：`release/weibogroup-1.0.15-deployment.json`、
  `release/weibogroup-1.0.15-verification.json`、
  `release/weibogroup-1.0.15-query-verification.json`、
  `release/weibogroup-1.0.15-rehearsal.json`。

165 项相关测试、类型检查、迁移校验和镜像运行检查通过。七份配置摘要
保持一致，五个业务容器运行新镜像且无重启，数据库/Redis 镜像和持久挂载
保持一致。页面、静态资源和就绪检查均返回 200；采集和 Telegram 心跳
active，验收时成功轮询距当前不超过 35 秒。消息数从上线前的 515,655
增至 515,664，保留 19 个用户、2 个账号、4 个群组。

重启后的通知补偿扫描曾等待磁盘读取，首轮完整历史核对超过 60 秒超时。
等待扫描结束后串行复验全部通过；实际消息分页也正常。最终账号列表、
管理概览、matcher 规则加载分别为 5.67、2.75、5.55 ms（不含网络往返）。
大群 ID 极值读取一条索引记录；一个只有 37 条消息的小群选择扫描小范围
后排序，约 0.08–0.09 ms，保留优化器的正常选择。

如需回退应用，可使用保留的 `release/weibogroup-1.0.14-migration.lpk`；
本次新增索引兼容旧版查询。回退应用无需覆盖数据库，不应直接恢复旧备份
丢弃上线后采集的新消息。

## 1.0.16 分享链接与图片去重（2026-10-25）

已将 `chestnut` 上的 `chestnut.app.weibogroup` 安装为 1.0.16。微博与文章
分享收拢同一链接对象中的短链接、展开地址和卡片媒体，修复卡片旁边重复
显示完整地址、封面及正文图片的问题。读取历史归档时恢复明确的链接关系，
无需重新采集或新增数据库迁移；附加评论、搜索高亮和独立附件继续显示。

- 通用包：`release/weibogroup-1.0.16.lpk`，SHA-256 为
  `9fdbb081fadf9e3421d7d7051da7bd60a6c94d391432f31d62cb420eb9985e4e`。
- 实际安装的升级包：`release/weibogroup-1.0.16-migration.lpk`，SHA-256 为
  `35b8075145a8a229418b78c0d20ae88f728ce90f489c3d262b359ab8d3d2ed6c`。
- 内嵌运行镜像：`sha256:ad64622c74ba922e2ab0bc0726c2b0b77865893700a5ff5691b8cd6a76b1134d`。
- 部署及验收记录：`release/weibogroup-1.0.16-deployment.json`、
  `release/weibogroup-1.0.16-verification.json`、
  `release/weibogroup-1.0.16-rendering-verification.json`。

47 项相关测试、类型检查及完整构建通过；镜像中的 Chrome、XLSX/PDF
导出和编译产物检查通过。使用截图对应的三条线上归档消息核对，均只显示
一个分享卡片，原短链接收拢，不再重复显示独立地址或图片。

升级清单仅替换五个业务镜像，沿用原有迁移模式、认证环境及持久挂载。
七份配置摘要和数据库迁移记录一致，数据库与 Redis 镜像未变；新页面、
静态资源和就绪检查均为 HTTP 200，19 个用户、2 个账号、4 个群组保留。

升级期间设备磁盘 I/O 压力较高，Chrome 冷启动及首次导航较慢；一次账号
工作线程因证书验证失败由监督器自动重试。两个账号随后恢复登录、实时
连接及轮询，最终成功轮询距验收不超过 35 秒，Telegram 心跳正常。可见
消息从 517,028 增至 517,033，八个应用容器运行，容器重启计数均为零。
旧版 `release/weibogroup-1.0.15-migration.lpk` 保留用于应用回退。

## 1.0.18 群成员头像持久缓存预取（2026-10-30）

已将 `chestnut` 上的 `chestnut.app.weibogroup` 更新至 1.0.18。头像经图片代理
写入 PostgreSQL 永久缓存；头像资源路径变化时强制重新下载并替换缓存。采集器
启动后会立即排队预取账号各群已有成员资料中的头像，并发限制为每个进程 4 个。

- 通用包：`release/weibogroup-1.0.18.lpk`，SHA-256 为
  `396c87f80df99adcea35894eb1fff44c7801cd67d77113fe8c81b44726799ed2`。
- 实际安装的升级包：`release/weibogroup-1.0.18-migration.lpk`，SHA-256 为
  `f3b4b8f9734370a59f5baf55913830351d71a838ea781ff9b1733c584c564440`。
- 内嵌运行镜像：`sha256:748b4ab8a1a5a678f532ec4b8b0702f70dae0dcd7e5b491923554c3f864e72a0`。
- 部署记录：`release/weibogroup-1.0.18-deployment.json`。

类型检查、数据库迁移校验、manifest lint 和生产镜像检查通过。数据库迁移
`0074_condemned_the_fallen` 已应用，`proxy_cache.expires_at` 允许 `NULL`；
没有改变数据库、Redis 镜像或持久挂载。五个业务容器运行新镜像，零次重启；
PostgreSQL、Redis 健康，viewer 内部 readiness 返回 200，微服登录网关返回
预期的 307。保留 19 个应用用户、2 个微博账号和4个群组，消息计数为 519,726。

验收时两个账号已将合计 1,936 个成员头像 URL 加入后台预取队列，数据库中有
超过一千九百张头像已永久缓存，约 13 MiB。少数失效上游头像会记录失败，后续
头像资料刷新或采集器重启时可再次尝试。第二个账号的会话和实时订阅已恢复，
验收时它的首轮轮询仍在进行，最近成功轮询记录较旧。用户要求删除
本次临时数据库备份，备份已删除；未保留配置备份。

## 1.0.19 数据库中断后的匹配恢复（2026-11-02）

修复首次规则读取、事件领取或历史补查遇到数据库断连后 matcher 永久退出的
问题。启动和周期任务共用错误处理；历史补查独立运行，不再阻塞实时匹配。
懒猫初始化进程增加子服务异常退出后的 2–30 秒退避重启，正常停止会取消重试。
详细证据与限制见 [故障记录](bug-2026-11-02-lazycat-matcher-crash.md)。

- 通用包：`release/weibogroup-1.0.19.lpk`，SHA-256：
  `99053df9cb8ef72ee8d7d3314941c0df4d5dfa4820e9329f1ee044b15fcedfb4`。
- 已安装的升级包：`release/weibogroup-1.0.19-migration.lpk`，SHA-256：
  `f261824df43ffc4419befc88197b03e8c5e01d553cd36a64d8b61c958b455f01`。
- 运行镜像：`sha256:fab728a223a7cc02d4419cc1f3e7e3e3e0d6433bd1376d88471b078e545fb286`。
- 回滚包：保留 `release/weibogroup-1.0.18-migration.lpk`。

33 项定向测试、类型检查、迁移元数据与 LPK lint 通过；实际安装包镜像中的
Chrome、XLSX/PDF worker、编译产物检查通过。隔离环境验证了子进程被 SIGKILL
后 2 秒恢复、数据库停启后自动续跑及 SIGTERM 正常退出。

微服安装成功后通过 `lzc-cli project start --release` 恢复实例。五个业务服务
均运行新镜像且容器重启数为零；PostgreSQL、Redis 健康，viewer 内部 readiness
返回 200。matcher 在启动后不到 1 秒完成首次规则刷新，无须等历史补查结束。
验收时仍有 19 个用户、2 个微博账号、4 个群，消息汇总计数 521,861。
本次无数据库结构变更；没有创建新数据库或配置备份。

按用户要求清理本地过期包和构建/测试产物，共 11,581,422,709 字节（约
10.79 GiB）。保留 1.0.18/1.0.19 安装包、历史部署记录、备份和运行数据。

### 同日清理历史测试登录账号

用户确认删除测试数据后，核对并删除 18 个历史测试登录账号（`test`、
`mob*`、`shot*`、`chk*`、`ai*`）及 17 条仅属于这些账号的自助注册审计记录。
这里的账号名单固定为现场核对的 18 条，未按前缀执行批量删除。

删除前逐表检查用户关联列，确认没有微博账号、通知规则、AI 任务、会话或
其他业务资源。事务锁定目标账号，重新检查关联关系，校验删除数，并确认
正式管理员完整记录、微博账号/群数量、消息汇总及懒猫登录关联均未改变，
任何检查失败都会回滚。提交后仅剩正式 `admin` 登录账号；保留 2 个微博账号、
4 个群、521,872 条消息汇总和 1 个懒猫登录关联。此前“19 个用户”是清理前的
历史登录表记录数，不能理解为 19 个实际使用者。


## 2026-11-03：采集延迟与管理页状态修复（1.0.20）

已安装 `release/weibogroup-1.0.20-migration.lpk`，五个业务容器均运行已验证
镜像。引用补链改为持久后台任务，通知补偿改为有界扫描，热门群调度让出
后续群，减少附件空更新。账号管理页增加 15 秒局部刷新及 WebSocket 刷新。

安装包包含迁移 0075。现场验收后另以 `CREATE INDEX CONCURRENTLY` 创建两个
查询索引；定义已保存在可重复应用的迁移 0076，下一次从源码打包部署时会
登记该迁移，现有索引不会重建。18:36 验收时 4 个群最近采集时间均在 6～9 秒内。

详细证据与 RPC 架构结论见 [采集延迟诊断](bug-2026-11-03-ingestion-latency.md)。
保留 `release/weibogroup-1.0.19-migration.lpk` 用于应用回退；旧版不处理新版
补链队列。部署记录为 `release/weibogroup-1.0.20-deployment.json`。

## 1.0.21 补抓调度与分段耗时日志（2026-11-09）

已将 `chestnut` 的 `chestnut.app.weibogroup` 更新至 1.0.21。补抓下一页在
一个任务租约窗口内到期时，同账号资料同步暂时退让，避免在分页等待间隙插入
长资料批次；补抓完成、暂停或长退避后资料任务恢复，取消仍优先。
已经执行的资料批次不会被强行中断，微博请求仍遵守原有限流。

每轮任务记录账号、群、任务 ID、领取序号、调度等待、限流等待、上游响应、
持久化、资料同步及实际下一页间隔。阶段超过 5 秒提前告警，慢维护和慢领取
也能记录。补抓配置栏改为“自动调度”。字段含义和筛选示例见
[日志排查说明](OBSERVABILITY.md)。

- 通用包：`release/weibogroup-1.0.21.lpk`，SHA-256：
  `2cb364042f1afe9adc71bccd705caaf839b1654eabdd09a6939583a3deee4f88`。
- 已安装迁移升级包：`release/weibogroup-1.0.21-migration.lpk`，SHA-256：
  `94100396cdc626ebed4bccfb4dbbb5323952d058046c6c31ffd21fc60293c5d2`。
- 内嵌镜像：`sha256:10db6ee520a4a93d4704086c4b7773ba962cff198ffdb3f65508dd589afe8662`。
- 回滚包：`release/weibogroup-1.0.20-migration.lpk`。
- 本机验收记录：`release/weibogroup-1.0.21-deployment.json`。

后端全量 1139 项中首次 1136 项通过；2 项因隔离测试数据库启动时连接中断，
1 项因旧测试只读取专用数据库环境变量而连错本地端口。这 3 项均在环境修正后
复测通过。29 项相关浏览器测试、类型检查、迁移校验、清理工具测试、镜像中的
Chrome/导出检查和隔离新装/迁移启动演练通过。

线上五个业务容器均运行新镜像且无重启，包内编译摘要一致；七份配置摘要、
数据库/Redis 镜像及持久挂载保持一致。迁移 0076 接续已有有效索引，迁移日志
增加一条；保留 1 个用户、2 个微博账号、4 个群，消息汇总由 526089 增至
526101。网页、静态资源和内部代理为 HTTP 200，两个微博账号 active，验收
时最近成功轮询分别为 56 秒和 30 秒。已观察到资料批次 41 秒、维护 26–29 秒
的分段记录及 5 秒提前告警。重启未产生新的补抓缺口，补抓退让行为由回归测试
验证，不能据此声称线上补抓已达到固定耗时。

Telegram 在升级前已 degraded，最近成功轮询约 23 小时前；升级后仍出现
启动探测和命令注册超时，需另行排查网络/代理。本次没有将其报告为健康。

按用户要求清理 2594 个可重建产物文件、1.0.18/1.0.19 的四个旧 LPK 和两张
未引用生成图片，共 2,377,264,356 字节（约 2.21 GiB）。保留 1.0.20/1.0.21
安装包、历史部署证据、备份、配置和全部运行数据；隔离测试容器及临时镜像归档
已移除。本次未创建数据库或配置备份。

## 1.0.22 图片完整预览升级（2026-11-10）

已将 `chestnut` 的 `chestnut.app.weibogroup` 更新至 1.0.22，源码提交为
`aa220b3`。消息图片按原始比例在宽高上限内缩放，长图自动缩窄；微博转发
与引用图片也使用完整预览。长图标签放在图片下方，避免遮挡内容。点击图片
默认适应窗口，仍可切换适应宽度、适应高度和原始尺寸查看细节。

- 通用包：`release/weibogroup-1.0.22.lpk`，SHA-256：
  `b8ad2b39cba0d84021058a358906577faac08011c29d4bc50f82d4e6dbb1c8ee`。
- 已安装迁移升级包：`release/weibogroup-1.0.22-migration.lpk`，SHA-256：
  `8381f2406cb8f50aa8c168bfc3ba3613f280076c8b39f96d2f2adc3d8d9d2b33`。
- 内嵌镜像：`sha256:961976cebf8ad5bf4935b6f8ac0004ebbe8840180fd1dcefbad6e0b7a136dafd`。
- 部署验收记录：`release/weibogroup-1.0.22-deployment.json`。

35 项相关浏览器测试、类型检查、前端构建、清单检查及运行镜像中的 Chrome、
字体、证书和导出检查通过。两个安装包使用同一内嵌镜像，没有向外部仓库上传。
线上版本、三个前端资源的 HTTP 响应和 SHA-256 均核对通过，页面及就绪检查
返回 200。五个业务容器运行新镜像且无重启，七份配置摘要、基础服务镜像及
持久挂载一致，用户、账号、群组和迁移记录数量保持一致。

Telegram 在升级前已 degraded，本次未将其报告为健康。远程 Git SSH
认证失败，本次源码提交及部署记录保存在本地仓库。

### 在线短文本索引升级（1.0.25）

升级含 `0077_short_text_search` 的运行镜像前，执行
`node scripts/lazycat/prepare-short-text-index.mjs`，在目标应用的 PostgreSQL
中以 `CREATE INDEX CONCURRENTLY` 建立 Unicode 双字 GIN 索引并刷新统计。
该步骤只增加函数和索引，不改写消息行。随后应用启动迁移会跳过已有索引，
登记迁移哈希；全新安装仍可直接重放完整迁移链。

线上消息库不要使用 `drizzle-kit push`。用标准源码构建包可完整安装；
复用设备镜像的升级包仅适用于已准备该镜像的目标设备。

### 后台导出供 Harness 复用（1.0.26，2026-11-11）

源码提交 `c4f1861` 已编译并安装至 chestnut，运行镜像为
`sha256:7139c523b8057bb1172756449686c7ade092a1ea0db66c5ccdea32cb79ba1ece`。
升级包为 `release/weibogroup-1.0.26-upgrade.lpk`，线上版本核对为 1.0.26。
七个容器运行且无重启，PostgreSQL/Redis 健康，就绪、登录和首页均返回 200。
配置摘要、持久挂载、前端资源和基础服务镜像与升级前一致；无需数据库迁移。
用户/账号/群/迁移数保持 1/2/4/79，采集中的消息数由 527074 增至 527123。
此处核对的是计数和挂载，没有对全部历史消息做升级前后内容哈希比对。
Telegram 轮询在升级前已 degraded，本次没有将它报告为正常。

后台 UI 与外部 API 共用 ExportService、队列、渲染器及配额；导出创建用
`api:write`，查询/下载用 `api:read`。Harness 插件 0.3.0 已安装至
desktop/web/headless，三个安装位置的编译文件与源码构建一致。
验收会话 `session-9fd0c669-a639-4a0f-b350-5f47f91729d6` 在 tt 群通过原生工具
生成 CSV/XLSX/JSON（各 3 条）及 PDF/ZIP（各 1 条），全部 ready 并下载到原生
附件存储；文件大小和 SHA-256 均核验通过。这是小样本功能验收，未宣称导出
持续负载或大规模媒体渲染压测。完整证据保存在 `release/export-dsh-qa/` 和
`release/weibogroup-1.0.26-deployment.json`。

### 现有关键词监控开放给插件（1.0.27，2026-11-11）

后端提交 `b344e76`、插件实现提交 `6eedd60`。运行镜像为
`sha256:a351fa55a4204dd40379ea762c922c416588e005eaa2b151be8b1043bb095d9e`，
已安装 `release/weibogroup-1.0.27-upgrade.lpk`，线上版本为 1.0.27。
插件 0.4.0 已安装到 desktop/web/headless；发布源码位于
`https://github.com/charlesjson/dsh-weibogroup`，安装引用固定为
`github:charlesjson/dsh-weibogroup#v0.4.0`。已运行的桌面实例需要重启加载新包。

后端 1153 项、插件 16 项测试通过，类型检查、迁移元数据、生产构建和运行镜像内
字体/证书/导出 worker/Chrome 检查通过。线上 35 个 OpenAPI 操作与插件契约一致
（文档版本 1.4.0），31 个 Harness 工具包括附件下载。无需迁移数据库。七个业务/
基础服务容器运行、无重启，PostgreSQL/Redis 健康，就绪、登录和首页返回 200。
配置摘要、持久挂载和基础服务镜像与升级前一致，用户/账号/群/迁移数保持
1/2/4/79，消息计数从 527233 增至 527242；这不是全部历史内容的哈希比对。
原有 Telegram 轮询 degraded 状态仍存在，本次没有宣称修复其上游轮询。

第一次升级误带安装参数表，平台要求重新填写参数，应用未自动启动。初次 DSH
探针因此失败，未创建任何规则。移除升级包内的 `lzc-deploy-params.yml` 后重新
安装，用 `lzc-cli project start` 恢复应用；保持原 manifest 中固定的迁移模式。
目标设备专用升级包保持不含安装参数表，通用分发包保留其原参数配置。

恢复后的 DSH 会话 `session-a59b7e43-da4b-4f6b-9a72-b52cc2560408` 用 11 次原生
调用验证全部 8 个新增操作，零调用错误。在 tt 群创建临时停用规则 7，回读确认
账号/群和 300 秒冷却；修改关键词后路由保留；命中/投递均为 0；最后删除并确认
列表为空。全程未启用测试规则，未测试真实通知发送。证据保存在
`release/monitor-dsh-qa/` 和 `release/weibogroup-1.0.27-deployment.json`。

### 1.0.29 抓取任务、采集状态与通知诊断（2026-11-11）

已部署至 `chestnut` 的 `chestnut.app.weibogroup`。接口实现提交 `5307888`，
重试时间单位修复提交 `6f374d7`。OpenAPI 1.5.0 共49个操作，新增15个操作，
复用后台任务队列、状态转换和统计查询。API结果不含任务载荷、租约/claim、
Bot/代理密钥及原始提供方错误。没有新增数据库迁移或归档删除。

运行镜像为 `sha256:59cba84f8b7207be4083056703f4f8638635e65c627efbcadd29a39084e63577`。
升级包 `release/weibogroup-1.0.29-upgrade.lpk` 的 SHA-256 为
`b987f4cefc45aea2b0f60337c77599836d04b3b24498c806054c7f659c78ecc2`。
目标设备专用包只有图标、manifest 和 package；沿用安装参数，五个业务镜像之外的
服务环境、路由、持久挂载及 PostgreSQL/Redis 镜像保持一致。

后端全量1142项、插件18项测试通过；针对毫秒转Unix秒的修复再次通过5项集成测试，
类型检查、生产构建和镜像内字体/证书/导出worker/Chrome检查通过。
线上8个新只读操作共24次请求（并发2、每项3次）全部成功，观测中位耗时95–149ms，
最大151ms。这是小规模在线复查，不代表持续高负载容量。

真实DSH会话 `session-1644f168-26ac-45e4-8f55-a434170a2d52` 完成17次原生插件调用，
创建测试群 `tt` 的有限页任务1517，验证暂停、恢复、取消，最终状态为canceled、
savedCount=0。没有改动既有任务，未执行长回填、重试或资料同步的线上写入，
这些状态路径由隔离PostgreSQL集成测试验证；未发送提供方测试通知。
缺失时间戳只表示未记录/未知，不能据此断言从未抓取。Telegram命令轮询与推送投递
分别判断，当前目标开关不能证明历史窗口内的配置。轮询器原有degraded状态仍存在，
本次没有把它报告为恢复正常。

Web profile 已从固定GitHub标签安装插件
`github:charlesjson/dsh-weibogroup#v0.5.1`（提交 `51ddf1a`），共45个原生工具。
同时启用官方 `@deepseek-ai/dsh-experimental-schedule-bundle@0.2.0-rc.2`，
Schedule服务、任务页面及时间上下文已通过配置组合和隔离Web启动检查。
未创建实际定时任务，也未开放后台定时日报；定时执行由保持运行的DSH Web宿主负责。

补丁升级前后用户/账号/群/迁移数量保持1/2/4/79，消息计数527839→527841，
两个采集账号均为active且心跳在线；七个容器运行、重启计数0，readiness/login/root
探针均返回200。这里核对的是配置摘要、挂载和计数，未做全部历史消息内容哈希比对。
证据位于 `release/weibogroup-1.0.29-deployment.json`、前后快照、
`release/operations-full-tests.log`、`release/operations-api-pressure.json` 与
`release/operations-dsh-qa/`。

### 1.0.31 搜索、补抓与 OpenAPI 升级验证（2026-11-14）

已将实现提交 `816a99e43c97373910cffa785fe71cbf51f89f57` 部署到 `chestnut`，
包含搜索/采集查询优化、爬虫模块整理及请求生命周期修复。目标实际系统版本从
`/lzcsys/etc/version` 读取为 `v1.6.2+fix.4`，CLI 为 2.0.9。五篇官方核心规范
均从官方 raw 来源校准成功，原文和摘要位于
`release/spec-calibration/lzc-spec-20261114-101817-bji0rqi4/`。官方 build 表未列
`builder`；本机 CLI 实现明确支持 `local`，现有配置经 lint 和实际打包验证。

完整构建前后端及生产依赖，使用全量内嵌镜像 LPK，未上传外部镜像仓库。
运行镜像为 `sha256:a7296b0468d43d48ee55c18913282593ffb28e04d1b7ad6e4580b98f4f8edf19`。
升级包 `release/weibogroup-1.0.31.lpk` 的 SHA-256 为
`ca8958525a8eac487d011c8112abde99e92d5cfae55357cf9dc7e7b6c1a2e809`。
验证镜像与包内镜像的全部 rootfs 层摘要、运行配置一致；编译产物、无源码/映射/
私有配置/开发依赖、证书、XLSX/ZIP worker 和 Chrome 检查通过。

线上验证：

- OpenAPI 1.6.0 发布49个操作；新增搜索元数据开关存在，已删除词云操作不再暴露。
  未认证请求返回401，非法参数返回400。16项定向接口检查通过，另对16种只读操作
  进行54次请求（并发3、每项3轮及前置查询），全部返回预期结果。
- 搜索验证相关度/时间排序、游标翻页无重复、开启/关闭元数据时消息和游标一致。
  重启后首次大群相关度搜索20.649秒、首次用户消息统计17.283秒；相同搜索后续
  请求降至亚秒。此记录不代表冷查询性能已解决，也不代表持续压力容量测试。
- `tt` 群单页任务1527（count=10、pages=1）和限时补抓1528（count=10、最长60秒）
  均由真实 collector 执行至 `succeeded`，结束原因为 `exhausted`、无错误。
  两者 fetchedCount/savedCount 均为0，说明上游未返回更早消息；没有验证新增历史
  消息落库，不能据此宣称全部历史完整。未修改既有任务或发送群消息。
- 五个业务容器均使用上述新镜像，七个服务运行、重启次数0，数据库/Redis健康，
  readiness、login、root 均200；两个微博账号 active 且租约有效，持续轮询正常。
  用户/账号/群/迁移数量保持1/2/4/79，消息统计529643→529646。
- 配置文件哈希、持久挂载、服务命令及 PostgreSQL/Redis 镜像一致。关键环境变量
  仅 OIDC_CLIENT_SECRET 摘要发生变化，配置仍引用平台注入，登录入口返回302至
  `/sys/oauth/auth`。没有执行完整 SSO 回调，也没有做全部历史消息内容哈希比对。
- Telegram 轮询在升级前后均为 degraded，日志有 timeout，未报告为本次新增或已修复。

脱敏证据：`release/weibogroup-1.0.31-deployment.json`、before/after快照、
`preservation-1.0.31.json`、`api-probe-1.0.31.json`、`workflow-*-1.0.31.json`、
`search-repeat-1.0.31.json`。旧镜像仍保留在设备，
`release/weibogroup-1.0.30-rollback.lpk` 可用于原地回退。

### 1.0.32 SQL 修复上线（2026-11-14）

已部署实现提交 `f27697f`，修复搜索发送者分支扫描、日期排名读取放大、队列统计、
过期命令完成状态和单连接池迁移阻塞。实际目标 lzcos `1.6.2+fix.4`、CLI 2.0.9；
五篇官方核心规范重新校准成功，与同日上一份原文一致。来源及摘要见
`release/spec-calibration/lzc-spec-20261114-112241-ftul2jmw/`。

运行镜像：`sha256:66077221432fb30f921b5fe95ebffb4e3fe4be721057181a281d397783dc520e`。
全量内嵌包 `release/weibogroup-1.0.32.lpk`，SHA-256：
`d6dc9ebeb95966cbb758c80ac2cdc7863f92ea8895d8543eec5fe8f6439df10a`。
镜像编译产物、证书、导出 worker、Chrome 及包内层/配置一致性检查通过；无外部
镜像上传。1.0.31 安装包和镜像保留用于回退，新增索引兼容旧版本。

迁移 `0078_sender_stats_range` 成功应用，迁移记录79→80；新索引有效，大小
34,168,832字节。旧 `market_data_settings` 内容摘要一致，没有删除配置表。

- 升级后首轮搜索381ms，后续78/141ms；日期统计首轮131ms，后续128/127ms。
  这是正常升级后的接口实测，没有人为清空 OS/数据库缓存，不作为严格冷启动
  或持续负载基准；索引构建和启动任务也会读取数据库。
- 16项定向检查、54次API探测全部通过；OpenAPI 1.6.0仍为49个操作。搜索排序、
  游标翻页、元数据开关、鉴权及非法输入响应正常，54次探测最大耗时457ms。
- tt 单页任务1529和最长60秒补抓1530均成功结束，原因为 exhausted，抓取/保存0条；
  验证了真实上游调用和终态，未覆盖新增历史消息落库，也不证明归档历史完整。
- 五个业务服务使用新镜像，七个服务运行且重启次数0，数据库/Redis健康；网页
  readiness/login/root均200，两个微博账号active并持续轮询。用户/账号/群数量
  保持1/2/4，消息统计529667→529669。
- 配置文件哈希、服务命令、持久挂载和数据库/Redis镜像保持一致；OIDC注入密钥
  随平台升级变化，登录入口302至授权页。未执行完整SSO回调或历史内容全量哈希。
  Telegram原有degraded状态仍存在。

证据：`release/weibogroup-1.0.32-deployment.json`、前后快照、
`schema-1.0.32-*.json`、`preservation-1.0.32.json`、`first-queries-1.0.32.json`、
`api-probe-1.0.32.json` 和 `workflow-*-1.0.32.json`。
