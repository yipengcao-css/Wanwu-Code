# -*- coding: utf-8 -*-
"""Windows system utilities: Mutex lock, RDP session/lock detection, F13 keepalive, Scheduled Task."""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
import subprocess
import sys

VK_F13 = 0x7C
ERROR_ALREADY_EXISTS = 183
ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001
ES_DISPLAY_REQUIRED = 0x00000002

_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_user32 = ctypes.WinDLL("user32", use_last_error=True)
_wtsapi32 = ctypes.WinDLL("wtsapi32", use_last_error=True)

_kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wt.BOOL, wt.LPCWSTR]
_kernel32.CreateMutexW.restype = wt.HANDLE
_kernel32.CloseHandle.argtypes = [wt.HANDLE]
_kernel32.CloseHandle.restype = wt.BOOL
_kernel32.ProcessIdToSessionId.argtypes = [wt.DWORD, ctypes.POINTER(wt.DWORD)]
_kernel32.ProcessIdToSessionId.restype = wt.BOOL
_kernel32.SetThreadExecutionState.argtypes = [wt.DWORD]
_kernel32.SetThreadExecutionState.restype = wt.DWORD

_user32.OpenInputDesktop.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
_user32.OpenInputDesktop.restype = wt.HANDLE
_user32.CloseDesktop.argtypes = [wt.HANDLE]
_user32.CloseDesktop.restype = wt.BOOL

_wtsapi32.WTSQuerySessionInformationW.argtypes = [
    wt.HANDLE,
    wt.DWORD,
    ctypes.c_int,
    ctypes.POINTER(ctypes.c_void_p),
    ctypes.POINTER(wt.DWORD),
]
_wtsapi32.WTSQuerySessionInformationW.restype = wt.BOOL
_wtsapi32.WTSFreeMemory.argtypes = [ctypes.c_void_p]
_wtsapi32.WTSFreeMemory.restype = None


def is_admin() -> bool:
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


class SingleInstanceLock:
    """Windows Named Mutex preventing duplicate watch processes."""

    def __init__(self, name: str = "Local\\ePassLoginWatch") -> None:
        self.name = name
        self._handle: int | None = None

    def acquire(self) -> bool:
        if self._handle:
            return True
        ctypes.set_last_error(0)
        h = _kernel32.CreateMutexW(None, False, self.name)
        if not h:
            return False
        if ctypes.get_last_error() == ERROR_ALREADY_EXISTS:
            _kernel32.CloseHandle(h)
            return False
        self._handle = int(h)
        return True

    def release(self) -> None:
        if self._handle:
            try:
                _kernel32.CloseHandle(self._handle)
            except Exception:
                pass
            self._handle = None

    def __enter__(self) -> SingleInstanceLock:
        self.acquire()
        return self

    def __exit__(self, *_exc) -> None:
        self.release()


def is_session_active() -> bool:
    """Return True if current Windows session is Active (WTSConnectState == 0)."""
    try:
        sid = wt.DWORD()
        if not _kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(sid)):
            return True
        buf = ctypes.c_void_p()
        n = wt.DWORD()
        if not _wtsapi32.WTSQuerySessionInformationW(
            None, sid.value, 8, ctypes.byref(buf), ctypes.byref(n)
        ):
            return True
        try:
            state = ctypes.cast(buf, ctypes.POINTER(ctypes.c_int)).contents.value
        finally:
            _wtsapi32.WTSFreeMemory(buf)
        return state == 0
    except Exception:
        return True


def is_desktop_unlocked() -> bool:
    """Return True if input desktop is accessible (not locked / not secure UAC desktop)."""
    try:
        # DESKTOP_SWITCHDESKTOP = 0x0100
        h = _user32.OpenInputDesktop(0, False, 0x0100)
        if not h:
            return False
        _user32.CloseDesktop(h)
        return True
    except Exception:
        return True


def is_interactive_ready() -> bool:
    return is_session_active() and is_desktop_unlocked()


def send_keepalive_tick() -> bool:
    """Prevent display/system idle sleep and tap F13 when interactive."""
    _kernel32.SetThreadExecutionState(
        ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
    )
    if is_interactive_ready():
        _user32.keybd_event(VK_F13, 0, 0, 0)
        _user32.keybd_event(VK_F13, 0, 2, 0)
        return True
    return False


def resolve_pythonw(python_exe: str | None = None) -> str:
    """Return sibling pythonw.exe if available, otherwise return python_exe."""
    exe = python_exe or sys.executable
    d, name = os.path.split(exe)
    if name.lower() == "pythonw.exe":
        return exe
    cand = os.path.join(d, "pythonw.exe")
    return cand if os.path.isfile(cand) else exe


def is_running_under_pythonw() -> bool:
    return os.path.basename(sys.executable).lower() == "pythonw.exe"


def spawn_detached_ui(
    pyw_script: str,
    minimized: bool = False,
    no_watch: bool = False,
) -> int:
    """Launch UI via pythonw.exe detached from the current console."""
    exe = resolve_pythonw(sys.executable)
    cmd = [exe, pyw_script]
    if minimized:
        cmd.append("--minimized")
    if no_watch:
        cmd.append("--no-watch")
    DETACHED_PROCESS = 0x00000008
    CREATE_NEW_PROCESS_GROUP = 0x00000200
    p = subprocess.Popen(
        cmd,
        cwd=os.path.dirname(os.path.abspath(pyw_script)),
        creationflags=DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP,
        close_fds=True,
    )
    return p.pid


def relaunch_as_admin(
    pyw_script: str,
    minimized: bool = False,
    no_watch: bool = False,
) -> bool:
    """Trigger Windows UAC to launch Start.pyw elevated via pythonw.exe (no console window)."""
    exe = resolve_pythonw(sys.executable)
    parts = [f'"{pyw_script}"']
    if minimized:
        parts.append("--minimized")
    if no_watch:
        parts.append("--no-watch")
    params = " ".join(parts)
    work_dir = os.path.dirname(os.path.abspath(pyw_script))
    rc = ctypes.windll.shell32.ShellExecuteW(None, "runas", exe, params, work_dir, 1)
    return int(rc) > 32


def _run_ps(ps_body: str, timeout: int = 30) -> tuple[int, str]:
    full = (
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
        "$OutputEncoding = [System.Text.Encoding]::UTF8; "
        + ps_body
    )
    r = subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", full],
        capture_output=True,
        text=True,
        timeout=timeout,
        encoding="utf-8",
        errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    out = ((r.stdout or "") + "\n" + (r.stderr or "")).strip()
    return r.returncode, out


def install_scheduled_task(
    python_exe: str,
    script_path: str,
    work_dir: str,
    task_name: str = "ePassLogin",
    args: str = "--minimized",
    use_pythonw: bool = True,
) -> tuple[bool, str]:
    """Register or update a Windows AtLogOn Scheduled Task with unlimited runtime."""
    exe = resolve_pythonw(python_exe) if use_pythonw else python_exe
    arg_str = f'"{script_path}" {args}'.strip()
    run_level = "Highest" if is_admin() else "Limited"
    ps = (
        f'$act = New-ScheduledTaskAction -Execute "{exe}" '
        f'-Argument \'{arg_str}\' -WorkingDirectory "{work_dir}"; '
        "$trg = New-ScheduledTaskTrigger -AtLogOn; "
        '$pri = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\\$env:USERNAME" '
        f'-LogonType Interactive -RunLevel {run_level}; '
        "$set = New-ScheduledTaskSettingsSet -StartWhenAvailable "
        "-MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero); "
        f'Register-ScheduledTask -TaskName "{task_name}" -Action $act -Trigger $trg '
        "-Principal $pri -Settings $set -Force | Out-Null"
    )
    try:
        rc, out = _run_ps(ps, timeout=30)
        if rc == 0:
            return True, f"已成功注册开机自启计划任务：{task_name}"
        if "Access is denied" in out or "拒绝访问" in out or "0x80070005" in out:
            return False, "权限不足：请以管理员身份运行后再注册计划任务。"
        return False, out or "注册计划任务失败"
    except Exception as e:
        return False, repr(e)


def uninstall_scheduled_task(task_name: str = "ePassLogin") -> tuple[bool, str]:
    ps = (
        f'$t = Get-ScheduledTask -TaskName "{task_name}" -ErrorAction SilentlyContinue; '
        'if (-not $t) { Write-Output "__NOT_FOUND__"; exit 0 }; '
        f'Unregister-ScheduledTask -TaskName "{task_name}" -Confirm:$false -ErrorAction Stop'
    )
    try:
        rc, out = _run_ps(ps, timeout=20)
        if "__NOT_FOUND__" in out:
            return True, f"当前未安装计划任务（{task_name}），无需卸载。"
        if rc == 0:
            return True, f"已卸载计划任务：{task_name}"
        if "Access is denied" in out or "拒绝访问" in out or "0x80070005" in out:
            return False, "权限不足：请以管理员身份运行后再卸载计划任务。"
        return False, out or "卸载计划任务失败"
    except Exception as e:
        return False, repr(e)
