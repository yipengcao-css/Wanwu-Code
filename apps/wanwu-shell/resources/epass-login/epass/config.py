# -*- coding: utf-8 -*-
"""Configuration management and on-demand Windows DPAPI encryption."""

from __future__ import annotations

import base64
import ctypes
import ctypes.wintypes as wt
import json
import os
from typing import Any

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_FILE = os.path.join(BASE_DIR, "config.json")
LOG_DIR = os.path.join(BASE_DIR, "logs")
DUMP_DIR = os.path.join(LOG_DIR, "dumps")
STATE_FILE = os.path.join(LOG_DIR, "state.json")
BROWSER_JSON = os.path.join(LOG_DIR, "browser.json")
PROFILE_DIR = os.path.join(
    os.environ.get("LOCALAPPDATA", BASE_DIR), "epass_login", "edge-profile"
)

DOMAIN = "@cme.gbl"
DEFAULT_ACCOUNT = ""

DEFAULT_SETTINGS: dict[str, Any] = {
    "domain": DOMAIN,
    "default_account": DEFAULT_ACCOUNT,
    "use_edge_policy": True,
    "use_login_hint": False,
    "manual_fallback_sec": 60,
    "check_interval_sec": 600,
    "force_hour": 8,
    "keepalive_sec": 180,
    "cdp_port": 9222,
    "on_fallback_cmd": "",
    "on_fail_cmd": "",
}

# ---------------- Windows DPAPI ----------------
_crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)


class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wt.DWORD), ("pbData", ctypes.POINTER(ctypes.c_byte))]


_crypt32.CryptProtectData.argtypes = [
    ctypes.POINTER(DATA_BLOB),
    wt.LPCWSTR,
    ctypes.POINTER(DATA_BLOB),
    ctypes.c_void_p,
    ctypes.c_void_p,
    wt.DWORD,
    ctypes.POINTER(DATA_BLOB),
]
_crypt32.CryptProtectData.restype = wt.BOOL

_crypt32.CryptUnprotectData.argtypes = [
    ctypes.POINTER(DATA_BLOB),
    ctypes.POINTER(wt.LPWSTR),
    ctypes.POINTER(DATA_BLOB),
    ctypes.c_void_p,
    ctypes.c_void_p,
    wt.DWORD,
    ctypes.POINTER(DATA_BLOB),
]
_crypt32.CryptUnprotectData.restype = wt.BOOL

_kernel32.LocalFree.argtypes = [ctypes.c_void_p]
_kernel32.LocalFree.restype = ctypes.c_void_p


def _make_blob(data: bytes) -> tuple[DATA_BLOB, Any]:
    buf = ctypes.create_string_buffer(data)
    return DATA_BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_byte))), buf


def protect(data: bytes) -> bytes:
    blob_in, _keep = _make_blob(data)
    blob_out = DATA_BLOB()
    if not _crypt32.CryptProtectData(
        ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)
    ):
        raise OSError(ctypes.get_last_error(), "CryptProtectData failed")
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        _kernel32.LocalFree(blob_out.pbData)


def unprotect(data: bytes) -> bytes:
    blob_in, _keep = _make_blob(data)
    blob_out = DATA_BLOB()
    if not _crypt32.CryptUnprotectData(
        ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)
    ):
        raise OSError(ctypes.get_last_error(), "CryptUnprotectData failed")
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        _kernel32.LocalFree(blob_out.pbData)


def encrypt_pin(pin: str) -> str:
    return base64.b64encode(protect(pin.encode("utf-8"))).decode("ascii")


def decrypt_pin(b64: str | None) -> str | None:
    if not b64:
        return None
    try:
        return unprotect(base64.b64decode(b64)).decode("utf-8")
    except Exception:
        return None


def has_valid_pin(cert: dict[str, Any]) -> bool:
    """Validate encrypted PIN by decrypting transiently and discarding immediately."""
    val = decrypt_pin(cert.get("pin"))
    ok = bool(val)
    val = None
    return ok


# ---------------- Account normalization ----------------
def normalize_domain(domain: str | None) -> str:
    d = (domain or DOMAIN).strip()
    if not d:
        return DOMAIN
    return d if d.startswith("@") else "@" + d


def normalize_account(raw: str | None, default_domain: str = DOMAIN) -> tuple[str, str]:
    """Return (account_prefix, full_email). Supports full email or prefix."""
    s = (raw or "").strip()
    dom = normalize_domain(default_domain)
    if not s:
        return "", ""
    if "@" in s:
        prefix, _rest = s.split("@", 1)
        return prefix.strip(), s
    return s, s + dom


def email_of(account: str, domain: str = DOMAIN) -> str:
    _, email = normalize_account(account, domain)
    return email


# ---------------- Config load / save ----------------
def _merge_settings(raw: Any) -> dict[str, Any]:
    out = dict(DEFAULT_SETTINGS)
    if isinstance(raw, dict):
        for k, default_v in DEFAULT_SETTINGS.items():
            if k in raw and raw[k] is not None:
                try:
                    if isinstance(default_v, bool):
                        out[k] = bool(raw[k])
                    elif isinstance(default_v, int):
                        out[k] = int(raw[k])
                    else:
                        out[k] = str(raw[k]).strip()
                except Exception:
                    out[k] = default_v
    out["domain"] = normalize_domain(out.get("domain"))
    # Environment variable overrides for backward compatibility
    env_map = {
        "EPASS_CHECK_INTERVAL": ("check_interval_sec", int),
        "EPASS_FORCE_HOUR": ("force_hour", int),
        "EPASS_KEEPALIVE": ("keepalive_sec", int),
        "EPASS_CDP_PORT": ("cdp_port", int),
        "EPASS_MANUAL_FALLBACK_SEC": ("manual_fallback_sec", int),
    }
    for env_key, (cfg_key, caster) in env_map.items():
        if os.environ.get(env_key):
            try:
                out[cfg_key] = caster(os.environ[env_key])
            except Exception:
                pass
    return out


def load_config(path: str = CONFIG_FILE) -> dict[str, Any]:
    """Load config.json without decrypting PINs."""
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            data = {}
    except Exception:
        data = {}

    settings = _merge_settings(data.get("settings"))
    account = str(data.get("account") or "").strip()
    certs: list[dict[str, str]] = []
    for c in data.get("certs") or []:
        if isinstance(c, dict) and str(c.get("match") or "").strip():
            certs.append(
                {
                    "match": str(c["match"]).strip(),
                    "pin": str(c.get("pin") or ""),
                }
            )
    return {
        "account": account,
        "certs": certs,
        "settings": settings,
    }


def save_config(cfg: dict[str, Any], path: str = CONFIG_FILE) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)
