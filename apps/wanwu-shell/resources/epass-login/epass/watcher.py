# -*- coding: utf-8 -*-
"""Event-driven resident watcher: token expiry scheduling, RDP & SmartCard wakeup, exponential backoff."""

from __future__ import annotations

import datetime
import threading
import time
from typing import Any, Callable

from .az_client import ensure_broker_disabled, find_az, get_token_status
from .browser_auth import close_stale_edge
from .cert_store import SmartCardWatcher, preflight_cert_check
from .config import BROWSER_JSON, load_config
from .logging_util import log
from .login_flow import LoginResult, run_login
from .state import StateStore
from .win_sys import SingleInstanceLock, is_interactive_ready, send_keepalive_tick


class SessionEdgeDetector:
    """Detect False -> True transitions only, avoiding startup race with wake event."""

    def __init__(self, initial_active: bool) -> None:
        self._prev = bool(initial_active)

    def update(self, current_active: bool) -> bool:
        cur = bool(current_active)
        triggered = cur and (not self._prev)
        self._prev = cur
        return triggered


def compute_next_wait(
    expires_on: datetime.datetime | None,
    default_interval: int,
    now: datetime.datetime | None = None,
) -> int:
    """Schedule next check 10 minutes before token expiry, clamped to [60s, default_interval * 6]."""
    base = max(60, int(default_interval))
    if expires_on is None:
        return base
    ref = datetime.datetime.now() if now is None else now
    delta = int((expires_on - ref).total_seconds()) - 600
    return max(60, min(delta, base * 6))


class WatchController:
    def __init__(
        self,
        state_store: StateStore | None = None,
        on_status: Callable[[dict[str, Any]], None] | None = None,
        on_notify: Callable[[str, str], None] | None = None,
        use_mutex: bool = True,
    ) -> None:
        self.store = state_store or StateStore()
        self._on_status = on_status
        self._on_notify = on_notify
        self._use_mutex = use_mutex

        self._lock = SingleInstanceLock()
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._paused = threading.Event()
        self._login_lock = threading.Lock()

        self._threads: list[threading.Thread] = []
        self._sc_watcher: SmartCardWatcher | None = None
        self._running = False
        self._busy = False
        self._next_check_ts = 0.0
        self._token_ok = False
        self._token_exp: datetime.datetime | None = None
        self._card_summary = "未检测"

    def _emit_status(self) -> None:
        if self._on_status:
            try:
                self._on_status(self.snapshot())
            except Exception:
                pass

    def _notify(self, title: str, msg: str) -> None:
        if self._on_notify:
            try:
                self._on_notify(title, msg)
            except Exception:
                pass

    def snapshot(self) -> dict[str, Any]:
        st = self.store.load()
        pin_blocked, pin_rem = self.store.is_pin_blocked()
        rem_min = None
        if self._token_exp is not None:
            rem_min = max(0, int((self._token_exp - datetime.datetime.now()).total_seconds() // 60))
        return {
            "running": self._running,
            "paused": self._paused.is_set(),
            "busy": self._busy,
            "token_ok": self._token_ok,
            "token_remaining_min": rem_min,
            "token_expires_on": st.get("token_expires_on", ""),
            "card_summary": self._card_summary,
            "pin_blocked": pin_blocked,
            "pin_remaining_sec": pin_rem,
            "last_login_user": st.get("last_login_user", ""),
            "last_result": st.get("last_result", ""),
            "last_reason": st.get("last_reason", ""),
            "consecutive_failures": st.get("consecutive_failures", 0),
            "next_check_ts": self._next_check_ts,
        }

    def start(self) -> bool:
        if self._running:
            return True
        if self._use_mutex and not self._lock.acquire():
            log("[watch] 已有另一个 ePass Watch 实例正在运行，拒绝重复启动")
            return False

        self._stop.clear()
        self._wake.clear()
        self._paused.clear()
        self._running = True

        t_keep = threading.Thread(target=self._keepalive_loop, daemon=True, name="KeepAlive")
        t_sess = threading.Thread(target=self._session_loop, daemon=True, name="SessionWatch")
        t_main = threading.Thread(target=self._main_loop, daemon=True, name="WatchMain")
        self._sc_watcher = SmartCardWatcher(self._on_smartcard_event, self._stop)

        self._threads = [t_keep, t_sess, t_main, self._sc_watcher]
        for t in self._threads:
            t.start()
        self._emit_status()
        return True

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._sc_watcher:
            self._sc_watcher.cancel()
        self._running = False
        self._lock.release()
        self._emit_status()

    def pause(self) -> None:
        self._paused.set()
        log("[watch] 守护已暂停")
        self._emit_status()

    def resume(self) -> None:
        self._paused.clear()
        log("[watch] 守护已恢复")
        self.trigger_now()

    def trigger_now(self) -> None:
        self.store.reset_backoff()
        self._wake.set()
        self._emit_status()

    def run_manual_login(self, skip_preflight: bool = False) -> LoginResult:
        """Run a single login immediately (serialized with watcher loop)."""
        with self._login_lock:
            self._busy = True
            self._emit_status()
            try:
                res = run_login(state_store=self.store, skip_preflight=skip_preflight)
                if res.code == 0:
                    az = find_az()
                    ok, exp, _ = get_token_status(az)
                    self._token_ok = ok
                    self._token_exp = exp
                elif res.code == 6:
                    self._notify("ePass PIN 被拒", "已进入 24 小时冷却以防锁卡，请在控制台核对 PIN。")
                return res
            finally:
                self._busy = False
                self._emit_status()

    def _on_smartcard_event(self) -> None:
        log("[watch] 检测到智能卡/读卡器变更，重置退避并立即检查")
        self.store.reset_backoff()
        self._wake.set()

    def _keepalive_loop(self) -> None:
        last_log = 0.0
        while not self._stop.is_set():
            cfg = load_config()
            interval = max(30, int(cfg["settings"].get("keepalive_sec", 180)))
            try:
                if send_keepalive_tick():
                    now = time.time()
                    if now - last_log > 3600:
                        last_log = now
                        log("[watch] keepalive: 已发送 F13 屏幕保活")
            except Exception as e:
                log(f"[watch] keepalive 异常: {e!r}")
            self._stop.wait(interval)

    def _session_loop(self) -> None:
        detector = SessionEdgeDetector(initial_active=is_interactive_ready())
        while not self._stop.is_set():
            try:
                if detector.update(is_interactive_ready()):
                    log("[watch] RDP 会话已重连且桌面已解锁，立即检查")
                    self.store.reset_backoff()
                    self._wake.set()
            except Exception as e:
                log(f"[watch] session_watch 异常: {e!r}")
            self._stop.wait(5)

    def _self_heal(self, az_path: str | None, cdp_port: int) -> None:
        log("[watch] 连续失败达到阈值，执行环境自愈清理")
        close_stale_edge(cdp_port, BROWSER_JSON)
        if az_path:
            ensure_broker_disabled(az_path)

    def _main_loop(self) -> None:
        az = find_az()
        if not az:
            log("[watch] 找不到 az，守护等待中")

        while not self._stop.is_set():
            self._wake.clear()
            cfg = load_config()
            settings = cfg["settings"]
            interval = max(60, int(settings.get("check_interval_sec", 600)))
            force_hour = int(settings.get("force_hour", 8))

            if self._paused.is_set() or self._busy:
                self._next_check_ts = time.time() + 10
                self._emit_status()
                self._wake.wait(10)
                continue

            if not az:
                az = find_az()
                if not az:
                    self._next_check_ts = time.time() + interval
                    self._emit_status()
                    self._wake.wait(interval)
                    continue

            # Update smartcard summary for UI
            try:
                pf_st, ci, _cc, all_certs = preflight_cert_check(cfg.get("certs") or [], retries=1, retry_delay=0)
                if pf_st == "matched" and ci:
                    self._card_summary = f"{ci.subject} (已匹配)"
                elif pf_st == "not_matched":
                    self._card_summary = f"检测到 {len(all_certs)} 张证书（未匹配）"
                else:
                    self._card_summary = "未插卡"
            except Exception:
                self._card_summary = "检测异常"

            blocked, rem_sec = self.store.is_pin_blocked()
            if blocked:
                log(f"[watch] PIN 冷却中（剩余 {int(rem_sec // 60)} 分钟），跳过登录")
                self._next_check_ts = time.time() + interval
                self._emit_status()
                self._wake.wait(interval)
                continue

            now = datetime.datetime.now()
            st = self.store.load()
            force = now.hour >= force_hour and st.get("last_force_date") != now.date().isoformat()

            tok_ok, exp_dt, _err = get_token_status(az)
            self._token_ok = tok_ok
            self._token_exp = exp_dt
            if exp_dt:
                self.store.update_token_expiry(exp_dt.strftime("%Y-%m-%d %H:%M:%S"))

            if not force and tok_ok:
                wait_sec = compute_next_wait(exp_dt, interval, now=now)
                log(f"[watch] token 有效，下次检查在 {wait_sec}s 后")
                self._next_check_ts = time.time() + wait_sec
                self._emit_status()
                self._wake.wait(wait_sec)
                continue

            if not is_interactive_ready():
                log("[watch] 需要登录，但会话未连接或桌面已锁屏，等待重连/解锁")
                self._next_check_ts = time.time() + interval
                self._emit_status()
                self._wake.wait(interval)
                continue

            log(f"[watch] 触发自动登录（{'每日强制' if force else 'token 失效'}）")
            res = self.run_manual_login(skip_preflight=False)

            if res.code == 0:
                wait_sec = compute_next_wait(self._token_exp, interval)
                self._next_check_ts = time.time() + wait_sec
                self._emit_status()
                self._wake.wait(wait_sec)
            elif res.code == 3:
                # No card or unmatched card: quiet wait without counting as crash failure
                self._next_check_ts = time.time() + interval
                self._emit_status()
                self._wake.wait(interval)
            elif res.code == 6:
                self._next_check_ts = time.time() + interval
                self._emit_status()
                self._wake.wait(interval)
            else:
                backoff = self.store.record_failure(res.reason)
                fails = int(self.store.load().get("consecutive_failures") or 0)
                if fails >= 3:
                    self._self_heal(az, int(settings.get("cdp_port", 9222)))
                    self._notify("ePass 自动登录连续失败", f"原因: {res.reason}，已自动清理环境，{backoff // 60} 分钟后重试。")
                log(f"[watch] 登录失败 (code={res.code}, reason={res.reason})，退避 {backoff}s 后重试")
                self._next_check_ts = time.time() + backoff
                self._emit_status()
                self._wake.wait(backoff)


def run_watch_forever() -> int:
    ctrl = WatchController(use_mutex=True)
    if not ctrl.start():
        return 1
    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        ctrl.stop()
        return 0
