# 微博群聊归档平台

[English documentation](README.md)

WeiboGroup 是一个用 Go、TypeScript 和 PostgreSQL 构建的微博群聊归档、检索、监控和通知平台。

## 功能介绍

- 归档微博群聊的账号、群组、成员、消息、媒体元数据、采集任务和会话状态。
- 按关键词、发送者、日期、群组和消息类型检索归档消息，支持上下文窗口和时间线导航。
- 监控关键词与发送者，并按规则路由到 Telegram 或 Discord，支持限频、静默时段和多目标投递。
- 将消息和用户归档导出为 CSV、XLSX、JSON、Markdown 或 Markdown 加图片压缩包。
- 提供 Web 界面和 REST API，覆盖浏览、管理、采集健康、通知诊断和 AI 访问。
- 附带可选的 Electron 桌面客户端，可记住服务器地址并为不同服务器隔离浏览器会话。

## 安装

### Windows

1. 下载 Release 中的 `WeiboGroup-<version>-windows-x64-r2.exe`。
2. 以管理员身份运行安装器。
3. 打开桌面快捷方式或访问 `http://127.0.0.1:8787/`。
4. 创建首个管理员账号，再在 **Admin → Accounts** 中添加微博账号并扫码登录。

Windows x64、ARM64 和 x86 均可下载对应的桌面客户端安装包。它们连接已部署的 WeiboGroup 服务，不内置 PostgreSQL。

桌面客户端是独立的 Electron 应用，自带 Chromium 运行时，不调用系统浏览器；但它仍需要连接一个已运行的 WeiboGroup 服务。

如果需要单包交付，下载 `WeiboGroup-<version>-<os>-<arch>-all-in-one.zip`。它包含服务端和 Electron 客户端，并使用 Docker Compose 启动 PostgreSQL 与 Redis；打开客户端后会自动拉起本地服务并连接 `http://127.0.0.1:8787/`。

### Ubuntu

下载 Release 中的 `.AppImage`，赋予执行权限后运行：

```bash
chmod +x WeiboGroup-<version>-x86_64.AppImage
./WeiboGroup-<version>-x86_64.AppImage
```

桌面客户端需要连接一个已运行的 WeiboGroup 服务。服务端可以使用仓库中的 Docker Compose 部署。

### macOS

下载 Release 中的 `.dmg`，双击安装后运行 WeiboGroup。首次启动时输入服务器地址。

## 构建

### 服务端

```bash
npm ci
npm run build
go test ./...
```

### 桌面客户端

```bash
npm --prefix desktop ci
npm --prefix desktop run dist
```

Linux 产物为 AppImage，Windows 为 NSIS，macOS 为 DMG。Windows x86 使用 Electron 43 构建，其余平台使用 Electron 45。

## Docker

```bash
docker compose up -d
```

默认会启动 PostgreSQL、Redis、Viewer、Collector、Matcher、Telegram Worker 和 Analysis Worker。
