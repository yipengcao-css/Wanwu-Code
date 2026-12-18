# -*- coding: utf-8 -*-
"""由 `az login` 通过 BROWSER 环境变量调用的独立 Edge 启动器。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.parse


def find_edge() -> str | None:
    cands = [
        os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\Edge\Application\msedge.exe"),
    ]
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return None


def _inject_login_hint(url: str, hint: str) -> str:
    if not url or not hint:
        return url
    try:
        parsed = urllib.parse.urlsplit(url)
        qs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
        if any(k.lower() == "login_hint" for k, _ in qs):
            return url
        qs.append(("login_hint", hint))
        return urllib.parse.urlunsplit(
            (parsed.scheme, parsed.netloc, parsed.path, urllib.parse.urlencode(qs), parsed.fragment)
        )
    except Exception:
        return url


def _init_quiet_profile(profile: str) -> None:
    """Seed minimal Edge Preferences for a fresh profile to suppress sync/password/autofill prompts."""
    try:
        default_dir = os.path.join(profile, "Default")
        os.makedirs(default_dir, exist_ok=True)
        pref_path = os.path.join(default_dir, "Preferences")
        if os.path.exists(pref_path):
            return
        prefs = {
            "credentials_enable_service": False,
            "profile": {"password_manager_enabled": False},
            "autofill": {"profile_enabled": False, "credit_card_enabled": False},
            "browser": {"has_seen_welcome_page": True},
        }
        with open(pref_path, "w", encoding="utf-8") as f:
            json.dump(prefs, f)
    except Exception:
        pass


def main() -> None:
    url = sys.argv[1] if len(sys.argv) > 1 else ""
    edge = find_edge()
    if not edge:
        if sys.stderr:
            sys.stderr.write("msedge.exe 未找到\n")
        sys.exit(1)

    port = int(os.environ.get("EPASS_CDP_PORT", "9222"))
    hint = os.environ.get("EPASS_LOGIN_HINT", "").strip()
    if hint and url:
        url = _inject_login_hint(url, hint)

    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    profile = os.environ.get("EPASS_PROFILE_DIR") or os.path.join(
        os.environ.get("LOCALAPPDATA", os.path.expanduser("~")),
        "epass_login",
        "edge-profile",
    )
    try:
        os.makedirs(profile, exist_ok=True)
    except Exception:
        pass
    _init_quiet_profile(profile)

    logdir = os.path.join(base_dir, "logs")
    try:
        os.makedirs(logdir, exist_ok=True)
    except Exception:
        pass

    args = [
        edge,
        f"--remote-debugging-port={port}",
        "--remote-debugging-address=127.0.0.1",
        "--user-data-dir=" + profile,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "--disable-save-password-bubble",
        "--disable-features=msImplicitSignIn,msEdgeFirstRunExperience",
        "--new-window",
    ]
    if url:
        args.append(url)

    DETACHED_PROCESS = 0x00000008
    CREATE_NEW_PROCESS_GROUP = 0x00000200
    p = subprocess.Popen(
        args,
        creationflags=DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP,
        close_fds=True,
    )

    try:
        with open(os.path.join(logdir, "browser.json"), "w", encoding="utf-8") as f:
            json.dump(
                {
                    "url": url,
                    "pid": p.pid,
                    "port": port,
                    "edge": edge,
                    "profile": profile,
                    "ts": time.time(),
                },
                f,
                ensure_ascii=False,
            )
    except Exception:
        pass

    if sys.stdout:
        try:
            sys.stdout.write(f"launched edge pid={p.pid} port={port}\n")
        except Exception:
            pass


if __name__ == "__main__":
    main()
