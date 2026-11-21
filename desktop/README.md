# WeiboGroup 桌面客户端

Linux x86_64 用户运行发行目录中的 `.AppImage`。在「连接服务器」中填入平时打开聊天网页的网址，随后在服务器登录页输入用户名和密码。使用懒猫入口时，按页面提示完成微服登录。

客户端会记住最近一次连接成功的服务器，并按网址的协议、主机和端口分别保存浏览器会话。会话有效期间，重启后会直接进入网页。右上角可以刷新或切换服务器。聊天、搜索和管理后台均随远端网页更新，后台权限由登录账号决定。

## 从源码运行

在仓库根目录执行：

```sh
npm --prefix desktop ci
npm --prefix desktop start
```

在目标操作系统执行 `npm --prefix desktop run dist`，构建结果位于 `release/desktop/`。Linux 目标为 AppImage，Windows 为 NSIS，macOS 为 DMG。
