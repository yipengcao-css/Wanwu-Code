# -*- coding: utf-8 -*-
"""Single login orchestrator: preflight -> Edge policy -> dynamic CDP -> Playwright + UIA -> cleanup."""

from __future__ import annotations

from dataclasses import dataclass
import datetime
import json
import os
import subprocess
import sys
import threading
import time
import traceback
from typing import Any, Callable

from .az_client import (
    az_cmd,
    ensure_broker_disabled,
    find_az,
    get_current_account,
    get_token_status,
)
from .browser_auth import (
    cdp_url,
    cdp_version,
    close_stale_edge,
    drive_pages,
    pick_cdp_port,
    read_browser_meta,
)
from .cert_store import preflight_cert_check
from .config import (
    BASE_DIR,
    BROWSER_JSON,
    DEFAULT_ACCOUNT,
    DUMP_DIR,
    PROFILE_DIR,
    STATE_FILE,
    has_valid_pin,
    load_config,
    normalize_account,
)
from .edge_policy import apply_auto_select_policy, clear_auto_select_policy
from .logging_util import LOG_PATH, log, prune_dumps
from .state import StateStore
from .uia_dialogs import DialogWatcher

LOGIN_TIMEOUT = 900
LAUNCHER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "edge_launcher.py")


@dataclass
class LoginResult:
    code: int
    reason: str
    user: str = ""
    screenshot_path: str = ""


def take_screenshot(tag: str = "fail") -> str:
    try:
        from PIL import ImageGrab

        os.makedirs(DUMP_DIR, exist_ok=True)
        img = ImageGrab.grab(all_screens=True)
        p = os.path.join(
            DUMP_DIR, f"shot_{tag}_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}.png"
        )
        img.save(p)
        log(f"[main] 现场截图 -> {p}")
        prune_dumps(DUMP_DIR, keep=30)
        return p
    except ImportError:
        log("[main] 未安装 Pillow，跳过失败截屏（可选: pip install Pillow）")
        return ""
    except Exception as e:
        log(f"[main] 截图失败: {e!r}")
        return ""


def kill_proc(proc: Any) -> None:
    if proc is None:
        return
    try:
        r = subprocess.run(
            ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
            capture_output=True,
            timeout=10,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if r.returncode == 0:
            return
    except Exception:
        pass
    try:
        proc.kill()
    except Exception:
        pass


def _finalize_browser_session(
    ok: bool,
    screenshot_fn: Callable[[], str],
    close_fn: Callable[[], None],
) -> str:
    """Always capture failure screenshot BEFORE closing Edge so the actual screen is preserved."""
    shot = ""
    if not ok:
        try:
            shot = screenshot_fn() or ""
        except Exception:
            shot = ""
    try:
        close_fn()
    except Exception:
        pass
    return shot


def fire_event_hook(
    cmd: str | None,
    event: str,
    reason: str,
    cdp_port: int = 0,
    screenshot_path: str = "",
    url: str = "",
) -> bool:
    """Fire an optional external harness/agent command asynchronously without blocking or leaking PIN."""
    cmd_s = (cmd or "").strip()
    if not cmd_s:
        return False
    env = dict(os.environ)
    env["EPASS_EVENT"] = event
    env["EPASS_REASON"] = reason
    env["EPASS_CDP_PORT"] = str(cdp_port)
    env["EPASS_SCREENSHOT"] = screenshot_path
    env["EPASS_LOG_PATH"] = LOG_PATH
    env["EPASS_STATE_PATH"] = STATE_FILE
    env["EPASS_URL"] = url
    try:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0
        )
        subprocess.Popen(
            cmd_s,
            shell=True,
            cwd=BASE_DIR,
            env=env,
            stdin=subprocess.DEVNULL,
            creationflags=flags,
        )
        log(f"[hook] 已异步触发外部回调 ({event})")
        return True
    except Exception as e:
        log(f"[hook] 外部回调触发失败 ({event}): {e!r}")
        return False


def start_az(
    az_path: str,
    cdp_port: int,
    login_hint: str = "",
) -> tuple[subprocess.Popen, list[str]]:
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["BROWSER"] = f'"{sys.executable}" "{LAUNCHER}" %s'
    env["EPASS_CDP_PORT"] = str(cdp_port)
    env["EPASS_PROFILE_DIR"] = PROFILE_DIR
    if login_hint:
        env["EPASS_LOGIN_HINT"] = login_hint
    else:
        env.pop("EPASS_LOGIN_HINT", None)

    proc = subprocess.Popen(
        az_cmd(az_path, "login"),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        env=env,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    buf: list[str] = []

    def reader() -> None:
        try:
            assert proc.stdout is not None
            for line in proc.stdout:
                buf.append(line)
                txt = line.rstrip()
                # Suppress bulky JSON subscription list in runtime logs; keep warnings/errors
                if txt and not txt.lstrip().startswith(("{", "}", "[", "]", '"')):
                    log(f"[az] {txt}")
        except Exception:
            pass

    threading.Thread(target=reader, daemon=True, name="AzStdoutReader").start()
    return proc, buf


def run_login(
    cfg: dict[str, Any] | None = None,
    state_store: StateStore | None = None,
    skip_preflight: bool = False,
) -> LoginResult:
    cfg = cfg if cfg is not None else load_config()
    store = state_store or StateStore()
    settings = cfg.get("settings") or {}
    domain = settings.get("domain", "@cme.gbl")
    raw_acc = cfg.get("account") or settings.get("default_account") or DEFAULT_ACCOUNT
    _acc, email = normalize_account(raw_acc, domain)

    if not email:
        log("[main] config.json 未配置主账号，请先在桌面 UI 或 manage 中设置")
        return LoginResult(code=2, reason="account_not_configured")

    # Validate certs without keeping plaintext PINs in memory
    valid_certs = [c for c in (cfg.get("certs") or []) if c.get("match") and has_valid_pin(c)]
    if not valid_certs:
        log("[main] config.json 没有可用证书（或 PIN 解密失败），请先配置")
        return LoginResult(code=2, reason="no_valid_certs")

    az_path = find_az()
    if not az_path:
        log("[main] 找不到 az，请安装 Azure CLI 或设置 AZ_PATH")
        return LoginResult(code=2, reason="az_not_found")

    ensure_broker_disabled(az_path)

    # L1: Zero-browser preflight cert store check
    matched_cert = None
    matched_cfg = None
    if not skip_preflight:
        pf_status, matched_cert, matched_cfg, all_certs = preflight_cert_check(valid_certs)
        if pf_status == "no_card":
            log("[main] 预检：未检测到智能卡证书，跳过启动浏览器")
            return LoginResult(code=3, reason="no_card")
        if pf_status == "not_matched":
            summaries = [c.summary() for c in all_certs[:8]]
            log(f"[main] 预检：检测到 {len(all_certs)} 张证书但均未匹配 config.json: {summaries}")
            return LoginResult(code=3, reason="cert_not_matched")
        if pf_status == "matched" and matched_cert is not None:
            log(f"[main] 预检命中证书: {matched_cert.summary()}")
        elif pf_status == "store_error":
            log("[main] 预检证书库访问失败，降级继续走浏览器流程")

    # Optional L1 Edge AutoSelectCertificateForUrls policy
    policy_applied = False
    if settings.get("use_edge_policy", True) and matched_cert is not None and matched_cert.subject:
        policy_applied = apply_auto_select_policy(matched_cert.subject)

    preferred_port = int(settings.get("cdp_port", 9222))
    close_stale_edge(preferred_port, BROWSER_JSON)
    cdp_port = pick_cdp_port(preferred_port)
    if cdp_port != preferred_port:
        log(f"[main] 默认端口 {preferred_port} 被占用，自动切换至空闲端口 {cdp_port}")

    log("=" * 50)
    log(f"账号: {email} | 证书配置: {[c['match'] for c in valid_certs]} | CDP: {cdp_port}")

    state: dict[str, Any] = {}
    if policy_applied and matched_cfg is not None:
        # Prefill encrypted PIN so DialogWatcher can handle PIN dialog directly when cert dialog is skipped
        state["cert_pin_enc"] = matched_cfg["pin"]
        state["cert_match"] = matched_cfg["match"]
        state["policy_preselected"] = True

    login_hint = email if settings.get("use_login_hint", False) else ""
    proc, buf = start_az(az_path, cdp_port=cdp_port, login_hint=login_hint)

    ver = None
    t0 = time.time()
    while time.time() - t0 < 45:
        ver = cdp_version(cdp_port)
        if ver:
            break
        if proc.poll() is not None:
            break
        time.sleep(0.4)

    meta = read_browser_meta(BROWSER_JSON)
    edge_pid = int(meta.get("pid") or 0) or None
    watcher = DialogWatcher(state, valid_certs, edge_pid=edge_pid)
    watcher.start()

    deadline = time.time() + LOGIN_TIMEOUT
    ok = False
    rc: int | None = None
    shot_path = ""
    manual_fallback_sec = int(settings.get("manual_fallback_sec", 60))

    try:
        if proc.poll() is not None:
            rc = proc.returncode
            ok = (rc == 0) and not state.get("fatal")
            log(f"[main] az 在浏览器就绪前退出 rc={rc}")
        elif not ver:
            log("[main] CDP 未就绪，BROWSER 未被 az 采纳")
            log("[main] az 输出尾部:\n" + "".join(buf)[-1500:])
            kill_proc(proc)
            return LoginResult(code=5, reason="cdp_not_ready")
        else:
            log(f"[main] CDP 就绪: {ver.get('Browser')} (edge_pid={edge_pid})")
            try:
                from playwright.sync_api import sync_playwright

                with sync_playwright() as p:
                    browser = p.chromium.connect_over_cdp(cdp_url(cdp_port))

                    def _close_browser() -> None:
                        try:
                            cs = browser.contexts[0]
                            if cs.pages:
                                cs.new_cdp_session(cs.pages[0]).send("Browser.close")
                        except Exception:
                            pass
                        try:
                            browser.close()
                        except Exception:
                            pass

                    def _handover_shot() -> None:
                        nonlocal shot_path
                        if not shot_path:
                            shot_path = take_screenshot("handover")
                        live_cmd = (
                            (load_config().get("settings") or {}).get("on_fallback_cmd")
                            or settings.get("on_fallback_cmd")
                        )
                        fire_event_hook(
                            live_cmd,
                            event="handover",
                            reason=str(state.get("fatal") or "page_stalled"),
                            cdp_port=cdp_port,
                            screenshot_path=shot_path,
                            url=str(state.get("last_url") or ""),
                        )

                    try:
                        pages_ok = drive_pages(
                            browser,
                            proc,
                            state,
                            deadline,
                            email,
                            manual_fallback_sec=manual_fallback_sec,
                            on_before_manual_fallback=_handover_shot,
                        )
                        if state.get("fatal") or not pages_ok:
                            reason = state.get("fatal") or "page_timeout"
                            if not state.get("fatal"):
                                state["fatal"] = reason
                            log(f"[main] 终止 az (reason={reason})")
                            kill_proc(proc)
                            rc = None
                        else:
                            try:
                                rc = proc.wait(timeout=60)
                            except Exception:
                                rc = None
                            if rc is None:
                                kill_proc(proc)
                        ok = (rc == 0) and not state.get("fatal")
                        log(f"[main] az 退出码={rc} fatal={state.get('fatal')}")
                    finally:
                        # Capture failure screenshot BEFORE closing Edge
                        if not ok and not shot_path:
                            shot_path = _finalize_browser_session(
                                ok=False,
                                screenshot_fn=lambda: take_screenshot("fail"),
                                close_fn=_close_browser,
                            )
                        else:
                            _finalize_browser_session(
                                ok=True,
                                screenshot_fn=lambda: "",
                                close_fn=_close_browser,
                            )
            except Exception:
                log("[main] Playwright 异常:\n" + traceback.format_exc())
                if not shot_path:
                    shot_path = take_screenshot("fail")
    finally:
        watcher.stop_event.set()
        if policy_applied:
            clear_auto_select_policy()

    if ok:
        acct = get_current_account(az_path) or {}
        user = str(acct.get("user") or email)
        _tok_ok, exp_dt, _ = get_token_status(az_path)
        exp_str = exp_dt.strftime("%Y-%m-%d %H:%M:%S") if exp_dt else ""
        force_hour = int(settings.get("force_hour", 8))
        now = datetime.datetime.now()
        force_date = now.date().isoformat() if now.hour >= force_hour else None
        store.record_success(user=user, expires_on=exp_str, force_date=force_date)
        log(f"[main] 登录成功: {json.dumps(acct, ensure_ascii=False)}")
        return LoginResult(code=0, reason="ok", user=user)

    tail = "".join(buf)[-2000:]
    if "53003" in tail:
        log("[main] 53003：条件访问要求已注册设备")
    if tail.strip():
        log(f"[main] 登录失败。az 输出尾部:\n{tail}")
    kill_proc(proc)

    fatal = str(state.get("fatal") or "login_failed")
    live_fail_cmd = (
        (load_config().get("settings") or {}).get("on_fail_cmd")
        or settings.get("on_fail_cmd")
    )
    if fatal == "pin_rejected":
        store.set_pin_cooldown(hours=24.0)
        log("[main] PIN 被拒，已写入 24 小时冷却并退出码 6（防锁卡）")
        fire_event_hook(
            live_fail_cmd,
            event="pin_rejected",
            reason="pin_rejected",
            cdp_port=cdp_port,
            screenshot_path=shot_path,
            url=str(state.get("last_url") or ""),
        )
        return LoginResult(code=6, reason="pin_rejected", screenshot_path=shot_path)

    fire_event_hook(
        live_fail_cmd,
        event="fail",
        reason=fatal,
        cdp_port=cdp_port,
        screenshot_path=shot_path,
        url=str(state.get("last_url") or ""),
    )
    return LoginResult(code=4, reason=fatal, screenshot_path=shot_path)
