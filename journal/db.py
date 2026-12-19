"""SQLite 主存储：WAL、原始表幂等写入、派生表全量重建。"""
from __future__ import annotations

import hashlib
import sqlite3
from pathlib import Path
from typing import Any

from journal.util import dumps, now_ms, to_float

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS raw_fills (
    account TEXT NOT NULL,
    symbol TEXT NOT NULL,
    trade_id INTEGER NOT NULL,
    order_id INTEGER,
    side TEXT,
    position_side TEXT,
    price TEXT,
    qty TEXT,
    quote_qty TEXT,
    realized_pnl TEXT,
    commission TEXT,
    commission_asset TEXT,
    is_maker INTEGER,
    time_ms INTEGER,
    raw_json TEXT,
    PRIMARY KEY (account, symbol, trade_id)
);

CREATE TABLE IF NOT EXISTS raw_orders (
    account TEXT NOT NULL,
    order_source TEXT NOT NULL,
    order_id INTEGER NOT NULL,
    symbol TEXT,
    side TEXT,
    position_side TEXT,
    order_type TEXT,
    orig_type TEXT,
    status TEXT,
    reduce_only INTEGER,
    close_position INTEGER,
    price TEXT,
    stop_price TEXT,
    orig_qty TEXT,
    executed_qty TEXT,
    time_ms INTEGER,
    update_time_ms INTEGER,
    raw_json TEXT,
    PRIMARY KEY (account, order_source, order_id)
);

CREATE TABLE IF NOT EXISTS raw_income (
    account TEXT NOT NULL,
    tran_id TEXT NOT NULL,
    symbol TEXT,
    income_type TEXT,
    income TEXT,
    asset TEXT,
    time_ms INTEGER,
    info TEXT,
    raw_json TEXT,
    PRIMARY KEY (account, tran_id)
);

CREATE TABLE IF NOT EXISTS account_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    captured_at_ms INTEGER NOT NULL,
    env TEXT,
    total_equity_usdt REAL,
    unrealized_pnl_usdt REAL,
    total_notional_usdt REAL,
    available_balance_usdt REAL,
    usdm_json TEXT,
    coinm_json TEXT
);

CREATE TABLE IF NOT EXISTS position_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    snapshot_id INTEGER NOT NULL,
    account TEXT,
    symbol TEXT,
    position_side TEXT,
    position_amt TEXT,
    entry_price TEXT,
    mark_price TEXT,
    notional_usdt REAL,
    unrealized_pnl TEXT,
    leverage TEXT,
    margin_type TEXT,
    liquidation_price TEXT,
    FOREIGN KEY (snapshot_id) REFERENCES account_snapshots(id)
);

CREATE TABLE IF NOT EXISTS sync_cursors (
    account TEXT NOT NULL,
    stream TEXT NOT NULL,
    symbol TEXT NOT NULL,
    last_time_ms INTEGER,
    last_id TEXT,
    updated_at_ms INTEGER,
    PRIMARY KEY (account, stream, symbol)
);

CREATE TABLE IF NOT EXISTS sync_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at_ms INTEGER,
    finished_at_ms INTEGER,
    status TEXT,
    error_summary TEXT,
    gap_detected INTEGER DEFAULT 0,
    fills_added INTEGER DEFAULT 0,
    orders_added INTEGER DEFAULT 0,
    income_added INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS trades (
    trade_uid TEXT PRIMARY KEY,
    account TEXT,
    symbol TEXT,
    position_side TEXT,
    status TEXT,
    is_incomplete INTEGER,
    open_time_ms INTEGER,
    close_time_ms INTEGER,
    duration_sec INTEGER,
    avg_open_price REAL,
    avg_close_price REAL,
    max_qty REAL,
    max_notional_usdt REAL,
    leverage REAL,
    add_count INTEGER,
    reduce_count INTEGER,
    added_while_losing INTEGER,
    had_stop_loss INTEGER,
    had_take_profit INTEGER,
    close_reason TEXT,
    settlement_asset TEXT,
    realized_pnl REAL,
    commission REAL,
    funding_fee REAL,
    net_pnl REAL,
    realized_pnl_usdt REAL,
    commission_usdt REAL,
    funding_fee_usdt REAL,
    net_pnl_usdt REAL,
    close_ref_price REAL
);

CREATE TABLE IF NOT EXISTS trade_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trade_uid TEXT NOT NULL,
    event_index INTEGER,
    time_ms INTEGER,
    action TEXT,
    price REAL,
    qty REAL,
    position_before REAL,
    position_after REAL,
    avg_price_before REAL,
    added_while_losing INTEGER,
    trade_id INTEGER,
    order_id INTEGER,
    FOREIGN KEY (trade_uid) REFERENCES trades(trade_uid)
);

CREATE INDEX IF NOT EXISTS idx_fills_time ON raw_fills(account, symbol, time_ms);
CREATE INDEX IF NOT EXISTS idx_orders_time ON raw_orders(account, symbol, time_ms);
CREATE INDEX IF NOT EXISTS idx_income_time ON raw_income(account, symbol, time_ms);
CREATE INDEX IF NOT EXISTS idx_events_uid ON trade_events(trade_uid);
"""

TRADE_COLUMNS = [
    "trade_uid", "account", "symbol", "position_side", "status", "is_incomplete",
    "open_time_ms", "close_time_ms", "duration_sec", "avg_open_price", "avg_close_price",
    "max_qty", "max_notional_usdt", "leverage", "add_count", "reduce_count",
    "added_while_losing", "had_stop_loss", "had_take_profit", "close_reason",
    "settlement_asset", "realized_pnl", "commission", "funding_fee", "net_pnl",
    "realized_pnl_usdt", "commission_usdt", "funding_fee_usdt", "net_pnl_usdt",
    "close_ref_price",
]


def income_tran_id(item: dict) -> str:
    """币安 tranId，缺失时用稳定哈希兜底。"""
    tran = item.get("tranId")
    if tran not in (None, "", 0, "0"):
        return str(tran)
    payload = dumps({
        "symbol": item.get("symbol"),
        "incomeType": item.get("incomeType"),
        "income": item.get("income"),
        "asset": item.get("asset"),
        "time": item.get("time"),
        "info": item.get("info"),
        "tradeId": item.get("tradeId"),
    })
    return "h:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]


def _as_int(value: Any, default: int | None = None) -> int | None:
    try:
        if value is None or value == "":
            return default
        return int(float(value))
    except (TypeError, ValueError):
        return default


def _flag(value: Any) -> int:
    if isinstance(value, str):
        return 1 if value.lower() in ("true", "1", "yes") else 0
    return 1 if value else 0


class JournalDB:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(self.path))
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.conn.commit()

    def close(self) -> None:
        self.conn.close()

    def __enter__(self) -> JournalDB:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def upsert_fill(self, account: str, item: dict) -> bool:
        trade_id = _as_int(item.get("id") if item.get("id") is not None else item.get("tradeId"))
        symbol = item.get("symbol") or ""
        if trade_id is None or not symbol:
            return False
        cur = self.conn.execute(
            "INSERT OR IGNORE INTO raw_fills(account, symbol, trade_id, order_id, side, position_side, "
            "price, qty, quote_qty, realized_pnl, commission, commission_asset, is_maker, time_ms, raw_json) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                account, symbol, trade_id, _as_int(item.get("orderId")),
                item.get("side"), item.get("positionSide") or "BOTH",
                str(item.get("price", "")), str(item.get("qty", "")),
                str(item.get("quoteQty", item.get("baseQty", ""))),
                str(item.get("realizedPnl", "")), str(item.get("commission", "")),
                item.get("commissionAsset"),
                1 if item.get("maker") else 0,
                _as_int(item.get("time"), 0), dumps(item),
            ),
        )
        return cur.rowcount == 1

    def upsert_order(self, account: str, item: dict, source: str = "standard") -> bool:
        if source == "algo":
            order_id = _as_int(item.get("algoId") if item.get("algoId") is not None else item.get("orderId"))
            order_type = item.get("orderType") or item.get("type")
            orig_type = item.get("origType") or item.get("algoType") or order_type
            status = item.get("algoStatus") or item.get("status")
            stop_price = item.get("triggerPrice") or item.get("stopPrice")
            time_ms = _as_int(item.get("createTime") or item.get("time"), 0)
            update_ms = _as_int(item.get("updateTime"), time_ms)
        else:
            order_id = _as_int(item.get("orderId") if item.get("orderId") is not None else item.get("algoId"))
            order_type = item.get("type")
            orig_type = item.get("origType") or order_type
            status = item.get("status")
            stop_price = item.get("stopPrice")
            time_ms = _as_int(item.get("time"), 0)
            update_ms = _as_int(item.get("updateTime"), time_ms)
        if order_id is None:
            return False
        existed = self.conn.execute(
            "SELECT 1 FROM raw_orders WHERE account=? AND order_source=? AND order_id=?",
            (account, source, order_id),
        ).fetchone()
        self.conn.execute(
            "INSERT OR REPLACE INTO raw_orders(account, order_source, order_id, symbol, side, position_side, "
            "order_type, orig_type, status, reduce_only, close_position, price, stop_price, orig_qty, "
            "executed_qty, time_ms, update_time_ms, raw_json) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                account, source, order_id, item.get("symbol"), item.get("side"),
                item.get("positionSide") or "BOTH", order_type, orig_type, status,
                _flag(item.get("reduceOnly")), _flag(item.get("closePosition")),
                str(item.get("price", "")), str(stop_price or ""),
                str(item.get("origQty") or item.get("quantity") or ""),
                str(item.get("executedQty") or item.get("executedQty") or ""),
                time_ms, update_ms, dumps(item),
            ),
        )
        return existed is None

    def upsert_income(self, account: str, item: dict) -> bool:
        tran_id = income_tran_id(item)
        cur = self.conn.execute(
            "INSERT OR IGNORE INTO raw_income(account, tran_id, symbol, income_type, income, asset, "
            "time_ms, info, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                account, tran_id, item.get("symbol") or "",
                item.get("incomeType") or item.get("income_type"),
                str(item.get("income", "")), item.get("asset"),
                _as_int(item.get("time"), 0), str(item.get("info") or ""), dumps(item),
            ),
        )
        return cur.rowcount == 1

    def get_cursor(self, account: str, stream: str, symbol: str = "") -> dict | None:
        row = self.conn.execute(
            "SELECT * FROM sync_cursors WHERE account=? AND stream=? AND symbol=?",
            (account, stream, symbol),
        ).fetchone()
        return dict(row) if row else None

    def set_cursor(self, account: str, stream: str, symbol: str, last_time_ms: int,
                   last_id: str | int | None = None) -> None:
        self.conn.execute(
            "INSERT INTO sync_cursors(account, stream, symbol, last_time_ms, last_id, updated_at_ms) "
            "VALUES (?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(account, stream, symbol) DO UPDATE SET "
            "last_time_ms=excluded.last_time_ms, last_id=excluded.last_id, updated_at_ms=excluded.updated_at_ms",
            (account, stream, symbol, last_time_ms, None if last_id is None else str(last_id), now_ms()),
        )

    def delete_cursor(self, account: str, stream: str, symbol: str = "") -> None:
        self.conn.execute(
            "DELETE FROM sync_cursors WHERE account=? AND stream=? AND symbol=?",
            (account, stream, symbol),
        )

    def start_run(self, started_at_ms: int | None = None) -> int:
        cur = self.conn.execute(
            "INSERT INTO sync_runs(started_at_ms, status) VALUES (?, ?)",
            (started_at_ms or now_ms(), "running"),
        )
        self.conn.commit()
        return int(cur.lastrowid)

    def finish_run(self, run_id: int, *, status: str, error_summary: str | None = None,
                   gap_detected: bool = False, fills_added: int = 0, orders_added: int = 0,
                   income_added: int = 0, finished_at_ms: int | None = None) -> None:
        self.conn.execute(
            "UPDATE sync_runs SET finished_at_ms=?, status=?, error_summary=?, gap_detected=?, "
            "fills_added=?, orders_added=?, income_added=? WHERE id=?",
            (finished_at_ms or now_ms(), status, error_summary, 1 if gap_detected else 0,
             fills_added, orders_added, income_added, run_id),
        )
        self.conn.commit()

    def last_successful_run(self) -> dict | None:
        row = self.conn.execute(
            "SELECT * FROM sync_runs WHERE status='success' ORDER BY finished_at_ms DESC LIMIT 1"
        ).fetchone()
        return dict(row) if row else None

    def insert_snapshot(
        self,
        *,
        env: str,
        usdm: dict | None,
        coinm: dict | None,
        captured_at_ms: int | None = None,
        positions: list[dict] | None = None,
        total_equity_usdt: float = 0.0,
        unrealized_pnl_usdt: float = 0.0,
        total_notional_usdt: float = 0.0,
        available_balance_usdt: float = 0.0,
    ) -> int:
        cur = self.conn.execute(
            "INSERT INTO account_snapshots(captured_at_ms, env, total_equity_usdt, unrealized_pnl_usdt, "
            "total_notional_usdt, available_balance_usdt, usdm_json, coinm_json) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                captured_at_ms or now_ms(), env, total_equity_usdt, unrealized_pnl_usdt,
                total_notional_usdt, available_balance_usdt,
                dumps(usdm) if usdm is not None else None,
                dumps(coinm) if coinm is not None else None,
            ),
        )
        snapshot_id = int(cur.lastrowid)
        for pos in positions or []:
            self.conn.execute(
                "INSERT INTO position_snapshots(snapshot_id, account, symbol, position_side, position_amt, "
                "entry_price, mark_price, notional_usdt, unrealized_pnl, leverage, margin_type, liquidation_price) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    snapshot_id, pos.get("account"), pos.get("symbol"), pos.get("position_side"),
                    str(pos.get("position_amt", "")), str(pos.get("entry_price", "")),
                    str(pos.get("mark_price", "")), to_float(pos.get("notional_usdt")),
                    str(pos.get("unrealized_pnl", "")), str(pos.get("leverage", "")),
                    pos.get("margin_type"), str(pos.get("liquidation_price", "")),
                ),
            )
        self.conn.commit()
        return snapshot_id

    def latest_positions(self) -> list[dict]:
        row = self.conn.execute(
            "SELECT id FROM account_snapshots ORDER BY captured_at_ms DESC, id DESC LIMIT 1"
        ).fetchone()
        if not row:
            return []
        rows = self.conn.execute(
            "SELECT * FROM position_snapshots WHERE snapshot_id=?", (row["id"],)
        ).fetchall()
        return [dict(r) for r in rows]

    def snapshot_symbols(self, account: str) -> set[str]:
        rows = self.conn.execute(
            "SELECT DISTINCT symbol FROM position_snapshots WHERE account=? AND symbol IS NOT NULL AND symbol!=''",
            (account,),
        ).fetchall()
        return {r["symbol"] for r in rows}

    def list_fills(self, account: str | None = None) -> list[dict]:
        if account:
            rows = self.conn.execute(
                "SELECT * FROM raw_fills WHERE account=? ORDER BY time_ms, trade_id", (account,)
            ).fetchall()
        else:
            rows = self.conn.execute("SELECT * FROM raw_fills ORDER BY time_ms, trade_id").fetchall()
        return [dict(r) for r in rows]

    def list_orders(self, account: str | None = None) -> list[dict]:
        if account:
            rows = self.conn.execute(
                "SELECT * FROM raw_orders WHERE account=? ORDER BY time_ms, order_id", (account,)
            ).fetchall()
        else:
            rows = self.conn.execute("SELECT * FROM raw_orders ORDER BY time_ms, order_id").fetchall()
        return [dict(r) for r in rows]

    def list_income(self, account: str | None = None) -> list[dict]:
        if account:
            rows = self.conn.execute(
                "SELECT * FROM raw_income WHERE account=? ORDER BY time_ms, tran_id", (account,)
            ).fetchall()
        else:
            rows = self.conn.execute("SELECT * FROM raw_income ORDER BY time_ms, tran_id").fetchall()
        return [dict(r) for r in rows]

    def list_trades(self) -> list[dict]:
        rows = self.conn.execute(
            "SELECT * FROM trades ORDER BY open_time_ms, trade_uid"
        ).fetchall()
        return [dict(r) for r in rows]

    def list_trade_events(self, trade_uid: str | None = None) -> list[dict]:
        if trade_uid:
            rows = self.conn.execute(
                "SELECT * FROM trade_events WHERE trade_uid=? ORDER BY event_index", (trade_uid,)
            ).fetchall()
        else:
            rows = self.conn.execute(
                "SELECT * FROM trade_events ORDER BY trade_uid, event_index"
            ).fetchall()
        return [dict(r) for r in rows]

    def replace_trades(self, trades: list[dict], events: list[dict]) -> None:
        self.conn.execute("DELETE FROM trade_events")
        self.conn.execute("DELETE FROM trades")
        placeholders = ",".join("?" * len(TRADE_COLUMNS))
        cols = ",".join(TRADE_COLUMNS)
        for trade in trades:
            self.conn.execute(
                f"INSERT INTO trades({cols}) VALUES ({placeholders})",
                [trade.get(c) for c in TRADE_COLUMNS],
            )
        for ev in events:
            self.conn.execute(
                "INSERT INTO trade_events(trade_uid, event_index, time_ms, action, price, qty, "
                "position_before, position_after, avg_price_before, added_while_losing, trade_id, order_id) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    ev.get("trade_uid"), ev.get("event_index"), ev.get("time_ms"), ev.get("action"),
                    ev.get("price"), ev.get("qty"), ev.get("position_before"), ev.get("position_after"),
                    ev.get("avg_price_before"), ev.get("added_while_losing"),
                    ev.get("trade_id"), ev.get("order_id"),
                ),
            )
        self.conn.commit()

    def commit(self) -> None:
        self.conn.commit()
