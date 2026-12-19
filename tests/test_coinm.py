#!/usr/bin/env python3
"""COIN-M 同步降级与原币/USDT 双计价。"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from journal.binance_client import BinanceAPIError  # noqa: E402
from journal.db import JournalDB  # noqa: E402
from journal.reconstruct import rebuild  # noqa: E402
from journal.sync_coinm import sync_coinm  # noqa: E402

NOW = 1_700_000_000_000


class FakeCoinM:
    def __init__(self, algo_ok: bool = True) -> None:
        self.algo_ok = algo_ok
        self.income = [{
            "tranId": 1, "symbol": "BTCUSD_PERP", "incomeType": "REALIZED_PNL",
            "income": "0.001", "asset": "BTC", "time": NOW - 100, "info": "",
        }]
        self.positions = [{
            "symbol": "BTCUSD_PERP", "positionAmt": "0", "positionSide": "BOTH",
            "entryPrice": "0", "markPrice": "50000", "notionalValue": "0",
            "unRealizedProfit": "0", "leverage": "10", "marginType": "cross",
            "liquidationPrice": "0",
        }]
        self.trades = [{
            "id": 1, "symbol": "BTCUSD_PERP", "orderId": 1, "side": "BUY",
            "positionSide": "LONG", "price": "50000", "qty": "10", "baseQty": "0.02",
            "realizedPnl": "0", "commission": "-0.00001", "commissionAsset": "BTC",
            "maker": False, "time": NOW - 50,
        }, {
            "id": 2, "symbol": "BTCUSD_PERP", "orderId": 2, "side": "SELL",
            "positionSide": "LONG", "price": "51000", "qty": "10", "baseQty": "0.0196",
            "realizedPnl": "0.001", "commission": "-0.00001", "commissionAsset": "BTC",
            "maker": False, "time": NOW - 10,
        }]
        self.orders = [{
            "orderId": 2, "symbol": "BTCUSD_PERP", "side": "SELL", "positionSide": "LONG",
            "type": "MARKET", "origType": "MARKET", "status": "FILLED",
            "reduceOnly": True, "closePosition": False, "price": "51000",
            "stopPrice": "0", "origQty": "10", "executedQty": "10",
            "time": NOW - 10, "updateTime": NOW - 10,
        }]
        self.account = {"assets": [{"asset": "BTC", "marginBalance": "1",
                                    "unrealizedProfit": "0", "availableBalance": "1"}]}
        self.calls: list[str] = []

    def coinm_get(self, path: str, params: dict | None = None) -> object:
        self.calls.append(path)
        params = dict(params or {})
        if path.endswith("/income"):
            return self.income
        if path.endswith("/positionRisk"):
            return self.positions
        if path.endswith("/account"):
            return self.account
        if path.endswith("/positionSide/dual"):
            return {"dualSidePosition": True}
        if path.endswith("/userTrades"):
            return self.trades
        if path.endswith("/allOrders"):
            return self.orders
        if path.endswith("/allAlgoOrders"):
            if not self.algo_ok:
                raise BinanceAPIError(400, "https://dapi.binance.com/dapi/v1/allAlgoOrders",
                                      '{"code":-1121,"msg":"Invalid symbol."}')
            return []
        raise AssertionError(path)


class TestCoinM(unittest.TestCase):
    def test_sync_and_algo_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db = JournalDB(Path(td) / "j.db")
            client = FakeCoinM(algo_ok=False)
            result = sync_coinm(db, client, "live", now=NOW, page_limit=100)
            self.assertTrue(result["algo_fallback"])
            self.assertEqual(len(db.list_fills("coinm-live")), 2)
            self.assertEqual(len(db.list_orders("coinm-live")), 1)
            self.assertTrue(any(p.endswith("/allOrders") for p in client.calls))
            db.close()

    def test_dual_pricing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db = JournalDB(Path(td) / "j.db")
            for item in FakeCoinM().trades:
                db.upsert_fill("coinm-live", item)
            db.commit()
            rows, _ = rebuild(db, now=NOW)
            self.assertEqual(len(rows), 1)
            t = rows[0]
            self.assertEqual(t["settlement_asset"], "BTC")
            self.assertAlmostEqual(t["realized_pnl"], 0.001)
            self.assertAlmostEqual(t["avg_close_price"] or 0, 51000, delta=1)
            self.assertAlmostEqual(t["realized_pnl_usdt"] or 0, 0.001 * 51000, delta=0.01)
            self.assertAlmostEqual(t["close_ref_price"] or 0, 51000, delta=1)
            # 名义价值须按 baseQty 折算：0.02 BTC × 50000 = 1000 USDT，而非 10 张 × 50000
            self.assertAlmostEqual(t["max_notional_usdt"] or 0, 1000, delta=1)
            db.close()

    def test_cross_zero_notional(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db = JournalDB(Path(td) / "j.db")
            # 单向持仓跨零反转：先买 10 张，再卖 20 张（平 10 张 + 开 10 张空）
            db.upsert_fill("coinm-live", {
                "id": 1, "symbol": "BTCUSD_PERP", "orderId": 1, "side": "BUY",
                "positionSide": "BOTH", "price": "50000", "qty": "10", "baseQty": "0.02",
                "realizedPnl": "0", "commission": "-0.00001", "commissionAsset": "BTC",
                "maker": False, "time": NOW - 50,
            })
            db.upsert_fill("coinm-live", {
                "id": 2, "symbol": "BTCUSD_PERP", "orderId": 2, "side": "SELL",
                "positionSide": "BOTH", "price": "51000", "qty": "20", "baseQty": "0.0392",
                "realizedPnl": "0.001", "commission": "-0.00002", "commissionAsset": "BTC",
                "maker": False, "time": NOW - 10,
            })
            db.commit()
            rows, _ = rebuild(db, now=NOW)
            self.assertEqual(len(rows), 2)
            for t in rows:
                # 每段 10 张，名义价值约 1000 USDT，拆分后 baseQty 按比例缩放
                self.assertAlmostEqual(t["max_notional_usdt"] or 0, 1000, delta=5)
            db.close()


if __name__ == "__main__":
    unittest.main()
