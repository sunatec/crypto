#!/usr/bin/env python3
"""USD-M 同步：交易对发现、分页、回看去重、算法单、缺口标记。"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from journal.db import JournalDB  # noqa: E402
from journal.sync_usdm import sync_usdm  # noqa: E402
from journal.util import DAY_MS, MAX_LOOKBACK_DAYS  # noqa: E402


NOW = 1_700_000_000_000


def _trade(i: int, symbol: str = "BTCUSDT", t: int | None = None) -> dict:
    return {
        "id": i, "symbol": symbol, "orderId": i, "side": "BUY", "positionSide": "LONG",
        "price": "100", "qty": "0.01", "quoteQty": "1", "realizedPnl": "0",
        "commission": "-0.001", "commissionAsset": "USDT", "maker": False,
        "time": t if t is not None else NOW - 1000 + i,
    }


class FakeUSDM:
    def __init__(self) -> None:
        self.income: list[dict] = []
        self.positions: list[dict] = []
        self.trades: dict[str, list[dict]] = {}
        self.orders: dict[str, list[dict]] = {}
        self.algo: dict[str, list[dict]] = {}
        self.account = {
            "totalMarginBalance": "1000",
            "totalUnrealizedProfit": "2",
            "availableBalance": "800",
        }
        self.dual = {"dualSidePosition": True}
        self.calls: list[tuple[str, dict]] = []

    def usdm_get(self, path: str, params: dict | None = None) -> object:
        params = dict(params or {})
        self.calls.append((path, params))
        if path.endswith("/income"):
            return self._by_time(self.income, params)
        if path.endswith("/positionRisk"):
            return self.positions
        if path.endswith("/account"):
            return self.account
        if path.endswith("/positionSide/dual"):
            return self.dual
        if path.endswith("/userTrades"):
            return self._page(self.trades.get(params.get("symbol"), []), params, "id", "time", "fromId")
        if path.endswith("/allOrders"):
            return self._page(self.orders.get(params.get("symbol"), []), params, "orderId", "time", "orderId")
        if path.endswith("/allAlgoOrders"):
            return self._page(self.algo.get(params.get("symbol"), []), params, "algoId", "createTime", "algoId")
        raise AssertionError(path)

    def _by_time(self, rows: list[dict], params: dict) -> list[dict]:
        start = int(params.get("startTime") or 0)
        end = int(params.get("endTime") or 10**18)
        limit = int(params.get("limit") or 1000)
        return [r for r in rows if start <= int(r["time"]) <= end][:limit]

    def _page(self, rows: list[dict], params: dict, id_key: str, time_key: str, id_param: str) -> list[dict]:
        # 忠实模拟币安：各端点只认自己的起始 ID 参数，传错（如对 allOrders 传 fromId）会被忽略
        limit = int(params.get("limit") or 1000)
        if id_param in params:
            fid = int(params[id_param])
            sliced = [r for r in rows if int(r[id_key]) >= fid]
            return sliced[:limit]
        start = int(params.get("startTime") or 0)
        end = int(params.get("endTime") or 10**18)
        sliced = [r for r in rows if start <= int(r.get(time_key) or r.get("time") or 0) <= end]
        return sliced[:limit]


class TestSyncUSDM(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = JournalDB(Path(self.tmp.name) / "j.db")
        self.client = FakeUSDM()

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def test_discover_from_income_and_positions(self) -> None:
        self.client.income = [
            {"tranId": 1, "symbol": "ETHUSDT", "incomeType": "REALIZED_PNL",
             "income": "1", "asset": "USDT", "time": NOW - 1000, "info": ""},
        ]
        self.client.positions = [
            {"symbol": "BTCUSDT", "positionAmt": "0.2", "positionSide": "LONG",
             "entryPrice": "100", "markPrice": "101", "notional": "20.2",
             "unRealizedProfit": "0.2", "leverage": "5", "marginType": "cross",
             "liquidationPrice": "50"},
            {"symbol": "XRPUSDT", "positionAmt": "0", "positionSide": "BOTH"},
        ]
        self.client.trades["ETHUSDT"] = [_trade(1, "ETHUSDT")]
        self.client.trades["BTCUSDT"] = [_trade(2, "BTCUSDT")]
        sync_usdm(self.db, self.client, "live", now=NOW, page_limit=100)
        symbols = {f["symbol"] for f in self.db.list_fills()}
        self.assertEqual(symbols, {"ETHUSDT", "BTCUSDT"})

    def test_pagination_from_id(self) -> None:
        trades = [_trade(i, t=NOW - 5000 + i) for i in range(1, 1003)]
        self.client.income = [{"tranId": 1, "symbol": "BTCUSDT", "incomeType": "COMMISSION",
                               "income": "-1", "asset": "USDT", "time": NOW - 10, "info": ""}]
        self.client.trades["BTCUSDT"] = trades
        result = sync_usdm(self.db, self.client, "live", now=NOW, page_limit=1000)
        self.assertEqual(result["fills_added"], 1002)
        from_id_calls = [p for path, p in self.client.calls if path.endswith("/userTrades") and "fromId" in p]
        self.assertTrue(from_id_calls)

    def test_all_orders_pagination_uses_order_id(self) -> None:
        # allOrders 须用 orderId 续拉（而非 fromId），否则超出首页的订单会丢失
        self.client.income = [{"tranId": 1, "symbol": "BTCUSDT", "incomeType": "COMMISSION",
                               "income": "-1", "asset": "USDT", "time": NOW - 10, "info": ""}]
        self.client.orders["BTCUSDT"] = [{
            "orderId": i, "symbol": "BTCUSDT", "side": "BUY", "positionSide": "LONG",
            "type": "LIMIT", "origType": "LIMIT", "status": "FILLED", "reduceOnly": False,
            "closePosition": False, "price": "100", "stopPrice": "0", "origQty": "0.01",
            "executedQty": "0.01", "time": NOW - 5000 + i, "updateTime": NOW - 5000 + i,
        } for i in range(1, 1003)]
        result = sync_usdm(self.db, self.client, "live", now=NOW, page_limit=1000)
        self.assertEqual(result["orders_added"], 1002)
        order_calls = [p for path, p in self.client.calls if path.endswith("/allOrders")]
        self.assertTrue(any("orderId" in p for p in order_calls))
        self.assertFalse(any("fromId" in p for p in order_calls))

    def test_overlap_dedup(self) -> None:
        self.client.income = [{"tranId": 1, "symbol": "BTCUSDT", "incomeType": "COMMISSION",
                               "income": "-1", "asset": "USDT", "time": NOW - 10, "info": ""}]
        self.client.trades["BTCUSDT"] = [_trade(7)]
        sync_usdm(self.db, self.client, "live", now=NOW, page_limit=50)
        again = sync_usdm(self.db, self.client, "live", now=NOW, page_limit=50)
        self.assertEqual(len(self.db.list_fills()), 1)
        self.assertEqual(again["fills_added"], 0)

    def test_algo_orders_stored(self) -> None:
        self.client.income = [{"tranId": 1, "symbol": "BTCUSDT", "incomeType": "COMMISSION",
                               "income": "-1", "asset": "USDT", "time": NOW - 10, "info": ""}]
        self.client.algo["BTCUSDT"] = [{
            "algoId": 88, "symbol": "BTCUSDT", "side": "SELL", "positionSide": "LONG",
            "orderType": "STOP_MARKET", "algoType": "CONDITIONAL", "algoStatus": "CANCELED",
            "triggerPrice": "90", "quantity": "1", "reduceOnly": True, "closePosition": False,
            "createTime": NOW - 20, "updateTime": NOW - 5, "price": "0",
        }]
        sync_usdm(self.db, self.client, "live", now=NOW, page_limit=50)
        orders = self.db.list_orders()
        self.assertEqual(len(orders), 1)
        self.assertEqual(orders[0]["order_source"], "algo")
        self.assertEqual(orders[0]["order_type"], "STOP_MARKET")

    def test_gap_over_89_days(self) -> None:
        old = NOW - (MAX_LOOKBACK_DAYS + 2) * DAY_MS
        rid = self.db.start_run(old)
        self.db.finish_run(rid, status="success", finished_at_ms=old)
        result = sync_usdm(self.db, self.client, "live", now=NOW, page_limit=10)
        self.assertTrue(result["gap_detected"])


if __name__ == "__main__":
    unittest.main()
