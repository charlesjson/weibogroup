# 代码审查：AI 配置、提示词与执行链路

审查快照：`dfabca92e37f53f2806f99666fb2509008b3088d`。按用户要求审查当前完整代码，
重点为 AI 配置、提示词、检索、工具副作用、任务恢复和权限边界。近期懒猫/OIDC
改动作为补充范围。以下将配置/规范检查与功能规格检查分别记录。

审查阶段没有修改或部署应用行为，没有调用真实模型或发送测试消息。生产环境仅做
不含密钥值的配置读取；所有复现使用模拟网络或独立测试数据库。

## 后续修复状态（2026-10-01）

用户授权修复后，以下六项均已实现并通过针对性回归；下文保留原审查证据。

- S1：密钥复用跳过空值，并同时匹配地址和所选服务商。显式 profileId 也遵守
  服务商限制，避免切换服务商后仍复用旧配置的密钥。
- F1：发送前持久化 claim 约束的写入标记；失败、过期恢复均不自动重放有标记的
  任务。发送确认丢失会立即终止整个工具循环，包括同批次剩余调用。升级迁移会将
  旧版本已开始、尚未结束且可发送的问答任务标为结果不确定，避免恢复时重复发送。
- F2：GPT-4o mini 及日期快照使用 64,000 输入字符与 16,384 输出 token 上限。
  输入值是保守字符预算，其他已有模型预设和显式未知模型配置保持原行为。
- F3：全群历史搜索明确清空日期范围，第二页游标与第一页使用一致的搜索范围。
- F4：合法的预算耗尽响应代表连接探测成功；实际分析仍将输出截断视为失败。
- F5：任务保存 schedule run 的持久身份，并以唯一约束去重；自动恢复复用已完成
  或失败任务。显式手动重试失败摘要时，在同一事务释放旧关联并提交新分析任务。

同时修复 OAuth 路由的 contract 注册、过时的 quote 索引断言，以及临时测试库的
共享扩展初始化问题；README 的搜索分页说明已同步。测试使用专用 PostgreSQL
容器和模拟外部请求，未更新懒猫生产环境。

- 最终 Standards 复核：此前两项后续问题（provider 密钥误选、测试库 URL 回退）
  已关闭，无新增必修问题。
- 最终 Spec 复核：同轮重复发送和失败日报手动重试的后续问题已关闭，无新增必修问题。
- 类型检查、发布构建、迁移元数据检查（67 个迁移）和差异空白检查均通过；
  全量测试 1,029/1,029 通过（154 个测试组，0 失败/跳过/取消，约 348.5 秒）。
  日志：`/tmp/weibogroup-fix-full-tests.log`。

## Standards：配置与规范一致性

### S1 · P2：同地址的空预设会遮蔽已有 API Key

- 位置：`src/viewer/routes/llm-settings.ts:184`（`storedApiKey`）。
- 触发：使用 `custom`、默认 `https://api.openai.com/v1` 和 `LLM_API_KEY`
  初始化配置，尚无活动的命名配置。用户按页面说明留空密钥，尝试保存模型配置、
  获取模型列表或测试连接。
- 原因：代码只按 Base URL 找第一个候选项。排在前面的 `openai` 预设虽然没有
  密钥，也会终止查找，导致后面的 `custom` 密钥无法复用。
- 证据：真实 Fastify 路由配合合成存储对象，GET 显示
  `apiKeyConfigured=true`，随后不带 apiKey 的 POST `/profiles` 返回
  `400 INVALID_LLM_SETTINGS` / `apiKey must not be blank`。没有外部请求或数据库写入。
- 影响：已配置的密钥看起来丢失；用户被迫重复输入，切换模型体验不一致。
- 修复方向：优先匹配明确的 profileId/provider，并跳过没有密钥的候选配置；
  同时保留 Base URL 的匹配限制，避免把密钥发到另一个地址。
- 行为依据：README.md 的 AI 配置说明承诺，留空密钥可复用服务端已有密钥。

## Spec：功能、模型配置与提示词执行

### F1 · P1：整轮自动重试可能重复发送微博消息

- 位置：`src/viewer/services/ai-analysis-runtime.ts:370`；
  `src/viewer/services/ai-send-tool.ts:64`。
- 触发：用户要求 AI 发送文本；发送工具已经成功，但后续模型续接返回 HTTP 500
  或其他会触发软重试的错误。
- 原因：Runtime 把整个 Job 重新排队，没有持久化成功的发送工具结果；重试重新
  执行模型及工具，发送函数没有与 Job 关联的幂等约束。
- 证据：使用真实 Runtime、ConversationAiService 和发送工具，只替换模型和
  微博网络端，第一次得到 `queued / sendCount=1`，重试后得到
  `succeeded / sendCount=2 / runAttempts=2`。
- 影响：用户一次请求可能向真实微博群发送两次相同消息。
- 修复方向：为写操作保存可恢复的执行记录及已确认结果；发生写操作后不能无条件
  重放整个任务。至少应把“已发送但后续失败”作为明确状态处理。
- 复现：`node --import tsx /tmp/weibogroup-review-spec-duplicate-send.cjs`。
- 行为依据：AI 写能力是用户请求的副作用；README.md:308 还声明显式供应商 HTTP
  错误不属于继续等待重试的范围。

### F2 · P1：默认 OpenAI 模型会收到超过其上限的输出预算

- 位置：`src/llm/config.ts:240`；预设列表位于同文件 `:151`。
- 触发：全新安装后使用默认 OpenAI 模型 `gpt-4o-mini`，保留默认预算。
- 原因：默认模型没有进入已识别的预算预设，`resolveEffectiveLlmBudget` 直接采用
  通用上限，实际发送 `max_output_tokens=384000`。
- 证据：调用真实预算解析器及请求序列化器，得到
  `{model:"gpt-4o-mini",max_output_tokens:384000}`。官方模型页列出的最大输出为
  16,384 tokens，context window 为 128,000 tokens。
- 影响：保存密钥或很小的连接测试可以成功，实际分析请求却因参数超限被拒绝。
  此问题尤其影响分发给新用户后的默认体验。
- 修复方向：为默认模型提供正确的模型预算；未知模型采用保守默认值或显式要求
  设置上限。输入字符预算也应避免被误当成模型 token 上限。
- 复现：`node --import tsx /tmp/weibogroup-review-provider-repro.cjs`。
- 官方依据：[GPT-4o mini 模型页](https://developers.openai.com/api/docs/models/gpt-4o-mini)。
- 当前生产活动配置为 DeepSeek V4 Flash；上述默认 OpenAI 失败路径不代表该活动配置
  的请求正在使用 GPT-4o mini。

### F3 · P2：全群历史主题搜索无法翻到第二页

- 位置：`src/viewer/services/ai-search-tool.ts:449`、`:523`。
- 触发：用户询问未指定日期的“群里某个主题”，第一页返回 `nextCursor`，模型继续
  使用相同 query 和该游标。
- 原因：全归档的 `dateRange` 为 `{}`，`{...scope,...dateRange}` 仍保留 Viewer
  所选日期；生成的游标却把日期写成 `null`。解码时两个范围不一致。
- 证据：第一页 `hasMore=true`，第二页报 `cursor does not match this search`，
  后端检索调用次数仍为 1。
- 影响：提示词要求继续取证，但检索实现拒绝后续页，分析遗漏第一页以后的证据。
- 修复方向：构造游标范围时显式覆盖/清空 fromTs 和 toTs，并让查询、编码和解码
  使用同一份规范化范围。
- 复现：`node --import tsx /tmp/weibogroup-review-spec-cursor.cjs`。
- 行为依据：README.md:341–350 的全群归档检索及分页范围规则。

### F4 · P2：连接测试只有 16 个输出 token，容易误报推理模型不可用

- 位置：`src/viewer/routes/llm-settings.ts:327`。
- 触发：测试会先产生推理 token 的 Responses 模型；它在生成可见的 `OK` 前用完
  16-token 预算。
- 原因：连接检查与普通分析共用“截断即失败”的解析逻辑，但测试给出的预算过小。
- 证据：本地供应商模拟正常 HTTP 200、返回合法的
  `status=incomplete / reason=max_output_tokens`；真实连接测试路由返回
  `502 LLM_PROVIDER_OUTPUT_TRUNCATED`，请求中预算确为 16。
- 影响：正确的地址、密钥和模型也可能在管理页显示连接失败。
- 修复方向：使用适合推理模型的探测预算，或区分“连接及鉴权成功”和“生成结果完整”
  两类检查，避免把预算耗尽解释为连接错误。
- 复现：`node --import tsx /tmp/weibogroup-review-provider-repro.cjs`。
- 官方依据：[Reasoning guide](https://developers.openai.com/api/docs/guides/reasoning)
  说明 max_output_tokens 同时包含推理与可见输出，并可能在没有可见输出前耗尽。

### F5 · P2：定时摘要的提交与记账存在重复任务窗口

- 位置：`src/viewer/services/ai-summary-scheduler.ts:107`；
  `src/db/repo/ai-analysis-jobs.ts:181`。
- 触发：AI Job 已提交，但在保存 `run.jobId` 前进程中断；首个 Job 随后完成。
  定时运行记录恢复后再次提交同一天的摘要。
- 原因：Job 提交和 schedule run 绑定分属不同事务，而 Job 去重只匹配 queued/running，
  不会识别已经完成的首个 Job。
- 证据：独立数据库中使用真实 scheduler、submission 和 repository 复现，得到
  `logicalRuns=1 / runAttempts=2 / committedJobs=2`，两个 Job 的摘要日期相同。
- 影响：同日摘要重复计算、重复模型费用，并可能产生重复发布。
- 修复方向：在同一事务中提交并绑定 Job，或以 schedule/run 的持久身份建立唯一
  关联；应在提交事务完成后再启动执行。
- 复现：`/tmp/weibogroup-review-spec-scheduler.cjs`，需设置
  `WEIBO_CHAT_TEST_DATABASE_URL` 指向独立测试库。
- 行为依据：README.md:416–418 的重启恢复不重复摘要保证。

## 提示词与当前配置的补充结论

- 未发现 summary profile 的正文被忽略；提交时快照和运行时应用路径存在。
- 系统提示词将聊天记录、工具结果及中间摘要声明为不可信证据，JSON 包装会转义
  `<`、`>` 和 `&`；这些机制有助于约束指令来源，但写工具仍须依靠执行层的幂等保护。
- `tombkeeper` 特殊关注和中文输出固定在全局策略中，属于现有产品约定，本次不计
  为缺陷。若面向其他群体分发，建议把人物偏好放入可选 Prompt Profile。
- README 的“最多两次搜索”与当前提示词/运行时的继续分页策略已经不一致；代码和
  既有测试明显采用时间/输出预算，因此作为文档更新项，不额外计为功能缺陷。
- 生产配置读取确认：AI 已开启，当前活动配置为
  `deepseek / responses / deepseek-v4-flash`；另有 OpenCode 和 custom 配置，
  三个保存项均有密钥。本次只检查配置存在性，没有向真实供应商发起付费请求。

## 验证结果与测试回归

- `npm run typecheck`：通过。
- `npm run db:check`：通过，65 个迁移。
- 完整单元/集成测试：1,015 项，1,010 通过，5 失败，约 341 秒。
- 其中三个 AuthRepo 并发测试在全新测试库中找不到 `gin_trgm_ops`。原因是测试
  辅助程序在临时 schema 中创建了扩展，第二个 schema 不可见。独立测试库先在
  public 初始化 pg_trgm/vector 后，AuthRepo 的 11 项测试全部通过；未发现这些
  并发断言指向生产认证逻辑失败。
- 两个仍需修正的测试回归：
  - `src/viewer/routes/auth.ts:111` 的新增 OAuth 路由绕过统一 contract 注册层，
    触发 `src/viewer/contracts/contracts.test.ts:56`。这是近期 OIDC 改动引入的
    仓库约定回归，应把路径、schema、wire type 移到 contract 层。
  - `src/weibo/persist.test.ts:400` 仍要求旧索引
    `idx_messages_legacy_quote_text_search`，但迁移 0063 已用
    `idx_messages_legacy_quote_tail_search` 替代。应更新测试，不应据此恢复旧索引。
- 原始日志：`/tmp/weibogroup-review-tests-20261001.log`；认证复查日志：
  `/tmp/weibogroup-review-auth-recheck.log`。这些是本机临时审查文件。

Standards 轴确认 1 项，最高 P2；Spec 轴确认 5 项，最高 P1。以上为本次范围内
已验证的发现，不能据此推断未列出的所有代码路径都没有缺陷。
