# Design

## Context

参见 `proposal.md` 的背景与范围。当前仓库中已存在 `account/fetch_account.py`（纯 Python 3 标准库，支持 USD-M `fapi` 与 COIN-M `dapi` 只读快照），默认读取 `trade_analysis/.env`（仓库内并不存在该目录），且已将 `account/latest.*` 与 `account/history/` 纳入 Git 跟踪。

币安合约标准 REST 接口的核心约束：
- 历史成交（`userTrades`）、历史订单（`allOrders` / `allAlgoOrders`）与收支流水（`income`）在标准 REST 接口中仅保留最近约 3 个月，且单次查询时间跨度受限（通常按 7 天窗口分段拉取）。
- `userTrades` 与 `allOrders` 均要求传入 `symbol` 参数；无法单次无参拉取全账户成交。
- 币安 U 本位合约已将条件单（`STOP_MARKET`、`TAKE_PROFIT_MARKET`、`TRAILING_STOP_MARKET` 等）迁移至独立算法单接口 `GET /fapi/v1/allAlgoOrders`（与 `GET /fapi/v1/openAlgoOrders`），仅查 `/fapi/v1/allOrders` 会漏掉止损/止盈挂单记录。
- 币安不提供完整历史权益曲线，必须依赖定时快照累积。

## Goals / Non-Goals

**Goals:**
- 零第三方依赖（Python 3 标准库 + `sqlite3`），本地 macOS 与 Linux VPS 开箱即跑。
- 原始数据与派生逐笔交易分离：原始表幂等沉淀，`rebuild` 可随时离线重算逐笔表而不触发 API 请求。
- 严格只读（仅 GET 币安 API），支持实盘与模拟盘（`--env live|demo`）。
- 支持分阶段落地：先跑通 USD-M 全流程 MVP，再平滑接入 COIN-M（含原币 + USDT 双计价）。

**Non-Goals:**
- 不引入异步批量下载接口（`trade/asyn`、`income/asyn`）或网页 CSV 导入。
- 不计算胜率、盈亏比、夏普等统计指标，不生成 AI/文字复盘报告。
- 不实现现货、杠杆、资金划转同步，不提供对外 HTTP API / MCP / Grok Bot 服务。

## Decisions

### 1. 目录结构与公共代码抽取
- **方案**：新建 `journal/` 包，并抽取共享只读客户端模块 `journal/binance_client.py`（提供 `.env` 加载、HMAC-SHA256 签名、`api_get`、重试与退避、速率限制处理）。`account/fetch_account.py` 改为复用该共享模块，不改动其 CLI 参数与输出格式。
- **CLI 入口**：`python journal/cli.py <subcommand>`：
  - `sync`：增量同步原始数据 + 拍一次账户权益/持仓快照 + 触发 `rebuild` + 自动 `export` CSV + 异常/缺口告警。
  - `rebuild`：仅读取本地 SQLite 原始表，重建 `trades` 与 `trade_events` 表（零网络请求）。
  - `export`：从 SQLite 导出 `trades.csv`、`fills.csv`、`income.csv`（附加 UTC+8 可读时间）。
  - `check`：轻量健康检查（供独立 cron 或测试告警用），检查距上次成功同步是否超过 `--stale-hours`（默认 6）。
- **备选方案**：把复盘逻辑直接塞进 `account/fetch_account.py` 或改用 Node.js + `ccxt`。前者会让单文件过度膨胀并影响快照脚本稳定性；后者在 VPS 上需要维护 Node 环境与第三方依赖，不如 Python 标准库轻量。

### 2. SQLite 数据模型（主数据源，统一 UTC 毫秒）
默认路径 `journal/data/journal.db`（可通过 `--db` 覆盖，已加入 `.gitignore`），开启 `WAL` 模式便于 VPS 定时写入与本地 `rsync` 拷贝（建议 `rsync` 前或配合 `sqlite3 .backup` 防止半写状态，文档中给出安全拉取命令）。

核心表设计：
- **原始表（幂等去重，保留 `raw_json` 便于未来重算）**：
  - `raw_fills`：主键 `(account, symbol, trade_id)`；存 `order_id, side, position_side, price, qty, quote_qty, realized_pnl, commission, commission_asset, is_maker, time_ms, raw_json`。
  - `raw_orders`：主键 `(account, order_source, order_id)`（`order_source` 区分 `standard` / `algo`）；存 `symbol, side, position_side, order_type, orig_type, status, reduce_only, close_position, price, stop_price, orig_qty, executed_qty, time_ms, update_time_ms, raw_json`。
  - `raw_income`：主键 `(account, tran_id)`（若个别记录缺 `tran_id` 则以稳定哈希兜底）；存 `symbol, income_type, income, asset, time_ms, info, raw_json`。
  - `account_snapshots`：自增主键 `id`；存 `captured_at_ms, env, total_equity_usdt, unrealized_pnl_usdt, total_notional_usdt, available_balance_usdt, usdm_json, coinm_json`。
  - `position_snapshots`：关联 `snapshot_id`，存每次同步时的各仓位 `account, symbol, position_side, position_amt, entry_price, mark_price, notional_usdt, unrealized_pnl, leverage, margin_type, liquidation_price`。
- **同步元数据表**：
  - `sync_cursors`：主键 `(account, stream, symbol)`，记录 `last_time_ms`、`last_id`、`updated_at_ms`。
  - `sync_runs`：记录每次 `sync` 的 `started_at_ms, finished_at_ms, status, error_summary, gap_detected, fills_added, orders_added, income_added`，用于计算滞后告警与审计。
- **派生表（`rebuild` 全量覆盖重建）**：
  - `trades`：一笔完整或进行中的仓位生命周期，包含：
    `trade_uid, account, symbol, position_side, status (closed|open|incomplete), is_incomplete (0|1), open_time_ms, close_time_ms, duration_sec, avg_open_price, avg_close_price, max_qty, max_notional_usdt, leverage, add_count, reduce_count, added_while_losing (0|1), had_stop_loss (0|1), had_take_profit (0|1), close_reason (manual|stop_loss|take_profit|liquidation|open|unknown), settlement_asset, realized_pnl, commission, funding_fee, net_pnl, realized_pnl_usdt, commission_usdt, funding_fee_usdt, net_pnl_usdt, close_ref_price`。
  - `trade_events`：关联 `trade_uid`，记录该笔交易下的每次开仓/加仓/减仓/平仓子操作（时间、价格、数量、操作后仓位、操作前均价、是否亏损加仓）。

### 3. 交易对发现、分页拉取与条件单同步
- **交易对发现**：
  1. 先按 7 天切片拉取 `income`（`/fapi/v1/income`、`/dapi/v1/income`）——该接口不强制传 `symbol`，能覆盖所有产生过手续费、已实现盈亏或资金费的交易对。
  2. 合并当前账户持仓（`positionRisk`）与历史快照中出现过的交易对集合。
  3. 针对每个发现的 `symbol`，按 7 天时间窗口（配合 `fromId` 分页避免 1000 条截断）拉取 `userTrades`、`allOrders` 及条件单 `allAlgoOrders`（对 COIN-M 若接口返回不支持条件单端点则降级仅用 `allOrders` 并记日志）。
- **回填与增量窗口**：
  - 首次回填起始时间默认 `now - 89 days`（略小于 90 天避免边界 400 报错）。
  - 增量拉取从 `last_time_ms - 5 min` 回看（重叠部分靠主键去重），防止跨秒边界漏单。
  - 若 `now - last_successful_sync > 89 days`，标记 `gap_detected = 1` 并触发告警。
- **限流与重试**：处理 HTTP `429` / `418` / `5xx` 与瞬时网络超时，采用指数退避重试，读取 `Retry-After` 头并控制单次同步请求节奏。

### 4. 逐笔交易还原算法（`rebuild`）
按 `(account, symbol, position_side)` 分组，将 `raw_fills` 按 `(time_ms, trade_id)` 升序重放：
1. **方向归一化**：双向持仓直接用 `positionSide`（`LONG` / `SHORT`）；单向持仓（`BOTH`）按净仓位符号拆分为 `LONG` / `SHORT`，若单笔成交跨零反转（如多翻空），拆为「平旧仓 + 开新仓」两个逻辑事件。
2. **开/加/减/平判定**：
   - 当前仓位为 0 且新成交增加仓位 → 开启新交易，记录 `open_time_ms`、`avg_open_price`。
   - 同向加仓 → `add_count += 1`，比较成交价与加仓前 `current_avg_price`：多头 `fill_price < current_avg_price` 或空头 `fill_price > current_avg_price` 时置 `added_while_losing = 1`；更新加权均价与 `max_qty` / `max_notional_usdt`。
   - 反向减仓但未归零 → `reduce_count += 1`，累加 `realized_pnl` 与平仓加权均价。
   - 反向平仓归零（`|qty| < 1e-12`）→ 结束该笔，标记 `status = 'closed'`。
3. **窗口前老仓（`incomplete`）处理**：
   - 若组内第一笔成交就是减仓/平仓（开仓在 3 个月窗口前），创建 `is_incomplete = 1` 的交易记录，归零时 `status = 'incomplete'`，照常累计 `realized_pnl`、`commission` 与期间资金费。
   - 若重放结束后仍有持仓，或当前快照存在该仓位但窗口内无任何成交：标记 `status = 'open'`；若开仓早于窗口，置 `is_incomplete = 1`，并用最近账户快照中的 `entry_price`、`position_amt`、`leverage` 补齐起点字段。
4. **止损/止盈与平仓方式**：
   - 在 `[open_time_ms, close_time_ms]`（持仓中则至当前时间）内匹配同 `(account, symbol, position_side)` 的 `raw_orders`（合并 `standard` 与 `algo`）：
     - 存在 `STOP` / `STOP_MARKET` / `TRAILING_STOP_MARKET`（且为平仓方向或 `closePosition=true` / `reduceOnly=true`）→ `had_stop_loss = 1`。
     - 存在 `TAKE_PROFIT` / `TAKE_PROFIT_MARKET` → `had_take_profit = 1`。
   - 平仓方式（`close_reason`）：查看最后一笔归零平仓成交对应的订单：
     - 强平（`raw_income` 同时间附近存在 `INSURANCE_CLEAR` 或订单 `orig_type` / `clientOrderId` 含强平标识，如 `autoclose-`）→ `liquidation`。
     - 对应订单或触发来源为 `STOP` / `STOP_MARKET` / `TRAILING_STOP_MARKET` → `stop_loss`。
     - 对应订单或触发来源为 `TAKE_PROFIT` / `TAKE_PROFIT_MARKET` → `take_profit`。
     - 其余（`LIMIT` / `MARKET` 手动平仓）→ `manual`。
5. **资金费归属**：
   - 从 `raw_income` 取 `income_type = 'FUNDING_FEE'`，按 `(account, symbol)` 匹配所有在 `funding_time_ms` 处于持仓中的交易。
   - 若同一时刻同交易对仅单边持仓，全额归属该笔；若多空同时持仓，按该时刻双方持仓名义价值比例分摊（由事件重放还原该时刻持仓量 × 当时近似均价/标记价估算权重）。
6. **币本位（COIN-M）双计价**：
   - USD-M 的 `settlement_asset` 为 `USDT`/`USDC` 等，`*_usdt` 与原币值一致（非 USDT 稳定币按 1:1 或标记价折算）。
   - COIN-M 的 `realized_pnl`、`commission`、`funding_fee`、`net_pnl` 保留原结算币种数值（如 `BTC`）；`*_usdt` 列按平仓均价（`open` 仓位按最新快照标记价）乘以原币种数值折算，并记录 `close_ref_price`。

### 5. CSV 导出与时区
- 每次 `sync` 末尾及 `export` 命令导出至 `journal/exports/`（已 `.gitignore`）：
  - `trades.csv`：对应 `trades` 表，新增 `open_time_utc8`、`close_time_utc8`。
  - `fills.csv`：对应 `raw_fills`，新增 `time_utc8`。
  - `income.csv`：对应 `raw_income`，新增 `time_utc8`。
- 使用 UTF-8 with BOM（`utf-8-sig`）编码，避免 macOS/Windows Excel 直接双击打开中文或表头乱码。

### 6. Telegram 告警与配置
- 复用 `.env` 中的 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`、`JOURNAL_STALE_HOURS`（默认 `6`）。
- 仅在配置了 Token 和 Chat ID 时发送告警（未配置时记录到 stderr/日志，不阻断本地使用）。
- 告警去重/节流：在 `sync_cursors` 或元数据表中记录 `last_alert_at_ms`，同一类滞后告警避免每小时重复刷屏（如 6 小时内仅发送一次，恢复成功后可发一条恢复通知）。

## Risks / Trade-offs

- **[Risk] 币安条件单/算法单接口字段或 COIN-M 支持度差异** → Mitigation：实现前用只读探针核实实盘/文档返回结构；对 `allAlgoOrders` 的字段做容错解析，COIN-M 若不支持独立算法单接口则自动回退到 `allOrders` 并在日志标明。
- **[Risk] 窗口前老仓在首次同步前可能发生过加减仓，导致无法从成交推算真实杠杆与开仓时间** → Mitigation：明确标为 `is_incomplete = 1`，不编造开仓时间，使用快照中的 `entry_price` 和 `leverage` 补全当前持仓视图。
- **[Risk] VPS 正在写入 SQLite 时本地直接 `rsync` 可能导致拷贝到损坏文件** → Mitigation：SQLite 开启 WAL 模式，并在文档中提供通过 `ssh vps "sqlite3 ... '.backup ...'"` 后再 `rsync` 备份文件的安全拉取命令。
- **[Risk] 多空同时持仓且无该精确秒标记价时，资金费按持仓均价估算名义权重有微小偏差** → Mitigation：同一交易对同时多空时两边标的相同，价格因子约去，实际只需按「双方持仓数量绝对值比例」分摊即可精确无偏差。
- **[Risk] 取消跟踪 `account/latest.*` 与 `account/history/` 不会抹除 Git 历史提交中已存在的旧快照** → Mitigation：按用户决策仅 `git rm --cached` 移出后续跟踪并加入 `.gitignore`，在文档中提醒旧提交仍存在于历史记录中。

## Migration Plan

1. **Git 清理**：更新 `.gitignore`（忽略 `.env`、`journal/data/`、`journal/exports/`、`account/latest.*`、`account/history/`），执行 `git rm --cached` 移出已跟踪的账户快照文件（保留工作区文件）。
2. **分阶段实现**：
   - **Phase 1（USD-M MVP）**：共享客户端抽取 + `account/fetch_account.py` 回归验证 → SQLite Schema → USD-M 同步与快照 → 逐笔交易还原（含止损/止盈与资金费）→ CSV 导出 → Telegram 告警 → 单元测试。
   - **Phase 2（COIN-M 接入）**：接入 `dapi` 同步、COIN-M 合约面值/名义与原币 + USDT 双计价 → 补齐 COIN-M 单元测试。
3. **VPS 部署**：在非限制区 VPS 上 `git clone`，创建专用仅读 API Key 并绑定 VPS + 家庭 IP，写入 `.env` 并 `chmod 600 .env`，配置每小时 `cron` 执行 `python3 journal/cli.py sync` 及每日/定时 `check`，验证首次回填与告警通道。
4. **回滚**：`journal/` 为独立新目录；若出现问题可随时停用 cron，恢复 `account/fetch_account.py` 即可零影响回退。
