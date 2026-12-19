#!/usr/bin/env python3
"""交易日记 CLI：sync / rebuild / export / check。"""
from __future__ import annotations

import argparse
import sys
import traceback
from pathlib import Path

JOURNAL_DIR = Path(__file__).resolve().parent
REPO_ROOT = JOURNAL_DIR.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from journal.alert import (  # noqa: E402
    alert_gap,
    alert_recovered,
    alert_sync_failed,
    maybe_alert_stale,
    stale_hours_from_env,
)
from journal.binance_client import BinanceClient, CredentialsError, credentials_from_env, load_env  # noqa: E402
from journal.db import JournalDB  # noqa: E402
from journal.export import export_csv  # noqa: E402
from journal.reconstruct import rebuild  # noqa: E402
from journal.sync_coinm import sync_coinm  # noqa: E402
from journal.sync_usdm import sync_usdm  # noqa: E402
from journal.util import now_ms  # noqa: E402

DEFAULT_ENV = REPO_ROOT / ".env"
DEFAULT_DB = JOURNAL_DIR / "data" / "journal.db"
DEFAULT_EXPORT = JOURNAL_DIR / "exports"


def add_common(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--env", choices=["live", "demo"], default="live", help="实盘或模拟盘")
    parser.add_argument("--env-file", default=str(DEFAULT_ENV), help="凭证文件，默认仓库根目录 .env")
    parser.add_argument("--db", default=str(DEFAULT_DB), help="SQLite 路径")
    parser.add_argument("--export-dir", default=str(DEFAULT_EXPORT), help="CSV 导出目录")
    parser.add_argument("--stale-hours", type=float, default=None, help="滞后告警小时数，默认读 JOURNAL_STALE_HOURS 或 6")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="币安合约只读交易日记")
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name, help_text in (
        ("sync", "增量同步 + 快照 + 重建逐笔 + 导出 CSV"),
        ("rebuild", "仅用本地 SQLite 重算逐笔交易（零网络）"),
        ("export", "导出 trades/fills/income CSV"),
        ("check", "检查距上次成功同步是否超时"),
    ):
        sp = sub.add_parser(name, help=help_text)
        add_common(sp)
    return parser


def _open_db(path: str) -> JournalDB:
    return JournalDB(path)


def _write_combined_snapshot(db: JournalDB, env: str, usdm: dict, coinm: dict, captured_at_ms: int) -> int:
    positions = list(usdm.get("positions") or []) + list(coinm.get("positions") or [])
    return db.insert_snapshot(
        env=env,
        usdm={"account": usdm.get("raw_account"), "position_mode": usdm.get("position_mode"),
              "positions": usdm.get("raw_positions")},
        coinm={"account": coinm.get("raw_account"), "position_mode": coinm.get("position_mode"),
               "positions": coinm.get("raw_positions")},
        captured_at_ms=captured_at_ms,
        positions=positions,
        total_equity_usdt=(usdm.get("equity_usdt") or 0) + (coinm.get("equity_usdt") or 0),
        unrealized_pnl_usdt=(usdm.get("unrealized_pnl_usdt") or 0) + (coinm.get("unrealized_pnl_usdt") or 0),
        total_notional_usdt=(usdm.get("notional_usdt") or 0) + (coinm.get("notional_usdt") or 0),
        available_balance_usdt=(usdm.get("available_usdt") or 0) + (coinm.get("available_usdt") or 0),
    )


def perform_rebuild(db: JournalDB, now: int | None = None) -> tuple[list[dict], list[dict]]:
    return rebuild(db, now=now)


def perform_export(db: JournalDB, export_dir: str) -> dict[str, Path]:
    return export_csv(db, export_dir)


def perform_sync(
    db: JournalDB,
    client: BinanceClient,
    export_dir: str,
    env: str,
    stale_hours: float,
    *,
    now: int | None = None,
    page_limit: int = 1000,
    send_fn=None,
) -> dict:
    now = now or now_ms()
    run_id = db.start_run(now)
    try:
        usdm = sync_usdm(db, client, env, now=now, page_limit=page_limit)
        coinm = sync_coinm(db, client, env, now=now, page_limit=page_limit)
        fills = usdm["fills_added"] + coinm["fills_added"]
        orders = usdm["orders_added"] + coinm["orders_added"]
        income = usdm["income_added"] + coinm["income_added"]
        gap = bool(usdm["gap_detected"] or coinm["gap_detected"])
        _write_combined_snapshot(db, env, usdm, coinm, now)
        perform_rebuild(db, now=now)
        perform_export(db, export_dir)
        db.finish_run(
            run_id, status="success", gap_detected=gap,
            fills_added=fills, orders_added=orders, income_added=income, finished_at_ms=now_ms(),
        )
        if gap:
            alert_gap(db, now=now, send_fn=send_fn)
        alert_recovered(db, now=now, send_fn=send_fn)
        return {"usdm": usdm, "coinm": coinm, "gap_detected": gap,
                "fills_added": fills, "orders_added": orders, "income_added": income}
    except Exception as exc:
        db.finish_run(run_id, status="failed", error_summary=str(exc), finished_at_ms=now_ms())
        alert_sync_failed(db, str(exc), now=now, send_fn=send_fn)
        raise


def perform_check(db: JournalDB, stale_hours: float, *, now: int | None = None, send_fn=None) -> int:
    now = now or now_ms()
    triggered = maybe_alert_stale(db, stale_hours, now=now, send_fn=send_fn)
    return 1 if triggered else 0


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    load_env(Path(args.env_file))
    stale = stale_hours_from_env(args.stale_hours)
    db = _open_db(args.db)
    try:
        if args.cmd == "rebuild":
            trades, events = perform_rebuild(db)
            print(f"rebuild 完成：{len(trades)} 笔交易，{len(events)} 条子操作")
            return 0
        if args.cmd == "export":
            paths = perform_export(db, args.export_dir)
            for name, path in paths.items():
                print(f"已导出 {name}: {path}")
            return 0
        if args.cmd == "check":
            code = perform_check(db, stale)
            print("check: stale" if code else "check: ok")
            return code
        # sync 需要凭证
        try:
            key, secret = credentials_from_env(args.env_file)
        except CredentialsError as exc:
            print(exc, file=sys.stderr)
            return 1
        client = BinanceClient(key, secret, args.env)
        try:
            result = perform_sync(db, client, args.export_dir, args.env, stale, page_limit=1000)
        except Exception as exc:
            traceback.print_exc()
            print(f"sync 失败: {exc}", file=sys.stderr)
            return 1
        print(
            f"sync 完成：成交 +{result['fills_added']} 订单 +{result['orders_added']} "
            f"收支 +{result['income_added']} gap={result['gap_detected']}"
        )
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
