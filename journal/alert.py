"""Telegram 同步告警：失败 / 滞后 / 数据缺口，带节流与静默降级。"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Callable

from journal.db import JournalDB
from journal.util import MAX_LOOKBACK_DAYS, now_ms

DEFAULT_STALE_HOURS = 6.0
THROTTLE_MS = int(DEFAULT_STALE_HOURS * 3600 * 1000)
SendFn = Callable[[str, str, str], None]


def stale_hours_from_env(override: float | None = None) -> float:
    if override is not None:
        return float(override)
    raw = os.environ.get("JOURNAL_STALE_HOURS", "").strip()
    if not raw:
        return DEFAULT_STALE_HOURS
    try:
        return float(raw)
    except ValueError:
        return DEFAULT_STALE_HOURS


def telegram_config() -> tuple[str, str] | None:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat_id or token.lower().startswith("your"):
        return None
    return token, chat_id


def send_telegram(token: str, chat_id: str, text: str) -> None:
    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload = urllib.parse.urlencode({
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": "true",
    }).encode("utf-8")
    req = urllib.request.Request(url, data=payload, method="POST")
    with urllib.request.urlopen(req, timeout=20) as resp:
        json.loads(resp.read().decode("utf-8"))


def _should_send(db: JournalDB, kind: str, now: int, throttle_ms: int = THROTTLE_MS) -> bool:
    cur = db.get_cursor("meta", "alert", kind)
    if not cur or not cur.get("last_time_ms"):
        return True
    return now - int(cur["last_time_ms"]) >= throttle_ms


def _mark(db: JournalDB, kind: str, now: int) -> None:
    db.set_cursor("meta", "alert", kind, now)
    db.commit()


def emit_alert(
    db: JournalDB,
    kind: str,
    text: str,
    *,
    now: int | None = None,
    send_fn: SendFn | None = None,
    force: bool = False,
) -> bool:
    """发送一类告警。未配置 Token 时写 stderr 并返回 False。"""
    now = now or now_ms()
    cfg = telegram_config()
    if not force and not _should_send(db, kind, now):
        return False
    if cfg is None:
        print(f"[journal-alert:{kind}] {text}", file=sys.stderr)
        _mark(db, kind, now)
        return False
    token, chat_id = cfg
    fn = send_fn or send_telegram
    fn(token, chat_id, text)
    _mark(db, kind, now)
    return True


def alert_sync_failed(db: JournalDB, error_summary: str, *, now: int | None = None,
                      send_fn: SendFn | None = None) -> bool:
    now = now or now_ms()
    return emit_alert(
        db, "sync_failed",
        f"交易日记同步失败\n时间: {now}\n错误: {error_summary}",
        now=now, send_fn=send_fn,
    )


def alert_gap(db: JournalDB, *, now: int | None = None, send_fn: SendFn | None = None) -> bool:
    now = now or now_ms()
    return emit_alert(
        db, "gap",
        f"交易日记检测到超过 {MAX_LOOKBACK_DAYS} 天的数据缺口，窗口外历史可能已丢失。",
        now=now, send_fn=send_fn,
    )


def alert_stale(db: JournalDB, stale_hours: float, last_success_ms: int | None,
                *, now: int | None = None, send_fn: SendFn | None = None) -> bool:
    now = now or now_ms()
    last = last_success_ms if last_success_ms is not None else 0
    lag_h = (now - last) / 3600000 if last else float("inf")
    return emit_alert(
        db, "stale",
        f"交易日记超过 {stale_hours:g} 小时未成功同步（已滞后约 {lag_h:.1f} 小时）。"
        f"超过 {MAX_LOOKBACK_DAYS} 天后币安 REST 历史会丢失。",
        now=now, send_fn=send_fn,
    )


def maybe_alert_stale(db: JournalDB, stale_hours: float, *, now: int | None = None,
                      send_fn: SendFn | None = None) -> bool:
    """若已滞后则尝试告警；返回值表示是否触发滞后条件（与 Telegram 是否发出无关）。"""
    now = now or now_ms()
    last = db.last_successful_run()
    last_ms = int(last["finished_at_ms"]) if last and last.get("finished_at_ms") else None
    threshold = int(stale_hours * 3600 * 1000)
    if last_ms is not None and now - last_ms <= threshold:
        return False
    alert_stale(db, stale_hours, last_ms, now=now, send_fn=send_fn)
    return True


def alert_recovered(db: JournalDB, *, now: int | None = None, send_fn: SendFn | None = None) -> bool:
    """若此前发过失败/滞后告警，成功后补一条恢复通知（仅一次，随后清除标记）。"""
    now = now or now_ms()
    failed = db.get_cursor("meta", "alert", "sync_failed")
    stale = db.get_cursor("meta", "alert", "stale")
    if not failed and not stale:
        return False
    sent = emit_alert(
        db, "recovered",
        "交易日记同步已恢复成功。",
        now=now, send_fn=send_fn, force=True,
    )
    db.delete_cursor("meta", "alert", "sync_failed")
    db.delete_cursor("meta", "alert", "stale")
    db.commit()
    return sent
