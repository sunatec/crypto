#!/usr/bin/env python3
"""journal/binance_client.py：签名、重试、缺凭证。"""
from __future__ import annotations

import io
import sys
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from journal.binance_client import (  # noqa: E402
    BinanceAPIError,
    CredentialsError,
    credentials_from_env,
    http_get_json,
    load_env,
    sign_query,
)


class _FakeResp:
    def __init__(self, payload: bytes):
        self._payload = payload

    def read(self) -> bytes:
        return self._payload

    def __enter__(self) -> _FakeResp:
        return self

    def __exit__(self, *exc: object) -> None:
        return None


def _http_error(code: int, body: bytes = b"rate", retry_after: str | None = None) -> urllib.error.HTTPError:
    headers = {"Retry-After": retry_after} if retry_after is not None else {}
    return urllib.error.HTTPError("https://fapi.binance.com/fapi/v1/ping", code, "err", headers, io.BytesIO(body))


class TestSignQuery(unittest.TestCase):
    def test_hmac_sha256_hex(self) -> None:
        # 与币安文档一致的 HMAC-SHA256 向量
        secret = "NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5zA7j0"
        query = "symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559"
        self.assertEqual(
            sign_query(query, secret),
            "80a38fae5d006d06294d45dda162d148825517724d487c03c65ec3ed53faeaa3",
        )


class TestCredentials(unittest.TestCase):
    def test_missing_key_raises(self) -> None:
        with mock.patch.dict("os.environ", {"BINANCE_API_KEY": "", "BINANCE_API_SECRET": "x"}, clear=False):
            with self.assertRaises(CredentialsError) as ctx:
                credentials_from_env(".env")
        self.assertIn("BINANCE_API_KEY", str(ctx.exception))

    def test_placeholder_key_raises(self) -> None:
        env = {"BINANCE_API_KEY": "your_key_here", "BINANCE_API_SECRET": "abc"}
        with mock.patch.dict("os.environ", env, clear=False):
            with self.assertRaises(CredentialsError):
                credentials_from_env()

    def test_load_env_setdefault(self) -> None:
        import os
        import tempfile

        with mock.patch.dict("os.environ", {"BINANCE_API_KEY": "from-shell"}, clear=False):
            with tempfile.TemporaryDirectory() as td:
                tmp = Path(td) / "env"
                tmp.write_text("BINANCE_API_KEY=from-file\nBINANCE_API_SECRET=s\n", encoding="utf-8")
                load_env(tmp)
                self.assertEqual(os.environ["BINANCE_API_KEY"], "from-shell")
                self.assertEqual(os.environ.get("BINANCE_API_SECRET"), "s")


class TestHttpRetry(unittest.TestCase):
    def test_retries_429_then_success(self) -> None:
        sleeps: list[float] = []
        responses = [
            _http_error(429, retry_after="0"),
            _FakeResp(b'{"ok": true}'),
        ]

        def fake_urlopen(req, timeout=20):
            item = responses.pop(0)
            if isinstance(item, Exception):
                raise item
            return item

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen), \
             mock.patch("journal.binance_client.sleep", side_effect=sleeps.append):
            data = http_get_json("https://fapi.binance.com/fapi/v1/ping")
        self.assertEqual(data, {"ok": True})
        self.assertEqual(sleeps, [0.0])

    def test_retries_500_then_raises(self) -> None:
        def always_500(req, timeout=20):
            raise _http_error(500, b"boom")

        with mock.patch("urllib.request.urlopen", side_effect=always_500), \
             mock.patch("journal.binance_client.sleep"):
            with self.assertRaises(BinanceAPIError) as ctx:
                http_get_json("https://fapi.binance.com/fapi/v1/ping", max_retries=2)
        self.assertEqual(ctx.exception.code, 500)

    def test_400_does_not_retry(self) -> None:
        calls = {"n": 0}

        def once(req, timeout=20):
            calls["n"] += 1
            raise _http_error(400, b'{"code":-1121}')

        with mock.patch("urllib.request.urlopen", side_effect=once), \
             mock.patch("journal.binance_client.sleep") as sleep:
            with self.assertRaises(BinanceAPIError):
                http_get_json("https://fapi.binance.com/fapi/v1/ping")
        self.assertEqual(calls["n"], 1)
        sleep.assert_not_called()


if __name__ == "__main__":
    unittest.main()
