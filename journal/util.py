"""交易日记内部小工具：数值、时间窗口、JSON。"""
from __future__ import annotations

import json
import time
from collections.abc import Callable, Iterator
from typing import Any

EPS = 1e-12
DAY_MS = 24 * 3600 * 1000
WINDOW_MS = 7 * DAY_MS
MAX_LOOKBACK_DAYS = 89
OVERLAP_MS = 5 * 60 * 1000
STABLE_ASSETS = {"USDT", "USDC", "BUSD", "FDUSD", "TUSD", "DAI"}


def now_ms() -> int:
    return int(time.time() * 1000)


def to_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), default=str)


def market_account(market: str, env: str) -> str:
    """account 主键，例如 usdm-live / coinm-demo。"""
    return f"{market}-{env}"


def is_stable(asset: str | None) -> bool:
    return (asset or "").upper() in STABLE_ASSETS


def settlement_asset(account: str, symbol: str) -> str:
    if account.startswith("usdm"):
        return "USDT"
    if "USD" in (symbol or ""):
        return symbol.split("USD", 1)[0] or "COIN"
    return "COIN"


def iter_windows(start_ms: int, end_ms: int, span_ms: int = WINDOW_MS) -> Iterator[tuple[int, int]]:
    cursor = start_ms
    while cursor <= end_ms:
        yield cursor, min(cursor + span_ms - 1, end_ms)
        cursor += span_ms


def paginate_by_id(
    fetch_fn: Callable[[dict], list],
    *,
    id_key: str,
    time_key: str,
    start_ms: int,
    end_ms: int,
    extra_params: dict | None = None,
    page_limit: int = 1000,
    id_param: str = "fromId",
) -> list[dict]:
    """按起始 ID 续拉，避免 1000 条截断；结果限制在 [start_ms, end_ms]。

    id_param 因接口而异：userTrades=fromId、allOrders=orderId、allAlgoOrders=algoId。
    币安会忽略不认识的参数，传错会导致同一页被反复拉取。
    """
    out: list[dict] = []
    from_id: int | None = None
    extra = dict(extra_params or {})
    for _ in range(10000):
        params = dict(extra)
        params["limit"] = page_limit
        if from_id is None:
            params["startTime"] = start_ms
            params["endTime"] = end_ms
        else:
            params[id_param] = from_id
        rows = fetch_fn(params) or []
        if not rows:
            break
        rows = sorted(rows, key=lambda r: (
            int(r.get(time_key) or r.get("time") or r.get("updateTime") or 0),
            int(r.get(id_key) or 0),
        ))
        stop = False
        for row in rows:
            t = int(row.get(time_key) or row.get("time") or row.get("updateTime") or 0)
            if t < start_ms:
                continue
            if t > end_ms:
                stop = True
                break
            out.append(row)
        if stop or len(rows) < page_limit:
            break
        next_id = int(rows[-1].get(id_key) or 0) + 1
        if next_id <= 1 or (from_id is not None and next_id <= from_id):
            break
        from_id = next_id
    return out


def paginate_by_time(
    fetch_fn: Callable[[dict], list],
    *,
    start_ms: int,
    end_ms: int,
    time_key: str = "time",
    extra_params: dict | None = None,
    page_limit: int = 1000,
    id_fn: Callable[[dict], str] | None = None,
) -> list[dict]:
    """按时间窗口续拉（income 没有 fromId）。"""
    out: list[dict] = []
    seen: set[str] = set()
    cursor = start_ms
    extra = dict(extra_params or {})

    def ident(row: dict) -> str:
        if id_fn:
            return id_fn(row)
        for key in ("tranId", "id", "tradeId"):
            if row.get(key) not in (None, "", 0, "0"):
                return str(row[key])
        return dumps(row)

    for _ in range(10000):
        if cursor > end_ms:
            break
        params = dict(extra)
        params.update({"startTime": cursor, "endTime": end_ms, "limit": page_limit})
        rows = fetch_fn(params) or []
        if not rows:
            break
        max_t = cursor
        for row in rows:
            t = int(row.get(time_key) or 0)
            max_t = max(max_t, t)
            key = ident(row)
            if key in seen:
                continue
            seen.add(key)
            if start_ms <= t <= end_ms:
                out.append(row)
        if len(rows) < page_limit:
            break
        nxt = max_t if max_t > cursor else max_t + 1
        if all(int(r.get(time_key) or 0) == max_t for r in rows):
            nxt = max_t + 1
        if nxt <= cursor:
            nxt = cursor + 1
        cursor = nxt
    return out
