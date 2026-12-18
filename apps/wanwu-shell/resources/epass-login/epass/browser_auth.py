# -*- coding: utf-8 -*-
"""Dynamic CDP port allocation, safe stale Edge cleanup, and fault-tolerant Playwright state machine."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import time
import urllib.parse
import urllib.request
from typing import Any

from .config import BROWSER_JSON
from .logging_util import log, sanitize_url

CERT_LINK_SELECTORS = (
    "#CertificateAuthentication",
    "a[href*='CertificateAuthentication']",
    "span#CertificateAuthentication",
)

CERT_LINK_TEXTS = (
    "使用证书登录",
    "使用 X.509 证书登录",
    "使用智能卡登录",
    "Sign in using an X.509 certificate",
    "Sign in using a certificate",
    "Sign in with a certificate",
    "Sign in with a smart card",
    "X.509",
)

OTHER_ACCOUNT_TEXTS = (
    "使用另一个帐户",
    "使用其他帐户",
    "Use another account",
    "Use a different account",
)

KMSI_TITLE_TEXTS = (
    "保持登录状态",
    "Stay signed in",
)

KMSI_YES_TEXTS = (
    "是",
    "Yes",
)


def _is_port_free(port: int) -> bool:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.3)
            return s.connect_ex(("127.0.0.1", port)) != 0
    except Exception:
        return True


def pick_cdp_port(preferred: int = 9222) -> int:
    """Return preferred port if free, otherwise allocate an ephemeral free local port."""
    if 1024 <= preferred <= 65535 and _is_port_free(preferred):
        return preferred
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def cdp_url(port: int) -> str:
    return f"http://127.0.0.1:{port}"


def cdp_version(port: int) -> dict[str, Any] | None:
    try:
        with urllib.request.urlopen(cdp_url(port) + "/json/version", timeout=1) as r:
            return json.loads(r.read().decode("utf-8", "replace"))
    except Exception:
        return None


def inject_login_hint(url: str, hint: str) -> str:
    if not url or not hint:
        return url
    parsed = urllib.parse.urlsplit(url)
    qs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
    if any(k.lower() == "login_hint" for k, _ in qs):
        return url
    qs.append(("login_hint", hint))
    return urllib.parse.urlunsplit(
        (parsed.scheme, parsed.netloc, parsed.path, urllib.parse.urlencode(qs), parsed.fragment)
    )


def read_browser_meta(path: str = BROWSER_JSON) -> dict[str, Any]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _is_our_edge_pid(pid: int) -> bool:
    """Verify PID is an msedge.exe running with our dedicated epass_login profile."""
    if pid <= 0:
        return False
    ps = (
        f"$p = Get-CimInstance Win32_Process -Filter 'ProcessId={pid}' -ErrorAction SilentlyContinue; "
        "if ($p -and $p.Name -match '^msedge\\.exe$' -and ($p.CommandLine -like '*epass_login*' -or $p.CommandLine -like '*epass-azlogin*')) { 'YES' }"
    )
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps],
            capture_output=True,
            text=True,
            timeout=8,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return "YES" in (r.stdout or "")
    except Exception:
        return False


def close_stale_edge(port: int = 9222, browser_json_path: str = BROWSER_JSON) -> None:
    """Close lingering automation Edge: L1 CDP Browser.close -> L2 verified PID taskkill."""
    meta = read_browser_meta(browser_json_path)
    ports = [port]
    meta_port = int(meta.get("port") or 0)
    if meta_port and meta_port not in ports:
        ports.append(meta_port)

    for pt in ports:
        if not cdp_version(pt):
            continue
        log(f"[browser] 发现残留自动化 Edge (port={pt})，尝试通过 CDP 关闭")
        try:
            from playwright.sync_api import sync_playwright

            with sync_playwright() as p:
                b = p.chromium.connect_over_cdp(cdp_url(pt), timeout=5000)
                try:
                    cs = b.contexts[0]
                    if cs.pages:
                        cs.new_cdp_session(cs.pages[0]).send("Browser.close")
                except Exception:
                    pass
                try:
                    b.close()
                except Exception:
                    pass
            for _ in range(12):
                if not cdp_version(pt):
                    break
                time.sleep(0.4)
        except Exception as e:
            log(f"[browser] CDP 关闭残留 Edge 失败: {e!r}")

    # L2 fallback: if our recorded PID is still alive (e.g. blocked on native modal dialog), kill it safely
    pid = int(meta.get("pid") or 0)
    if pid and _is_our_edge_pid(pid):
        log(f"[browser] 残留 Edge (pid={pid}) 仍存活，使用 taskkill 精准清理")
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(pid)],
                capture_output=True,
                timeout=10,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            time.sleep(0.5)
        except Exception as e:
            log(f"[browser] taskkill 残留 Edge 失败: {e!r}")


def should_try_other_account(done: set[str]) -> bool:
    """Never click 'Use another account' once an account was already selected or email filled."""
    return not ({"account", "email", "other"} & done)


def _visible(loc: Any, timeout_ms: int = 400) -> bool:
    try:
        loc.first.wait_for(state="visible", timeout=timeout_ms)
        return True
    except Exception:
        return False


def safe_click(loc: Any, timeout: int = 3500) -> bool:
    try:
        loc.first.click(timeout=timeout)
        return True
    except Exception as e:
        log(f"[pw] 点击瞬时异常（将重试）: {e!r}")
        return False


def safe_fill(loc: Any, value: str, timeout: int = 3500) -> bool:
    try:
        loc.first.fill(value, timeout=timeout)
        return True
    except Exception as e:
        log(f"[pw] 输入瞬时异常（将重试）: {e!r}")
        return False


def _click_next(page: Any) -> bool:
    for sel in ("#idSIButton9", "input[type=submit]", "button[type=submit]"):
        if safe_click(page.locator(sel), timeout=2000):
            return True
    for txt in ("下一步", "Next", "继续", "Continue"):
        if safe_click(page.get_by_text(txt, exact=True), timeout=1200):
            return True
    return False


def _pick_page(browser: Any) -> Any:
    try:
        pages = []
        for c in browser.contexts:
            pages.extend(c.pages)
    except Exception:
        return None
    for pg in reversed(pages):
        try:
            u = pg.url or ""
            if u.startswith("chrome-error"):
                continue
            if any(
                k in u
                for k in ("login.", "microsoftonline", "chinacloudapi", "adfs", "authorize")
            ):
                return pg
        except Exception:
            pass
    return pages[-1] if pages else None


def drive_pages(
    browser: Any,
    proc: Any,
    state: dict[str, Any],
    deadline: float,
    email: str,
    manual_fallback_sec: int = 60,
    on_before_manual_fallback=None,
) -> bool:
    """Fault-tolerant Playwright page driver with local retries and optional manual handover window."""
    done: set[str] = set()
    last_url = ""
    last_progress_ts = time.time()
    step_failures = 0
    in_manual_fallback = False
    manual_deadline = 0.0

    while time.time() < deadline:
        if proc.poll() is not None:
            log(f"[pw] az 已退出 rc={proc.returncode}")
            return True

        fatal = state.get("fatal")
        if fatal:
            # PIN rejected is a strict security stop; never wait or retry
            if fatal == "pin_rejected":
                log(f"[pw] 看门狗致命错误: {fatal}")
                return False
            # For non-PIN UIA issues, allow optional manual fallback window instead of instant kill
            if manual_fallback_sec > 0 and not in_manual_fallback:
                in_manual_fallback = True
                manual_deadline = min(deadline, time.time() + manual_fallback_sec)
                log(f"[pw] 自动化遇到障碍 ({fatal})，保留窗口 {manual_fallback_sec}s 允许人工接力")
                if on_before_manual_fallback:
                    try:
                        on_before_manual_fallback()
                    except Exception:
                        pass
            elif not in_manual_fallback:
                log(f"[pw] 看门狗致命错误: {fatal}")
                return False

        if in_manual_fallback:
            if time.time() >= manual_deadline:
                log("[pw] 人工接力宽限期结束，退出登录流程")
                return False
            page = _pick_page(browser)
            if page is not None:
                try:
                    cur = page.url or ""
                    if cur.startswith("http://localhost") or cur.startswith("http://127.0.0.1"):
                        log("[pw] 人工接力完成，已到 localhost 回跳页")
                        state.pop("fatal", None)
                        return True
                except Exception:
                    pass
            time.sleep(0.5)
            continue

        page = _pick_page(browser)
        if page is None:
            time.sleep(0.5)
            continue

        try:
            cur = page.url or ""
            if cur != last_url:
                clean_cur = sanitize_url(cur)
                log(f"[pw] 页面 -> {clean_cur}")
                last_url = cur
                state["last_url"] = clean_cur
                last_progress_ts = time.time()
            if "adfs" in cur.lower():
                state["on_adfs"] = True
            if cur.startswith("http://localhost") or cur.startswith("http://127.0.0.1"):
                log("[pw] 已到 localhost 回跳页")
                return True
        except Exception:
            pass

        # 1. Email input page
        if "email" not in done:
            loc = page.locator("input[type='email'], #i0116, input[name='loginfmt']")
            if _visible(loc, 350):
                if safe_fill(loc, email):
                    _click_next(page)
                    done.add("email")
                    last_progress_ts = time.time()
                    log(f"[pw] 已填账号 {email}")
                    time.sleep(0.5)
                    continue
                step_failures += 1

        # 2. Exact cached account tile
        if "account" not in done and "email" not in done:
            loc = page.get_by_text(email)
            if _visible(loc, 300):
                if safe_click(loc, timeout=4000):
                    done.add("account")
                    last_progress_ts = time.time()
                    log(f"[pw] 已选账号 {email}")
                    time.sleep(0.8)  # Give page a moment to transition before next tick
                    continue
                step_failures += 1

        # 3. 'Use another account' ONLY when neither account nor email has been handled
        if should_try_other_account(done):
            clicked_other = False
            for txt in OTHER_ACCOUNT_TEXTS:
                loc = page.get_by_text(txt, exact=False)
                if _visible(loc, 200):
                    if safe_click(loc, timeout=3000):
                        done.add("other")
                        last_progress_ts = time.time()
                        log(f"[pw] 已点击『{txt}』")
                        clicked_other = True
                        time.sleep(0.5)
                    else:
                        step_failures += 1
                    break
            if clicked_other:
                continue

        # 4. Certificate login link (ADFS CSS selector first, then Chinese & English texts)
        if "certlink" not in done:
            clicked_cert = False
            for sel in CERT_LINK_SELECTORS:
                loc = page.locator(sel)
                if _visible(loc, 200):
                    if safe_click(loc, timeout=4000):
                        done.add("certlink")
                        state["cert_link_ts"] = time.time()
                        last_progress_ts = time.time()
                        log(f"[pw] 已点击证书登录元素 ({sel})")
                        clicked_cert = True
                    else:
                        step_failures += 1
                    break
            if not clicked_cert:
                for txt in CERT_LINK_TEXTS:
                    loc = page.get_by_text(txt, exact=False)
                    if _visible(loc, 200):
                        if safe_click(loc, timeout=4000):
                            done.add("certlink")
                            state["cert_link_ts"] = time.time()
                            last_progress_ts = time.time()
                            log(f"[pw] 已点击『{txt}』")
                            clicked_cert = True
                        else:
                            step_failures += 1
                        break
            if clicked_cert:
                continue

        # 5. 'Stay signed in?' (KMSI) prompt -> click Yes automatically
        if "kmsi" not in done:
            kmsi_hit = False
            for title_txt in KMSI_TITLE_TEXTS:
                if _visible(page.get_by_text(title_txt, exact=False), 150):
                    kmsi_hit = True
                    break
            if kmsi_hit:
                clicked_yes = safe_click(page.locator("#idSIButton9"), timeout=2000)
                if not clicked_yes:
                    for yt in KMSI_YES_TEXTS:
                        if safe_click(page.get_by_text(yt, exact=True), timeout=1500):
                            clicked_yes = True
                            break
                if clicked_yes:
                    done.add("kmsi")
                    last_progress_ts = time.time()
                    log("[pw] 已自动确认『保持登录状态』")
                    continue

        # Detect stalled web page before hitting cert link
        if (
            "certlink" not in done
            and (step_failures >= 6 or time.time() - last_progress_ts > 20)
        ):
            try:
                title = page.title() or ""
                log(f"[pw] 当前停滞页标题: {title!r} | URL={sanitize_url(page.url or '')}")
            except Exception:
                pass
            if manual_fallback_sec > 0:
                in_manual_fallback = True
                manual_deadline = min(deadline, time.time() + manual_fallback_sec)
                log(f"[pw] 网页长时间未推进，保留窗口 {manual_fallback_sec}s 允许人工接力")
                if on_before_manual_fallback:
                    try:
                        on_before_manual_fallback()
                    except Exception:
                        pass
            else:
                log("[pw] 网页状态机停滞，退出")
                return False

        time.sleep(0.5)

    log("[pw] 页面状态机超时")
    return False
