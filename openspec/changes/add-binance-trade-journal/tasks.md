# Tasks

## 1. Git 隔离、环境模板与共享只读客户端

- [x] 1.1 更新 `.gitignore` 忽略 `.env`、`journal/data/`、`journal/exports/`、`account/latest.*` 与 `account/history/`，执行 `git rm --cached` 移出已跟踪的账户快照文件（保留本地文件），并通过 `git status` 验证快照产物不再被跟踪
- [x] 1.2 新增 `.env.example`（包含 `BINANCE_API_KEY`、`BINANCE_API_SECRET`、`TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`、`JOURNAL_STALE_HOURS` 注释说明），验证不含真实密钥且与默认加载逻辑一致
- [x] 1.3 创建 `journal/` 包并实现 `journal/binance_client.py`（`.env` 加载、HMAC-SHA256 签名、只读 GET 请求、429/418/5xx 指数退避重试与 `Retry-After` 处理），编写 `tests/test_binance_client.py` 验证签名生成、重试逻辑与缺凭证报错
- [x] 1.4 调整 `account/fetch_account.py` 复用 `journal/binance_client.py` 的共享签名与请求函数，运行 `python3 account/fetch_account.py --help` 与语法/导入校验，确认其外部 CLI 参数与输出行为保持不变

## 2. SQLite 数据模型与持久化层

- [x] 2.1 实现 `journal/db.py`，初始化 WAL 模式 SQLite 数据库及全部表结构（`raw_fills`、`raw_orders`、`raw_income`、`account_snapshots`、`position_snapshots`、`sync_cursors`、`sync_runs`、`trades`、`trade_events`），提供按交易所 ID 幂等 upsert、游标读写与运行记录方法
- [x] 2.2 编写 `tests/test_journal_db.py`，验证重复写入同一成交/订单/收支时严格去重、游标更新正确、以及连续写入快照不覆盖历史记录

## 3. Phase 1：USD-M 历史同步与账户快照

- [x] 3.1 实现 `journal/sync_usdm.py`：先按 7 天窗口拉取 `/fapi/v1/income` 并结合 `/fapi/v2/positionRisk` 发现活跃交易对，再对每个交易对按 7 天窗口与 `fromId` 分页拉取 `/fapi/v1/userTrades`、`/fapi/v1/allOrders` 与 `/fapi/v1/allAlgoOrders`（含 5 分钟重叠回看与超过 89 天缺口标记）
- [x] 3.2 在同步流程中接入 USD-M 账户权益与持仓快照写入（`/fapi/v2/account`、`/fapi/v2/positionRisk`、`/fapi/v1/positionSide/dual`），保留历史快照并记录每次 `sync_runs` 状态
- [x] 3.3 编写 `tests/test_sync_usdm.py`（使用 mock HTTP 响应），验证交易对自动发现、分页截断续拉、增量回看去重、条件单 `allAlgoOrders` 落库及 >89 天缺口检测

## 4. 逐笔交易客观还原引擎

- [x] 4.1 实现 `journal/reconstruct.py` 仓位生命周期重放逻辑：按 `(account, symbol, position_side)` 从 0 到 0 切分交易，支持双向持仓与单向持仓（含跨零反转拆分），记录 `add_count`、`reduce_count`、`added_while_losing`、`max_qty`、`max_notional_usdt` 与 `trade_events` 子操作，并处理 `open` 及窗口前老仓 `incomplete`（含快照起点补全）
- [x] 4.2 在 `journal/reconstruct.py` 中实现止损/止盈挂单匹配（合并 `standard` 与 `algo` 历史委托判定 `had_stop_loss` / `had_take_profit`）、平仓方式分类（`manual` / `stop_loss` / `take_profit` / `liquidation`）以及资金费归属（同交易对多空同时持仓按持仓量绝对值比例分摊）
- [x] 4.3 编写 `tests/test_reconstruct.py`，覆盖完整开平仓、分批盈利加仓 vs 亏损加仓、单向跨零反转、挂止损后撤单、强平与止盈平仓分类、多空并发资金费分摊、以及窗口前老仓与当前持仓中场景

## 5. CSV 导出、Telegram 告警与 CLI

- [x] 5.1 实现 `journal/export.py`，从 SQLite 导出 `trades.csv`、`fills.csv`、`income.csv`（UTF-8 BOM 编码，保留 UTC 毫秒并附加 UTC+8 可读时间列），编写 `tests/test_export.py` 验证列完整、时区换算与编码正确
- [x] 5.2 实现 `journal/alert.py`，通过标准库 `urllib` 调用 Telegram Bot API，在同步失败、距上次成功同步超过 `JOURNAL_STALE_HOURS`（默认 6 小时）或检测到 >3 个月数据缺口时发送告警，并支持告警节流与未配置 Token 时静默降级；编写 `tests/test_alert.py` 验证各类告警触发与节流
- [x] 5.3 实现 `journal/cli.py`，提供 `sync`、`rebuild`、`export`、`check` 四个子命令及 `--env live|demo`、`--env-file`、`--db`、`--export-dir`、`--stale-hours` 参数，编写 `tests/test_cli.py` 验证 `rebuild` 零网络重算与 `sync` 后自动触发 `rebuild` + `export`

## 6. Phase 2：COIN-M 接入与原币/USDT 双计价

- [x] 6.1 实现 `journal/sync_coinm.py` 并集成到 `sync`：拉取 `dapi` 收支、当前持仓与快照、历史成交、普通历史订单及条件单（若 `dapi` 不支持独立算法单端点则降级仅用 `/dapi/v1/allOrders` 并记日志），将 USD-M 与 COIN-M 快照汇总至同一条 `account_snapshots`
- [x] 6.2 扩展 `journal/reconstruct.py` 与 `journal/export.py` 支持 COIN-M 原结算币种金额（如 BTC）与按平仓均价/最新标记价折算的 USDT 双计价列，编写 `tests/test_coinm.py` 验证 COIN-M 同步、降级处理与双计价折算精度

## 7. VPS 部署文档与端到端验证

- [x] 7.1 编写 `journal/README.md`，说明本地与 VPS 部署步骤（仅读 API Key 与 IP 白名单配置、`.env` `chmod 600`、每小时 `sync` 与 `check` 的 crontab 示例、基于 `sqlite3 .backup` + `rsync` 的安全拉取命令、数据表与 CSV 字段字典、以及 Git 历史旧快照说明）
- [x] 7.2 运行完整测试套件 `python3 -m unittest discover -s tests -p "test_*.py" -v` 及 CLI 离线冒烟流程（模拟数据库导入 → `rebuild` → `export` → `check`），确认所有测试通过且无未忽略的临时产物进入 `git status`
