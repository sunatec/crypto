"""USD-M 历史成交 / 订单 / 收支同步与账户快照采集。"""
from __future__ import annotations

from typing import Any

from journal.binance_client import BinanceAPIError
from journal.db import JournalDB
from journal.util import (
    DAY_MS,
    EPS,
    MAX_LOOKBACK_DAYS,
    OVERLAP_MS,
    dumps,
    iter_windows,
    market_account,
    now_ms,
    paginate_by_id,
    paginate_by_time,
    to_float,
)


def lookback_start(db: JournalDB, account: str, stream: str, symbol: str, now: int) -> int:
    floor = now - MAX_LOOKBACK_DAYS * DAY_MS
    cur = db.get_cursor(account, stream, symbol)
    if not cur or not cur.get("last_time_ms"):
        return floor
    return max(int(cur["last_time_ms"]) - OVERLAP_MS, floor)


def gap_detected(db: JournalDB, now: int) -> bool:
    last = db.last_successful_run()
    if not last or not last.get("finished_at_ms"):
        return False
    return now - int(last["finished_at_ms"]) > MAX_LOOKBACK_DAYS * DAY_MS


def _advance_cursor(db: JournalDB, account: str, stream: str, symbol: str, rows: list[dict],
                    time_key: str, id_key: str | None) -> None:
    if not rows:
        return
    last = max(rows, key=lambda r: (int(r.get(time_key) or 0), int(r.get(id_key) or 0) if id_key else 0))
    db.set_cursor(account, stream, symbol, int(last.get(time_key) or 0),
                  last.get(id_key) if id_key else None)


def fetch_usdm_snapshot(client: Any) -> dict:
    """账户权益、持仓模式、当前持仓。"""
    try:
        pos_raw = client.usdm_get("/fapi/v2/positionRisk")
    except BinanceAPIError:
        pos_raw = client.usdm_get("/fapi/v3/positionRisk")
    mode = client.usdm_get("/fapi/v1/positionSide/dual")
    acct = client.usdm_get("/fapi/v2/account")
    positions = pos_raw if isinstance(pos_raw, list) else [pos_raw]
    return {"account": acct, "position_mode": mode, "positions": positions}


def normalize_usdm_positions(account: str, positions: list[dict]) -> list[dict]:
    out = []
    for p in positions or []:
        amt = to_float(p.get("positionAmt"))
        if abs(amt) < EPS:
            continue
        out.append({
            "account": account,
            "symbol": p.get("symbol"),
            "position_side": p.get("positionSide") or "BOTH",
            "position_amt": p.get("positionAmt"),
            "entry_price": p.get("entryPrice"),
            "mark_price": p.get("markPrice"),
            "notional_usdt": abs(to_float(p.get("notional"))),
            "unrealized_pnl": p.get("unRealizedProfit"),
            "leverage": p.get("leverage"),
            "margin_type": p.get("marginType"),
            "liquidation_price": p.get("liquidationPrice"),
        })
    return out


def _income_symbols_and_store(db: JournalDB, client: Any, account: str, now: int,
                              page_limit: int) -> tuple[set[str], int]:
    symbols: set[str] = set()
    added = 0
    start = lookback_start(db, account, "income", "", now)
    all_rows: list[dict] = []
    for a, b in iter_windows(start, now):
        rows = paginate_by_time(
            lambda p, _client=client: _client.usdm_get("/fapi/v1/income", p),
            start_ms=a, end_ms=b, page_limit=page_limit,
        )
        for row in rows:
            if db.upsert_income(account, row):
                added += 1
            if row.get("symbol"):
                symbols.add(row["symbol"])
        all_rows.extend(rows)
    _advance_cursor(db, account, "income", "", all_rows, "time", "tranId")
    return symbols, added


def _sync_symbol_stream(
    db: JournalDB,
    fetch,
    *,
    account: str,
    stream: str,
    symbol: str,
    now: int,
    id_key: str,
    time_key: str,
    page_limit: int,
    store,
    id_param: str = "fromId",
) -> int:
    start = lookback_start(db, account, stream, symbol, now)
    added = 0
    all_rows: list[dict] = []
    for a, b in iter_windows(start, now):
        rows = paginate_by_id(
            fetch,
            id_key=id_key,
            time_key=time_key,
            start_ms=a,
            end_ms=b,
            extra_params={"symbol": symbol},
            page_limit=page_limit,
            id_param=id_param,
        )
        for row in rows:
            if store(row):
                added += 1
        all_rows.extend(rows)
    _advance_cursor(db, account, stream, symbol, all_rows, time_key, id_key)
    return added


def sync_usdm(
    db: JournalDB,
    client: Any,
    env: str = "live",
    *,
    now: int | None = None,
    page_limit: int = 1000,
) -> dict:
    """拉取 USD-M 原始数据并返回快照字段（不写 snapshot，由 CLI 汇总）。"""
    now = now or now_ms()
    account = market_account("usdm", env)
    gap = gap_detected(db, now)
    fills_added = orders_added = 0

    symbols, income_added = _income_symbols_and_store(db, client, account, now, page_limit)
    snap = fetch_usdm_snapshot(client)
    raw_positions = snap["positions"] if isinstance(snap["positions"], list) else []
    for p in raw_positions:
        if abs(to_float(p.get("positionAmt"))) > EPS and p.get("symbol"):
            symbols.add(p["symbol"])
    symbols |= db.snapshot_symbols(account)

    for symbol in sorted(symbols):
        fills_added += _sync_symbol_stream(
            db, lambda p, c=client: c.usdm_get("/fapi/v1/userTrades", p),
            account=account, stream="userTrades", symbol=symbol, now=now,
            id_key="id", time_key="time", page_limit=page_limit,
            store=lambda row, acc=account: db.upsert_fill(acc, row),
        )
        orders_added += _sync_symbol_stream(
            db, lambda p, c=client: c.usdm_get("/fapi/v1/allOrders", p),
            account=account, stream="allOrders", symbol=symbol, now=now,
            id_key="orderId", time_key="time", page_limit=page_limit,
            store=lambda row, acc=account: db.upsert_order(acc, row, "standard"),
            id_param="orderId",
        )
        try:
            orders_added += _sync_symbol_stream(
                db, lambda p, c=client: c.usdm_get("/fapi/v1/allAlgoOrders", p),
                account=account, stream="allAlgoOrders", symbol=symbol, now=now,
                id_key="algoId", time_key="createTime", page_limit=page_limit,
                store=lambda row, acc=account: db.upsert_order(acc, row, "algo"),
                id_param="algoId",
            )
        except BinanceAPIError:
            # 个别环境无算法单接口时跳过，不阻断成交同步
            pass

    acct = snap.get("account") or {}
    positions = normalize_usdm_positions(account, raw_positions)
    db.commit()
    return {
        "account": account,
        "gap_detected": gap,
        "fills_added": fills_added,
        "orders_added": orders_added,
        "income_added": income_added,
        "equity_usdt": to_float(acct.get("totalMarginBalance")),
        "unrealized_pnl_usdt": to_float(acct.get("totalUnrealizedProfit")),
        "available_usdt": to_float(acct.get("availableBalance")),
        "notional_usdt": sum(p["notional_usdt"] for p in positions),
        "raw_account": acct,
        "position_mode": snap.get("position_mode"),
        "raw_positions": raw_positions,
        "positions": positions,
        "raw_json": dumps(snap),
    }
