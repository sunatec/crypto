#!/usr/bin/env python3
"""SQLite 幂等去重、游标与快照追加。"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from journal.db import JournalDB  # noqa: E402


class TestJournalDB(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = JournalDB(Path(self.tmp.name) / "journal.db")

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def test_fill_dedup(self) -> None:
        item = {"id": 11, "symbol": "BTCUSDT", "orderId": 1, "side": "BUY", "positionSide": "LONG",
                "price": "100", "qty": "1", "quoteQty": "100", "realizedPnl": "0",
                "commission": "-0.04", "commissionAsset": "USDT", "maker": False, "time": 1000}
        self.assertTrue(self.db.upsert_fill("usdm-live", item))
        self.assertFalse(self.db.upsert_fill("usdm-live", item))
        self.db.commit()
        self.assertEqual(len(self.db.list_fills()), 1)

    def test_order_dedup_and_status_update(self) -> None:
        item = {"orderId": 9, "symbol": "BTCUSDT", "side": "SELL", "positionSide": "LONG",
                "type": "STOP_MARKET", "origType": "STOP_MARKET", "status": "NEW",
                "reduceOnly": True, "closePosition": False, "price": "0", "stopPrice": "90",
                "origQty": "1", "executedQty": "0", "time": 1000, "updateTime": 1000}
        self.assertTrue(self.db.upsert_order("usdm-live", item, "standard"))
        item["status"] = "CANCELED"
        item["updateTime"] = 2000
        self.assertFalse(self.db.upsert_order("usdm-live", item, "standard"))
        self.db.commit()
        orders = self.db.list_orders()
        self.assertEqual(len(orders), 1)
        self.assertEqual(orders[0]["status"], "CANCELED")

    def test_income_dedup_and_hash_fallback(self) -> None:
        with_id = {"tranId": 55, "symbol": "BTCUSDT", "incomeType": "FUNDING_FEE",
                   "income": "-1.2", "asset": "USDT", "time": 3000, "info": ""}
        no_id = {"symbol": "ETHUSDT", "incomeType": "COMMISSION", "income": "-0.1",
                 "asset": "USDT", "time": 4000, "info": "x"}
        self.assertTrue(self.db.upsert_income("usdm-live", with_id))
        self.assertFalse(self.db.upsert_income("usdm-live", with_id))
        self.assertTrue(self.db.upsert_income("usdm-live", no_id))
        self.assertFalse(self.db.upsert_income("usdm-live", no_id))
        self.db.commit()
        self.assertEqual(len(self.db.list_income()), 2)

    def test_cursor_update(self) -> None:
        self.db.set_cursor("usdm-live", "userTrades", "BTCUSDT", 1000, 10)
        self.db.commit()
        cur = self.db.get_cursor("usdm-live", "userTrades", "BTCUSDT")
        self.assertEqual(cur["last_time_ms"], 1000)
        self.assertEqual(cur["last_id"], "10")
        self.db.set_cursor("usdm-live", "userTrades", "BTCUSDT", 5000, 99)
        self.db.commit()
        cur = self.db.get_cursor("usdm-live", "userTrades", "BTCUSDT")
        self.assertEqual(cur["last_time_ms"], 5000)
        self.assertEqual(cur["last_id"], "99")

    def test_snapshots_append(self) -> None:
        a = self.db.insert_snapshot(env="live", usdm={"a": 1}, coinm=None, captured_at_ms=1,
                                    total_equity_usdt=10, positions=[{
                                        "account": "usdm-live", "symbol": "BTCUSDT",
                                        "position_side": "LONG", "position_amt": "1",
                                        "entry_price": "100", "mark_price": "101",
                                        "notional_usdt": 101, "unrealized_pnl": "1",
                                        "leverage": "5", "margin_type": "cross",
                                        "liquidation_price": "80",
                                    }])
        b = self.db.insert_snapshot(env="live", usdm={"a": 2}, coinm=None, captured_at_ms=2,
                                    total_equity_usdt=11)
        self.assertNotEqual(a, b)
        n = self.db.conn.execute("SELECT COUNT(*) AS c FROM account_snapshots").fetchone()["c"]
        self.assertEqual(n, 2)
        latest = self.db.latest_positions()
        # 第二条没有持仓，latest 为空
        self.assertEqual(latest, [])
        # 第一条仍在
        c1 = self.db.conn.execute(
            "SELECT COUNT(*) AS c FROM position_snapshots WHERE snapshot_id=?", (a,)
        ).fetchone()["c"]
        self.assertEqual(c1, 1)


if __name__ == "__main__":
    unittest.main()
