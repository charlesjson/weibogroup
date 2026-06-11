错误审查报告

🔴 严重错误

1. UserStats.vue:31 — try 没有 catch，导致未处理的 Promise 拒绝

async function load() {
if (!filterAccountId.value) { users.value = []; return; }
loading.value = true;
try {
// ... fetchJson 可能抛出异常 ...
} finally {
loading.value = false; // 没有 catch！拒绝未被捕获
}
}

load() 函数有 try { ... } finally { ... } 但没有 catch。当 API 调用失败（网络错误、500 等），fetchJson 拒绝 promise，该拒绝从 Vue 的 watch 回调中未被处理地传播出去。finally 块将 loading 重置为 false，因此 UI
静默地显示"暂无数据"，好像查询成功但没有结果一样——在没有任何提示的情况下误导用户。

修复： 添加一个 catch 块来设置错误消息，像 WordCloud.vue 和 KeywordAlertForm.vue 的做法一样。

---

🟡 中等严重性

2. KeywordAlertForm.vue:83-84 — 过时的介绍文字引用了不存在的环境变量

需要先设置环境变量 TELEGRAM_BOT_TOKEN 和 TELEGRAM_CHAT_ID。

新系统使用基于数据库的 Telegram 机器人配置（通过 upsertTelegramBot / TelegramConfig.vue）。TELEGRAM_BOT_TOKEN 和 TELEGRAM_CHAT_ID 环境变量在代码库中已经不存在了。用户会错误地认为他们需要设置环境变量，而不是使用管理界面中的
Telegram 配置标签页。

---

3. wordcloud.ts:82 + records.ts:531 — exportMessages 没有 LIMIT，存在 OOM 风险

async exportMessages(opts: { ... }): Promise<Array<...>> {
// 查询所有匹配的消息，没有 .limit()！
const rows = await this.db.select(...).from(messages)...execute();
}

对于高流量群组在较长的日期范围内（例如，一周 50k+ 条消息），这会将所有行加载到内存中，并传递给分词器。存在内存耗尽的风险。应添加一个合理的 LIMIT（例如，10,000），或进行分页。

---

4. collector-service.ts:402 — 误导性的"发射后不管"注释；阻塞了热路径

// 在持久化后检查关键词告警（发射后不管 — 错误在内部记录）
if (result.saved > 0) {
await Promise.all([refreshTelegramConfig(db), refreshKeywordCache(db)]); // 阻塞！
const hits = checkKeywords(messages); // 也是同步的
notifyKeywordHits(group, hits).catch(() => undefined); // 只有这部分是发射后不管
}

注释说"发射后不管"，但代码 await 了两次数据库刷新和 O(n×m) 的关键词扫描 在 火灾后不管部分之前。只有 notifyKeywordHits 调用是真正的发射后不管。这会给每个 persistMessages 调用增加不必要的延迟（在 pollLatest 热路径上每约 5
秒被调用一次）。

---

🟢 低严重性

5. api.ts:488 — 每个请求都动态导入词云模块

const { buildWordCloud } = await import('../../services/wordcloud.js');

这应该在文件顶部进行静态导入。每个词云 API 请求的动态 await import() 会产生不必要的微任务开销。

---

6. collector-service.ts:385 — persistMessages 中未使用的 config 参数

config: AppConfig 被传递给 persistMessages 的 4 个调用点（第 424、450、461、577 行），但在函数体（第 383-412 行）中从未被读取。死参数——如果它永远不被使用，应该移除，以避免给维护者带来错误的依赖印象。
