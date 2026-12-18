# -*- coding: utf-8 -*-
"""Edge AutoSelectCertificateForUrls policy helper (Admin HKLM with HKCU fallback)."""

from __future__ import annotations

import json
import winreg

from .logging_util import log

POLICY_KEY_PATH = r"SOFTWARE\Policies\Microsoft\Edge\AutoSelectCertificateForUrls"
POLICY_VALUE_NAME = "999"
DEFAULT_ADFS_PATTERN = "https://mc.sts.chinacloudapi.cn"


def build_policy_rule(subject_cn: str, pattern: str = DEFAULT_ADFS_PATTERN) -> str:
    rule = {
        "pattern": pattern,
        "filter": {"SUBJECT": {"CN": subject_cn}},
    }
    return json.dumps(rule, ensure_ascii=False)


def _write_reg(root: int, value: str) -> None:
    with winreg.CreateKeyEx(root, POLICY_KEY_PATH, 0, winreg.KEY_SET_VALUE) as k:
        winreg.SetValueEx(k, POLICY_VALUE_NAME, 0, winreg.REG_SZ, value)


def _delete_reg(root: int) -> None:
    try:
        with winreg.OpenKey(root, POLICY_KEY_PATH, 0, winreg.KEY_SET_VALUE) as k:
            winreg.DeleteValue(k, POLICY_VALUE_NAME)
    except FileNotFoundError:
        pass


def apply_auto_select_policy(
    subject_cn: str, pattern: str = DEFAULT_ADFS_PATTERN
) -> bool:
    """Write Edge auto-select cert policy slot 999 (HKLM preferred, HKCU fallback)."""
    cn = (subject_cn or "").strip()
    if not cn:
        return False
    rule = build_policy_rule(cn, pattern)
    for root, label in (
        (winreg.HKEY_LOCAL_MACHINE, "HKLM"),
        (winreg.HKEY_CURRENT_USER, "HKCU"),
    ):
        try:
            _write_reg(root, rule)
            log(f"[policy] 已写入 Edge 自动选证策略 ({label}): CN={cn}")
            return True
        except PermissionError:
            continue
        except Exception as e:
            log(f"[policy] 写入 {label} 策略失败: {e!r}")
            continue
    log("[policy] 无法写入 Edge 自动选证策略，将使用 UIA 证书框兜底")
    return False


def clear_auto_select_policy() -> None:
    """Remove only slot 999 written by this tool."""
    for root in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
        try:
            _delete_reg(root)
        except Exception:
            pass
