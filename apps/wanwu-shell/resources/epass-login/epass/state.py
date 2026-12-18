# -*- coding: utf-8 -*-
"""Persistent runtime state (PIN cooldown, failure backoff, last login info)."""

from __future__ import annotations

import json
import os
import threading
import time
from typing import Any

from .config import STATE_FILE

BACKOFF_SCHEDULE = (60, 300, 900, 1800)


class StateStore:
    def __init__(self, path: str = STATE_FILE) -> None:
        self.path = path
        self._lock = threading.Lock()

    def _default(self) -> dict[str, Any]:
        return {
            "pin_block_until": 0.0,
            "consecutive_failures": 0,
            "last_login_ts": 0.0,
            "last_login_user": "",
            "last_result": "",
            "last_reason": "",
            "last_force_date": "",
            "token_expires_on": "",
        }

    def load(self) -> dict[str, Any]:
        with self._lock:
            return self._load_unlocked()

    def _load_unlocked(self) -> dict[str, Any]:
        base = self._default()
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                base.update(raw)
        except Exception:
            pass
        return base

    def _save_unlocked(self, data: dict[str, Any]) -> None:
        parent = os.path.dirname(os.path.abspath(self.path))
        os.makedirs(parent, exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, self.path)

    def is_pin_blocked(self, now: float | None = None) -> tuple[bool, float]:
        t = time.time() if now is None else now
        st = self.load()
        until = float(st.get("pin_block_until") or 0.0)
        if t < until:
            return True, until - t
        return False, 0.0

    def set_pin_cooldown(self, hours: float = 24.0, now: float | None = None) -> float:
        t = time.time() if now is None else now
        until = t + hours * 3600.0
        with self._lock:
            st = self._load_unlocked()
            st["pin_block_until"] = until
            st["last_result"] = "pin_rejected"
            st["last_reason"] = "pin_rejected"
            self._save_unlocked(st)
        return until

    def clear_pin_cooldown(self) -> None:
        with self._lock:
            st = self._load_unlocked()
            st["pin_block_until"] = 0.0
            if st.get("last_result") == "pin_rejected":
                st["last_result"] = "cooldown_cleared"
            self._save_unlocked(st)

    def record_success(
        self,
        user: str,
        expires_on: str | None = None,
        force_date: str | None = None,
    ) -> None:
        with self._lock:
            st = self._load_unlocked()
            st["consecutive_failures"] = 0
            st["last_login_ts"] = time.time()
            st["last_login_user"] = user
            st["last_result"] = "ok"
            st["last_reason"] = ""
            if expires_on is not None:
                st["token_expires_on"] = expires_on
            if force_date:
                st["last_force_date"] = force_date
            self._save_unlocked(st)

    def record_failure(self, reason: str) -> int:
        with self._lock:
            st = self._load_unlocked()
            n = int(st.get("consecutive_failures") or 0) + 1
            st["consecutive_failures"] = n
            st["last_result"] = "fail"
            st["last_reason"] = reason
            self._save_unlocked(st)
        idx = min(max(n - 1, 0), len(BACKOFF_SCHEDULE) - 1)
        return BACKOFF_SCHEDULE[idx]

    def reset_backoff(self) -> None:
        with self._lock:
            st = self._load_unlocked()
            st["consecutive_failures"] = 0
            self._save_unlocked(st)

    def update_token_expiry(self, expires_on: str) -> None:
        with self._lock:
            st = self._load_unlocked()
            st["token_expires_on"] = expires_on
            self._save_unlocked(st)
