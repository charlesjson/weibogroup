🔴 严重问题

1. ChatDatabase 是 God Object（1645 行）

src/db.ts 包含所有数据访问逻辑——accounts, groups, users, messages, assets, history jobs, crawl sessions, user profiles, group members, proxy cache, search, analytics,
export。这违反单一职责原则，修改任何一个表都可能引入其他功能的回归。应按 aggregate 拆分为独立的 repository：

src/db/
accounts.ts
groups.ts
messages.ts
history-jobs.ts
crawl-sessions.ts
user-profiles.ts
index.ts // ChatDatabase 做薄封装

2. 没有身份认证/授权

viewer 和 admin 的 Web 端完全无鉴权，任何能访问端口的人都可以：

- 阅读所有消息
- 导出任意群聊数据
- 发送消息
- 软删除消息
- 查看所有用户资料

3. Docker 中两个容器共享同一个 SQLite 文件

# docker-compose.yml

volumes: - ./data:/app/data # collector 和 viewer 共享

虽然启用了 WAL 模式，但两个进程同时写入（collector 写消息、viewer 通过 /api/messages/send 写消息）仍有竞争风险。SQLite 的 WAL 写锁是数据库级别的，高频写入场景可能出现 SQLITE_BUSY。建议：要么将 viewer 的写入操作转发给
collector，要么只在 collector 容器中写 SQLite。

---

🟡 中等问题

4. Weibo API 调用代码有两套独立实现

- src/weibo-api.ts：通过 Playwright 的 page.evaluate 在浏览器内 fetch（collector 用）
- src/viewer/services/weibo-client.ts：通过 Node.js 原生 fetch + 存储的 cookies（viewer 用）

同一 API（query_messages, meta_query）的参数构造在两处重复，source: '209678993' 在两处硬编码。viewer 的 syncLatestGroupMessages 和 fetchOlderGroupMessages 跟 collector 的 pollLatest/crawlHistory 逻辑高度重叠。建议抽取共享的 API
层。

5. 独立脚本重复核心逻辑

src/history-crawler.ts 拷贝了 collector-service.ts 中的 gotoWithRetry、minMid/maxMid、消息持久化、历史翻页逻辑。probe-history.ts 也重复了 API URL 构造。这些独立脚本应该调用共享模块而非复制粘贴。

6. Message ID 的类型和比较逻辑分散

BigInt(String(message.id)) 用于排序比较，出现在 collector-service.ts、history-crawler.ts、normalizer.ts、前端 useMessages.ts 四个地方。没有统一的比较函数或 ID 类型。虽然当前都是纯数字 ID，但一旦出现非数字 ID（如
mid_xxx），BigInt 构造就会 throw。

7. 配置文件不安全

// src/config.ts
const legacyGroups = raw.targetGroups?.length ? raw.targetGroups : [{ name: '茧房建筑师协会', id: '4761715839862414' }];

硬编码了真实群名和群 ID。config.example.yaml 是默认回退路径（config.example.yaml），容易误用。建议默认只读 config.yaml，不存在时报错退出。

8. 前端和后端类型定义重复

frontend/src/types.ts 与后端的 db.ts 接口（StoredMessage, HistoryJobRecord, GroupUpdateEvent 等）重复定义。如果后端字段变更，前端类型不会自动同步。可以考虑从 Drizzle schema 生成共享类型，或至少用 src/types.ts 作为单一来源。

---

🟢 轻度问题

9. API 没有输入校验

Fastify 路由接收任意 query parameter，只有 parseSafeInt/parseLimit 做数值清洗，没有结构化的 schema 校验（Fastify 支持 JSON Schema/TypeBox）。/api/messages/send 的 content 没有长度限制。

10. Collector 主循环脆弱

collector-service.ts:runAccountWorker 如果所有 account worker 都崩溃，进程直接退出。虽然有 while (!shouldStop()) 重试循环，但没有 per-account 的崩溃隔离——一个 account 的 browser context 挂掉不会自动重启。

11. 时间戳单位不一致

proxy_cache.expiresAt 在 DB 中是秒（integer），在 CachedAsset 接口中是毫秒，转换在 db.ts 里手动做。容易搞混，建议统一用毫秒或定义 Timestamp branded type。

12. listMessages 的 search 先选后 join

当前实现先 SELECT ... LIMIT N 选消息，再 LEFT JOIN groups/users 做 sender name coalesce。如果 search 匹配率很低，LIMIT N 可能因被 WHERE 过滤而选出极少的行。不过当前有 INITIAL_LIMIT = 120，问题不大。

---

✅ 做得好的地方

- Schema 设计合理：复合主键 (accountId, groupId, messageId)、合适的索引、软删除、WAL 模式
- History Job 系统设计完善：queue → claim → complete 生命周期、catchup job 自动 gap 检测、断点续传
- Realtime 双层设计：Redis subscriber + DB polling fallback，优雅降级
- Asset 缓存双层：Redis L1 + SQLite L2
- Backfill 的 idempotent upsert：ON CONFLICT DO UPDATE 确保重复拉取不丢数据
- 测试覆盖不错：db.test.ts (619 行) + db-admin.test.ts (389 行) 覆盖了核心 DB 操作

---

优先级建议

┌────────┬────────────────────────────────┐
│ 优先级 │ 项目 │
├────────┼────────────────────────────────┤
│ P0 │ 添加认证/授权 │
├────────┼────────────────────────────────┤
│ P1 │ 拆分 ChatDatabase God Object │
├────────┼────────────────────────────────┤
│ P1 │ 处理 Docker 多进程 SQLite 竞争 │
├────────┼────────────────────────────────┤
│ P2 │ 合并两套 Weibo API 客户端 │
├────────┼────────────────────────────────┤
│ P2 │ 提取共享的消息 ID 比较逻辑 │
├────────┼────────────────────────────────┤
│ P2 │ API 输入校验 │
├────────┼────────────────────────────────┤
│ P3 │ 消除独立脚本中的重复代码 │
├────────┼────────────────────────────────┤
│ P3 │ 统一前后端类型定义 │
├────────┼────────────────────────────────┤
│ P3 │ 配置文件去硬编码 │
└────────┴────────────────────────────────┘
