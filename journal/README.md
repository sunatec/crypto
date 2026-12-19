# 币安合约交易日记（只读）

用 Python 3 标准库 + SQLite，把 USD-M / COIN-M 最近约 3 个月的成交、委托、收支和账户快照落到本地，再还原成「一开一平」逐笔记录，导出 CSV 供自己复盘。

**只发 GET，不会下单、撤单、改杠杆或划转。** 不计算胜率/盈亏比，不写文字结论。

## 1. 准备只读 API Key

1. 在币安开一个**独立** API Key，只勾选 **Enable Reading**，不要开交易/提现。
2. 打开 IP 白名单，填入：家里出口 IP + VPS IP。
3. 复制仓库根目录 `.env.example` 为 `.env`：

```bash
cp .env.example .env
chmod 600 .env
```

填写：

```
BINANCE_API_KEY=...
BINANCE_API_SECRET=...
TELEGRAM_BOT_TOKEN=          # 可选，告警用
TELEGRAM_CHAT_ID=            # 可选
JOURNAL_STALE_HOURS=6
```

默认读取仓库根目录 `.env`，也可用 `--env-file` 覆盖。

> `account/fetch_account.py` 仍默认读 `trade_analysis/.env`（保持原行为）。日记 CLI 默认读仓库根 `.env`。

## 2. 本地运行

```bash
# 首次回填（约 3 个月）+ 快照 + 逐笔还原 + 导出 CSV
python3 journal/cli.py sync --env live

# 仅用本地库重算逐笔（不访问网络）
python3 journal/cli.py rebuild --db journal/data/journal.db

# 只导出 CSV
python3 journal/cli.py export --export-dir journal/exports

# 健康检查（超时未同步则告警）
python3 journal/cli.py check --stale-hours 6
```

常用参数：`--env live|demo`、`--env-file`、`--db`、`--export-dir`、`--stale-hours`。

产物（均已 `.gitignore`）：

- `journal/data/journal.db`：主数据
- `journal/exports/trades.csv` / `fills.csv` / `income.csv`：UTF-8 BOM，带 UTC 毫秒和 UTC+8 列

## 3. VPS 定时同步

在非限制区 VPS 上 `git clone` 本仓库，放好 `.env` 并 `chmod 600`。crontab 示例（每小时 sync，每 30 分钟 check）：

```cron
15 * * * * cd /opt/crypto && /usr/bin/python3 journal/cli.py sync --env live >> /var/log/journal-sync.log 2>&1
*/30 * * * * cd /opt/crypto && /usr/bin/python3 journal/cli.py check --stale-hours 6 >> /var/log/journal-check.log 2>&1
```

告警：同步失败、超过 `JOURNAL_STALE_HOURS`（默认 6 小时）未成功、或距上次成功超过 89 天（REST 窗口外缺口）。同一类告警约 6 小时内只发一次。未配置 Telegram 时只写 stderr。

## 4. 从 VPS 安全拉取数据库

SQLite 开了 WAL。正在写入时直接 `rsync` 源库可能拷到半写文件。先在远端 `.backup` 再拉副本：

```bash
ssh vps 'sqlite3 /opt/crypto/journal/data/journal.db ".backup /tmp/journal.backup.db"'
rsync -avz vps:/tmp/journal.backup.db ./journal/data/journal.db
# CSV 可直接拉
rsync -avz vps:/opt/crypto/journal/exports/ ./journal/exports/
```

## 5. 表与 CSV 字段

时间一律存 **UTC 毫秒**。CSV 另加 `*_utc8`（`YYYY-MM-DD HH:MM:SS`）。

### 原始表

| 表 | 主键 | 含义 |
|---|---|---|
| `raw_fills` | account + symbol + trade_id | 成交 |
| `raw_orders` | account + order_source + order_id | 普通单 `standard` / 算法单 `algo` |
| `raw_income` | account + tran_id | 收支（缺 tranId 时用稳定哈希） |
| `account_snapshots` | 自增 id | 每次 sync 一条，USD-M + COIN-M 汇总 |
| `position_snapshots` | snapshot_id + 行 | 当时各仓位 |
| `sync_cursors` | account + stream + symbol | 增量游标 |
| `sync_runs` | 自增 id | 每次运行状态 / 缺口标记 |

### `trades.csv` 主要字段

`trade_uid, account, symbol, position_side, status(closed\|open\|incomplete), is_incomplete, open_time_ms, close_time_ms, duration_sec, avg_open_price, avg_close_price, max_qty, max_notional_usdt, leverage, add_count, reduce_count, added_while_losing, had_stop_loss, had_take_profit, close_reason(manual\|stop_loss\|take_profit\|liquidation\|open\|unknown), settlement_asset, realized_pnl, commission, funding_fee, net_pnl, realized_pnl_usdt, commission_usdt, funding_fee_usdt, net_pnl_usdt, close_ref_price, open_time_utc8, close_time_utc8`

COIN-M：`realized_pnl` 等为原结算币（如 BTC），`*_usdt` 按平仓均价（持仓中用最新标记价）折算。

## 6. Git 与旧快照说明

`.env`、`journal/data/`、`journal/exports/`、`account/latest.*`、`account/history/` 已忽略，并且账户快照已 `git rm --cached` 移出后续跟踪（本地文件仍在）。

**Git 历史里旧提交仍可能含有当时的 `account/latest.*`。** 需要从历史上抹掉属于破坏性操作，本仓库不做。不要把旧提交发到公开远端。

## 7. 测试

```bash
python3 -m unittest discover -s tests -p "test_*.py" -v
```
