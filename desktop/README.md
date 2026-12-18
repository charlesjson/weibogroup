# WeiboGroup 桌面客户端

Windows、Linux 和 macOS 用户可从 GitHub Releases 下载对应的安装包。Windows x64、ARM64 与 x86 均提供 NSIS 安装器，Linux 提供 AppImage，macOS 提供 DMG。

桌面客户端是独立的 Electron 应用，自带 Chromium 运行时，不调用系统浏览器；但它连接的是远端 WeiboGroup 服务，不内置服务端和数据库。

如果使用 `WeiboGroup-<version>-<os>-<arch>-all-in-one.zip`，包内会同时包含服务端和本客户端。打开 Electron 后会自动启动 Docker 中的 PostgreSQL/Redis和本地服务，并连接 `http://127.0.0.1:8787/`。

首次启动时，在「连接服务器」中填入平时打开聊天网页的网址，随后在服务器登录页输入用户名和密码。使用懒猫入口时，按页面提示完成微服登录。

客户端会记住最近一次连接成功的服务器，并按网址的协议、主机和端口分别保存浏览器会话。会话有效期间，重启后会直接进入网页。右上角可以刷新或切换服务器。聊天、搜索和管理后台均随远端网页更新，后台权限由登录账号决定。

## 从源码运行

在仓库根目录执行：

```sh
npm --prefix desktop ci
npm --prefix desktop start
```

在目标操作系统执行 `npm --prefix desktop run dist`，构建结果位于 `release/desktop/`。Linux 目标为 AppImage，Windows 为 NSIS，macOS 为 DMG。

Windows x86 使用 Electron 43 构建，其余平台使用 Electron 45。若需要 32 位安装包，可在安装依赖后执行 `npm --prefix desktop install electron@43.10.1 --no-save`，再用 `npm --prefix desktop run dist -- --win nsis --ia32`。
