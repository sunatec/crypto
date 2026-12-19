# Proposal

## Why

仓库现有的 `account/fetch_account.py` 只能抓取币安合约账户的瞬时快照与近 24 小时收支，没有历史成交、历史委托与长期资金曲线数据，无法支撑对历史操作的系统复盘；而币安普通 REST 接口仅保留最近约 3 个月的成交与收支记录，若不持续拉取并本地沉淀，历史数据会永久丢失。需要一个零第三方依赖、只读的采集与数据整理脚本，既可在本地独立运行，也可部署到 VPS 定时增量同步，把干净的结构化数据交由交易者本人复盘。

## What Changes

- 新增只读交易数据采集与整理模块 `journal/`（Python 3 标准库 + SQLite，零第三方依赖），覆盖币安 U 本位合约（USD-M）与币本位合约（COIN-M）。
- 抽出 `account/fetch_account.py` 中的公共签名、HTTP GET 与 `.env` 加载逻辑为共享模块，保留 `account/fetch_account.py` 现有行为与输出不变。
- **数据采集与持久化**：首次回填最近约 3 个月（仅用普通 REST 接口），之后按游标增量同步并按币安 ID 幂等去重；同步内容包括历史成交、历史委托（含已撤销的止损/止盈条件单）、收支流水（已实现盈亏、手续费、资金费）以及每次同步时的账户权益与持仓快照。
- **逐笔交易还原（纯客观数据，不做复盘结论）**：按「账户 + 交易对 + 持仓方向」将仓位从 0 到回到 0 还原为逐笔记录，保留子操作（加仓/减仓次数、是否亏损时加仓）、持仓期间是否挂过止损/止盈、平仓方式（手动/止损/止盈/强平）、已实现盈亏、手续费、期间资金费、净盈亏；币本位同时保留原币种金额与按平仓/标记价折算的 USDT 金额；早于 3 个月窗口开仓的交易标为 `incomplete`，未平仓标为 `open`。不输出胜率、盈亏比等统计指标与文字复盘结论。
- **存储与导出**：SQLite 作为主数据源（统一存 UTC 毫秒）；每次同步后自动导出 CSV（`trades.csv`、`fills.csv`、`income.csv`，附加 UTC+8 可读时间）；提供 `sync` / `export` / `rebuild` 子命令（`rebuild` 仅基于本地 SQLite 重算逐笔交易，不请求币安 API）。
- **VPS 部署与告警**：支持 VPS cron 每小时增量同步与快照积累、本地 `rsync`/`scp` 拉取；同步失败、超过 6 小时（可配置）未成功同步或检测到超过 3 个月的数据缺口时，通过 Telegram Bot 发送告警。
- **安全与 Git 治理**：凭证默认读取仓库根目录 `.env`（支持 `--env-file`），推荐使用独立仅读 API Key + IP 白名单；将 `.env`、数据库、CSV 导出及 `account/latest.*`、`account/history/` 加入 `.gitignore`，并将已跟踪的账户快照移出 Git 跟踪（保留本地文件，不改历史提交）。
- **不在本次范围**：现货（Spot）、杠杆（Margin）、充提/划转记录、币安异步下载接口（超过 3 个月历史）、胜率/行为统计报告与文字结论、Grok Bot / 对外 HTTP API 或 MCP 服务。

## Capabilities

### New Capabilities
- `binance-trade-journal`：币安 USD-M / COIN-M 合约只读历史成交、订单、收支与账户快照的增量采集、SQLite 持久化、逐笔交易客观还原、CSV 导出及 Telegram 同步告警。

### Modified Capabilities
<!-- 无：现有 openspec/specs/ 下均为 K 线/波浪/缠论规格，不涉及账户模块；account/fetch_account.py 仅做内部公共函数抽取，不改变外部行为 -->

## Impact

- 新增：`journal/` 包（CLI、共享 Binance 只读客户端封装、SQLite 存储、同步器、逐笔还原引擎、CSV 导出、Telegram 告警）、对应单元测试（Python `unittest`）、VPS 部署与 cron/rsync 说明文档、`.env.example`。
- 修改：`account/fetch_account.py`（复用抽出的只读请求/签名/`.env` 工具，外部 CLI 与输出格式不变）、`.gitignore`（忽略 `.env`、SQLite DB、导出 CSV 及账户快照产物）、取消 Git 对 `account/latest.*` 与 `account/history/` 的跟踪。
- 外部接口：Binance USD-M（`fapi.binance.com` / `demo-fapi.binance.com`）与 COIN-M（`dapi.binance.com` / `demo-dapi.binance.com`）只读 GET 接口；Telegram Bot API（`api.telegram.org`，仅告警时发送 POST）。
- 依赖：无新增第三方依赖（纯 Python 3 标准库 + 内置 `sqlite3`）。
