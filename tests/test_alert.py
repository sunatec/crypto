#!/usr/bin/env python3
"""Telegram 告警触发与节流。"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from journal.alert import (  # noqa: E402
    THROTTLE_MS,
    alert_gap,
    alert_recovered,
    alert_sync_failed,
    emit_alert,
    maybe_alert_stale,
)
from journal.db import JournalDB  # noqa: E402
from journal.util import MAX_LOOKBACK_DAYS  # noqa: E402


class TestAlert(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = JournalDB(Path(self.tmp.name) / "j.db")
        self.sent: list[str] = []

        def fake_send(token: str, chat_id: str, text: str) -> None:
            self.sent.append(text)

        self.send = fake_send
        self.env = {
            "TELEGRAM_BOT_TOKEN": "123:abc",
            "TELEGRAM_CHAT_ID": "99",
        }

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def test_sync_failed_and_gap(self) -> None:
        with mock.patch.dict("os.environ", self.env, clear=False):
            self.assertTrue(alert_sync_failed(self.db, "HTTP 401", now=1000, send_fn=self.send))
            self.assertTrue(alert_gap(self.db, now=1000, send_fn=self.send))
        self.assertEqual(len(self.sent), 2)
        self.assertIn("失败", self.sent[0])
        self.assertIn(str(MAX_LOOKBACK_DAYS), self.sent[1])

    def test_stale_when_no_success(self) -> None:
        with mock.patch.dict("os.environ", self.env, clear=False):
            self.assertTrue(maybe_alert_stale(self.db, 6, now=10_000, send_fn=self.send))
        self.assertEqual(len(self.sent), 1)

    def test_stale_after_threshold(self) -> None:
        rid = self.db.start_run(1)
        self.db.finish_run(rid, status="success", finished_at_ms=1)
        with mock.patch.dict("os.environ", self.env, clear=False):
            self.assertFalse(maybe_alert_stale(self.db, 6, now=1 + 3 * 3600 * 1000, send_fn=self.send))
            self.assertTrue(maybe_alert_stale(self.db, 6, now=1 + 7 * 3600 * 1000, send_fn=self.send))
        self.assertEqual(len(self.sent), 1)

    def test_throttle(self) -> None:
        with mock.patch.dict("os.environ", self.env, clear=False):
            self.assertTrue(emit_alert(self.db, "stale", "a", now=1000, send_fn=self.send))
            self.assertFalse(emit_alert(self.db, "stale", "b", now=1000 + THROTTLE_MS - 1, send_fn=self.send))
            self.assertTrue(emit_alert(self.db, "stale", "c", now=1000 + THROTTLE_MS, send_fn=self.send))
        self.assertEqual(len(self.sent), 2)

    def test_silent_without_token(self) -> None:
        env = {"TELEGRAM_BOT_TOKEN": "", "TELEGRAM_CHAT_ID": ""}
        with mock.patch.dict("os.environ", env, clear=False):
            ok = alert_sync_failed(self.db, "boom", now=1, send_fn=self.send)
        self.assertFalse(ok)
        self.assertEqual(self.sent, [])

    def test_recovered_only_once(self) -> None:
        with mock.patch.dict("os.environ", self.env, clear=False):
            alert_sync_failed(self.db, "boom", now=1000, send_fn=self.send)
            self.assertTrue(alert_recovered(self.db, now=2000, send_fn=self.send))
            # 后续成功同步不应再重复发恢复通知
            self.assertFalse(alert_recovered(self.db, now=3000, send_fn=self.send))
            self.assertFalse(alert_recovered(self.db, now=4000, send_fn=self.send))
        self.assertEqual(sum("恢复" in s for s in self.sent), 1)


if __name__ == "__main__":
    unittest.main()
