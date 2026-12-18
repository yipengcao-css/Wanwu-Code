# -*- coding: utf-8 -*-
"""Azure CLI discovery, command wrapper, broker configuration, and token expiry check."""

from __future__ import annotations

import datetime
import glob
import json
import os
import shutil
import subprocess
from typing import Any


def find_az() -> str | None:
    cands: list[str] = []
    if os.environ.get("AZ_PATH"):
        cands.append(os.environ["AZ_PATH"])
    try:
        w = shutil.which("az")
        if w:
            cands.append(w)
    except Exception:
        pass
    for pat in [
        os.path.expandvars(r"%LOCALAPPDATA%\Programs\Python\Python3*\Scripts\az.cmd"),
        os.path.expandvars(r"%APPDATA%\Python\Python3*\Scripts\az.cmd"),
        os.path.expandvars(r"%LOCALAPPDATA%\Programs\Python\Python3*\Scripts\az.exe"),
        r"C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin\az.cmd",
        r"C:\Program Files (x86)\Microsoft SDKs\Azure\CLI2\wbin\az.cmd",
        os.path.expandvars(r"%ProgramFiles%\Microsoft SDKs\Azure\CLI2\wbin\az.cmd"),
    ]:
        cands.extend(glob.glob(pat))
    seen: set[str] = set()
    for c in cands:
        if not c:
            continue
        c = os.path.abspath(c)
        if c in seen:
            continue
        seen.add(c)
        if os.path.isfile(c):
            return c
    return None


def az_cmd(az_path: str, *args: str) -> list[str]:
    if az_path.lower().endswith((".cmd", ".bat")):
        comspec = os.environ.get("COMSPEC", r"C:\Windows\System32\cmd.exe")
        return [comspec, "/c", az_path] + list(args)
    return [az_path] + list(args)


def run_quiet(args: list[str], timeout: int = 30) -> tuple[int, str]:
    try:
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        r = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            encoding="utf-8",
            errors="replace",
            shell=False,
            creationflags=creationflags,
        )
        out = ((r.stdout or "") + "\n" + (r.stderr or "")).strip()
        return r.returncode, out
    except Exception as e:
        return -1, f"ERR: {e!r}"


def ensure_broker_disabled(az_path: str) -> bool:
    """Disable Windows WAM broker only if not already set to false."""
    rc, out = run_quiet(
        az_cmd(az_path, "config", "get", "core.enable_broker_on_windows", "-o", "json"),
        timeout=20,
    )
    if rc == 0 and '"false"' in out.lower():
        return True
    rc2, _ = run_quiet(
        az_cmd(az_path, "config", "set", "core.enable_broker_on_windows=false"),
        timeout=25,
    )
    return rc2 == 0


def parse_expires_on(raw: str | None) -> datetime.datetime | None:
    if not raw:
        return None
    s = raw.strip().splitlines()[0].strip().strip('"')
    for fmt in (
        "%Y-%m-%d %H:%M:%S.%f",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S.%f",
        "%Y-%m-%dT%H:%M:%S",
    ):
        try:
            return datetime.datetime.strptime(s, fmt)
        except ValueError:
            continue
    return None


def get_token_status(az_path: str | None) -> tuple[bool, datetime.datetime | None, str]:
    """Validate token via `az account get-access-token` and parse expiresOn."""
    if not az_path:
        return False, None, "az not found"
    rc, out = run_quiet(
        az_cmd(az_path, "account", "get-access-token", "--query", "expiresOn", "-o", "tsv"),
        timeout=40,
    )
    if rc == 0:
        return True, parse_expires_on(out), ""
    return False, None, out[:300]


def get_current_account(az_path: str | None) -> dict[str, Any] | None:
    if not az_path:
        return None
    rc, out = run_quiet(
        az_cmd(
            az_path,
            "account",
            "show",
            "--query",
            "{user:user.name,sub:name,id:id}",
            "-o",
            "json",
        ),
        timeout=25,
    )
    if rc != 0:
        return None
    try:
        return json.loads(out)
    except Exception:
        return None
