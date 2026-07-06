# 历史记录爬虫

两个命令，共用同一个历史回爬入口：

| 脚本 | 命令 | 用途 |
|------|------|------|
| `src/tools/history-crawl.ts` | `npm run history` | **简单版**：自动选取账号和群，从最老消息向更早方向爬取，Ctrl+C 安全退出 |
| `src/tools/history-crawl.ts` | `npm run history:full` | **完整版**：支持自定义账号/群/节奏参数，与下方文档一致 |

## 快速开始（简单版）

```bash
# 查看状态（不实际爬取）
npm run history -- --dry-run

# 开始爬取（每次运行自动续传）
WEIBO_CHAT_DB_URL=postgres://postgres:postgres@127.0.0.1:5432/weibogroup npm run history

# 可见浏览器窗口（调试用）
npm run history -- --headed
```

随时按 **Ctrl+C** 停止。程序会先处理完当前页并保存游标，然后再退出。

## 快速开始（完整版）

```bash
# 第一次运行：先确保已经登录（会打开真实浏览器窗口）
npm run collector:headed -- --once

# 开始爬取（之后每次运行都会自动续传）
npm run history:full -- --account <id-or-label> --group <id-or-name>
```

## 工作原理

1. 使用已保存的登录配置，在无头浏览器中打开微博聊天来源页面，以确保 API 调用所需的会话 Cookie 有效。
2. 调用 `query_messages.json?max_mid=<cursor>`，抓取比当前游标更早的一页消息。
3. 将这一页写入 PostgreSQL，并通过会话游标（`crawl_sessions.session_oldest`）推进续传位置。
4. 在抓取下一页之前随机休眠一段时间。
5. 当 API 返回空页（表示历史已抓完）或你按下 `Ctrl+C` 时停止。

下次运行时，程序会从数据库读取游标，并从上次精确中断的位置继续分页，即使中途发生崩溃或系统重启也不受影响。

## 类人工节奏（简单版默认值）

| 行为 | 默认值 |
|---|---|
| 页与页之间的延迟 | 6–18 秒（随机） |
| 每 N 页一次较长休息 | 大约每 12 页（±4，随机） |
| 休息时长 | 45–120 秒（随机） |

简单版的节奏是在 `src/tools/history-crawl.ts` 顶部硬编码的常量，不能通过命令行调整。如果需要自定义参数，使用完整版。

## 完整版全部参数

```
npm run history:full -- [options]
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
npm run history:full -- --account main --group "茧房建筑师协会"

# 更快一些：适合短时会话（仍然接近人工操作，但更紧凑）
npm run history:full -- --account main --group "茧房建筑师协会" \
    --min-delay 4 --max-delay 10 --rest-min 30 --rest-max 60

# 显式指定群 id
npm run history:full -- --group 4761715839862414
```

## 停止与续传

- **Ctrl+C**（或 `kill <pid>`）：当前页会先处理完，游标会被保存，随后程序干净退出，不会丢数据。
- **重新运行**：程序会从数据库中的 `crawl_sessions.session_oldest` 读取游标，并自动继续爬取。
- **历史已抓完**：当 API 返回空页时，爬虫会打印完成信息并退出。游标会停留在当前已知的最早消息 id。

## 前置条件

1. **先登录**：爬虫会复用 `collector` 的 Playwright 浏览器配置。如果你还没有登录，或者会话已经过期，请运行：

   ```bash
   npm run collector:headed -- --once
   ```

   在弹出的 Chromium 窗口中完成微博登录。浏览器配置会保存到配置中的 `profileDir`，之后所有无头运行都会复用它。

2. **数据库中已有该群**：如果这个群从未被抓取过，请先至少运行一次 collector，以创建对应的群记录：

   ```bash
   npm run collector:once
   ```

3. **Docker 外运行时**：配置文件中的 `databaseUrl` 可能指向容器内主机名（如 `postgres`），从宿主机无法解析。通过环境变量覆盖：

   ```bash
   WEIBO_CHAT_DB_URL=postgres://postgres:postgres@127.0.0.1:5432/weibogroup npm run history
   ```

## 错误处理

| 场景 | 行为 |
|---|---|
| 临时性 API 错误 | 退避重试（15 秒 × 错误次数，最长 90 秒） |
| 连续 5 次错误 | 停止并打印提示；重新运行即可继续 |
| 会话未登录（第一页时发现） | 打印登录说明并退出 |
| 在休眠期间按下 Ctrl+C | 立即中断休眠；保存后退出 |

## 同时运行 collector

**不需要暂停整个 collector 容器，但目标账号不能正被 collector 持有。** history-crawl 会先尝试获取该账号的 `account_leases` 租约；如果 collector 正在驱动同一账号，命令会拒绝运行，避免两个 Chromium 实例同时使用同一登录配置。

- history-crawl 只在拿到账号租约后打开独立的 Chromium 实例
- 写入方向相反：collector 从最新向更早抓取（`max_mid=0`），history-crawl 从最老向更早抓取
- `upsertMessage` 幂等，即使偶有重叠也不会产生重复行

## 数据库

该爬虫会写入与 collector 相同的 PostgreSQL 数据库：

| 表 | 写入内容 |
|---|---|
| `messages` | 规范化后的消息行，以及完整的 `raw_json` |
| `users` | 从 `from_user` 提取出的发送者资料 |
| `message_assets` | 链接、图片、fid 引用、嵌套状态等 |
| `crawl_sessions.session_oldest` | 续传游标（每页更新一次） |

历史爬取过程中**不会**抓取文件元数据（fid/图片 URL），因为那会让每个附件都额外请求一次上传 API。查看器会在真正需要时再懒加载并缓存这些资源 URL。

## 实现

| 文件 | 说明 |
|------|------|
| `src/tools/history-crawl.ts` | 统一入口；通过命令名切换简单版 / 完整版默认行为 |
| `src/tools/history-crawl-core.ts` | 共享的历史回爬实现 |
| `src/weibo/browser.ts` | Chromium 启动 |
| `src/weibo/api.ts` | 微博 API 客户端 |
| `src/weibo/normalizer.ts` | 消息规范化 |
| `src/weibo/persist.ts` | 批量持久化 |
| `src/db/index.ts` | 数据库层 |
