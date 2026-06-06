# 历史记录爬虫

以较慢的速度按时间倒序遍历单个微博群的聊天历史，每次抓取一页，并加入类似人工操作的随机暂停，以避免触发限流。每抓完一页，向后的游标都会持久化到数据库中，因此每次运行都会从上次停止的位置自动继续。你可以在任何有空的时候运行它；按 `Ctrl+C` 可干净退出。

## 快速开始

```bash
# 第一次运行：先确保已经登录（会打开真实浏览器窗口）
npm run collector:headed -- --once --no-history

# 开始爬取（之后每次运行都会自动续传）
npm run history -- --account <id-or-label> --group <id-or-name>
```

你可以随时按 **Ctrl+C** 停止。程序会先处理完当前页并保存游标，然后再退出。

## 工作原理

1. 使用已保存的登录配置，在无头浏览器中打开微博聊天来源页面，以确保 API 调用所需的会话 Cookie 有效。
2. 调用 `query_messages.json?max_mid=<cursor>`，抓取比当前游标更早的一页消息。
3. 将这一页写入 SQLite，并推进游标（`crawl_state.oldest_mid`）。
4. 在抓取下一页之前随机休眠一段时间。
5. 当 API 返回空页（表示历史已抓完）或你按下 `Ctrl+C` 时停止。

下次运行时，程序会从数据库读取游标，并从上次精确中断的位置继续分页，即使中途发生崩溃或系统重启也不受影响。

## 类人工节奏（默认值）

| 行为 | 默认值 |
|---|---|
| 页与页之间的延迟 | 6–18 秒（随机） |
| 每 N 页一次较长休息 | 大约每 12 页一次（±4，随机） |
| 休息时长 | 45–120 秒（随机） |

这些默认值偏保守。你可以通过下面的参数调快或调慢，但如果低于约 3 秒/页，被临时封禁的风险会明显上升。

## 全部参数

```
npm run history -- [options]
```

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--account <id\|label>` | 第一个已配置账号 | 要使用的账号（配置中的 `id` 或 `label`） |
| `--group <id\|name>` | 第一个群 | 要爬取的群（数据库 id、精确名称或名称子串） |
| `--min-delay <s>` | `6` | 页与页之间的最短秒数 |
| `--max-delay <s>` | `18` | 页与页之间的最长秒数 |
| `--page-size <n>` | 配置中的 `queryCount` | 每次 API 请求抓取的消息数 |
| `--rest-every <n>` | `12` | 两次较长休息之间的平均页数 |
| `--rest-min <s>` | `45` | 单次休息的最短秒数 |
| `--rest-max <s>` | `120` | 单次休息的最长秒数 |

所有 delay/rest 参数在命令行中都以 **秒** 为单位（便于人工理解），在内部会转换为毫秒。

### 示例

```bash
# 默认节奏：适合长时间无人值守运行
npm run history -- --account main --group "茧房建筑师协会"

# 更快一些：适合短时会话（仍然接近人工操作，但更紧凑）
npm run history -- --account main --group "茧房建筑师协会" \
    --min-delay 4 --max-delay 10 --rest-min 30 --rest-max 60

# 显式指定群 id
npm run history -- --group 4761715839862414
```

## 停止与续传

- **Ctrl+C**（或 `kill <pid>`）：当前页会先处理完，游标会被保存，随后程序干净退出，不会丢数据。
- **重新运行**：程序会从数据库中的 `crawl_state.oldest_mid` 读取游标，并自动继续爬取。
- **历史已抓完**：当 API 返回空页时，爬虫会打印完成信息并退出。游标会停留在当前已知的最早消息 id。

## 前置条件

1. **先登录**：爬虫会复用 `collector` 的 Playwright 浏览器配置。如果你还没有登录，或者会话已经过期，请运行：

   ```bash
   npm run collector:headed -- --once --no-history
   ```

   在弹出的 Chromium 窗口中完成微博登录。浏览器配置会保存到配置中的 `profileDir`，之后所有无头运行都会复用它。

2. **数据库中已有该群**：如果这个群从未被抓取过，请先至少运行一次 collector，以创建对应的群记录：

   ```bash
   npm run collector:once
   ```

## 错误处理

| 场景 | 行为 |
|---|---|
| 临时性 API 错误 | 退避重试（15 秒 × 错误次数，最长 90 秒） |
| 连续 5 次错误 | 停止并打印提示；重新运行即可继续 |
| 会话未登录（第一页时发现） | 打印登录说明并退出 |
| 在休眠期间按下 Ctrl+C | 立即中断休眠；保存后退出 |

## 输出

```
═══════════════════════════════════════════════════════
 History crawler
   account : 1234567890
   group   : 茧房建筑师协会 (4761715839862414)
   pacing  : 6–18s/page, rest ~45–120s every ~12 pages
   page    : 20 messages/request
   stop    : press Ctrl+C (finishes current page, then exits)
═══════════════════════════════════════════════════════
[history] resuming from oldest_mid=7412345678901234
[history] page 1: fetched=20 new=20 oldest=7412000000000001 (2024-03-15 08:23:01) · total new=20
[history] page 2: fetched=20 new=20 oldest=7411900000000005 (2024-03-14 22:11:44) · total new=40
[history] taking a break (~73s)…
…
[history] no more messages — history fully crawled for this group.
[history] done — crawled 142 page(s), 2814 new message(s) saved. Cursor at oldest_mid=7400000000000001.
```

## 数据库

该爬虫会写入与 collector 相同的 SQLite 数据库：

| 表 | 写入内容 |
|---|---|
| `messages` | 规范化后的消息行，以及完整的 `raw_json` |
| `users` | 从 `from_user` 提取出的发送者资料 |
| `message_assets` | 链接、图片、fid 引用、嵌套状态等 |
| `crawl_state.oldest_mid` | 续传游标（每页更新一次） |

历史爬取过程中**不会**抓取文件元数据（fid/图片 URL），因为那会让每个附件都额外请求一次上传 API。查看器会在真正需要时再懒加载并缓存这些资源 URL。

## 实现

`src/history-crawler.ts`：独立入口，不依赖 collector service。它与项目其余部分共享数据库层（`src/db.ts`）、API 客户端（`src/weibo-api.ts`）以及消息规范化器（`src/normalizer.ts`）。
