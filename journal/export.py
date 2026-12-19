"""从 SQLite 导出 CSV（UTF-8 BOM + UTC+8 可读时间）。"""
from __future__ import annotations

import csv
from datetime import datetime, timedelta, timezone
from pathlib import Path

from journal.db import TRADE_COLUMNS, JournalDB

TZ8 = timezone(timedelta(hours=8))

FILL_COLUMNS = [
    "account", "symbol", "trade_id", "order_id", "side", "position_side",
    "price", "qty", "quote_qty", "realized_pnl", "commission", "commission_asset",
    "is_maker", "time_ms", "time_utc8",
]
INCOME_COLUMNS = [
    "account", "tran_id", "symbol", "income_type", "income", "asset",
    "time_ms", "info", "time_utc8",
]
TRADE_CSV_COLUMNS = TRADE_COLUMNS + ["open_time_utc8", "close_time_utc8"]


def ms_to_utc8(ms: int | None) -> str:
    if ms in (None, ""):
        return ""
    dt = datetime.fromtimestamp(int(ms) / 1000, tz=timezone.utc).astimezone(TZ8)
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def _write_csv(path: Path, columns: list[str], rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=columns, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow({k: row.get(k, "") for k in columns})


def export_csv(db: JournalDB, export_dir: str | Path) -> dict[str, Path]:
    dest = Path(export_dir)
    trades = []
    for row in db.list_trades():
        item = dict(row)
        item["open_time_utc8"] = ms_to_utc8(row.get("open_time_ms"))
        item["close_time_utc8"] = ms_to_utc8(row.get("close_time_ms"))
        trades.append(item)
    fills = []
    for row in db.list_fills():
        item = dict(row)
        item["time_utc8"] = ms_to_utc8(row.get("time_ms"))
        fills.append(item)
    income = []
    for row in db.list_income():
        item = dict(row)
        item["time_utc8"] = ms_to_utc8(row.get("time_ms"))
        income.append(item)
    paths = {
        "trades": dest / "trades.csv",
        "fills": dest / "fills.csv",
        "income": dest / "income.csv",
    }
    _write_csv(paths["trades"], TRADE_CSV_COLUMNS, trades)
    _write_csv(paths["fills"], FILL_COLUMNS, fills)
    _write_csv(paths["income"], INCOME_COLUMNS, income)
    return paths
