#!/usr/bin/env python3
"""逐笔还原：开平仓、亏损加仓、跨零、止损、强平、资金费、incomplete。"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from journal.db import JournalDB  # noqa: E402
from journal.reconstruct import rebuild  # noqa: E402


def fill(*, tid: int, side: str, qty: str, price: str, time: int, pnl: str = "0",
         pos: str = "LONG", order_id: int = 1, comm: str = "-0.01", symbol: str = "BTCUSDT",
         account: str = "usdm-live") -> dict:
    return {
        "id": tid, "symbol": symbol, "orderId": order_id, "side": side, "positionSide": pos,
        "price": price, "qty": qty, "quoteQty": str(float(price) * float(qty)),
        "realizedPnl": pnl, "commission": comm, "commissionAsset": "USDT",
        "maker": False, "time": time,
    }


class TestReconstruct(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = JournalDB(Path(self.tmp.name) / "j.db")

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def _load(self, fills: list[dict], orders: list[dict] | None = None,
              income: list[dict] | None = None, positions: list[dict] | None = None) -> list[dict]:
        for item in fills:
            self.db.upsert_fill(item.get("_account", "usdm-live"), item)
        for item in orders or []:
            self.db.upsert_order(item.get("_account", "usdm-live"), item, item.get("_source", "standard"))
        for item in income or []:
            self.db.upsert_income(item.get("_account", "usdm-live"), item)
        if positions is not None:
            self.db.insert_snapshot(env="live", usdm={}, coinm=None, captured_at_ms=9_999_999,
                                    positions=positions)
        self.db.commit()
        rows, _ = rebuild(self.db, now=10_000_000)
        return rows

    def test_full_round_trip(self) -> None:
        rows = self._load([
            fill(tid=1, side="BUY", qty="1", price="100", time=1000, pos="LONG"),
            fill(tid=2, side="SELL", qty="1", price="110", time=2000, pnl="10", pos="LONG", order_id=2),
        ])
        self.assertEqual(len(rows), 1)
        t = rows[0]
        self.assertEqual(t["status"], "closed")
        self.assertEqual(t["add_count"], 0)
        self.assertEqual(t["reduce_count"], 1)
        self.assertAlmostEqual(t["realized_pnl"], 10)
        self.assertEqual(t["close_reason"], "manual")
        self.assertGreater(t["max_qty"], 0)
        self.assertGreater(t["max_notional_usdt"], 0)

    def test_losing_add_vs_profit_add(self) -> None:
        losing = self._load([
            fill(tid=1, side="BUY", qty="1", price="100", time=1000),
            fill(tid=2, side="BUY", qty="1", price="90", time=1500),
            fill(tid=3, side="SELL", qty="2", price="95", time=2000, pnl="0"),
        ])[0]
        self.assertEqual(losing["add_count"], 1)
        self.assertEqual(losing["added_while_losing"], 1)

        self.tearDown()
        self.setUp()
        profit = self._load([
            fill(tid=1, side="BUY", qty="1", price="100", time=1000),
            fill(tid=2, side="BUY", qty="1", price="110", time=1500),
            fill(tid=3, side="SELL", qty="2", price="120", time=2000, pnl="20"),
        ])[0]
        self.assertEqual(profit["add_count"], 1)
        self.assertEqual(profit["added_while_losing"], 0)

    def test_one_way_cross_zero(self) -> None:
        rows = self._load([
            fill(tid=1, side="BUY", qty="1", price="100", time=1000, pos="BOTH"),
            fill(tid=2, side="SELL", qty="2", price="90", time=2000, pnl=" -10", pos="BOTH", order_id=2),
        ])
        sides = {r["position_side"]: r for r in rows}
        self.assertIn("LONG", sides)
        self.assertIn("SHORT", sides)
        self.assertEqual(sides["LONG"]["status"], "closed")
        self.assertEqual(sides["SHORT"]["status"], "open")
        self.assertAlmostEqual(sides["SHORT"]["max_qty"], 1)

    def test_stop_then_cancel(self) -> None:
        rows = self._load(
            [
                fill(tid=1, side="BUY", qty="1", price="100", time=1000, order_id=1),
                fill(tid=2, side="SELL", qty="1", price="105", time=3000, pnl="5", order_id=3),
            ],
            orders=[{
                "orderId": 2, "symbol": "BTCUSDT", "side": "SELL", "positionSide": "LONG",
                "type": "STOP_MARKET", "origType": "STOP_MARKET", "status": "CANCELED",
                "reduceOnly": True, "closePosition": True, "price": "0", "stopPrice": "90",
                "origQty": "1", "executedQty": "0", "time": 1500, "updateTime": 1800,
            }],
        )
        self.assertEqual(rows[0]["had_stop_loss"], 1)
        self.assertEqual(rows[0]["close_reason"], "manual")

    def test_take_profit_and_liquidation(self) -> None:
        tp = self._load(
            [
                fill(tid=1, side="BUY", qty="1", price="100", time=1000, order_id=1),
                fill(tid=2, side="SELL", qty="1", price="120", time=2000, pnl="20", order_id=9),
            ],
            orders=[{
                "orderId": 9, "symbol": "BTCUSDT", "side": "SELL", "positionSide": "LONG",
                "type": "MARKET", "origType": "TAKE_PROFIT_MARKET", "status": "FILLED",
                "reduceOnly": True, "closePosition": True, "price": "120", "stopPrice": "120",
                "origQty": "1", "executedQty": "1", "time": 2000, "updateTime": 2000,
            }],
        )[0]
        self.assertEqual(tp["had_take_profit"], 1)
        self.assertEqual(tp["close_reason"], "take_profit")

        self.tearDown()
        self.setUp()
        liq = self._load(
            [
                fill(tid=1, side="BUY", qty="1", price="100", time=1000, order_id=1),
                fill(tid=2, side="SELL", qty="1", price="80", time=4000, pnl="-20", order_id=8),
            ],
            income=[{
                "tranId": 77, "symbol": "BTCUSDT", "incomeType": "INSURANCE_CLEAR",
                "income": "-20", "asset": "USDT", "time": 4005, "info": "",
            }],
        )[0]
        self.assertEqual(liq["close_reason"], "liquidation")

    def test_funding_split_hedge(self) -> None:
        rows = self._load(
            [
                fill(tid=1, side="BUY", qty="2", price="100", time=1000, pos="LONG"),
                fill(tid=2, side="SELL", qty="3", price="100", time=1000, pos="SHORT"),
            ],
            income=[{
                "tranId": 1, "symbol": "BTCUSDT", "incomeType": "FUNDING_FEE",
                "income": "-10", "asset": "USDT", "time": 1500, "info": "",
            }],
            positions=[
                {"account": "usdm-live", "symbol": "BTCUSDT", "position_side": "LONG",
                 "position_amt": "2", "entry_price": "100", "mark_price": "100",
                 "notional_usdt": 200, "unrealized_pnl": "0", "leverage": "5",
                 "margin_type": "cross", "liquidation_price": "0"},
                {"account": "usdm-live", "symbol": "BTCUSDT", "position_side": "SHORT",
                 "position_amt": "-3", "entry_price": "100", "mark_price": "100",
                 "notional_usdt": 300, "unrealized_pnl": "0", "leverage": "5",
                 "margin_type": "cross", "liquidation_price": "0"},
            ],
        )
        by_side = {r["position_side"]: r for r in rows}
        self.assertAlmostEqual(by_side["LONG"]["funding_fee"], -4.0)
        self.assertAlmostEqual(by_side["SHORT"]["funding_fee"], -6.0)

    def test_incomplete_and_open_from_snapshot(self) -> None:
        # 窗口内只有平仓：反推起点后标 incomplete
        closed = self._load([
            fill(tid=1, side="SELL", qty="1", price="110", time=2000, pnl="5", pos="LONG"),
        ])
        self.assertEqual(len(closed), 1)
        self.assertEqual(closed[0]["status"], "incomplete")
        self.assertEqual(closed[0]["is_incomplete"], 1)

        self.tearDown()
        self.setUp()
        opened = self._load(
            [],
            positions=[{
                "account": "usdm-live", "symbol": "ETHUSDT", "position_side": "LONG",
                "position_amt": "2", "entry_price": "2000", "mark_price": "2100",
                "notional_usdt": 4200, "unrealized_pnl": "200", "leverage": "8",
                "margin_type": "cross", "liquidation_price": "1000",
            }],
        )
        self.assertEqual(len(opened), 1)
        self.assertEqual(opened[0]["status"], "open")
        self.assertEqual(opened[0]["is_incomplete"], 1)
        self.assertEqual(opened[0]["symbol"], "ETHUSDT")
        self.assertAlmostEqual(opened[0]["avg_open_price"], 2000)
        self.assertEqual(opened[0]["open_time_ms"], None)

    def test_multiple_incomplete_closes_unique_uid(self) -> None:
        # 同一方向连续多笔窗口前老仓平仓，trade_uid 不可冲突
        rows = self._load([
            fill(tid=10, side="SELL", qty="1", price="100", time=1000, pnl="2", pos="LONG"),
            fill(tid=11, side="SELL", qty="2", price="105", time=2000, pnl="5", pos="LONG"),
        ])
        self.assertEqual(len(rows), 2)
        self.assertNotEqual(rows[0]["trade_uid"], rows[1]["trade_uid"])
        self.assertTrue(all(r["status"] == "incomplete" for r in rows))


if __name__ == "__main__":
    unittest.main()
