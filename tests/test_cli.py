#!/usr/bin/env python3
"""CLI：rebuild 零网络；sync 后自动 rebuild + export。"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from journal.cli import main, perform_sync  # noqa: E402
from journal.db import JournalDB  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_sync_usdm import FakeUSDM, NOW, _trade  # noqa: E402


class FakeCoinM:
    def coinm_get(self, path: str, params: dict | None = None) -> object:
        if path.endswith("/income"):
            return []
        if path.endswith("/positionRisk"):
            return []
        if path.endswith("/account"):
            return {"assets": []}
        if path.endswith("/positionSide/dual"):
            return {"dualSidePosition": False}
        if path.endswith("/userTrades") or path.endswith("/allOrders") or path.endswith("/allAlgoOrders"):
            return []
        raise AssertionError(path)


class CombinedClient(FakeUSDM, FakeCoinM):
    pass


class TestCLI(unittest.TestCase):
    def test_rebuild_makes_no_network_calls(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db_path = str(Path(td) / "j.db")
            db = JournalDB(db_path)
            db.upsert_fill("usdm-live", {
                "id": 1, "symbol": "BTCUSDT", "orderId": 1, "side": "BUY",
                "positionSide": "LONG", "price": "100", "qty": "1", "quoteQty": "100",
                "realizedPnl": "0", "commission": "0", "commissionAsset": "USDT",
                "maker": False, "time": 1000,
            })
            db.upsert_fill("usdm-live", {
                "id": 2, "symbol": "BTCUSDT", "orderId": 2, "side": "SELL",
                "positionSide": "LONG", "price": "110", "qty": "1", "quoteQty": "110",
                "realizedPnl": "10", "commission": "0", "commissionAsset": "USDT",
                "maker": False, "time": 2000,
            })
            db.commit()
            db.close()
            with mock.patch("journal.binance_client.api_get") as api, \
                 mock.patch("journal.binance_client.http_get_json") as http:
                code = main(["rebuild", "--db", db_path])
                api.assert_not_called()
                http.assert_not_called()
            self.assertEqual(code, 0)
            db = JournalDB(db_path)
            trades = db.list_trades()
            db.close()
            self.assertEqual(len(trades), 1)
            self.assertEqual(trades[0]["status"], "closed")
            self.assertEqual(main(["check", "--db", db_path, "--stale-hours", "6"]), 1)

    def test_sync_triggers_rebuild_and_export(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / "j.db"
            export_dir = Path(td) / "csv"
            db = JournalDB(db_path)
            client = CombinedClient()
            client.income = [{
                "tranId": 1, "symbol": "BTCUSDT", "incomeType": "COMMISSION",
                "income": "-1", "asset": "USDT", "time": NOW - 10, "info": "",
            }]
            client.trades["BTCUSDT"] = [
                _trade(1, t=NOW - 20),
                {**_trade(2, t=NOW - 10), "side": "SELL", "realizedPnl": "1"},
            ]
            perform_sync(db, client, str(export_dir), "live", 6, now=NOW, page_limit=50)
            self.assertTrue((export_dir / "trades.csv").exists())
            self.assertTrue((export_dir / "fills.csv").exists())
            self.assertTrue((export_dir / "income.csv").exists())
            self.assertGreaterEqual(len(db.list_trades()), 1)
            snaps = db.conn.execute("SELECT COUNT(*) AS c FROM account_snapshots").fetchone()["c"]
            self.assertEqual(snaps, 1)
            db.close()


if __name__ == "__main__":
    unittest.main()
