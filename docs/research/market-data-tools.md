# 面向大模型的市场数据工具调研

> 调研截止：2026-08-01（Asia/Singapore）。
>
> 本文只做市场数据工具与数据 API 调研，没有修改业务源码、依赖或配置。来源优先采用项目官方仓库、官方开发文档、官方定价页和官方服务条款；开源代码许可与行情数据许可分开判断。

## 结论先行

1. **不存在一个可以放心承诺“股票、现货黄金、期货、加密货币全部统一且免费实时”的开源 MCP。** MCP/SDK 只是调用层，真正决定覆盖、延迟、限流和可否商用的是下游数据源及交易所许可。

2. **最小可行的只读方案需要至少区分两种黄金语义：**
   - 现货/OTC：例如 `XAU/USD`，适合由 Twelve Data 或某个券商/做市商价格流提供；它不是 LBMA 基准价。
   - 交易所期货：例如 COMEX 的黄金合约 `GC`，适合由 Massive、CME Group 或 Databento 提供；必须带合约月份，不能只返回“黄金价格”。LBMA Gold Price 每个工作日 10:30 和 15:00（英国时间）设定两次，且使用/再分发可能需要 IBA 许可，因此不能把它当成连续实时流。[LBMA 说明](https://www.lbma.org.uk/publications/the-otc-guide/precious-metal-benchmarks)、[LBMA Gold Price FAQ](https://www.lbma.org.uk/prices-and-data/lbma-gold-price/lbma-gold-price)

3. **推荐的最小选型（内部/原型、只读）：**
   - `twelvedata/mcp`（MIT、可本地运行）+ Twelve Data API：覆盖股票、加密货币、商品/贵金属现货，官方 MCP README 明确列出实时/历史价格和 `XAU/USD` 类商品查询。[官方 MCP 仓库](https://github.com/twelvedata/mcp)、[商品 API](https://twelvedata.com/commodities)
   - `mcp_massive`（MIT、官方仓库标明 experimental）+ Massive API：补充美国股票、CME/CBOT/COMEX/NYMEX 期货（包括 COMEX 黄金期货）和加密货币；真正实时的股票/期货通常需要付费计划和交易所数据协议。[官方 MCP 仓库](https://github.com/massive-com/mcp_massive)、[期货 API](https://massive.com/docs/rest/futures/overview)、[定价](https://massive.com/pricing?product=futures)

   如果“黄金”只要求 COMEX 黄金期货而不要求 `XAU/USD` 现货，Massive 可以把四类资产压缩到一个 MCP；如果要求现货黄金和期货同时存在，仍建议保留两个来源并在结果中标注 `venue`/`instrumentType`。

4. **面向公开产品或商业使用时，不能直接沿用免费/个人计划。** Twelve Data 的个人计划限个人/内部用途，外部展示和再分发受 Business 计划及额外协议约束；Massive 的 Individual 计划仅供个人、非商业使用，Business 条款还要求遵守第三方数据协议；Alpha Vantage 条款也把公司使用和向他人提供数据归入 commercial use。[Twelve Data 商业使用规则](https://support.twelvedata.com/en/articles/5332349-commercial-and-personal-usage)、[Massive 个人条款](https://massive.com/legal/individuals-terms-of-service)、[Massive 商业条款](https://massive.com/legal/businesses-terms-of-service)、[Alpha Vantage 条款](https://www.alphavantage.co/terms_of_service/)

5. **对大模型暴露的第一版应只读、窄接口、带来源与时间戳。** 不应把 Alpaca 等同时包含下单能力的 MCP 默认全部暴露给模型；如果采用，至少服务端白名单只启用 `stock-data`/`crypto-data` 等数据工具。[Alpaca MCP 的工具集过滤](https://github.com/alpacahq/alpaca-mcp-server#toolset-filtering)

## 评价口径

### “实时”在本文中的含义

本文把供应商文档中的 `real-time` 视为“该计划/数据许可允许接收接近当前市场事件的流”，不把它等同于固定端到端延迟承诺。实际返回可能是：

- 交易所全市场实时、单交易所实时、15 分钟延迟、10 分钟延迟或仅最新可用值；
- WebSocket 的合并/节流/批量消息，而不是每一个底层事件；
- 供应商服务器接收时间，不是交易所撮合时间；
- 网络、连接重连、市场休市或数据供应商故障后的最新值。

所有候选工具都应把 `eventTime`、`receivedAt`、`source`、`venue`、`feed`、`isDelayed`、`status`（例如 `realtime-entitled`/`delayed`/`latest-available`/`benchmark`）和可用的 `sequence` 返回给模型。供应商写了“real-time”并不等于本项目可以对用户承诺“毫秒级、不断流、无丢包”。

### “第一方 API”在本文中的含义

这里将数据提供方自己维护的 API（Twelve Data、Massive、Alpaca、Coinbase、Binance、CME Group 等）称为第一方接口；它们不一定是交易所原始撮合机直连。只有 CME Group 的直连产品、交易所原生 WebSocket 等才更接近交易场所来源。**接口代码的 MIT/Apache 许可不授予下游行情数据的再分发权。**

## 开源/可自托管组件

| 组件 | 覆盖/形态 | 代码许可与自托管 | 实时性、限流与商业边界 | 结论 |
|---|---|---|---|---|
| **Twelve Data MCP** | 官方 MCP；股票、ETF、外汇、加密货币、商品，支持实时/历史价格、指标、基本面和新闻；本地模式为 Python 服务器，也提供官方托管端点。 | 官方仓库声明 MIT；本地运行只需要自己的 Twelve Data API key。仓库 README 要求 Python 3.10+，并明确本地与云端两种方式。[仓库与 README](https://github.com/twelvedata/mcp) | 下游额度按 API/WS credits 计费；官方 FAQ 说明通常最多 3 条连接、客户端订阅/取消/重置事件有速率限制，价格更新本身不按该事件数计费。[WebSocket FAQ](https://support.twelvedata.com/en/articles/5194610-websocket-faq)、[Credits](https://support.twelvedata.com/en/articles/5615854-credits) | **首选。** 在不要求期货时，它是覆盖股票、现货黄金和加密货币的最省集成成本选项；代码许可宽松，但数据计划仍需单独审查。 |
| **Massive MCP** | 官方 MCP；通过 `search`、`call`、`query` 三个组合工具覆盖 Massive API，适合股票、期货、加密货币等只读行情查询。 | 官方仓库 MIT，但明确标记为 experimental；Python 3.12+，可用 `uv` 本地安装，内部可用内存 SQLite。[仓库 README](https://github.com/massive-com/mcp_massive) | 工具自身没有行情许可；下游计划决定延迟和调用额度。Massive 的期货 WebSocket 提供聚合、交易和报价流，但套餐从 Basic 的 5 calls/min、历史/EOD 起步，实时数据在更高计划；个人与商业条款不同。[期货 WebSocket](https://massive.com/docs/websocket/futures/overview?assetClass=futures&license=personal&name=futures_starter)、[期货定价](https://massive.com/pricing?product=futures)、[个人条款](https://massive.com/legal/individuals-terms-of-service)、[商业条款](https://massive.com/legal/businesses-terms-of-service) | **期货补位首选。** 对 COMEX 黄金期货和美国期货覆盖很合适；上线前应固定版本、做工具白名单，并把“experimental”纳入维护风险。 |
| **Alpaca MCP Server v2** | 官方 MCP；股票、ETF、加密货币、期权行情，同时还暴露账户、持仓、下单、撤单等交易能力。 | 官方仓库 MIT，可用 `uvx` 或 Docker 自托管；V2 从 OpenAPI 生成工具并支持 `ALPACA_TOOLSETS` 过滤。[仓库 README](https://github.com/alpacahq/alpaca-mcp-server) | 默认启用全部工具，不能视为只读。市场数据 Basic 计划股票实时只有 IEX，30 个 WebSocket symbols；全市场 SIP 实时需 Algo Trader Plus，官方当前列价为 $99/月。[Market Data API](https://docs.alpaca.markets/us/docs/about-market-data-api)、[实时股票流](https://docs.alpaca.markets/us/docs/real-time-stock-pricing-data)、[FAQ](https://docs.alpaca.markets/us/docs/market-data-faq) | **可作为股票/加密货币替代，但必须只启用数据工具。** 不覆盖黄金或一般期货；免费 IEX 不是全市场行情。 |
| **OpenBB Platform + `openbb-mcp-server`** | 自托管的多供应商金融数据平台；通过 FastAPI/OpenAPI 转成 MCP，按 `equity`、`crypto`、`economy` 等类别发现/启用工具，适合后续接入多个供应商。 | OpenBB Platform 仓库的 `pyproject.toml` 标明 `AGPL-3.0-only`；MCP 支持 stdio、SSE、streamable HTTP、工具发现和 Bearer 认证。[许可证与依赖](https://github.com/OpenBB-finance/OpenBB/blob/develop/openbb_platform/pyproject.toml)、[MCP 文档](https://docs.openbb.co/odp/python/extensions/interface/openbb-mcp) | OpenBB 本身不保证任一行情源的实时性；需要分别配置各 provider 的 key、许可和限流。AGPL 网络服务/二次分发义务应由法务确认，不能按 MIT 组件对待。[OpenBB README 的许可/免责声明](https://github.com/OpenBB-finance/OpenBB#3-license) | **适合平台化，不适合第一版最小接入。** 优点是统一 provider；缺点是 AGPL、依赖多、实时性和数据权利全部下沉到 provider。 |
| **CCXT / CCXT Pro** | 开源统一加密货币交易所库，不是 MCP；REST 公共接口覆盖 100+ 交易所的 ticker、订单簿、成交、OHLCV，当前官方 Pro 文档提供 WebSocket `watchTicker`/`watchOrderBook` 等接口，可在其上包一层只读 MCP。 | CCXT MIT，可用于商业软件；核心库不是服务端，必须自行处理凭证、缓存、连接、规范化和 MCP 边界。[官方仓库/许可证](https://github.com/ccxt/ccxt) | 核心库默认启用内置 leaky-bucket 限流，但官方明确每个交易所的限制不同，超过限制可能被封；WebSocket streaming 属于当前 Pro 部分，支持范围和交易所行为各自不同。[Manual 限流](https://github.com/ccxt/ccxt/wiki/manual#rate-limit)、[Pro 文档](https://docs.ccxt.com/docs/pro-manual) | **适合多交易所加密货币自托管。** 不提供股票、黄金或传统期货统一数据；每个交易所的条款、地域和数据再分发权仍单独有效。 |
| **yfinance** | Python 开源库，包含股票、基金、部分商品/期货和加密货币查询，当前也有 WebSocket 类；不是官方 Yahoo MCP。 | 代码 Apache-2.0，但项目作者明确说明未获 Yahoo 背书，目标是研究/教育，Yahoo Finance API 仅供个人使用。[官方仓库 README](https://github.com/ranaroussi/yfinance) | 项目没有可承诺的官方生产 SLA 或稳定公开 API 限额；Yahoo 官方条款限制创建竞争性数据源/数据库等用途。[Yahoo 条款](https://legal.yahoo.com/us/en/yahoo/terms/otos/index.html?ncid=mbr_idnedulnk00000001) | **仅适合本地研究/回测，不作为生产 MCP 或商业行情来源。** 代码许可证不能覆盖 Yahoo 数据权利。 |
| **Alpha Vantage MCP** | 官方 MCP；将 Alpha Vantage 的股票市场函数直接暴露给 LLM，覆盖实时/历史股票和指标，另有部分外汇、加密货币及宏观接口。 | 官方仓库 MIT，支持官方远程端点和本地 `uvx marketdata-mcp-server`。[官方 MCP 仓库](https://github.com/alphavantage/alpha_vantage_mcp) | 免费服务多数数据集最多 25 requests/day；官方明确美国股票实时和 15 分钟延迟数据是 premium-only。Alpha Vantage 条款把公司使用、研究/测试/监控以及向其他人提供信息归为 commercial use，需要联系其商务。[官方限额说明](https://www.alphavantage.co/support/)、[官方条款](https://www.alphavantage.co/terms_of_service/) | **适合低频股票研究/备用源，不适合本需求的实时全资产主源。** 不覆盖期货，黄金覆盖也不能据此假设为实时现货。 |
| **Financial Datasets MCP** | 开源 MCP，工具包括股票财报、价格、新闻，也有当前/历史加密货币价格；不覆盖黄金和期货。 | 官方仓库 MIT，可本地运行；其 API key 由 Financial Datasets 提供。[仓库与许可证](https://github.com/financial-datasets/mcp-server) | 官方定价页称付费计划提供 real-time data，Credits 计划为 1,000 requests，Build 为 100,000 requests/月；数据/服务条款说明第三方市场数据不保证准确、完整或及时。[定价](https://www.financialdatasets.ai/pricing)、[条款](https://www.financialdatasets.ai/terms-of-use) | **可作为股票专用候选，不纳入最小四类方案。** 需要单独确认其数据授权能否支持面向终端用户的 LLM 输出。 |

### 对开源组件的共同判断

- **MCP 仓库 MIT/Apache ≠ 行情数据可商用。** 例如 `mcp_massive`、Twelve Data MCP 和 Alpaca MCP 的代码许可只覆盖服务器代码；下游交易所/数据商的行情仍受计划、subscriber agreement 和 venue license 约束。
- **第三方“万能金融 MCP”不应直接信任。** 代码可能只是把 API key 转发到第三方服务，工具 schema 可能过宽，且很难确认数据许可。优先使用数据商自己维护的 MCP；若只能使用社区服务器，应锁定 commit、审计网络请求和许可证，且只启用只读工具。
- **交易能力和行情能力必须分离。** Alpaca 官方 MCP 默认有下单和账户工具；本项目若只需要行情，应部署单独的行情 MCP 或通过 `ALPACA_TOOLSETS=stock-data,crypto-data` 做服务端白名单，而不是只靠系统提示词约束模型。[Alpaca 工具列表](https://github.com/alpacahq/alpaca-mcp-server#available-tools)

## 第一方/授权实时数据 API

### Twelve Data：最适合现货黄金 + 股票 + 加密货币的统一 API

- 官方 API 覆盖股票、外汇、加密货币和 30+ 商品；商品页给出 `XAU/USD` 的 REST 和 WebSocket 示例。商品页宣称 REST 按分钟更新、WebSocket 最高约 170ms 延迟，但这是产品描述，不是对本项目端到端路径的 SLA。[覆盖页](https://twelvedata.com/market-data)、[商品 API](https://twelvedata.com/commodities)
- 额度按 symbol/API credit/WS credit 计算；官方当前 Basic 价格表列出 8 API credits（每日 800）和试用 WS credits，Grow/Pro/Venture/Enterprise 逐级增加额度。不能把“免费”理解成无限轮询；请求达到额度会返回 429。[个人定价](https://twelvedata.com/pricing)、[Credits](https://support.twelvedata.com/en/articles/5615854-credits)、[API Quickstart 错误码](https://twelvedata.com/docs/introduction/quickstart)
- WebSocket FAQ 说明通常最多 3 条连接，客户端 subscribe/unsubscribe/reset 事件有每分钟限制，且不同计划的同时订阅 symbol 数由 WS credits 决定；价格更新的消息数量不等于订阅事件数量。[WebSocket FAQ](https://support.twelvedata.com/en/articles/5194610-websocket-faq)
- 个人计划用于 personal/internal/non-commercial；Business 计划才覆盖商业显示/内部使用，外部再分发需要单独协议，非美国地区价格数据可能还需要额外批准。[商业/个人使用](https://support.twelvedata.com/en/articles/5332349-commercial-and-personal-usage)、[Business pricing](https://twelvedata.com/pricing-business)
- 当前官方市场分类明确有 commodities，但没有在同一组核心产品说明中承诺交易所期货连续合约。**不要因为 `XAU/USD` 可用就推断 GC、CL、ES 等期货可用；期货应接 Massive/CME/Databento。**

**适用结论：** 如果目标是问“某股票、黄金现货、BTC/USDT 现在/最近价格”，Twelve Data MCP + 本地 API key 是最小的单源原型；返回值必须标明它是供应商/做市商聚合的现货报价，而不是 LBMA benchmark 或某个交易所成交价。

### Massive：美国股票 + 美国期货 + 加密货币

- Stocks API 覆盖美国股票，提供 REST、WebSocket 和 flat files；Futures API 覆盖 CME、CBOT、COMEX、NYMEX，并提供合同、交易、报价、快照、WebSocket 等能力。[Stocks REST 概览](https://massive.com/docs/rest/stocks)、[Futures REST 概览](https://massive.com/docs/rest/futures/overview)
- Futures WebSocket 文档列出每分钟/每秒 aggregate、tick trade、BBO quote；供应商声称通过与 CME/CBOT/COMEX/NYMEX 的直接连接分发实时流，但仍应把这视为供应商描述，不能替代独立延迟测量和合同 SLA。[Futures WebSocket](https://massive.com/docs/websocket/futures/overview?assetClass=futures&license=personal&name=futures_starter)
- Futures Basic 当前为免费、5 API calls/min、历史/参考/minute aggregates；Starter/Developer 提供 10-minute delayed，Advanced 才列为 real-time；Stocks 价格页也把 Basic 标为 EOD、Starter/Developer 标为延迟、Advanced 标为实时。[Futures pricing](https://massive.com/pricing?product=futures)、[Stocks pricing](https://massive.com/stocks)
- FAQ 说明一个账号每个 cluster 通常只有一条同时 WebSocket 连接，且“实时”与 exchange agreement/升级有关；市场数据 Terms 对个人计划限制个人非商业用途，并禁止未授权再分发/衍生用途。[FAQ](https://massive.com/knowledge-base/categories/faq)、[Market Data Terms PDF](https://massive.com/terms/market_data_terms.pdf)、[个人条款](https://massive.com/legal/individuals-terms-of-service)

**适用结论：** 期货/COMEX 黄金是 Massive 的强项；商业产品应直接申请 Business plan 和对应交易所数据许可，不应把个人 $0/$29/$79 计划作为公共行情后端。

### CME Group：期货和黄金期货的交易所原生选择

- CME 的 Real-Time Futures and Options Data API 是云端 WebSocket，返回 JSON 的 top-of-book、trade 和 daily statistics；官方称 top-of-book 消息为 500ms conflation，价格低至 $0.50/GB，另加 ILA fees。[CME Real-Time API](https://www.cmegroup.com/market-data/real-time-futures-and-options-data-api.html)
- CME 的 Market Data Platform 还提供 MDP 3.0 FIX Binary/UDP multicast 等更底层形式，需要与 CME 联系并处理连接和数据分发许可；它不是一个可免费匿名调用的公共 REST。[CME MDP](https://www.cmegroup.com/market-data/distributor/market-data-platform.html)
- CME 网站的普通网页数据条款只允许个人非商业浏览，并明确禁止未经许可将网页数据用于 AI/机器学习、抓取、批量提取或开发相关工具；因此只能使用单独授权的 API/数据合同，不能抓 `cmegroup.com` 页面当作 LLM 数据源。[CME Data Terms](https://www.cmegroup.com/trading/market-data-explanation-disclaimer.html)

**适用结论：** 对“来源必须是交易所、期货价格必须可审计”的生产需求，CME 官方 API 比通用供应商更合适，但采购、许可和接入成本明显高于 MCP 原型。

### Databento：高保真期货/股票数据的授权分发商

- Databento Live 支持实时和最近 24 小时 intraday replay；CME Globex MDP 3.0 覆盖 CME、CBOT、NYMEX、COMEX 全部期货/期货期权，实时 API 为 TCP Raw API，不是 WebSocket。[Futures API](https://databento.com/futures)、[Live API reference](https://databento.com/docs/api-reference-live?live=raw)
- Live API 连接限制按计划计算：Standard 每个 dataset/team 10 条同时连接，Plus/Unlimited 50 条；同一 IP 每秒最多 5 条新连接。历史 API 当前文档列出 100 concurrent connections、100 time-series requests/s 等限制。[Live limits](https://databento.com/docs/api-reference-live?live=raw)、[Historical limits](https://databento.com/docs/api-reference-historical)
- Databento 说明自己是 60+ venues 的 licensed distributor；多数商业用户要先办理 venue license，外部显示/分发有额外费用。当前 live-data portal 列出了 CME 的商业 firm、distribution 和 user fees，说明“API 价格”不等于完整市场数据许可。[Live licensing](https://databento.com/docs/portal/live-data)、[Pricing](https://databento.com/pricing)

**适用结论：** 它适合需要完整深度/事件顺序和回放的期货后端；目前不是本调研中发现的官方金融 MCP，若接入 LLM 需要自行包一层只读 MCP，并且要限制返回记录量。

### Alpaca：股票/加密货币的开发者友好选择

- Market Data API 同时提供 HTTP 和 WebSocket；股票流可选 SIP、IEX、15 分钟 delayed SIP 等 feed，crypto 也有实时/历史市场数据。[Market Data API](https://docs.alpaca.markets/us/docs/about-market-data-api)、[实时股票流](https://docs.alpaca.markets/us/docs/real-time-stock-pricing-data)
- Basic 计划股票实时数据只有 IEX，官方将其描述为单一交易所 feed；Algo Trader Plus 才提供全美股票交易所 SIP 实时数据，当前文档列出 30 symbols vs unlimited WebSocket subscriptions。[FAQ](https://docs.alpaca.markets/us/docs/market-data-faq)、[订阅表](https://docs.alpaca.markets/us/docs/about-market-data-api)
- 多数用户通常只能有 1 条活跃数据流连接；因此需要把订阅集中在服务端，而不是每次 LLM 工具调用都新建连接。[WebSocket Stream](https://docs.alpaca.markets/us/docs/streaming-market-data)

**适用结论：** 适合内部股票/crypto 原型和已有 Alpaca 账户；免费 IEX 只代表部分市场成交，不能向模型描述为“美国全市场实时”，也不覆盖现货黄金/传统期货。

### 原生加密货币交易所：可做高时效单场所数据，但不是跨市场指数

- Coinbase Advanced Trade 公共 WebSocket 提供 ticker、market trades、level2 等实时频道；官方说明 ticker 在每次 match 更新，market trades 会按最近 250ms 聚合；连接建立后 5 秒内必须发送订阅消息。[Coinbase WebSocket overview](https://docs.cdp.coinbase.com/coinbase-business/advanced-trade-apis/websocket/websocket-overview)、[频道](https://docs.cdp.coinbase.com/coinbase-app/advanced-trade-apis/websocket/websocket-channels)
- Coinbase 当前 WebSocket 限制为每 IP 每秒 8 条连接和 8 条未认证消息；官方还警告消息可能丢失/乱序，sequence gap 要处理，需用 level2 或重建逻辑保证订单簿一致。[Coinbase rate limits](https://docs.cdp.coinbase.com/coinbase-app/advanced-trade-apis/websocket/websocket-rate-limits)、[sequence gaps](https://docs.cdp.coinbase.com/coinbase-business/advanced-trade-apis/websocket/websocket-overview)
- Binance Spot WebSocket 将 aggregate trade 和 book ticker 标为 real-time，depth 可选 100ms；REST 以 IP weight 限流，超限返回 429，持续不退避可能返回 418 并触发 IP ban。[Binance Spot streams](https://developers.binance.com/en/docs/catalog/core-trading-spot-trading/api/ws-streams/~)、[Binance REST limits](https://developers.binance.com/en/docs/products/spot/rest-api#limits)

**适用结论：** 需要单交易所最新订单簿/成交时，直接接原生 WebSocket 的数据语义最清楚；需要跨交易所报价时，用 CCXT/自建归一化层，但要明确“聚合价”不是任何一个交易所的可成交价。交易所 API 的商业、地域和再分发条款不能从“公共 WebSocket”推断出来，应在采购前查对应 [Coinbase Market Data Terms](https://docs.cdp.coinbase.com/exchange/introduction/welcome) 和 [Binance Terms](https://www.binance.com/en/terms)。

### OANDA：账户级 OTC/CFD 报价的可选黄金现货源

- OANDA v20 的 pricing stream 是账户级报价流，官方规定每个 instrument 最多每秒 4 个价格（250ms 窗口），超过窗口的价格不会全部发送；心跳每 5 秒一次。[Pricing stream](https://developer.oanda.com/rest-live-v20/pricing-ep/)
- 官方开发指南列出 REST 120 requests/s、20 active streams、每秒最多 2 条新连接；这些是 API 级限制，不是行情延迟 SLA。[开发指南](https://developer.oanda.com/rest-live-v20/development-guide/)

**适用结论：** 可作为特定账户/地区可交易的 OTC 金属报价备选；它是 broker/account-specific price，不是统一交易所黄金或 LBMA benchmark。品种可用性、CFD 合规和 API 使用许可必须按 OANDA division/账户确认。[OANDA API license](https://legal.oanda.com/ocan/api_license_agreement_ocan/en)

## 资产覆盖与建议映射

| 用户问题 | 建议数据语义 | 最小候选 | 不应混淆 |
|---|---|---|---|
| “AAPL 现在多少钱” | `stock` + 明确 feed（全市场 SIP、单一 IEX、延迟）+ `eventTime` | Twelve Data、Massive、Alpaca；高要求可选 Massive Advanced/商业 SIP | IEX 子集、15 分钟 delayed、上一根 bar 都不能写成“全市场实时 NBBO”。 |
| “黄金现在多少钱” | 明确 `spot XAU/USD` 或 `COMEX GC`；返回报价源和单位 | Twelve Data/OANDA（OTC spot）；Massive/CME/Databento（期货） | `XAU/USD`、LBMA benchmark、COMEX futures 的价格、交易时段和可成交性不同。 |
| “黄金期货/原油/股指期货” | `future` + exchange + contract month/expiry + session | Massive；高保真选 CME API/Databento | 连续合约是研究序列，不是一个可直接交易的合约；roll rule 必须显式返回。 |
| “BTC/ETH 现在价格/盘口” | `crypto` + venue + spot/perpetual + order-book sequence | Coinbase/Binance 原生 WebSocket、CCXT、Twelve Data | 单交易所价、聚合价、指数价和永续合约 mark price 不能互换。 |

## 推荐的最小 MCP 工具契约（仅设计建议，不是本次实现）

第一版建议只暴露以下读工具，并在服务器侧做参数上限、来源白名单和缓存/限流：

1. `market_quote`：单个或少量 symbol 的最新 quote/trade snapshot；强制返回 `source`、`venue`、`feed`、`eventTime`、`receivedAt`、`isDelayed`。
2. `market_candles`：有限时间范围和有限 bar 数的 OHLCV；禁止模型任意拉取超大历史。
3. `market_instruments`：symbol/合约解析，包括 expiry、contract size、currency、tick size、roll/continuous-contract 说明。
4. `market_status`：交易所/品种开闭市、维护窗口、数据源状态。
5. `market_order_book`：仅对明确支持的 crypto/futures venue 暴露，限制 depth、消息大小，并返回 sequence 或 snapshot time。

不要把 `place_order`、`cancel_order`、账户余额、API key 管理放进同一个默认行情 MCP。若未来确实需要交易，应拆成独立服务、独立凭证、默认 paper/sandbox，并要求人类确认；本次调研不建议新增交易 tool。

## 风险与上线前检查清单

### 数据和语义

- [ ] 每个响应都有 `asOf`/`eventTime`；模型回答带“数据截至何时”，不只说“当前”。
- [ ] 明确 `last trade`、`bid/ask`、`mid`、`bar close`、`settlement`、`index` 的差别。
- [ ] 黄金强制要求 `instrumentType`：`spot`、`lbma_benchmark` 或 `future`；期货强制要求 exchange、expiry、contract code。
- [ ] 统一价格小数、时区、币种、数量单位；不要让模型自行猜合约乘数或连续合约 roll 规则。
- [ ] 记录供应商延迟/停流/重连/sequence gap；没有时间戳时返回 `freshness=unknown`，而不是标记实时。

### 限流和可靠性

- [ ] MCP 层按用户、provider、IP 和工具设置队列上限、并发上限和超时；不要让每个 LLM 回答启动新的 WebSocket。
- [ ] 对 WebSocket 做单例连接/订阅复用、断线重连、心跳和 sequence gap 处理。
- [ ] 对 429/403/418、配额耗尽、休市和 provider 维护返回结构化错误，不要静默改用另一个 venue。
- [ ] 对返回行数、symbols、depth、历史区间和响应字节数设硬上限，防止行情响应耗尽上下文窗口。
- [ ] 至少准备第二来源或明确降级为 `latest-available`；降级时必须把来源变化告诉模型。

### 许可证和商业使用

- [ ] 核对代码许可证、API 计划、交易所 subscriber agreement、display/non-display/distribution 权限四层约束。
- [ ] 不因仓库标 MIT/Apache 就缓存、再分发或向多个终端用户展示底层行情。
- [ ] 个人/免费计划只用于个人内部测试；公开网页、面向客户的 LLM、公司内部商业决策和再分发都先取得书面确认。
- [ ] 使用 CME 网页、Yahoo Finance 网页等做抓取或 AI 输入前先看条款；本调研已确认 CME 网页数据条款和 Yahoo 条款都不能当作“免费商业实时数据许可”。
- [ ] API key 只放服务端 secret store；MCP 工具结果和日志不得回显完整 key，也不要把 provider key 放到模型上下文。

## 不应承诺的实时性

在产品文案、工具描述和模型系统提示词中，建议明确写成：

> “返回的是所选数据源在当前账户计划下可获得的最新值，可能存在交易所/供应商延迟、聚合、节流、网络延迟、休市或数据缺口。除非响应明确标注来源、事件时间和实时权限，否则不保证实时，不构成交易执行价格、投资建议或完整市场报价。”

尤其不要承诺以下说法：

- “免费 API 提供美国全市场实时股票”；Alpaca Basic 是 IEX 实时，Massive/Twelve Data/Alpha Vantage 的免费或个人计划也有延迟、额度或用途限制。[Alpaca 数据计划](https://docs.alpaca.markets/us/docs/about-market-data-api)、[Massive 股票定价](https://massive.com/stocks)、[Alpha Vantage 限额](https://www.alphavantage.co/support/)
- “XAU/USD 就是 LBMA 黄金价”；LBMA benchmark 每日两次设定，现货报价通常是供应商/做市商的 OTC 价格。[LBMA benchmark](https://www.lbma.org.uk/publications/the-otc-guide/precious-metal-benchmarks)
- “WebSocket 不会丢消息”；Coinbase 明确要求处理 sequence gap，OANDA 明确说明 250ms 窗口内不是每个价格都会发送，Massive/Twelve Data 也有计划、连接和订阅限制。[Coinbase sequence](https://docs.cdp.coinbase.com/coinbase-business/advanced-trade-apis/websocket/websocket-overview)、[OANDA pricing stream](https://developer.oanda.com/rest-live-v20/pricing-ep/)
- “期货 API 返回的黄金就是可交易的当前合约价”；需要确认合约月、交易所、交易时段、settlement/last trade、roll 和数据权限。CME/Massive/Databento 的实时权限与商业许可都不是默认免费。[CME API](https://www.cmegroup.com/market-data/real-time-futures-and-options-data-api.html)、[Databento licensing](https://databento.com/docs/portal/live-data)

## 最终建议

1. **先做内部只读验证：** 采用官方 `twelvedata/mcp` + `mcp_massive`，固定版本/commit；Twelve Data 负责股票、`XAU/USD` 现货和 crypto，Massive 负责美国期货/COMEX 黄金，并保留其股票/crypto 作为交叉核对源。
2. **如果预算只允许一个供应商：** 需求仅为股票 + 现货黄金 + crypto 时选 Twelve Data；需求包含期货且黄金可接受 COMEX futures 时选 Massive；不存在同时覆盖这两种黄金语义且无需额外许可的单源承诺。
3. **如果进入商业/公开阶段：** 先采购/确认 Twelve Data Business 与外部展示/再分发协议、Massive Business 与相应 venue agreements；如果期货延迟或审计要求高，直接评估 CME Group API 或 Databento，并为期货另建只读适配器。
4. **如果只需要多交易所 crypto：** 用 CCXT 或 Coinbase/Binance 原生 WebSocket 做数据层，再包最窄的只读 MCP；不要把交易权限或私有 API key 放入 LLM tool。
5. **暂不建议：** yfinance 生产化、社区金融 MCP 直接上线、把 OpenBB AGPL 当作无义务 MIT 组件、把免费/个人实时标签当作商业再分发许可。
