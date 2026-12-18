# -*- coding: utf-8 -*-
"""Zero-dependency Windows native system tray icon via ctypes Shell_NotifyIconW."""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
import struct
import tempfile
import threading
from typing import Callable

WM_USER = 0x0400
WM_TRAY = WM_USER + 20
WM_COMMAND = 0x0111
WM_DESTROY = 0x0002
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205

NIM_ADD = 0x00000000
NIM_MODIFY = 0x00000001
NIM_DELETE = 0x00000002

NIF_MESSAGE = 0x00000001
NIF_ICON = 0x00000002
NIF_TIP = 0x00000004
NIF_INFO = 0x00000010

NIIF_INFO = 0x00000001
IMAGE_ICON = 1
LR_LOADFROMFILE = 0x00000010
MF_STRING = 0x00000000
MF_SEPARATOR = 0x00000800
TPM_LEFTALIGN = 0x0000
TPM_BOTTOMALIGN = 0x0020
TPM_RETURNCMD = 0x0100

CMD_SHOW = 1001
CMD_LOGIN = 1002
CMD_TOGGLE = 1003
CMD_EXIT = 1004

_LRESULT = ctypes.c_ssize_t
_WPARAM = ctypes.c_size_t
_LPARAM = ctypes.c_ssize_t
_WNDPROC = ctypes.WINFUNCTYPE(_LRESULT, wt.HWND, wt.UINT, _WPARAM, _LPARAM)

_STATUS_COLORS = {
    "ok": (34, 197, 94, 255),      # Green
    "warn": (234, 179, 8, 255),    # Amber
    "error": (239, 68, 68, 255),   # Red
}


class _WNDCLASSW(ctypes.Structure):
    _fields_ = [
        ("style", wt.UINT),
        ("lpfnWndProc", _WNDPROC),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", wt.HINSTANCE),
        ("hIcon", wt.HICON),
        ("hCursor", wt.HANDLE),
        ("hbrBackground", wt.HBRUSH),
        ("lpszMenuName", wt.LPCWSTR),
        ("lpszClassName", wt.LPCWSTR),
    ]


class _NOTIFYICONDATAW(ctypes.Structure):
    _fields_ = [
        ("cbSize", wt.DWORD),
        ("hWnd", wt.HWND),
        ("uID", wt.UINT),
        ("uFlags", wt.UINT),
        ("uCallbackMessage", wt.UINT),
        ("hIcon", wt.HICON),
        ("szTip", wt.WCHAR * 128),
        ("dwState", wt.DWORD),
        ("dwStateMask", wt.DWORD),
        ("szInfo", wt.WCHAR * 256),
        ("uVersion", wt.UINT),
        ("szInfoTitle", wt.WCHAR * 64),
        ("dwInfoFlags", wt.DWORD),
    ]


class _POINT(ctypes.Structure):
    _fields_ = [("x", wt.LONG), ("y", wt.LONG)]


_user32 = ctypes.WinDLL("user32", use_last_error=True)
_shell32 = ctypes.WinDLL("shell32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

_user32.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, _WPARAM, _LPARAM]
_user32.DefWindowProcW.restype = _LRESULT
_user32.RegisterClassW.argtypes = [ctypes.POINTER(_WNDCLASSW)]
_user32.RegisterClassW.restype = wt.ATOM
_user32.CreateWindowExW.argtypes = [
    wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    wt.HWND, wt.HMENU, wt.HINSTANCE, wt.LPVOID,
]
_user32.CreateWindowExW.restype = wt.HWND
_user32.LoadImageW.argtypes = [wt.HINSTANCE, wt.LPCWSTR, wt.UINT, ctypes.c_int, ctypes.c_int, wt.UINT]
_user32.LoadImageW.restype = wt.HANDLE
_user32.DestroyIcon.argtypes = [wt.HICON]
_user32.DestroyIcon.restype = wt.BOOL
_user32.CreatePopupMenu.restype = wt.HMENU
_user32.AppendMenuW.argtypes = [wt.HMENU, wt.UINT, _WPARAM, wt.LPCWSTR]
_user32.AppendMenuW.restype = wt.BOOL
_user32.TrackPopupMenu.argtypes = [wt.HMENU, wt.UINT, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HWND, ctypes.c_void_p]
_user32.TrackPopupMenu.restype = wt.BOOL
_user32.DestroyMenu.argtypes = [wt.HMENU]
_user32.DestroyMenu.restype = wt.BOOL
_user32.GetCursorPos.argtypes = [ctypes.POINTER(_POINT)]
_user32.SetForegroundWindow.argtypes = [wt.HWND]
_user32.PostMessageW.argtypes = [wt.HWND, wt.UINT, _WPARAM, _LPARAM]
_user32.DestroyWindow.argtypes = [wt.HWND]
_shell32.Shell_NotifyIconW.argtypes = [wt.DWORD, ctypes.POINTER(_NOTIFYICONDATAW)]
_shell32.Shell_NotifyIconW.restype = wt.BOOL
_kernel32.GetModuleHandleW.argtypes = [wt.LPCWSTR]
_kernel32.GetModuleHandleW.restype = wt.HINSTANCE


def render_status_icon_bytes(level: str = "warn") -> bytes:
    """Render a crisp 32x32 status badge icon into ICO bytes using pure stdlib."""
    r, g, b, a = _STATUS_COLORS.get(level, _STATUS_COLORS["warn"])
    size = 32
    cx = cy = (size - 1) / 2.0
    pixels = bytearray()
    # BMP DIB inside ICO is stored bottom-up in BGRA order
    for y in range(size - 1, -1, -1):
        for x in range(size):
            dist2 = (x - cx) ** 2 + (y - cy) ** 2
            if dist2 <= 9.5 ** 2:
                pixels.extend((b, g, r, a))
            elif dist2 <= 13.5 ** 2:
                pixels.extend((59, 41, 30, 255))     # Dark slate ring (BGRA)
            elif dist2 <= 15.0 ** 2:
                pixels.extend((240, 232, 226, 255))  # Light border (BGRA)
            else:
                pixels.extend((0, 0, 0, 0))
    and_mask = b"\x00" * (size * (size // 8))
    dib_hdr = struct.pack(
        "<IiiHHIIiiII",
        40, size, size * 2, 1, 32, 0, len(pixels) + len(and_mask), 0, 0, 0, 0,
    )
    img_data = dib_hdr + bytes(pixels) + and_mask
    ico_hdr = struct.pack("<HHH", 0, 1, 1)
    dir_entry = struct.pack("<BBBBHHII", size, size, 0, 0, 1, 32, len(img_data), 22)
    return ico_hdr + dir_entry + img_data


class TrayIcon:
    """Windows system tray icon running on its own message-pump daemon thread."""

    def __init__(
        self,
        title: str,
        on_show: Callable[[], None],
        on_login: Callable[[], None],
        on_toggle_watch: Callable[[], None],
        on_exit: Callable[[], None],
        is_paused_fn: Callable[[], bool] | None = None,
    ) -> None:
        self._title = title[:120]
        self._on_show = on_show
        self._on_login = on_login
        self._on_toggle_watch = on_toggle_watch
        self._on_exit = on_exit
        self._is_paused_fn = is_paused_fn or (lambda: False)

        self._hwnd: int = 0
        self._hicons: dict[str, int] = {}
        self._tmp_files: list[str] = []
        self._ready = threading.Event()
        self._active = False
        self._wndproc = _WNDPROC(self._handle_msg)
        self._thread: threading.Thread | None = None

    @property
    def active(self) -> bool:
        return self._active

    def start(self) -> bool:
        self._thread = threading.Thread(target=self._run, daemon=True, name="TrayIcon")
        self._thread.start()
        self._ready.wait(3.0)
        return self._active

    def _load_icons(self) -> None:
        td = tempfile.mkdtemp(prefix="epass_tray_")
        for level in ("ok", "warn", "error"):
            fp = os.path.join(td, f"{level}.ico")
            with open(fp, "wb") as f:
                f.write(render_status_icon_bytes(level))
            self._tmp_files.append(fp)
            h = _user32.LoadImageW(None, fp, IMAGE_ICON, 32, 32, LR_LOADFROMFILE)
            if h:
                self._hicons[level] = int(h)

    def _make_nid(self, flags: int, level: str = "warn", tip: str = "", info_title: str = "", info_msg: str = "") -> _NOTIFYICONDATAW:
        nid = _NOTIFYICONDATAW()
        nid.cbSize = ctypes.sizeof(_NOTIFYICONDATAW)
        nid.hWnd = self._hwnd
        nid.uID = 1
        nid.uFlags = flags
        nid.uCallbackMessage = WM_TRAY
        nid.hIcon = self._hicons.get(level) or next(iter(self._hicons.values()), 0)
        nid.szTip = (tip or self._title)[:127]
        if info_msg:
            nid.szInfoTitle = info_title[:63]
            nid.szInfo = info_msg[:255]
            nid.dwInfoFlags = NIIF_INFO
        return nid

    def _run(self) -> None:
        try:
            self._load_icons()
            hinst = _kernel32.GetModuleHandleW(None)
            cls_name = f"ePassTrayWnd_{os.getpid()}_{id(self)}"
            wc = _WNDCLASSW()
            wc.lpfnWndProc = self._wndproc
            wc.hInstance = hinst
            wc.lpszClassName = cls_name
            _user32.RegisterClassW(ctypes.byref(wc))
            hwnd = _user32.CreateWindowExW(
                0, cls_name, cls_name, 0, 0, 0, 0, 0, 0, 0, hinst, None
            )
            if not hwnd:
                self._ready.set()
                return
            self._hwnd = int(hwnd)
            nid = self._make_nid(NIF_MESSAGE | NIF_ICON | NIF_TIP, level="warn", tip=self._title)
            if _shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid)):
                self._active = True
            self._ready.set()

            msg = wt.MSG()
            while _user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                _user32.TranslateMessage(ctypes.byref(msg))
                _user32.DispatchMessageW(ctypes.byref(msg))
        except Exception:
            self._ready.set()
        finally:
            self._cleanup()

    def _show_menu(self) -> None:
        menu = _user32.CreatePopupMenu()
        if not menu:
            return
        try:
            _user32.AppendMenuW(menu, MF_STRING, CMD_SHOW, "打开主界面")
            _user32.AppendMenuW(menu, MF_STRING, CMD_LOGIN, "立即登录")
            toggle_lbl = "恢复守护" if self._is_paused_fn() else "暂停守护"
            _user32.AppendMenuW(menu, MF_STRING, CMD_TOGGLE, toggle_lbl)
            _user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
            _user32.AppendMenuW(menu, MF_STRING, CMD_EXIT, "退出")
            pt = _POINT()
            _user32.GetCursorPos(ctypes.byref(pt))
            _user32.SetForegroundWindow(self._hwnd)
            cmd = _user32.TrackPopupMenu(
                menu, TPM_LEFTALIGN | TPM_BOTTOMALIGN | TPM_RETURNCMD, pt.x, pt.y, 0, self._hwnd, None
            )
            if cmd == CMD_SHOW:
                self._on_show()
            elif cmd == CMD_LOGIN:
                self._on_login()
            elif cmd == CMD_TOGGLE:
                self._on_toggle_watch()
            elif cmd == CMD_EXIT:
                self._on_exit()
        finally:
            _user32.DestroyMenu(menu)

    def _handle_msg(self, hwnd: int, msg: int, wparam: int, lparam: int) -> int:
        if msg == WM_TRAY:
            if lparam == WM_LBUTTONDBLCLK:
                self._on_show()
                return 0
            if lparam == WM_RBUTTONUP:
                self._show_menu()
                return 0
        elif msg == WM_DESTROY:
            _user32.PostQuitMessage(0)
            return 0
        return _user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def set_status(self, level: str, tooltip: str) -> None:
        if not self._active or not self._hwnd:
            return
        try:
            nid = self._make_nid(NIF_ICON | NIF_TIP, level=level, tip=tooltip)
            _shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid))
        except Exception:
            pass

    def notify(self, title: str, message: str) -> None:
        if not self._active or not self._hwnd:
            return
        try:
            nid = self._make_nid(NIF_INFO, info_title=title, info_msg=message)
            _shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid))
        except Exception:
            pass

    def stop(self) -> None:
        if self._hwnd:
            try:
                _user32.PostMessageW(self._hwnd, WM_DESTROY, 0, 0)
            except Exception:
                pass

    def _cleanup(self) -> None:
        if self._hwnd and self._active:
            try:
                nid = _NOTIFYICONDATAW()
                nid.cbSize = ctypes.sizeof(_NOTIFYICONDATAW)
                nid.hWnd = self._hwnd
                nid.uID = 1
                _shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(nid))
            except Exception:
                pass
        self._active = False
        for h in self._hicons.values():
            try:
                _user32.DestroyIcon(h)
            except Exception:
                pass
        self._hicons.clear()
        for fp in self._tmp_files:
            try:
                os.remove(fp)
            except OSError:
                pass
        self._tmp_files.clear()
