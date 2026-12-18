# -*- coding: utf-8 -*-
"""Rotating file logger, UI log subscriber bus, URL sanitizer, and dump pruning."""

from __future__ import annotations

import collections
import datetime
import logging
from logging.handlers import RotatingFileHandler
import os
import threading
from typing import Callable
import urllib.parse

from .config import DUMP_DIR, LOG_DIR

LOG_PATH = os.path.join(LOG_DIR, "epass.log")

_SENSITIVE_QUERY_KEYS = {
    "estsrequest",
    "sso_nonce",
    "code_challenge",
    "nonce",
    "wctx",
    "state",
    "ssocookie",
    "claims",
    "code",
    "id_token",
    "access_token",
}


def sanitize_url(url: str) -> str:
    """Strip sensitive/verbose OAuth/ADFS query parameters from URLs before logging."""
    if not url:
        return ""
    try:
        parsed = urllib.parse.urlsplit(url)
        if not parsed.query:
            return url
        kept = []
        for k, v in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True):
            if k.lower() in _SENSITIVE_QUERY_KEYS or len(v) > 80:
                kept.append((k, "<redacted>"))
            else:
                kept.append((k, v))
        new_q = urllib.parse.urlencode(kept)
        return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, new_q, ""))
    except Exception:
        return url[:120]


class LogBus:
    def __init__(self, log_path: str = LOG_PATH, max_history: int = 500) -> None:
        self.log_path = log_path
        self._lock = threading.Lock()
        self._subscribers: list[Callable[[str], None]] = []
        self._history: collections.deque[str] = collections.deque(maxlen=max_history)
        self._logger = self._init_logger(log_path)

    @staticmethod
    def _init_logger(log_path: str) -> logging.Logger:
        os.makedirs(os.path.dirname(os.path.abspath(log_path)), exist_ok=True)
        logger = logging.getLogger("epass.runtime")
        logger.setLevel(logging.INFO)
        logger.propagate = False
        if not logger.handlers:
            handler = RotatingFileHandler(
                log_path,
                maxBytes=5 * 1024 * 1024,
                backupCount=5,
                encoding="utf-8",
            )
            handler.setFormatter(logging.Formatter("%(message)s"))
            logger.addHandler(handler)
        return logger

    def subscribe(self, cb: Callable[[str], None]) -> list[str]:
        with self._lock:
            if cb not in self._subscribers:
                self._subscribers.append(cb)
            return list(self._history)

    def unsubscribe(self, cb: Callable[[str], None]) -> None:
        with self._lock:
            if cb in self._subscribers:
                self._subscribers.remove(cb)

    def emit(self, msg: str) -> str:
        ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        line = f"[{ts}] {msg}"
        try:
            print(line, flush=True)
        except Exception:
            pass
        with self._lock:
            self._history.append(line)
            try:
                self._logger.info(line)
            except Exception:
                pass
            subs = list(self._subscribers)
        for cb in subs:
            try:
                cb(line)
            except Exception:
                pass
        return line


_DEFAULT_BUS: LogBus | None = None
_BUS_LOCK = threading.Lock()


def get_log_bus() -> LogBus:
    global _DEFAULT_BUS
    with _BUS_LOCK:
        if _DEFAULT_BUS is None:
            _DEFAULT_BUS = LogBus(LOG_PATH)
        return _DEFAULT_BUS


def log(msg: str) -> None:
    get_log_bus().emit(msg)


def prune_dumps(dump_dir: str = DUMP_DIR, keep: int = 30) -> int:
    """Keep only the newest `keep` PNG screenshots in dump_dir."""
    if not os.path.isdir(dump_dir) or keep < 0:
        return 0
    files = []
    for name in os.listdir(dump_dir):
        if name.lower().endswith(".png"):
            fp = os.path.join(dump_dir, name)
            try:
                files.append((os.path.getmtime(fp), fp))
            except OSError:
                continue
    files.sort(key=lambda x: x[0], reverse=True)
    removed = 0
    for _mtime, fp in files[keep:]:
        try:
            os.remove(fp)
            removed += 1
        except OSError:
            pass
    return removed
