# 历史引用关系修复

```sh
# 默认只审计。报告含私有引用内容，以 0600 权限写入 backups/。
node --import tsx scripts/repair-quote-relations.ts

# 审阅报告后写入，自动先记录修复前后 quote，逐群事务提交。
node --import tsx scripts/repair-quote-relations.ts --apply

# 可限定账号/群组；同一群需要读完整消息以校验引用源。
node --import tsx scripts/repair-quote-relations.ts --account-id ACCOUNT --group-id GROUP

# 回滚某次写入，仅恢复 quote 仍等于该次修复结果的记录。
node --import tsx scripts/repair-quote-relations.ts --rollback backups/quote-relations-TIMESTAMP.jsonl
```

连接默认是本地 PostgreSQL 的 `weibogroup` 数据库，可通过 `WEIBO_CHAT_DB_URL` 覆盖。`--report PATH` 指定新的 JSONL 报告文件，不会覆盖已有文件。

每层引用均限制在同账号、同群、原消息时间之前，只采用唯一、精确的完整正文或可见回复正文匹配。不对重复正文、截断前缀、媒体占位符或无法匹配的引用猜测；报告中的 `unresolved` 是未确定来源的引用节点数，不是消息数。

作者替换须满足额外条件：引用全文等于来源消息正文，而且错误作者等于来源消息自身的内层被引用者。这针对再次引用的已知构造错误。普通昵称不一致可能源于用户改名，会保留；缺失作者可补齐。关联 ID 可由唯一来源补齐或修正。缺失/无效引用树可由正文重新解析。不会修改 `content`、`raw_json` 或向微博发送请求。

写入使用每群独立的可重复读事务及行锁，修复前报告先 fsync，再以旧 quote 比较更新。大型群会短暂阻塞该群既有消息的并发更新，建议低峰运行。单群失败回滚，之前已提交的群保留并可使用报告回滚。脚本不改写采集器解析规则；如果以后重新采集上游仍带错前缀的原文，错误可能再次出现，可再次审计修复。

回滚文件应当仅使用本脚本实际生成的 apply 报告，不要使用编辑过或来自不可信来源的报告。
