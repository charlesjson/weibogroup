# 消息搜索语法

消息搜索的语法由后端统一解析，适用于 Viewer 消息列表、搜索下拉框、
`GET /api/v1/messages`、隐藏的 `/api/ui/messages`，以及消息时间线接口的
`q` 参数。实现位于 `src/db/utils.ts`；SQL 谓词和语义搜索都使用同一棵表达式树，
避免前后端对“命中”的理解不一致。

## 快速示例

| 目标 | 查询 |
|---|---|
| 直接搜索 | `辅酶` |
| 任一关键词 | `辅酶 OR 养生` 或 `辅酶 \|\| 养生` |
| 同一条消息同时包含两个词 | `辅酶 AND 牌` 或 `辅酶 && 牌` |
| 排除关键词 | `辅酶 NOT 养生` 或 `辅酶 && !养生` |
| 发送者加关键词 | `from:user && 关键字` |
| 两个人的发言 | `from:tombkeeper OR from:阿尼亚是安妮亞` |
| 带空格的发送者 | `from:"Alice Smith"` |
| 消息类型加关键词 | `msgtype:img && 促销` |
| 包含引号的短语 | `"他说\"你好\""` |

查询字符串放入 URL 时仍需按正常规则进行 URL 编码；示例中的 `||` 是逻辑
运算符，不是 URL 编码。

## 词、短语和字段过滤

- 未加引号的普通词是一个文本 atom，按字面子串匹配消息正文、发送者昵称和
  发送者 UID；如果 UID 对应的已抓取用户有昵称，也会匹配该昵称。
- 双引号包裹的是一个完整短语，不会按空格拆词。短语内部只有一种转义：
  `\"` 表示字面量双引号。例如 `"他说\"你好\""` 匹配 `他说"你好"`。
  不支持其它反斜杠转义；未闭合引号或引号与相邻词粘连会返回
  `INVALID_SEARCH`。
- `from:<sender>` 只匹配发送者昵称、UID 和已抓取的用户昵称，不会把
  `from:` 当作正文关键词。值没有空格时可直接写成 `from:user`；值包含空格
  时使用紧凑形式 `from:"Alice Smith"`，不要写成 `from: "Alice Smith"`。
- `msgtype:<type>` 是消息类型过滤器，不是文本关键词。支持的值及别名为：
  `img`/`image`、`video`、`file`、`audio`/`voice`、`link`/`url`、
  `emoticon`/`emoji`、`red_envelope`/`redenvelope`/`hongbao`、
  `system`/`system_notice`、`text`、`recall`。未知类型会返回
  `INVALID_SEARCH`。

字段过滤可以和普通词、短语及逻辑运算混用，例如
`from:user && "关键字"` 或 `msgtype:video OR from:机器人`。

## 逻辑运算和优先级

运算符不区分大小写。推荐使用单词形式，符号形式用于输入更短的查询：

| 语义 | 单词 | 符号 | 说明 |
|---|---|---|---|
| 非 | `NOT` | `!` | 一元运算符，可连续使用，例如 `!!词` |
| 与 | `AND` | `&&` | 两个子表达式都必须命中同一条消息 |
| 或 | `OR` | `\|\|` | 任一子表达式命中即可 |

优先级从高到低为 `NOT`、`AND`、`OR`。括号可以明确分组：

```text
辅酶 OR 养生 AND 牌
(辅酶 OR 养生) AND 牌
```

第一行等价于 `辅酶 OR (养生 AND 牌)`。相邻的两个 operand 之间可以省略
`AND`，空白会产生隐式 AND：

```text
辅酶 牌
from:user "关键字"
```

运算符与 atom 之间可以不加空格（`辅酶&&牌`），但两个短语或短语与普通词
必须用空白、运算符或括号分隔。单独的 `&`、`|`、空词、缺少右括号和缺少
操作数都会被拒绝，而不会扩大成模糊查询。

## 搜索模式约束

- `q` 必须至少包含一个非空白字符，API 最大长度为 500，且不允许控制字符。
- 默认 `searchMode=lexical`、按时间排序。`semantic`/`hybrid` 需要同时传入
  `sort=relevance` 和 `q`；相关性排序只支持降序。
- 语义模型不能安全地表达包含 `OR` 或 `NOT` 的复杂布尔表达式；此类查询会返回
  `search.fallbackReason=complex_expression` 的词法结果。显式 `AND`（包括
  `from:`/`msgtype:` 条件）会保留完整的词法谓词，不会返回漏掉必需条件的行。
  只有未写出运算符的纯文本空格查询可以按向量扩大候选；如果语义模式下也要求
  每个词都必须出现，请显式写成 `AND`/`&&`。首次 Provider/索引故障会显式记录
  fallback，而不会静默改变已发出的语义 cursor。

## 前端高亮规则

接口返回的 `search.highlights` 是原始字段的 UTF-16 字符偏移，字段只有
`content`、`senderName`、`senderUid`；后端不会把 HTML 注入消息正文。
Viewer 使用这些偏移在搜索下拉框和消息正文中渲染 `<mark>`，并保留链接、微博
表情和引用的原有渲染方式。

Viewer 输入时只请求搜索下拉框；按 Enter 后才加载主消息列表的完整搜索页，
避免一次输入同时执行两次昂贵的消息查询。

普通单词、短语和 `from:` 的时间分页会分别截取直接匹配、用户昵称匹配的
候选页，再合并、去重并截取最终页。候选分支使用相同的账号归属、群组、
日期、排序和游标条件。OR 分支先判断各自完整条件，再截取候选页并合并；
AND 和带必要正向条件的 NOT 先生成完整的正向候选键，按时间逐条判断完整
表达式，取满页面后停止。不会提前截断 AND 操作数，避免漏掉较早的交集。
嵌套 NOT 按德摩根律识别必要正向条件；整个表达式受相同的账号、群组、
日期和游标约束。音频编码和音频附件分别找候选，重复附件不会重复消息。

昵称和 UID 候选使用覆盖索引，超过索引长度边界的值仍走完整的字面匹配
路径。正文匹配先物化消息键，避免稀疏查询改为逐条扫描时间线。相关性
排序仍对完整匹配集评分，但先按键读取匹配消息，用户资料只做一次关联；
没有正向文本或发送者词的零分查询按时间分页。消息详情在分页后关联，
附件按账号、群组批量查询。

- AND 表达式只有在整棵 AND 命中时才高亮其正向分支；不完整的 AND 不产生高亮。
- OR 只高亮实际命中的分支；未命中的分支不高亮。
- NOT 分支永远不高亮，包括嵌套 NOT 按德摩根律展开后的负向分支。
- `msgtype:` 只作为过滤条件，`image`、`video` 等类型名称不会被当作正文词高亮。
- `from:` 命中昵称或 UID 时高亮对应发送者字段；如果只有 UID 命中，界面会在
  昵称后附带 UID，避免把命中藏起来。
- 引用正文会把原始消息偏移投影到可见引用节点；无法可靠投影的旧格式只按接口
  返回的 `matchedText` 在当前可见节点中高亮，不会跨引用层误标记。
- 语义命中但没有词法文本命中时，仍可显示结果和摘要，但 `highlights` 可以为空。

相关前端实现：`src/viewer/services/search-presentation.ts`、
`frontend/src/utils/search-highlights.ts`、`frontend/src/viewer/SearchBox.vue` 和
`frontend/src/viewer/MessageItem.vue`。

## 请求认证与故障排查

隐藏的 `/api/ui/messages` 不是匿名接口，必须携带登录后由服务端设置的
`wg_session` HttpOnly Cookie。Viewer 的统一 API 封装会固定使用
`credentials: "include"`；不要在复制请求或手写调用中改成
`credentials: "omit"`，否则服务端会返回 `401 AUTHENTICATION_REQUIRED`，而不会
返回搜索结果。浏览器地址中的主机名也必须一致，例如 `localhost` 和
`127.0.0.1` 会使用不同的 Cookie 存储。

可以先用以下请求区分认证问题和数据库问题（生产 HTTPS 环境按需加 `-k`）：

```bash
curl -k -i -b cookies.txt https://localhost:8443/api/auth/me
curl -k -i -b cookies.txt \
  'https://localhost:8443/api/ui/messages?accountId=<account>&groupId=<group>&q=%E4%BD%A0%E5%A5%BD&limit=120'
curl -k -i https://localhost:8443/health/ready
```

`/api/auth/me` 或消息接口返回 401 表示 Cookie 缺失、过期或主机名不一致；
`/health/ready` 返回 503 表示 Viewer 无法连接 PostgreSQL，搜索 SQL 尚未执行。
Docker 部署中恢复数据库或配置后，需要重新构建并启动 Viewer 以发布最新前端：

```bash
docker compose up -d --build viewer
```

维护多语言 placeholder 时，vue-i18n 会把未转义的 `|` 解释为复数分隔符；因此
文案中展示 `||` 必须写成 `\|\|`。这是 locale 文件内部的转义，用户实际输入的
搜索仍然是 `||`。
