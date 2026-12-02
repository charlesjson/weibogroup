# 微博账户扫码与会话

登录入口在管理页的“添加账号”。Viewer 用当前应用用户的 ID 创建、查询和取消 onboarding。Collector 从 PG 领取请求，为这次扫码启动独立的 Go 子进程。二维码以短时图片展示，登录票据、Cookie 和回调地址只在服务端流转。

| 上游信号 | 管理页行为 |
| --- | --- |
| Passport 返回二维码图片和 qrid，检查返回 50114001 | 显示二维码并等待扫码 |
| 50114002 | 提示用微博 App 确认 |
| 50114003、50114004、50114015 或本地 90 秒上限 | 清除二维码，可重新获取 |
| 20000000 并返回登录地址 | 后端访问受限的微博/新浪 HTTPS 来源，再读取聊天身份 |
| 明确要求额外验证 | 提示在微博 App 中完成验证后重试 |

2026-12-02 核对了 Passport 登录页面加载的 login-LnJ2gZQP.js。其二维码组件向同源的 `/sso/v2/qrcode/image` 和 `/sso/v2/qrcode/check` 发 GET，确认后访问返回的地址。Go 客户端匿名请求已取得图片并观察到未扫码状态。真实手机确认后的回调链与额外验证页面仍需人工验收。[微博 Passport](https://passport.weibo.com/sso/signin)

只有 `query_primary_info.json` 返回有效 UID，才在账户租约与应用用户归属检查下提交。账户、Cookie 和 onboarding 成功状态在同一个 PG 事务写入。取消或过期的请求不能安装会话。重扫仍在采集的账号，需先在管理页暂停该账户。

采集子进程恢复 `accounts.cookies_json`，在收到对应 UID 后才访问群。旧格式保留 domain、path、secure、httpOnly、expires 与 sameSite。服务端更新和删除的 Cookie 按请求响应写回，比较旧版本以防覆盖已替换的会话。确认失效后停止采集，管理页提示重新扫码。保留旧 profiles 卷供旧镜像回滚；只有浏览器资料而未保存 Cookie 的账户需要重新扫码。API 版通过扫码登录，手机内的验证由账号本人完成。
