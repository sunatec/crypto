"""从原始成交/订单/收支重放仓位生命周期，生成逐笔交易（零网络）。"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from journal.db import JournalDB
from journal.util import EPS, is_stable, now_ms, settlement_asset, to_float

STOP_TYPES = {"STOP", "STOP_MARKET", "TRAILING_STOP_MARKET", "STOP_LOSS", "STOP_LOSS_LIMIT"}
TP_TYPES = {"TAKE_PROFIT", "TAKE_PROFIT_MARKET", "TAKE_PROFIT_LIMIT"}
LIQ_WINDOW_MS = 5 * 60 * 1000


def _side_delta(position_side: str, fill_side: str, qty: float) -> float:
    """该方向仓位变化：正数加仓，负数减仓。"""
    if position_side == "SHORT":
        return qty if fill_side == "SELL" else -qty
    return qty if fill_side == "BUY" else -qty


def _losing_add(position_side: str, fill_price: float, avg_open: float | None) -> bool:
    if avg_open is None:
        return False
    if position_side == "LONG":
        return fill_price < avg_open - EPS
    return fill_price > avg_open + EPS


def _position_notional(trade: "LiveTrade", fill: dict, price: float) -> float | None:
    """COIN-M 的 qty 是合约张数，名义价值须用 baseQty（quote_qty 列）折算，而非张数×价格。"""
    if not trade.account.startswith("coinm"):
        return None
    contracts = to_float(fill.get("qty"))
    base_qty = to_float(fill.get("quote_qty"))
    if contracts <= EPS:
        return None
    return trade.qty * base_qty * price / contracts


def _order_types(order: dict) -> set[str]:
    values = {
        str(order.get("order_type") or "").upper(),
        str(order.get("orig_type") or "").upper(),
    }
    raw = order.get("raw_json")
    if raw:
        try:
            obj = json.loads(raw) if isinstance(raw, str) else raw
            for key in ("type", "origType", "orderType", "algoType"):
                if obj.get(key):
                    values.add(str(obj[key]).upper())
        except (TypeError, ValueError, json.JSONDecodeError):
            pass
    values.discard("")
    return values


def _client_order_id(order: dict) -> str:
    raw = order.get("raw_json")
    if not raw:
        return ""
    try:
        obj = json.loads(raw) if isinstance(raw, str) else raw
        return str(obj.get("clientOrderId") or obj.get("clientAlgoId") or "")
    except (TypeError, ValueError, json.JSONDecodeError):
        return ""


@dataclass
class LiveTrade:
    account: str
    symbol: str
    position_side: str
    qty: float = 0.0
    avg_open: float | None = None
    open_time: int | None = None
    first_trade_id: int | None = None
    is_incomplete: bool = False
    add_count: int = 0
    reduce_count: int = 0
    added_while_losing: bool = False
    max_qty: float = 0.0
    max_notional: float = 0.0
    realized_pnl: float = 0.0
    commission: float = 0.0
    funding_fee: float = 0.0
    close_qty: float = 0.0
    close_notional: float = 0.0
    leverage: float | None = None
    events: list[dict] = field(default_factory=list)

    def touch_max(self, price: float, notional: float | None = None) -> None:
        self.max_qty = max(self.max_qty, abs(self.qty))
        n = abs(self.qty) * abs(price or 0.0) if notional is None else abs(notional)
        self.max_notional = max(self.max_notional, n)


def _new_trade(account: str, symbol: str, side: str, *, incomplete: bool = False,
               qty: float = 0.0, avg_open: float | None = None, leverage: float | None = None,
               price: float = 0.0, notional: float | None = None) -> LiveTrade:
    trade = LiveTrade(
        account=account, symbol=symbol, position_side=side,
        qty=abs(qty), avg_open=avg_open, is_incomplete=incomplete, leverage=leverage,
    )
    trade.touch_max(price or (avg_open or 0.0), notional)
    return trade


def _append_event(trade: LiveTrade, *, action: str, fill: dict, price: float, qty: float,
                  before: float, after: float, avg_before: float | None, losing: bool) -> None:
    trade.events.append({
        "time_ms": fill.get("time_ms"),
        "action": action,
        "price": price,
        "qty": abs(qty),
        "position_before": before,
        "position_after": after,
        "avg_price_before": avg_before,
        "added_while_losing": 1 if losing else 0,
        "trade_id": fill.get("trade_id"),
        "order_id": fill.get("order_id"),
    })


def _apply_delta(trade: LiveTrade, delta: float, fill: dict, realized_pnl: float | None = None) -> str:
    price = to_float(fill.get("price"))
    before = trade.qty
    avg_before = trade.avg_open
    losing = False
    pnl = to_float(fill.get("realized_pnl") if realized_pnl is None else realized_pnl)
    comm = to_float(fill.get("commission"))
    if trade.first_trade_id is None and fill.get("trade_id") is not None:
        trade.first_trade_id = fill.get("trade_id")
    if delta > EPS:
        action = "open" if before <= EPS else "add"
        if action == "add":
            trade.add_count += 1
            losing = _losing_add(trade.position_side, price, trade.avg_open)
            if losing:
                trade.added_while_losing = True
            if trade.avg_open is not None and before > EPS:
                trade.avg_open = (trade.avg_open * before + price * delta) / (before + delta)
            elif trade.avg_open is None:
                trade.avg_open = price
        else:
            trade.open_time = int(fill.get("time_ms") or 0)
            trade.first_trade_id = fill.get("trade_id")
            if trade.avg_open is None:
                trade.avg_open = price
        trade.qty = before + delta
        trade.commission += comm
        after = trade.qty
        trade.touch_max(price, _position_notional(trade, fill, price))
        _append_event(trade, action=action, fill=fill, price=price, qty=delta,
                      before=before, after=after, avg_before=avg_before, losing=losing)
        return action

    red = min(before, -delta) if before > EPS else -delta
    action = "close" if before + delta <= EPS else "reduce"
    trade.reduce_count += 1
    trade.qty = max(0.0, before + delta)
    if abs(trade.qty) < EPS:
        trade.qty = 0.0
        action = "close"
    trade.realized_pnl += pnl
    trade.commission += comm
    trade.close_qty += red
    trade.close_notional += red * price
    after = trade.qty
    _append_event(trade, action=action, fill=fill, price=price, qty=red,
                  before=before, after=after, avg_before=avg_before, losing=False)
    return action


def _split_fill(fill: dict, qty: float, pnl_share: float, comm_share: float) -> dict:
    cloned = dict(fill)
    orig_qty = to_float(fill.get("qty"))
    ratio = qty / orig_qty if orig_qty > EPS else 0.0
    cloned["qty"] = qty
    cloned["quote_qty"] = to_float(fill.get("quote_qty")) * ratio
    cloned["realized_pnl"] = pnl_share
    cloned["commission"] = comm_share
    return cloned


def _finalize(trade: LiveTrade, *, status: str, close_reason: str, close_time: int | None,
              mark_price: float | None = None) -> dict:
    open_time = trade.open_time
    duration = None
    if open_time is not None and close_time is not None:
        duration = max(0, int((close_time - open_time) / 1000))
    avg_close = (trade.close_notional / trade.close_qty) if trade.close_qty > EPS else None
    ref = avg_close if avg_close else mark_price
    asset = settlement_asset(trade.account, trade.symbol)
    uid = "|".join([
        trade.account, trade.symbol, trade.position_side,
        str(open_time if open_time is not None else "inc"),
        str(trade.first_trade_id if trade.first_trade_id is not None else "snap"),
    ])
    net = trade.realized_pnl + trade.commission + trade.funding_fee
    usdt_linear = trade.account.startswith("usdm") or is_stable(asset)
    row = {
        "trade_uid": uid,
        "account": trade.account,
        "symbol": trade.symbol,
        "position_side": trade.position_side,
        "status": status,
        "is_incomplete": 1 if trade.is_incomplete else 0,
        "open_time_ms": open_time,
        "close_time_ms": close_time,
        "duration_sec": duration,
        "avg_open_price": trade.avg_open,
        "avg_close_price": avg_close,
        "max_qty": trade.max_qty,
        "max_notional_usdt": trade.max_notional,
        "leverage": trade.leverage,
        "add_count": trade.add_count,
        "reduce_count": trade.reduce_count,
        "added_while_losing": 1 if trade.added_while_losing else 0,
        "had_stop_loss": 0,
        "had_take_profit": 0,
        "close_reason": close_reason,
        "settlement_asset": asset,
        "realized_pnl": trade.realized_pnl,
        "commission": trade.commission,
        "funding_fee": trade.funding_fee,
        "net_pnl": net,
        "close_ref_price": ref,
        "_events": trade.events,
        "_live": trade,
    }
    if usdt_linear:
        row["realized_pnl_usdt"] = trade.realized_pnl
        row["commission_usdt"] = trade.commission
        row["funding_fee_usdt"] = trade.funding_fee
        row["net_pnl_usdt"] = net
    else:
        row["realized_pnl_usdt"] = trade.realized_pnl * ref if ref else None
        row["commission_usdt"] = trade.commission * ref if ref else None
        row["funding_fee_usdt"] = trade.funding_fee * ref if ref else None
        row["net_pnl_usdt"] = net * ref if ref else None
    return row


def _qty_at(events: list[dict], time_ms: int) -> float:
    if not events:
        return 0.0
    pos = to_float(events[0].get("position_before"))
    for ev in events:
        if int(ev.get("time_ms") or 0) <= time_ms:
            pos = to_float(ev.get("position_after"))
        else:
            break
    return pos


def _match_sl_tp(row: dict, orders: list[dict], now: int) -> None:
    start = int(row["open_time_ms"] or 0)
    end = int(row["close_time_ms"] or now)
    side = row["position_side"]
    close_side = "SELL" if side == "LONG" else "BUY"
    had_sl = had_tp = False
    for order in orders:
        if (order.get("symbol") or "") != row["symbol"]:
            continue
        if (order.get("account") or "") != row["account"]:
            continue
        ps = order.get("position_side") or "BOTH"
        if ps in ("LONG", "SHORT") and ps != side:
            continue
        t = int(order.get("time_ms") or 0)
        u = int(order.get("update_time_ms") or t)
        if u < start or t > end:
            continue
        closing = (
            bool(order.get("reduce_only"))
            or bool(order.get("close_position"))
            or (order.get("side") or "") == close_side
        )
        if not closing:
            continue
        kinds = _order_types(order)
        if kinds & STOP_TYPES:
            had_sl = True
        if kinds & TP_TYPES:
            had_tp = True
    row["had_stop_loss"] = 1 if had_sl else 0
    row["had_take_profit"] = 1 if had_tp else 0


def _classify_close(row: dict, orders_by_id: dict[tuple, dict], incomes: list[dict]) -> str:
    if row["status"] == "open":
        return "open"
    close_t = int(row.get("close_time_ms") or 0)
    for inc in incomes:
        if (inc.get("income_type") or "") != "INSURANCE_CLEAR":
            continue
        if inc.get("account") != row["account"]:
            continue
        if inc.get("symbol") not in ("", None, row["symbol"]):
            continue
        if abs(int(inc.get("time_ms") or 0) - close_t) <= LIQ_WINDOW_MS:
            return "liquidation"
    events = row.get("_events") or []
    last = next((e for e in reversed(events) if e.get("action") in ("close", "reduce")), None)
    if not last:
        return "unknown"
    order = orders_by_id.get((row["account"], int(last.get("order_id") or -1)))
    if order:
        cid = _client_order_id(order).lower()
        kinds = _order_types(order)
        if "autoclose-" in cid or "liquidation" in cid or ("LIQUIDATION" in kinds):
            return "liquidation"
        if kinds & STOP_TYPES:
            return "stop_loss"
        if kinds & TP_TYPES:
            return "take_profit"
    return "manual"


def _allocate_funding(rows: list[dict], incomes: list[dict], now: int) -> None:
    fundings = [i for i in incomes if (i.get("income_type") or "") == "FUNDING_FEE"]
    for inc in fundings:
        t = int(inc.get("time_ms") or 0)
        symbol = inc.get("symbol") or ""
        account = inc.get("account")
        amount = to_float(inc.get("income"))
        holders: list[tuple[dict, float]] = []
        for row in rows:
            if row.get("account") != account or row.get("symbol") != symbol:
                continue
            open_t = int(row["open_time_ms"] or 0)
            close_t = int(row["close_time_ms"] or now)
            # 窗口前老仓没有 open_time，只要平仓时刻不早于资金费即可能在持仓
            if row["open_time_ms"] is not None and open_t > t:
                continue
            if t > close_t:
                continue
            qty = abs(_qty_at(row.get("_events") or [], t))
            if qty <= EPS and row.get("is_incomplete") and not (row.get("_events")):
                qty = abs(to_float(row.get("max_qty")))
            if qty > EPS:
                holders.append((row, qty))
        total = sum(q for _, q in holders)
        if total <= EPS:
            continue
        for row, qty in holders:
            share = amount * (qty / total)
            row["funding_fee"] = to_float(row.get("funding_fee")) + share
            live: LiveTrade | None = row.get("_live")
            if live is not None:
                live.funding_fee += share
            row["net_pnl"] = to_float(row.get("realized_pnl")) + to_float(row.get("commission")) + to_float(row["funding_fee"])
            ref = row.get("close_ref_price")
            if row["account"].startswith("usdm") or is_stable(row.get("settlement_asset")):
                row["funding_fee_usdt"] = row["funding_fee"]
                row["net_pnl_usdt"] = row["net_pnl"]
            elif ref:
                row["funding_fee_usdt"] = row["funding_fee"] * ref
                row["net_pnl_usdt"] = row["net_pnl"] * ref


def _snapshot_map(snaps: list[dict]) -> dict[tuple, dict]:
    out: dict[tuple, dict] = {}
    for s in snaps:
        amt = to_float(s.get("position_amt"))
        ps = s.get("position_side") or "BOTH"
        account, symbol = s.get("account"), s.get("symbol")
        if ps == "BOTH":
            side = "LONG" if amt > 0 else "SHORT"
            out[(account, symbol, side)] = s
            out[(account, symbol, "BOTH")] = s
        else:
            out[(account, symbol, ps)] = s
    return out


def _end_qty(snaps: dict[tuple, dict], account: str, symbol: str, side: str) -> tuple[float, dict | None]:
    snap = snaps.get((account, symbol, side))
    if snap is None:
        both = snaps.get((account, symbol, "BOTH"))
        amt = to_float(both.get("position_amt")) if both else 0.0
        if both and side == "LONG" and amt > EPS:
            return amt, both
        if both and side == "SHORT" and amt < -EPS:
            return abs(amt), both
        return 0.0, None
    amt = to_float(snap.get("position_amt"))
    return abs(amt) if abs(amt) > EPS else 0.0, snap


def _replay_hedge(fills: list[dict], snaps: dict[tuple, dict]) -> list[LiveTrade]:
    if not fills:
        return []
    account, symbol, side = fills[0]["account"], fills[0]["symbol"], fills[0]["position_side"]
    end_qty, snap = _end_qty(snaps, account, symbol, side)
    # 没有快照时不能假设「现在已平」，否则会把未平仓反演成窗口前老仓
    start_qty = 0.0
    if snap is not None:
        start_qty = end_qty
        for fill in reversed(fills):
            start_qty -= _side_delta(side, fill.get("side") or "BUY", to_float(fill.get("qty")))
    finished: list[LiveTrade] = []
    current: LiveTrade | None = None
    if abs(start_qty) > EPS:
        current = _new_trade(
            account, symbol, side, incomplete=True, qty=abs(start_qty),
            avg_open=to_float(snap.get("entry_price")) if snap else None,
            leverage=to_float(snap.get("leverage")) if snap else None,
            price=to_float(snap.get("mark_price") if snap else 0) or to_float(snap.get("entry_price") if snap else 0),
            notional=to_float(snap.get("notional_usdt")) if snap else None,
        )
    for fill in fills:
        delta = _side_delta(side, fill.get("side") or "BUY", to_float(fill.get("qty")))
        if current is None or current.qty <= EPS:
            if delta <= EPS:
                # 仍视为减仓：开一笔 incomplete 再平
                current = _new_trade(account, symbol, side, incomplete=True, qty=abs(delta),
                                     price=to_float(fill.get("price")))
                current.is_incomplete = True
            else:
                current = _new_trade(account, symbol, side)
        action = _apply_delta(current, delta, fill)
        if action == "close" or current.qty <= EPS:
            finished.append(current)
            current = None
    if current is not None and current.qty > EPS:
        if snap:
            current.leverage = current.leverage or to_float(snap.get("leverage"))
            if current.avg_open is None:
                current.avg_open = to_float(snap.get("entry_price"))
        finished.append(current)
    return finished


def _replay_one_way(fills: list[dict], snaps: dict[tuple, dict]) -> list[LiveTrade]:
    if not fills:
        return []
    account, symbol = fills[0]["account"], fills[0]["symbol"]
    snap = snaps.get((account, symbol, "BOTH")) or snaps.get((account, symbol, "LONG")) or snaps.get((account, symbol, "SHORT"))
    signed = 0.0
    if snap is not None:
        signed = to_float(snap.get("position_amt"))
        for fill in reversed(fills):
            q = to_float(fill.get("qty"))
            signed -= q if fill.get("side") == "BUY" else -q

    finished: list[LiveTrade] = []
    current: LiveTrade | None = None

    def ensure(side: str, incomplete: bool, qty: float, price: float) -> LiveTrade:
        t = _new_trade(
            account, symbol, side, incomplete=incomplete, qty=qty,
            avg_open=to_float(snap.get("entry_price")) if (incomplete and snap) else None,
            leverage=to_float(snap.get("leverage")) if snap else None,
            price=price,
            notional=to_float(snap.get("notional_usdt")) if snap else None,
        )
        return t

    if signed > EPS:
        current = ensure("LONG", True, signed, to_float(snap.get("mark_price") if snap else 0))
    elif signed < -EPS:
        current = ensure("SHORT", True, abs(signed), to_float(snap.get("mark_price") if snap else 0))

    for fill in fills:
        q = to_float(fill.get("qty"))
        dq = q if fill.get("side") == "BUY" else -q
        before = current.qty if current else 0.0
        if current:
            before_signed = before if current.position_side == "LONG" else -before
        else:
            before_signed = 0.0
        after_signed = before_signed + dq

        if current is None or abs(before_signed) <= EPS:
            side = "LONG" if after_signed > EPS else "SHORT"
            current = _new_trade(account, symbol, side)
            _apply_delta(current, abs(after_signed), fill)
            if current.qty <= EPS:
                finished.append(current)
                current = None
            continue

        # 同号或归零：仓位绝对值变化 = |after| - |before|
        if before_signed * after_signed > EPS or abs(after_signed) <= EPS:
            delta = -abs(before_signed) if abs(after_signed) <= EPS else abs(after_signed) - abs(before_signed)
            action = _apply_delta(current, delta, fill)
            if action == "close" or current.qty <= EPS:
                finished.append(current)
                current = None
            continue

        # 跨零：平旧仓 + 开新仓
        close_qty = abs(before_signed)
        open_qty = abs(after_signed)
        total = close_qty + open_qty
        pnl = to_float(fill.get("realized_pnl"))
        comm = to_float(fill.get("commission"))
        close_fill = _split_fill(fill, close_qty, pnl, comm * (close_qty / total) if total else comm)
        open_fill = _split_fill(fill, open_qty, 0.0, comm * (open_qty / total) if total else 0.0)
        _apply_delta(current, -close_qty, close_fill)
        finished.append(current)
        new_side = "LONG" if after_signed > 0 else "SHORT"
        current = _new_trade(account, symbol, new_side)
        _apply_delta(current, open_qty, open_fill)

    if current is not None and current.qty > EPS:
        finished.append(current)
    return finished


def _mark_for(row: dict, snaps: dict[tuple, dict]) -> float | None:
    snap = snaps.get((row["account"], row["symbol"], row["position_side"]))
    if not snap:
        snap = snaps.get((row["account"], row["symbol"], "BOTH"))
    if not snap:
        return None
    px = to_float(snap.get("mark_price"))
    return px or None


def rebuild(db: JournalDB, *, now: int | None = None) -> tuple[list[dict], list[dict]]:
    """全量覆盖重建 trades / trade_events。"""
    now = now or now_ms()
    fills = db.list_fills()
    orders = db.list_orders()
    incomes = db.list_income()
    snaps = _snapshot_map(db.latest_positions())

    groups_hedge: dict[tuple, list[dict]] = {}
    groups_oneway: dict[tuple, list[dict]] = {}
    for fill in fills:
        ps = fill.get("position_side") or "BOTH"
        key = (fill["account"], fill["symbol"], ps)
        if ps in ("LONG", "SHORT"):
            groups_hedge.setdefault(key, []).append(fill)
        else:
            groups_oneway.setdefault((fill["account"], fill["symbol"]), []).append(fill)

    lives: list[LiveTrade] = []
    for group in groups_hedge.values():
        lives.extend(_replay_hedge(sorted(group, key=lambda x: (x["time_ms"], x["trade_id"])), snaps))
    for group in groups_oneway.values():
        lives.extend(_replay_one_way(sorted(group, key=lambda x: (x["time_ms"], x["trade_id"])), snaps))

    seen: set[tuple] = set()
    rows: list[dict] = []
    for live in lives:
        seen.add((live.account, live.symbol, live.position_side))
        status = "open" if live.qty > EPS else ("incomplete" if live.is_incomplete else "closed")
        close_time = None if status == "open" else (live.events[-1]["time_ms"] if live.events else None)
        reason = "open" if status == "open" else "manual"
        mark = _mark_for({"account": live.account, "symbol": live.symbol, "position_side": live.position_side}, snaps)
        rows.append(_finalize(live, status=status, close_reason=reason, close_time=close_time, mark_price=mark))

    # 窗口内无成交但快照仍有仓位
    for (account, symbol, side), snap in snaps.items():
        if side == "BOTH":
            continue
        amt = to_float(snap.get("position_amt"))
        if abs(amt) < EPS:
            continue
        if (account, symbol, side) in seen:
            continue
        live = _new_trade(
            account, symbol, side, incomplete=True, qty=abs(amt),
            avg_open=to_float(snap.get("entry_price")),
            leverage=to_float(snap.get("leverage")),
            price=to_float(snap.get("mark_price")),
            notional=to_float(snap.get("notional_usdt")),
        )
        mark = to_float(snap.get("mark_price"))
        rows.append(_finalize(live, status="open", close_reason="open", close_time=None, mark_price=mark))
        seen.add((account, symbol, side))

    orders_by_id: dict[tuple, dict] = {}
    for order in orders:
        orders_by_id[(order["account"], int(order["order_id"]))] = order

    for row in rows:
        _match_sl_tp(row, orders, now)
        if row["status"] != "open":
            row["close_reason"] = _classify_close(row, orders_by_id, incomes)

    _allocate_funding(rows, incomes, now)

    events: list[dict] = []
    clean_rows: list[dict] = []
    seen_uids: dict[str, int] = {}
    for row in rows:
        base_uid = row["trade_uid"]
        idx = seen_uids.get(base_uid, 0)
        seen_uids[base_uid] = idx + 1
        if idx > 0:
            row["trade_uid"] = f"{base_uid}|{idx}"
        evs = row.pop("_events", [])
        row.pop("_live", None)
        for i, ev in enumerate(evs):
            item = dict(ev)
            item["trade_uid"] = row["trade_uid"]
            item["event_index"] = i
            events.append(item)
        clean_rows.append(row)

    db.replace_trades(clean_rows, events)
    return clean_rows, events
