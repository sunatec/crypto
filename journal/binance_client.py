"""币安合约只读 REST 客户端：.env 加载、HMAC 签名、GET 与限流重试。"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

LIVE = {"usdm": "https://fapi.binance.com", "coinm": "https://dapi.binance.com"}
DEMO = {"usdm": "https://demo-fapi.binance.com", "coinm": "https://demo-dapi.binance.com"}

# 可在测试中替换，避免真的 sleep
sleep = time.sleep
DEFAULT_TIMEOUT = 20
MAX_RETRIES = 5
RETRY_STATUSES = {418, 429} | set(range(500, 600))


class BinanceAPIError(Exception):
    """币安 HTTP / 网络错误。"""

    def __init__(self, code: int, url: str, body: str):
        self.code = code
        self.url = url
        self.body = body
        path = url.split("?", 1)[0]
        super().__init__(f"HTTP {code} on {path}: {body}")


class CredentialsError(Exception):
    """缺少有效 API 凭证。"""


def load_env(path: Path) -> None:
    """读取 KEY=VALUE 到 os.environ（已存在的环境变量优先）。"""
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def credentials_from_env(env_file: str | Path | None = None) -> tuple[str, str]:
    """读取 BINANCE_API_KEY / SECRET；占位值视为缺失。"""
    key = os.environ.get("BINANCE_API_KEY", "").strip()
    secret = os.environ.get("BINANCE_API_SECRET", "").strip()
    if not key or not secret or key.lower().startswith("your"):
        where = str(env_file) if env_file else ".env"
        raise CredentialsError(
            f"未找到有效凭证，请检查 {where} 中的 BINANCE_API_KEY / BINANCE_API_SECRET"
        )
    return key, secret


def sign_query(query: str, secret: str) -> str:
    """HMAC-SHA256 签名（hex）。"""
    return hmac.new(secret.encode(), query.encode(), hashlib.sha256).hexdigest()


def _retry_wait_seconds(headers: Any, delay: float) -> float:
    raw = ""
    if headers is not None:
        raw = headers.get("Retry-After") or headers.get("retry-after") or ""
    try:
        return max(float(raw), 0.0)
    except (TypeError, ValueError):
        return delay


def http_get_json(
    url: str,
    headers: dict[str, str] | None = None,
    timeout: int = DEFAULT_TIMEOUT,
    max_retries: int = MAX_RETRIES,
) -> Any:
    """只读 GET，对 429/418/5xx 与瞬时网络错误做指数退避。"""
    delay = 0.5
    last_error: Exception | None = None
    for attempt in range(max_retries + 1):
        req = urllib.request.Request(url, headers=headers or {}, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "replace")
            err = BinanceAPIError(exc.code, url, body)
            if exc.code in RETRY_STATUSES and attempt < max_retries:
                sleep(_retry_wait_seconds(exc.headers, delay))
                delay = min(delay * 2, 30)
                last_error = err
                continue
            raise err from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_error = BinanceAPIError(0, url, str(exc))
            if attempt < max_retries:
                sleep(delay)
                delay = min(delay * 2, 30)
                continue
            raise last_error from exc
    assert last_error is not None
    raise last_error


def api_get(
    base: str,
    path: str,
    params: dict | None,
    key: str,
    secret: str,
    timeout: int = DEFAULT_TIMEOUT,
    max_retries: int = MAX_RETRIES,
) -> Any:
    """带签名的只读 GET。"""
    payload = {k: v for k, v in (params or {}).items() if v is not None}
    payload["timestamp"] = int(time.time() * 1000)
    payload["recvWindow"] = 60000
    query = urllib.parse.urlencode(payload)
    payload["signature"] = sign_query(query, secret)
    url = f"{base}{path}?{urllib.parse.urlencode(payload)}"
    return http_get_json(url, {"X-MBX-APIKEY": key}, timeout=timeout, max_retries=max_retries)


class BinanceClient:
    """按环境切换 USD-M / COIN-M 只读 GET。"""

    def __init__(self, key: str, secret: str, env: str = "live"):
        self.key = key
        self.secret = secret
        self.env = env
        self.bases = LIVE if env == "live" else DEMO

    def usdm_get(self, path: str, params: dict | None = None) -> Any:
        return api_get(self.bases["usdm"], path, params, self.key, self.secret)

    def coinm_get(self, path: str, params: dict | None = None) -> Any:
        return api_get(self.bases["coinm"], path, params, self.key, self.secret)
