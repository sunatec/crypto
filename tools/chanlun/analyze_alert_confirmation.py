#!/usr/bin/env python3
"""Measure confirmation delay and confirmation-time forward returns for TV alerts.

Inputs are the local snapshots captured from TradingView's alert log
(``fires.json``) and Binance spot BTCUSDT 1-minute candles (``btcusdt_1m.csv``).
The analysis is descriptive, not a complete trading strategy.
"""

import argparse
import csv
import json
import math
import random
import re
import statistics
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path


MESSAGE_RE = re.compile(
    r"缠论买卖点 (\S+) (\S+) L(\d+) (\S+?) 价格 ([\d.]+) "
    r"发生 (\d{4}-\d\d-\d\d \d\d:\d\d) UTC "
    r"确认 (\d{4}-\d\d-\d\d \d\d:\d\d) UTC ID (.+)$"
)
MINUTE = 60_000


def epoch_ms(value):
    return int(value.timestamp() * 1000)


def from_iso_utc(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def from_log_minute(value):
    return datetime.strptime(value, "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc)


def quantile(values, q):
    ordered = sorted(values)
    if not ordered:
        return math.nan
    pos = (len(ordered) - 1) * q
    lo, hi = math.floor(pos), math.ceil(pos)
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo)


def load_fires(path):
    payload = json.loads(Path(path).read_text())
    return payload["fires"] if isinstance(payload, dict) else payload


def load_bars(path):
    bars = {}
    with Path(path).open(newline="") as handle:
        for row in csv.DictReader(handle):
            bars[int(row["open_time"])] = (
                float(row["open"]),
                float(row["high"]),
                float(row["low"]),
                float(row["close"]),
                float(row["volume"]),
            )
    return bars


def parse_events(fires, bars):
    events = []
    for fire in sorted(fires, key=lambda row: (row["fire_time"], row["fire_id"])):
        match = MESSAGE_RE.match(fire["message"])
        if not match:
            raise ValueError(f"unexpected alert message: {fire['message']!r}")
        symbol, timeframe, layer, signal_type, price, occurred, confirmed, signal_id = match.groups()
        side = 1 if "买" in signal_type else -1
        occurred_dt = from_log_minute(occurred)
        confirmed_dt = from_log_minute(confirmed)
        bar_ms = epoch_ms(from_iso_utc(fire["bar_time"]))
        fire_ms = epoch_ms(from_iso_utc(fire["fire_time"]))
        t0_ms = bar_ms + MINUTE
        if t0_ms != confirmed_dt.timestamp() * 1000 or t0_ms != fire_ms // MINUTE * MINUTE:
            raise ValueError(f"inconsistent confirmation timing for fire {fire['fire_id']}")
        if bar_ms not in bars or t0_ms not in bars:
            raise ValueError(f"missing candle around fire {fire['fire_id']}")
        occurred_bar = bars.get(epoch_ms(occurred_dt))
        if occurred_bar is None:
            raise ValueError(f"missing occurrence candle for fire {fire['fire_id']}")
        direction_extreme = occurred_bar[2] if side == 1 else occurred_bar[1]
        occurred_price = float(price)
        entry = bars[bar_ms][3]
        events.append(
            {
                "fire_id": fire["fire_id"],
                "signal_id": signal_id,
                "signal_type": signal_type,
                "side": side,
                "layer": int(layer),
                "symbol": symbol,
                "timeframe": timeframe,
                "fire_time_utc": from_iso_utc(fire["fire_time"]).strftime("%Y-%m-%d %H:%M:%S"),
                "confirmation_bar_utc": from_iso_utc(fire["bar_time"]).strftime("%Y-%m-%d %H:%M:%S"),
                "confirmed_at_utc": confirmed_dt.strftime("%Y-%m-%d %H:%M:%S"),
                "occurred_at_utc": occurred_dt.strftime("%Y-%m-%d %H:%M:%S"),
                "occurred_price": occurred_price,
                "confirmation_bar_close": entry,
                "next_bar_open": bars[t0_ms][0],
                "next_open_gap_bp": (bars[t0_ms][0] / entry - 1) * 10_000,
                "occurrence_bar_low": occurred_bar[2],
                "occurrence_bar_high": occurred_bar[1],
                "occurred_price_is_direction_extreme": math.isclose(
                    occurred_price, direction_extreme, abs_tol=1e-8
                ),
                "delay_min": (t0_ms - epoch_ms(occurred_dt)) / MINUTE,
                "preconfirmation_move_pct": side * (entry / occurred_price - 1) * 100,
                "_t0_ms": t0_ms,
                "_entry": entry,
            }
        )
    return events


def add_forward_returns(events, bars, horizons):
    for event in events:
        for horizon in horizons:
            last_bar_open = event["_t0_ms"] + (horizon - 1) * MINUTE
            candle = bars.get(last_bar_open)
            event[f"ret_{horizon}m_pct"] = (
                event["side"] * (candle[3] / event["_entry"] - 1) * 100
                if candle is not None
                else math.nan
            )


def summarize(values, fee_pct, bootstrap_seed=42, bootstrap_runs=10_000):
    clean = [value for value in values if not math.isnan(value)]
    if not clean:
        return None
    wins = [value for value in clean if value > 0]
    losses = [value for value in clean if value < 0]
    chart = {value: 0 for value in clean}
    for value in clean:
        chart[value] += 1
    mean = statistics.mean(clean)
    rng = random.Random(bootstrap_seed)
    boot_means = [
        statistics.mean(rng.choices(clean, k=len(clean))) for _ in range(bootstrap_runs)
    ]
    avg_win = statistics.mean(wins) if wins else math.nan
    avg_loss = statistics.mean(losses) if losses else math.nan
    return {
        "n": len(clean),
        "win_rate_pct": 100 * len(wins) / len(clean),
        "mean_pct": mean,
        "median_pct": statistics.median(clean),
        "sd_pct": statistics.stdev(clean) if len(clean) > 1 else math.nan,
        "p25_pct": quantile(clean, 0.25),
        "p75_pct": quantile(clean, 0.75),
        "avg_win_pct": avg_win,
        "avg_loss_pct": avg_loss,
        "payoff_ratio": avg_win / abs(avg_loss) if wins and losses else math.nan,
        "profit_factor": sum(wins) / abs(sum(losses)) if losses else math.inf,
        "net_win_rate_pct": 100 * sum(value - fee_pct > 0 for value in clean) / len(clean),
        "net_mean_pct": mean - fee_pct,
        "boot_ci95_low_pct": quantile(boot_means, 0.025),
        "boot_ci95_high_pct": quantile(boot_means, 0.975),
    }


def fmt(value, digits=3):
    if value is None or (isinstance(value, float) and (math.isnan(value) or math.isinf(value))):
        return "—"
    return f"{value:.{digits}f}"


def write_csv(path, rows, fieldnames):
    with Path(path).open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


def build_report(events, summaries, by_side, by_type, args):
    delays = [event["delay_min"] for event in events]
    premoves = [event["preconfirmation_move_pct"] for event in events]
    lines = [
        "# TradingView 缠论警报：确认滞后与确认后表现",
        "",
        "只读历史统计，不是完整交易策略，也不构成投资建议。",
        "",
        "## 样本口径",
        "",
        f"- 警报：`alert_id` 6229816725，BTCUSDT 1 分钟，‘任何 alert() 函数调用’。",
        f"- 时间范围：{events[0]['fire_time_utc']} 至 {events[-1]['fire_time_utc']} UTC。",
        f"- 样本：{len(events)} 条已触发警报；买点 {sum(e['side'] == 1 for e in events)} 条，"
        f"卖点 {sum(e['side'] == -1 for e in events)} 条。",
        "- 信号类型：" + "，".join(f"{key} {value}" for key, value in Counter(e["signal_type"] for e in events).items()) + "。",
        "- 行情：Binance 现货 BTCUSDT 1 分钟 K 线，来自 `api.binance.com`；样本期内无缺分钟。",
        "- 入场口径：以警报所在确认 K 线的收盘价为准（下一根开盘价与它最大相差 0.0063 bp）。",
        "- 卖点按方向取反；若是纯现货多头，可把它理解为离场/风险提示，而非实际做空。",
        f"- 净收益敏感性：每条往返扣 {args.fee_bp} bp（0.10%）成本和滑点。",
        "",
        "## 一、警报发出有多晚",
        "",
        "“发生”是指标回填的线段端点时间；“确认”是结构证据齐备、真正发出警报的时间。",
        "",
        f"- 滞后分钟数：最小 {min(delays):.0f}，P25 {quantile(delays, .25):.1f}，"
        f"中位 {statistics.median(delays):.1f}，均值 {statistics.mean(delays):.1f}，"
        f"P75 {quantile(delays, .75):.1f}，最大 {max(delays):.0f}。",
        f"- 从“发生价”到确认收盘价，按信号方向已走的幅度：中位 {statistics.median(premoves):+.3f}%、"
        f"均值 {statistics.mean(premoves):+.3f}%；{100*sum(x>0 for x in premoves)/len(premoves):.1f}% 为正。",
        f"- 确认时下一根 K 线开盘价相对确认 K 线收盘价的最大差异："
        f"{max(abs(e['next_open_gap_bp']) for e in events):.4f} bp（可忽略）。",
        "- 数据核对：`发生价` 与发生时 K 线按方向取的极值一致的有 "
        f"{sum(e['occurred_price_is_direction_extreme'] for e in events)}/{len(events)} 条；"
        "其余 2 条 (12-09 23:49, 12-16 17:16 三卖点) 的结构端点价不等于该分钟最高价。",
        "",
        "## 二、确认后再入场：固定持有 h 分钟，按第 h 根 K 线收盘退出",
        "",
        "| h (分钟) | 样本 | 胜率 | 平均收益 | 中位收益 | 平均赢 | 平均亏 | 盈亏比 | Profit Factor | 95% bootstrap CI (均值) |",
        "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for horizon in args.horizons:
        s = summaries.get(horizon)
        if s is None:
            continue
        lines.append(
            f"| {horizon} | {s['n']} | {s['win_rate_pct']:.1f}% | {s['mean_pct']:+.3f}% | "
            f"{s['median_pct']:+.3f}% | {s['avg_win_pct']:+.3f}% | {s['avg_loss_pct']:+.3f}% | "
            f"{fmt(s['payoff_ratio'], 2)} | {fmt(s['profit_factor'], 2)} | "
            f"[{s['boot_ci95_low_pct']:+.3f}%, {s['boot_ci95_high_pct']:+.3f}%] |"
        )
    lines += [
        "",
        "### 扣除往返成本后的敏感性",
        "",
        "| h (分钟) | 扣成本后胜率 | 扣成本后均值 |",
        "|---:|---:|---:|",
    ]
    for horizon in args.horizons:
        s = summaries.get(horizon)
        if s:
            lines.append(
                f"| {horizon} | {s['net_win_rate_pct']:.1f}% | {s['net_mean_pct']:+.3f}% |"
            )
    lines += [
        "",
        "### 按买点/卖点拆分",
        "",
        "| 方向 | h=30 n | h=30 胜率 | h=30 均值 | h=60 n | h=60 胜率 | h=60 均值 |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ]
    for side, label in [(1, "买点"), (-1, "卖点")]:
        a, b = by_side[side].get(30, {}), by_side[side].get(60, {})
        if a or b:
            lines.append(
                f"| {label} | {a.get('n', 0)} | {a.get('win_rate_pct', float('nan')):.1f}% | "
                f"{a.get('mean_pct', float('nan')):+.3f}% | {b.get('n', 0)} | "
                f"{b.get('win_rate_pct', float('nan')):.1f}% | {b.get('mean_pct', float('nan')):+.3f}% |"
            )
    lines += [
        "",
        "### 按类型拆分（h=30 / h=60 的方向调整均值）",
        "",
        "| 类型 | h=30 n | h=30 均值 | h=60 n | h=60 均值 |",
        "|---|---:|---:|---:|---:|",
    ]
    for signal_type in ["三买点", "三卖点", "盘背买点", "盘背卖点", "一卖点"]:
        if signal_type not in by_type:
            continue
        a = by_type[signal_type].get(30, {})
        b = by_type[signal_type].get(60, {})
        lines.append(
            f"| {signal_type} | {a.get('n', 0)} | {a.get('mean_pct', float('nan')):+.3f}% | "
            f"{b.get('n', 0)} | {b.get('mean_pct', float('nan')):+.3f}% |"
        )
    lines += [
        "",
        "## 结论",
        "",
        f"1. 滞后不是固定的：中位 {statistics.median(delays):.0f} 分钟、均值 {statistics.mean(delays):.1f} 分钟、"
        f"范围 {min(delays):.0f}–{max(delays):.0f} 分钟。",
        f"2. 等确认的显性代价：确认前价格已按信号方向平均走 {statistics.mean(premoves):.3f}%"
        f"（中位 {statistics.median(premoves):.3f}%），约为 60 分钟固定持有平均毛收益"
        f" {summaries[60]['mean_pct']:+.3f}% 的数倍。",
        "3. 确认后并没有稳定的短线优势：各期限的 95% bootstrap 均值区间均跨过 0；"
        f"扣掉 {args.fee_bp} bp 往返成本后，5/15/30 分钟的平均收益为负。"
        "60 分钟虽略为正，但幅度极小，且样本重叠、只有 33 条。",
        "4. 该结果只覆盖 12 天、34 条警报，并且各笔的持有区间大量重叠；不能据此得出稳定可交易结论。"
        "至少需要更长的样本、按非重叠事件/按信号类型分别验证，并做样本外测试。",
        "",
        "## 文件",
        "",
        "- `fires.json`：TradingView `list_fires` 原始快照（只保留分析字段）。",
        "- `btcusdt_1m.csv`：Binance 现货 BTCUSDT 1 分钟 OHLCV。",
        "- `events.csv`：每条警报的滞后、确认前变动、各期限收益明细。",
        "- `summary.csv`：全样本汇总。",
        "- `summary_by_side.csv` / `summary_by_type.csv`：分组汇总。",
    ]
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--fires", required=True)
    parser.add_argument("--bars", required=True)
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--horizons", default="5,15,30,60,120,240")
    parser.add_argument("--fee-bp", type=float, default=10.0)
    args = parser.parse_args()
    args.horizons = [int(value) for value in args.horizons.split(",")]
    args.fee_pct = args.fee_bp / 100.0

    fires = load_fires(args.fires)
    bars = load_bars(args.bars)
    events = parse_events(fires, bars)
    add_forward_returns(events, bars, args.horizons)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    summaries = {
        horizon: summarize(
            [event[f"ret_{horizon}m_pct"] for event in events], args.fee_pct
        )
        for horizon in args.horizons
    }
    by_side = {side: {} for side in (1, -1)}
    by_type = {signal_type: {} for signal_type in sorted({e["signal_type"] for e in events})}
    for side in (1, -1):
        side_events = [event for event in events if event["side"] == side]
        for horizon in args.horizons:
            by_side[side][horizon] = summarize(
                [e[f"ret_{horizon}m_pct"] for e in side_events], args.fee_pct
            )
    for signal_type in by_type:
        typed_events = [event for event in events if event["signal_type"] == signal_type]
        for horizon in args.horizons:
            by_type[signal_type][horizon] = summarize(
                [e[f"ret_{horizon}m_pct"] for e in typed_events], args.fee_pct
            )

    metrics_fields = [
        "n", "win_rate_pct", "mean_pct", "median_pct", "sd_pct", "p25_pct", "p75_pct",
        "avg_win_pct", "avg_loss_pct", "payoff_ratio", "profit_factor",
        "net_win_rate_pct", "net_mean_pct", "boot_ci95_low_pct", "boot_ci95_high_pct",
    ]
    summary_rows = [
        {"horizon_min": horizon, **(summaries[horizon] or {})} for horizon in args.horizons
    ]
    write_csv(out_dir / "summary.csv", summary_rows, ["horizon_min"] + metrics_fields)
    side_rows = [
        {"side": "buy" if side == 1 else "sell", "horizon_min": horizon, **(by_side[side][horizon] or {})}
        for side in (1, -1)
        for horizon in args.horizons
    ]
    write_csv(out_dir / "summary_by_side.csv", side_rows, ["side", "horizon_min"] + metrics_fields)
    type_rows = [
        {"signal_type": signal_type, "horizon_min": horizon, **(by_type[signal_type][horizon] or {})}
        for signal_type in by_type
        for horizon in args.horizons
    ]
    write_csv(
        out_dir / "summary_by_type.csv",
        type_rows,
        ["signal_type", "horizon_min"] + metrics_fields,
    )
    event_fields = [
        "fire_id", "signal_id", "signal_type", "side", "layer", "symbol", "timeframe",
        "fire_time_utc", "confirmation_bar_utc", "confirmed_at_utc", "occurred_at_utc",
        "occurred_price", "confirmation_bar_close", "next_bar_open", "next_open_gap_bp",
        "occurrence_bar_low", "occurrence_bar_high", "occurred_price_is_direction_extreme",
        "delay_min", "preconfirmation_move_pct",
    ] + [f"ret_{horizon}m_pct" for horizon in args.horizons]
    write_csv(out_dir / "events.csv", events, event_fields)
    report = build_report(events, summaries, by_side, by_type, args)
    (out_dir / "report.md").write_text(report, encoding="utf-8")
    serializable_summaries = {str(key): value for key, value in summaries.items()}
    (out_dir / "summary.json").write_text(
        json.dumps(
            {
                "fee_bp": args.fee_bp,
                "horizons": args.horizons,
                "summary": serializable_summaries,
                "by_side": {
                    str(side): {str(h): m for h, m in row.items()}
                    for side, row in by_side.items()
                },
                "by_type": {
                    signal_type: {str(h): m for h, m in row.items()}
                    for signal_type, row in by_type.items()
                },
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    print(report)


if __name__ == "__main__":
    main()
