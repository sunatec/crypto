#!/usr/bin/env python3
"""CSV 导出：列完整、UTC+8、UTF-8 BOM。"""
from __future__ import annotations

import csv
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from journal.db import TRADE_COLUMNS, JournalDB  # noqa: E402
from journal.export import FILL_COLUMNS, INCOME_COLUMNS, TRADE_CSV_COLUMNS, export_csv  # noqa: E402


TS = 1_700_000_000_000  # 2023-11-14 22:13:20 UTC → 2023-11-15 06:13:20 UTC+8


class TestExport(unittest.TestCase):
    def test_columns_tz_and_bom(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db = JournalDB(Path(td) / "j.db")
            db.upsert_fill("usdm-live", {
                "id": 1, "symbol": "BTCUSDT", "orderId": 1, "side": "BUY",
                "positionSide": "LONG", "price": "100", "qty": "1", "quoteQty": "100",
                "realizedPnl": "0", "commission": "-0.04", "commissionAsset": "USDT",
                "maker": False, "time": TS,
            })
            db.upsert_income("usdm-live", {
                "tranId": 2, "symbol": "BTCUSDT", "incomeType": "FUNDING_FEE",
                "income": "-1", "asset": "USDT", "time": TS, "info": "",
            })
            db.replace_trades([{
                **{c: None for c in TRADE_COLUMNS},
                "trade_uid": "t1", "account": "usdm-live", "symbol": "BTCUSDT",
                "position_side": "LONG", "status": "closed", "is_incomplete": 0,
                "open_time_ms": TS, "close_time_ms": TS, "settlement_asset": "USDT",
            }], [])
            db.commit()
            dest = Path(td) / "out"
            paths = export_csv(db, dest)
            raw = paths["fills"].read_bytes()
            self.assertTrue(raw.startswith(b"\xef\xbb\xbf"))
            with paths["fills"].open(encoding="utf-8-sig", newline="") as fh:
                fills = list(csv.DictReader(fh))
            self.assertEqual(list(fills[0].keys()), FILL_COLUMNS)
            self.assertEqual(fills[0]["time_ms"], str(TS))
            self.assertEqual(fills[0]["time_utc8"], "2023-11-15 06:13:20")
            with paths["income"].open(encoding="utf-8-sig", newline="") as fh:
                income = list(csv.DictReader(fh))
            self.assertEqual(list(income[0].keys()), INCOME_COLUMNS)
            self.assertEqual(income[0]["time_utc8"], "2023-11-15 06:13:20")
            with paths["trades"].open(encoding="utf-8-sig", newline="") as fh:
                trades = list(csv.DictReader(fh))
            self.assertEqual(list(trades[0].keys()), TRADE_CSV_COLUMNS)
            self.assertEqual(trades[0]["open_time_utc8"], "2023-11-15 06:13:20")
            db.close()


if __name__ == "__main__":
    unittest.main()
