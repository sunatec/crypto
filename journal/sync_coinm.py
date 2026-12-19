"""COIN-M 历史同步；算法单端点不可用时降级到 allOrders。"""
from __future__ import annotations

import sys
from typing import Any

from journal.binance_client import BinanceAPIError
from journal.db import JournalDB
from journal.sync_usdm import gap_detected, lookback_start
from journal.util import (
    EPS,
    dumps,
    iter_windows,
    market_account,
    now_ms,
    paginate_by_id,
    paginate_by_time,
    to_float,
)


def _log(msg: str) -> None:
    print(msg, file=sys.stderr)


def _advance_cursor(db: JournalDB, account: str, stream: str, symbol: str, rows: list[dict],
                    time_key: str, id_key: str | None) -> None:
    if not rows:
        return
    last = max(rows, key=lambda r: (int(r.get(time_key) or 0), int(r.get(id_key) or 0) if id_key else 0))
    db.set_cursor(account, stream, symbol, int(last.get(time_key) or 0),
                  last.get(id_key) if id_key else None)


def fetch_coinm_snapshot(client: Any) -> dict:
    pos_raw = client.coinm_get("/dapi/v1/positionRisk")
    mode = client.coinm_get("/dapi/v1/positionSide/dual")
    acct = client.coinm_get("/dapi/v1/account")
    positions = pos_raw if isinstance(pos_raw, list) else [pos_raw]
    return {"account": acct, "position_mode": mode, "positions": positions}


def normalize_coinm_positions(account: str, positions: list[dict]) -> list[dict]:
    out = []
    for p in positions or []:
        amt = to_float(p.get("positionAmt"))
        if abs(amt) < EPS:
            continue
        mark = to_float(p.get("markPrice"))
        notional_coin = abs(to_float(p.get("notionalValue")))
        out.append({
            "account": account,
            "symbol": p.get("symbol"),
            "position_side": p.get("positionSide") or "BOTH",
            "position_amt": p.get("positionAmt"),
            "entry_price": p.get("entryPrice"),
            "mark_price": p.get("markPrice"),
            "notional_usdt": notional_coin * mark if mark else notional_coin,
            "unrealized_pnl": p.get("unRealizedProfit"),
            "leverage": p.get("leverage"),
            "margin_type": p.get("marginType"),
            "liquidation_price": p.get("liquidationPrice"),
        })
    return out


def _coinm_equity_usdt(acct: dict, positions: list[dict]) -> tuple[float, float, float]:
    """用持仓标记价把各资产保证金折成 USDT。"""
    prices: dict[str, float] = {}
    for p in positions:
        sym = p.get("symbol") or ""
        asset = sym.split("USD")[0] if "USD" in sym else ""
        mark = to_float(p.get("mark_price", p.get("markPrice")))
        if asset and mark:
            prices[asset] = mark
    equity = upnl = available = 0.0
    for a in acct.get("assets") or []:
        asset = a.get("asset") or ""
        px = prices.get(asset)
        if not px:
            continue
        equity += to_float(a.get("marginBalance")) * px
        upnl += to_float(a.get("unrealizedProfit")) * px
        available += to_float(a.get("availableBalance")) * px
    if not (acct.get("assets")):
        equity = sum(to_float(p.get("notional_usdt")) for p in positions)
    return equity, upnl, available


def sync_coinm(
    db: JournalDB,
    client: Any,
    env: str = "live",
    *,
    now: int | None = None,
    page_limit: int = 1000,
) -> dict:
    now = now or now_ms()
    account = market_account("coinm", env)
    gap = gap_detected(db, now)
    # dapi 各接口 limit 上限为 100，传更大值会报错或被截断导致分页提前结束
    page_limit = min(page_limit, 100)
    fills_added = orders_added = income_added = 0
    algo_fallback = False
    symbols: set[str] = set()

    start = lookback_start(db, account, "income", "", now)
    income_rows: list[dict] = []
    for a, b in iter_windows(start, now):
        rows = paginate_by_time(
            lambda p, c=client: c.coinm_get("/dapi/v1/income", p),
            start_ms=a, end_ms=b, page_limit=page_limit,
        )
        for row in rows:
            if db.upsert_income(account, row):
                income_added += 1
            if row.get("symbol"):
                symbols.add(row["symbol"])
        income_rows.extend(rows)
    _advance_cursor(db, account, "income", "", income_rows, "time", "tranId")

    snap = fetch_coinm_snapshot(client)
    raw_positions = snap["positions"] if isinstance(snap["positions"], list) else []
    for p in raw_positions:
        if abs(to_float(p.get("positionAmt"))) > EPS and p.get("symbol"):
            symbols.add(p["symbol"])
    symbols |= db.snapshot_symbols(account)

    def _stream(path: str, stream: str, id_key: str, time_key: str, source: str,
                id_param: str = "fromId") -> int:
        added = 0
        for symbol in sorted(symbols):
            start_s = lookback_start(db, account, stream, symbol, now)
            all_rows: list[dict] = []
            for a, b in iter_windows(start_s, now):
                rows = paginate_by_id(
                    lambda p, c=client, _path=path: c.coinm_get(_path, p),
                    id_key=id_key, time_key=time_key, start_ms=a, end_ms=b,
                    extra_params={"symbol": symbol}, page_limit=page_limit,
                    id_param=id_param,
                )
                for row in rows:
                    if source == "fill":
                        ok = db.upsert_fill(account, row)
                    else:
                        ok = db.upsert_order(account, row, source)
                    if ok:
                        added += 1
                all_rows.extend(rows)
            _advance_cursor(db, account, stream, symbol, all_rows, time_key, id_key)
        return added

    fills_added += _stream("/dapi/v1/userTrades", "userTrades", "id", "time", "fill")
    orders_added += _stream("/dapi/v1/allOrders", "allOrders", "orderId", "time", "standard",
                            id_param="orderId")
    try:
        orders_added += _stream("/dapi/v1/allAlgoOrders", "allAlgoOrders", "algoId", "createTime", "algo",
                                id_param="algoId")
    except BinanceAPIError as exc:
        algo_fallback = True
        _log(f"COIN-M 不支持 allAlgoOrders，降级仅用 allOrders: {exc}")

    positions = normalize_coinm_positions(account, raw_positions)
    acct = snap.get("account") or {}
    equity, upnl, available = _coinm_equity_usdt(acct, positions)
    db.commit()
    return {
        "account": account,
        "gap_detected": gap,
        "fills_added": fills_added,
        "orders_added": orders_added,
        "income_added": income_added,
        "algo_fallback": algo_fallback,
        "equity_usdt": equity,
        "unrealized_pnl_usdt": upnl,
        "available_usdt": available,
        "notional_usdt": sum(p["notional_usdt"] for p in positions),
        "raw_account": acct,
        "position_mode": snap.get("position_mode"),
        "raw_positions": raw_positions,
        "positions": positions,
        "raw_json": dumps(snap),
    }
