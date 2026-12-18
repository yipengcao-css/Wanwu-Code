# -*- coding: utf-8 -*-
"""PID-filtered UIA dialog watcher for certificate selection and ePass2003 PIN entry."""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import threading
import time
from typing import Any, Callable

from .config import decrypt_pin
from .logging_util import log

_user32 = ctypes.WinDLL("user32", use_last_error=True)
_user32.GetForegroundWindow.restype = wt.HWND
_user32.IsIconic.argtypes = [wt.HWND]
_user32.IsIconic.restype = wt.BOOL
_user32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]
_user32.ShowWindow.restype = wt.BOOL
_user32.BringWindowToTop.argtypes = [wt.HWND]
_user32.BringWindowToTop.restype = wt.BOOL
_user32.SetForegroundWindow.argtypes = [wt.HWND]
_user32.SetForegroundWindow.restype = wt.BOOL
_user32.GetAncestor.argtypes = [wt.HWND, wt.UINT]
_user32.GetAncestor.restype = wt.HWND
_user32.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
_user32.GetWindowThreadProcessId.restype = wt.DWORD

SW_RESTORE = 9
GA_ROOT = 2


def _extract_hwnd(win: Any) -> int | None:
    """Resolve a Win32 HWND from a pywinauto wrapper/specification by walking up if needed."""
    node = win
    for _ in range(12):
        if node is None:
            break
        try:
            h = getattr(getattr(node, "element_info", None), "handle", 0) or getattr(node, "handle", 0)
            if isinstance(h, int) and h > 0:
                return h
        except Exception:
            pass
        try:
            node = node.parent()
        except Exception:
            break
    return None


def _bring_to_front(win: Any) -> int | None:
    """Restore (if minimized) and bring target window to foreground."""
    hwnd = _extract_hwnd(win)
    if hwnd:
        try:
            if _user32.IsIconic(hwnd):
                _user32.ShowWindow(hwnd, SW_RESTORE)
            _user32.BringWindowToTop(hwnd)
            _user32.SetForegroundWindow(hwnd)
        except Exception:
            pass
    try:
        win.set_focus()
    except Exception:
        pass
    return hwnd


def _is_foreground_target(target_hwnd: int | None) -> bool:
    """Check whether current foreground window belongs to target_hwnd's top-level window or process."""
    if not target_hwnd:
        return True
    fg = _user32.GetForegroundWindow()
    if not fg:
        return False
    if int(fg) == int(target_hwnd):
        return True
    try:
        r_fg = _user32.GetAncestor(fg, GA_ROOT)
        r_tg = _user32.GetAncestor(target_hwnd, GA_ROOT)
        if r_fg and r_tg and int(r_fg) == int(r_tg):
            return True
        p_fg = wt.DWORD(0)
        p_tg = wt.DWORD(0)
        _user32.GetWindowThreadProcessId(fg, ctypes.byref(p_fg))
        _user32.GetWindowThreadProcessId(target_hwnd, ctypes.byref(p_tg))
        return p_fg.value != 0 and p_fg.value == p_tg.value
    except Exception:
        return False

PIN_EDIT_AUTOID = "1000"
PIN_DIALOG_TITLE_RE = r".*Verify User PIN.*"
CERT_DIALOG_TITLES = ("选择用于身份验证的证书", "Select a certificate", "Choose a certificate", "选择证书")
CERT_DIALOG_HINTS = (
    "选择用于身份验证的证书",
    "需要你的凭据",
    "select a certificate",
    "choose a certificate",
    "needs your credentials",
)


def escape_type_keys(s: str) -> str:
    """Escape special pywinauto type_keys characters (+^%~(){})."""
    special = set("+^%~(){}")
    return "".join("{" + ch + "}" if ch in special else ch for ch in s)


class DialogWatcher(threading.Thread):
    def __init__(
        self,
        state: dict[str, Any],
        certs: list[dict[str, str]],
        edge_pid: int | None = None,
        decrypt_fn: Callable[[str | None], str | None] = decrypt_pin,
    ) -> None:
        super().__init__(daemon=True, name="DialogWatcher")
        self.state = state
        self.certs = certs or []
        self.edge_pid = edge_pid
        self._decrypt_fn = decrypt_fn
        self.stop_event = threading.Event()
        self.have = False
        self.Desktop = None
        try:
            from pywinauto import Desktop

            self.Desktop = Desktop
            self.have = True
        except Exception as e:
            log(f"[uia] pywinauto 不可用: {e!r}")

    def run(self) -> None:
        if not self.have:
            return
        try:
            import pythoncom

            pythoncom.CoInitialize()
        except Exception as e:
            log(f"[uia] CoInitialize 失败: {e!r}")
        try:
            while not self.stop_event.is_set():
                if self.state.get("fatal"):
                    break
                try:
                    self._tick()
                except Exception as e:
                    log(f"[uia] tick 异常: {e!r}")
                self.stop_event.wait(0.35)
        finally:
            try:
                import pythoncom

                pythoncom.CoUninitialize()
            except Exception:
                pass

    def _tick(self) -> None:
        # 1. PIN dialog check (works both after UIA cert selection AND when Edge policy auto-selected cert)
        if not self.state.get("pin_done") and self.state.get("cert_pin_enc"):
            d = self._find_pin_dialog()
            if d is not None:
                self._handle_pin(d)
                return

        # 2. Cert dialog check (L2 fallback when Edge policy is off or did not auto-select)
        if not self.state.get("cert_done"):
            dlg = self._find_cert_dialog()
            if dlg is not None:
                self._handle_cert(dlg)
            else:
                ts = self.state.get("cert_link_ts")
                # If Edge policy preselected the cert, cert dialog may never appear; only timeout if PIN also never appeared
                if ts and time.time() - ts > 60 and not self.state.get("pin_done"):
                    log("[uia] 点击『使用证书登录』后 60s 未出现证书框或 PIN 框")
                    self.state["fatal"] = "cert_dialog_timeout"
                    self.state["cert_done"] = True

    @staticmethod
    def _text(el: Any) -> str:
        try:
            t = el.window_text()
        except Exception:
            t = ""
        if not t:
            try:
                t = getattr(el.element_info, "name", "") or ""
            except Exception:
                t = ""
        return t or ""

    @staticmethod
    def _is_cert_hint(text: str) -> bool:
        low = (text or "").lower()
        return any(h in low for h in CERT_DIALOG_HINTS)

    def _iter_edge_windows(self):
        """Yield visible Edge top-level windows, prioritizing the dedicated automation Edge PID."""
        preferred = []
        others = []
        try:
            for w in self.Desktop(backend="uia").windows():
                try:
                    if "Chrome_WidgetWin_1" not in (w.class_name() or ""):
                        continue
                    try:
                        if not w.is_visible():
                            continue
                    except Exception:
                        pass
                    pid = getattr(w.element_info, "process_id", None)
                    if self.edge_pid and pid == self.edge_pid:
                        preferred.append(w)
                    else:
                        others.append(w)
                except Exception:
                    continue
        except Exception:
            return []
        return preferred if preferred else others

    def _has_ok(self, el: Any) -> bool:
        try:
            for b in el.descendants(control_type="Button"):
                if self._text(b).strip().upper() in ("OK", "确定", "确 定"):
                    return True
        except Exception:
            pass
        return False

    def _cert_scope(self, root: Any) -> Any:
        try:
            for el in root.descendants(control_type="Text"):
                t = self._text(el)
                if self._is_cert_hint(t):
                    node = el
                    for _ in range(10):
                        if self._has_ok(node):
                            return node
                        node = node.parent()
                    break
        except Exception as e:
            log(f"[uia] 定位证书框失败: {e!r}")
        return None

    def _pin_scope(self, root: Any) -> Any:
        try:
            for el in root.descendants(control_type="Text"):
                t = self._text(el)
                if (
                    ("Now verify your User PIN" in t)
                    or ("User PIN:" == t.strip())
                    or ("Verify User PIN" == t.strip())
                ):
                    node = el
                    for _ in range(10):
                        try:
                            for b in node.descendants(control_type="Button"):
                                if self._text(b).strip().lower() == "login":
                                    return node
                        except Exception:
                            pass
                        node = node.parent()
                    break
        except Exception as e:
            log(f"[uia] 定位 PIN 框失败: {e!r}")
        return root

    def _find_pin_dialog(self) -> Any:
        try:
            dlg = self.Desktop(backend="uia").window(title_re=PIN_DIALOG_TITLE_RE)
            if dlg.exists(timeout=0.15):
                self.state["pin_in_edge"] = False
                return dlg
        except Exception:
            pass

        if not (
            self.state.get("cert_done")
            or self.state.get("cert_in_edge")
            or self.state.get("policy_preselected")
            or self.state.get("cert_link_ts")
        ):
            return None

        now = time.time()
        if now - self.state.get("pin_scan_ts", 0) < 1.5:
            return None
        self.state["pin_scan_ts"] = now

        for w in self._iter_edge_windows():
            try:
                for el in w.descendants(control_type="Text"):
                    t = self._text(el)
                    if ("Now verify your User PIN" in t) or ("User PIN:" == t.strip()):
                        self.state["pin_in_edge"] = True
                        log("[uia] 在 Edge 窗口内部发现 PIN 框")
                        return w
            except Exception:
                continue
        return None

    def _find_cert_dialog(self) -> Any:
        for t in CERT_DIALOG_TITLES:
            try:
                d = self.Desktop(backend="uia").window(title=t)
                if d.exists(timeout=0.05):
                    self.state["cert_in_edge"] = False
                    return d
            except Exception:
                pass

        # Only scan inside Edge windows after clicking cert link or reaching ADFS
        if not (self.state.get("cert_link_ts") or self.state.get("on_adfs")):
            return None

        now = time.time()
        if now - self.state.get("cert_scan_ts", 0) < 2.0:
            return None
        self.state["cert_scan_ts"] = now

        for w in self._iter_edge_windows():
            try:
                scope = self._cert_scope(w)
                if scope is not None:
                    self.state["cert_in_edge"] = True
                    self.state["cert_scope_el"] = scope
                    log("[uia] 在 Edge 窗口内部发现证书框")
                    return w
            except Exception:
                continue
        return None

    def _collect_cert_rows(self, dlg: Any) -> list[tuple[Any, str, str]]:
        out = []
        for ct in ("ListItem", "DataItem", "List"):
            try:
                for el in dlg.descendants(control_type=ct):
                    cls = getattr(el.element_info, "class_name", "") or ""
                    txt = self._text(el)
                    if txt:
                        out.append((el, cls, txt))
            except Exception:
                continue
        return out

    def _match_cert_row(self, dlg: Any) -> tuple[Any, dict[str, str] | None]:
        rows = self._collect_cert_rows(dlg)

        # Round 1: CertPickerRow class exact match in config priority order
        for cert in self.certs:
            kw = cert["match"].lower()
            for el, cls, txt in rows:
                if "CertPickerRow" in cls and kw in txt.lower():
                    log(f"[uia] 命中证书行(class): {txt!r} -> {cert['match']!r}")
                    return el, cert

        # Round 2: fallback over broader control types
        for cert in self.certs:
            kw = cert["match"].lower()
            for ct in ("ListItem", "DataItem", "TreeItem", "Text", "Group", "Pane"):
                try:
                    els = dlg.descendants(control_type=ct)
                except Exception:
                    continue
                for el in els:
                    txt = self._text(el)
                    if kw in txt.lower():
                        log(f"[uia] 命中证书行({ct}): {txt!r} -> {cert['match']!r}")
                        return el, cert
        return None, None

    def _cert_summaries(self, dlg: Any) -> list[str]:
        rows = self._collect_cert_rows(dlg)
        seen = []
        for _el, cls, txt in rows:
            if "CertPickerRow" in cls and txt not in seen:
                seen.append(txt[:80])
        return seen

    def _cert_still_open(self) -> bool:
        for t in CERT_DIALOG_TITLES:
            try:
                if self.Desktop(backend="uia").window(title=t).exists(timeout=0.05):
                    return True
            except Exception:
                pass
        for w in self._iter_edge_windows():
            try:
                for el in w.descendants(control_type="Text"):
                    if self._is_cert_hint(self._text(el)):
                        return True
            except Exception:
                continue
        return False

    def _find_edit(self, dlg: Any) -> Any:
        try:
            return dlg.child_window(auto_id=PIN_EDIT_AUTOID, control_type="Edit")
        except Exception:
            pass
        try:
            eds = dlg.descendants(control_type="Edit")
            return eds[0] if eds else None
        except Exception:
            return None

    def _find_button(self, dlg: Any, name: str) -> Any:
        try:
            for b in dlg.descendants(control_type="Button"):
                if self._text(b).strip().lower() == name.lower():
                    return b
        except Exception:
            pass
        return None

    @staticmethod
    def _wait_button_enabled(btn: Any, timeout_sec: float = 2.0) -> bool:
        deadline = time.time() + timeout_sec
        while time.time() < deadline:
            try:
                if btn.is_enabled():
                    return True
            except Exception:
                pass
            time.sleep(0.15)
        return False

    def _input_pin_via_keys(self, edit: Any, pin: str) -> None:
        try:
            edit.set_focus()
        except Exception:
            pass
        edit.click_input()
        edit.type_keys(escape_type_keys(pin), with_spaces=True)

    def _input_pin_via_value_pattern(self, edit: Any, pin: str) -> bool:
        """Occlusion-proof PIN entry via UIA ValuePattern (does not use physical keyboard)."""
        try:
            edit.iface_value.SetValue(pin)
            return True
        except Exception:
            try:
                edit.set_edit_text(pin)
                return True
            except Exception:
                return False

    def _invoke_or_click(self, btn: Any, root_win: Any, label: str) -> bool:
        """L1: UIA InvokePattern (works even when covered). L2: bring to front + click_input."""
        try:
            btn.invoke()
            log(f"[uia] 已通过 UIA Invoke 触发 {label}")
            return True
        except Exception:
            pass
        try:
            btn.iface_invoke.Invoke()
            log(f"[uia] 已通过 UIA Invoke 触发 {label}")
            return True
        except Exception:
            pass
        _bring_to_front(root_win)
        time.sleep(0.15)
        try:
            btn.click_input()
            log(f"[uia] 已置顶并点击 {label}")
            return True
        except Exception as e:
            log(f"[uia] 点击 {label} 失败: {e!r}")
            return False

    def _select_or_click_row(self, el: Any, root_win: Any) -> bool:
        """L1: UIA SelectionItem.Select (works even when covered). L2: scroll + bring to front + click."""
        try:
            el.iface_selection_item.Select()
            log("[uia] 已通过 UIA Select 选中证书行")
            return True
        except Exception:
            pass
        try:
            el.iface_scroll_item.ScrollIntoView()
            time.sleep(0.2)
        except Exception:
            pass
        _bring_to_front(root_win)
        time.sleep(0.15)
        try:
            el.click_input()
            log("[uia] 已置顶并点击证书行")
            return True
        except Exception as e:
            log(f"[uia] 点击证书行失败: {e!r}")
            return False

    def _handle_pin(self, dlg: Any, reject_wait_sec: float = 8.0) -> None:
        root_win = dlg
        if self.state.get("pin_in_edge"):
            sc = self.state.get("pin_scope_el")
            if sc is None:
                sc = self._pin_scope(dlg)
                self.state["pin_scope_el"] = sc
            dlg = sc

        log("[uia] 检测到 PIN 框")
        edit = self._find_edit(dlg)
        if edit is None:
            log("[uia] 找不到 PIN 输入框")
            self.state["fatal"] = "pin_edit_not_found"
            self.state["pin_done"] = True
            return

        btn = self._find_button(dlg, "Login")
        if btn is None:
            log("[uia] 找不到 Login 按钮")
            self.state["fatal"] = "pin_login_not_found"
            self.state["pin_done"] = True
            return

        # Decrypt PIN strictly on demand, discard immediately after input
        pin = self._decrypt_fn(self.state.get("cert_pin_enc"))
        if not pin:
            log("[uia] PIN 解密失败或缺失")
            self.state["fatal"] = "pin_missing"
            self.state["pin_done"] = True
            return

        enabled = False
        try:
            # L1 (occlusion-proof, zero-leak): try ValuePattern first without physical keystrokes
            if self._input_pin_via_value_pattern(edit, pin):
                log("[uia] 已通过 ValuePattern 写入 PIN（不受窗口遮挡影响）")
                enabled = self._wait_button_enabled(btn, timeout_sec=1.5)

            if not enabled:
                # L2 (foreground-guarded): bring PIN dialog to front and verify foreground before type_keys
                log("[uia] Login 尚未启用（未提交），尝试置顶 PIN 框并键盘输入兜底")
                self._input_pin_via_value_pattern(edit, "")
                hwnd = _bring_to_front(root_win)
                time.sleep(0.2)
                if not _is_foreground_target(hwnd):
                    log("[uia] 无法将 PIN 框置顶，拒绝键盘输入（防 PIN 泄露到其他窗口）")
                    self.state["fatal"] = "pin_foreground_failed"
                    self.state["pin_done"] = True
                    return
                try:
                    self._input_pin_via_keys(edit, pin)
                    log("[uia] 已置顶并通过键盘输入 PIN")
                except Exception as e:
                    log(f"[uia] 键盘输入 PIN 失败: {e!r}")
                    self.state["fatal"] = "pin_input_failed"
                    self.state["pin_done"] = True
                    return
                enabled = self._wait_button_enabled(btn, timeout_sec=2.0)
        finally:
            pin = None  # Clear plaintext reference immediately

        if not enabled:
            log("[uia] Login 仍未启用，放弃（防误触）")
            self.state["fatal"] = "pin_login_disabled"
            self.state["pin_done"] = True
            return

        if not self._invoke_or_click(btn, root_win, "Login"):
            self.state["fatal"] = "pin_click_failed"
            self.state["pin_done"] = True
            return

        # Dynamic poll up to reject_wait_sec; exit early as soon as PIN dialog disappears
        deadline = time.time() + reject_wait_sec
        still_open = True
        while time.time() < deadline:
            time.sleep(min(0.5, max(0.05, deadline - time.time())))
            if self._find_pin_dialog() is None:
                still_open = False
                break

        if still_open:
            log("[uia] PIN 框仍未关闭 -> 判定 PIN 被拒（严禁自动重试，防锁卡）")
            self.state["fatal"] = "pin_rejected"
        else:
            log("[uia] PIN 校验通过，弹窗已关闭")
        self.state["pin_done"] = True

    def _handle_cert(self, dlg: Any) -> None:
        root_win = dlg
        if not self.state.get("cert_first_seen"):
            self.state["cert_first_seen"] = time.time()
        if self.state.get("cert_in_edge"):
            sc = self.state.get("cert_scope_el")
            if sc is None:
                sc = self._cert_scope(dlg)
                if sc is not None:
                    self.state["cert_scope_el"] = sc
            if sc is not None:
                dlg = sc

        el, cert = self._match_cert_row(dlg)
        if el is not None and cert is not None:
            n = self.state.get("cert_attempts", 0) + 1
            self.state["cert_attempts"] = n
            if n > 10:
                log(f"[uia] 证书选择重试 {n} 次仍失败，放弃")
                self.state["fatal"] = "cert_select_failed"
                self.state["cert_done"] = True
                return

            self.state["cert_pin_enc"] = cert["pin"]
            self.state["cert_match"] = cert["match"]

            self._select_or_click_row(el, root_win)
            time.sleep(0.25)
            okb = self._find_button(dlg, "确定") or self._find_button(dlg, "OK")
            if okb is not None:
                self._invoke_or_click(okb, root_win, "确定")
            else:
                # Keyboard Enter fallback (bring to front first)
                _bring_to_front(root_win)
                try:
                    el.type_keys("{ENTER}")
                    log("[uia] 未找到确定按钮，已发送 Enter 兜底")
                except Exception:
                    pass

            # Poll up to 3.0s for dialog to close instead of fixed 0.6s
            close_deadline = time.time() + 3.0
            while time.time() < close_deadline:
                time.sleep(0.3)
                if not self._cert_still_open():
                    log("[uia] 证书框已关闭")
                    self.state["cert_done"] = True
                    return
            log("[uia] 证书框仍在，重试")
        else:
            if time.time() - self.state["cert_first_seen"] > 25:
                summaries = self._cert_summaries(dlg)
                self.state["seen_certs"] = summaries
                if summaries:
                    log(f"[uia] 有 {len(summaries)} 张证书，但未匹配 config.json: {summaries}")
                    self.state["fatal"] = "cert_not_matched"
                else:
                    log("[uia] 证书列表为空 -> 判定未读到卡")
                    self.state["fatal"] = "card_not_read"
                self.state["cert_done"] = True
