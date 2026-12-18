# -*- coding: utf-8 -*-
"""Unified minimal tkinter/ttk desktop console with system tray integration."""

from __future__ import annotations

import ctypes
import datetime
import os
import subprocess
import sys
import threading
import tkinter as tk
from tkinter import messagebox, simpledialog, ttk
from typing import Any

from .az_client import find_az
from .cert_store import list_my_certs, list_smartcard_readers
from .config import (
    BASE_DIR,
    DUMP_DIR,
    encrypt_pin,
    has_valid_pin,
    load_config,
    normalize_account,
    normalize_domain,
    save_config,
)
from .logging_util import LOG_PATH, get_log_bus, log
from .state import StateStore
from .tray import TrayIcon
from .watcher import WatchController
from .win_sys import install_scheduled_task, is_admin, relaunch_as_admin, uninstall_scheduled_task


def format_status_banner(snap: dict[str, Any]) -> tuple[str, str]:
    """Return (level: 'ok'|'warn'|'error', label_text) for header badge and tray icon."""
    if snap.get("pin_blocked"):
        mins = max(1, int((snap.get("pin_remaining_sec") or 0) // 60))
        return "error", f"PIN 冷却中（剩余 {mins}m）"
    if snap.get("busy"):
        return "warn", "正在登录中..."
    if snap.get("token_ok"):
        rem = snap.get("token_remaining_min")
        suffix = f" 剩余 {rem}m" if rem is not None else ""
        return "ok", f"Token 有效{suffix}"
    if snap.get("paused"):
        return "warn", "守护已暂停"
    return "warn", "等待登录 / 未就绪"


class _PinDialog(simpledialog.Dialog):
    def __init__(self, parent, title: str, match_default: str = "", ask_match: bool = True):
        self.match_default = match_default
        self.ask_match = ask_match
        self.result_data: tuple[str, str] | None = None
        super().__init__(parent, title=title)

    def body(self, master):
        row = 0
        if self.ask_match:
            detected: list[str] = []
            try:
                certs = list_my_certs()
                smart = [c.subject for c in certs if c.is_smartcard and c.subject]
                others = [c.subject for c in certs if not c.is_smartcard and c.subject]
                for name in smart + others:
                    if name not in detected:
                        detected.append(name)
            except Exception:
                pass
            ttk.Label(master, text="证书匹配词（可下拉选择当前插卡或手动输入）:").grid(
                row=row, column=0, sticky="w", pady=4
            )
            self.e_match = ttk.Combobox(master, width=32, values=detected)
            initial = self.match_default or (detected[0] if detected else "")
            self.e_match.set(initial)
            self.e_match.grid(row=row, column=1, padx=6, pady=4)
            row += 1
            hint = f"已自动检测到 {len(detected)} 张本机证书" if detected else "未检测到本机证书，请手动输入匹配词"
            ttk.Label(master, text=hint, foreground="#64748b").grid(
                row=row, column=1, sticky="w", padx=6, pady=(0, 4)
            )
            row += 1
        ttk.Label(master, text="PIN 码:").grid(row=row, column=0, sticky="w", pady=4)
        self.e_p1 = ttk.Entry(master, width=34, show="*")
        self.e_p1.grid(row=row, column=1, padx=6, pady=4)
        row += 1
        ttk.Label(master, text="确认 PIN 码:").grid(row=row, column=0, sticky="w", pady=4)
        self.e_p2 = ttk.Entry(master, width=34, show="*")
        self.e_p2.grid(row=row, column=1, padx=6, pady=4)
        return self.e_p1 if (self.ask_match and self.e_match.get()) else (self.e_match if self.ask_match else self.e_p1)

    def validate(self) -> bool:
        m = self.e_match.get().strip() if self.ask_match else self.match_default
        p1 = self.e_p1.get()
        p2 = self.e_p2.get()
        if self.ask_match and not m:
            messagebox.showwarning("提示", "匹配词不能为空", parent=self)
            return False
        if not p1 or p1 != p2:
            messagebox.showwarning("提示", "PIN 不能为空且两次输入必须一致", parent=self)
            return False
        self.result_data = (m, p1)
        return True


class EPassApp:
    def __init__(self, start_minimized: bool = False, auto_watch: bool = True) -> None:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(1)
        except Exception:
            pass

        self.root = tk.Tk()
        self.root.title("ePass Azure 自动登录控制台")
        self.root.geometry("760x560")
        self.root.minsize(680, 480)

        self.store = StateStore()
        self.cfg = load_config()
        self.watcher = WatchController(
            state_store=self.store,
            on_status=lambda snap: self.root.after(0, lambda: self._apply_snapshot(snap)),
            on_notify=lambda t, m: self._notify(t, m),
            use_mutex=True,
        )
        self.tray = TrayIcon(
            title="ePass Azure 自动登录",
            on_show=lambda: self.root.after(0, self.show_window),
            on_login=lambda: self.root.after(0, self._on_login_now),
            on_toggle_watch=lambda: self.root.after(0, self._on_toggle_watch),
            on_exit=lambda: self.root.after(0, self._on_exit),
            is_paused_fn=lambda: self.watcher.snapshot().get("paused", False),
        )

        self._build_ui()
        self._load_config_into_ui()

        # Subscribe to real-time log stream
        self._log_cb = lambda line: self.root.after(0, lambda l=line: self._append_log(l))
        for line in get_log_bus().subscribe(self._log_cb):
            self._append_log(line)

        self.tray.start()
        self.root.protocol("WM_DELETE_WINDOW", self._on_close_btn)

        if auto_watch:
            if not self.watcher.start():
                messagebox.showwarning(
                    "实例已运行",
                    "检测到另一个 ePass Watch 实例正在运行，本窗口仅作为配置与日志查看使用。",
                )
        self._apply_snapshot(self.watcher.snapshot())

        if start_minimized and self.tray.active:
            self.root.withdraw()

    def _build_ui(self) -> None:
        style = ttk.Style()
        for theme in ("vista", "clam"):
            if theme in style.theme_names():
                style.theme_use(theme)
                break

        # Top banner
        top = ttk.Frame(self.root, padding=(12, 10))
        top.pack(fill="x")
        ttk.Label(top, text="ePass Azure 自动登录控制台", font=("Microsoft YaHei UI", 12, "bold")).pack(side="left")

        ttk.Button(top, text="最小化到托盘", command=self._hide_to_tray).pack(side="right")
        self.lbl_badge = tk.Label(
            top,
            text=" 初始化中 ",
            bg="#eab308",
            fg="#ffffff",
            font=("Microsoft YaHei UI", 9, "bold"),
            padx=8,
            pady=3,
        )
        self.lbl_badge.pack(side="right", padx=(0, 10))

        # Status summary card
        card = ttk.LabelFrame(self.root, text="运行状态", padding=(12, 8))
        card.pack(fill="x", padx=12, pady=(0, 8))

        self.var_account = tk.StringVar(value="-")
        self.var_card = tk.StringVar(value="未检测")
        self.var_watch = tk.StringVar(value="未启动")
        self.var_pin = tk.StringVar(value="正常")

        grid = ttk.Frame(card)
        grid.pack(fill="x")
        for idx, (lbl, var) in enumerate(
            [
                ("登录账号:", self.var_account),
                ("当前读卡:", self.var_card),
                ("守护状态:", self.var_watch),
                ("PIN 状态:", self.var_pin),
            ]
        ):
            r, c = divmod(idx, 2)
            ttk.Label(grid, text=lbl, foreground="#475569").grid(row=r, column=c * 2, sticky="w", padx=(0, 6), pady=2)
            ttk.Label(grid, textvariable=var).grid(row=r, column=c * 2 + 1, sticky="w", padx=(0, 24), pady=2)

        # Action bar
        bar = ttk.Frame(card)
        bar.pack(fill="x", pady=(8, 0))
        self.btn_login = ttk.Button(bar, text="立即登录", command=self._on_login_now)
        self.btn_login.pack(side="left", padx=(0, 6))
        self.btn_toggle = ttk.Button(bar, text="暂停守护", command=self._on_toggle_watch)
        self.btn_toggle.pack(side="left", padx=(0, 6))
        ttk.Button(bar, text="环境体检", command=self._on_doctor).pack(side="left", padx=(0, 6))
        ttk.Button(bar, text="清除冷却", command=self._on_clear_cooldown).pack(side="left", padx=(0, 6))
        ttk.Button(bar, text="计划任务", command=self._on_task_menu).pack(side="left", padx=(0, 6))
        if not is_admin():
            ttk.Button(bar, text="管理员重启", command=self._on_relaunch_admin).pack(side="left")

        # Tabs
        nb = ttk.Notebook(self.root)
        nb.pack(fill="both", expand=True, padx=12, pady=(0, 12))

        self._build_log_tab(nb)
        self._build_config_tab(nb)
        self._build_advanced_tab(nb)

    def _build_log_tab(self, nb: ttk.Notebook) -> None:
        tab = ttk.Frame(nb, padding=8)
        nb.add(tab, text=" 实时日志 ")

        tools = ttk.Frame(tab)
        tools.pack(fill="x", pady=(0, 6))
        ttk.Button(tools, text="打开截图目录", command=self._open_dumps).pack(side="left", padx=(0, 6))
        ttk.Button(tools, text="打开日志文件", command=self._open_log_file).pack(side="left", padx=(0, 6))
        ttk.Button(tools, text="清空视图", command=self._clear_log_view).pack(side="right")

        frame = ttk.Frame(tab)
        frame.pack(fill="both", expand=True)
        self.txt_log = tk.Text(
            frame,
            wrap="word",
            state="disabled",
            font=("Consolas", 9),
            bg="#0f172a",
            fg="#e2e8f0",
            insertbackground="#e2e8f0",
            relief="flat",
        )
        sb = ttk.Scrollbar(frame, orient="vertical", command=self.txt_log.yview)
        self.txt_log.configure(yscrollcommand=sb.set)
        self.txt_log.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")

    def _build_config_tab(self, nb: ttk.Notebook) -> None:
        tab = ttk.Frame(nb, padding=10)
        nb.add(tab, text=" 账号与证书 ")

        acc_row = ttk.Frame(tab)
        acc_row.pack(fill="x", pady=(0, 10))
        ttk.Label(acc_row, text="主账号:").pack(side="left")
        self.ent_acc = ttk.Entry(acc_row, width=22)
        self.ent_acc.pack(side="left", padx=(6, 12))
        ttk.Label(acc_row, text="默认域名:").pack(side="left")
        self.ent_domain = ttk.Entry(acc_row, width=16)
        self.ent_domain.pack(side="left", padx=(6, 12))
        ttk.Button(acc_row, text="保存账号", command=self._save_account).pack(side="left")

        cols = ("idx", "match", "pin")
        self.tree = ttk.Treeview(tab, columns=cols, show="headings", height=8)
        self.tree.heading("idx", text="优先级")
        self.tree.heading("match", text="证书匹配词（姓名 / 序列号片段）")
        self.tree.heading("pin", text="PIN 状态")
        self.tree.column("idx", width=65, anchor="center")
        self.tree.column("match", width=420, anchor="w")
        self.tree.column("pin", width=110, anchor="center")
        self.tree.pack(fill="both", expand=True)

        btns = ttk.Frame(tab)
        btns.pack(fill="x", pady=(8, 0))
        ttk.Button(btns, text="添加证书", command=self._add_cert).pack(side="left", padx=(0, 6))
        ttk.Button(btns, text="改匹配词", command=self._rename_cert).pack(side="left", padx=(0, 6))
        ttk.Button(btns, text="修改 PIN", command=self._change_pin).pack(side="left", padx=(0, 6))
        ttk.Button(btns, text="删除", command=self._delete_cert).pack(side="left", padx=(0, 16))
        ttk.Button(btns, text="上移", command=lambda: self._move_cert(-1)).pack(side="left", padx=(0, 6))
        ttk.Button(btns, text="下移", command=lambda: self._move_cert(1)).pack(side="left")

    def _build_advanced_tab(self, nb: ttk.Notebook) -> None:
        tab = ttk.Frame(nb, padding=12)
        nb.add(tab, text=" 高级与 Fallback ")

        self.var_edge_policy = tk.BooleanVar(value=True)
        self.var_login_hint = tk.BooleanVar(value=False)
        self.var_manual_sec = tk.StringVar(value="60")
        self.var_interval = tk.StringVar(value="600")
        self.var_force_hour = tk.StringVar(value="8")
        self.var_cdp_port = tk.StringVar(value="9222")
        self.var_fallback_cmd = tk.StringVar(value="")
        self.var_fail_cmd = tk.StringVar(value="")

        ttk.Checkbutton(
            tab,
            text="启用管理员 Edge 自动选证策略（AutoSelectCertificateForUrls，失败自动回退 UIA）",
            variable=self.var_edge_policy,
        ).grid(row=0, column=0, columnspan=2, sticky="w", pady=4)
        ttk.Checkbutton(
            tab,
            text="尝试向授权 URL 注入 login_hint 跳过账号选择页（实验性）",
            variable=self.var_login_hint,
        ).grid(row=1, column=0, columnspan=2, sticky="w", pady=4)

        fields = [
            ("自动化遇阻人工接力宽限秒数（0=关闭）:", self.var_manual_sec, 14),
            ("默认 Token 检查间隔（秒）:", self.var_interval, 14),
            ("每日强制刷新起始小时（0-23）:", self.var_force_hour, 14),
            ("默认 CDP 调试端口（冲突时自动切换）:", self.var_cdp_port, 14),
            ("遇阻接力回调命令（可选，任意 Agent/脚本）:", self.var_fallback_cmd, 42),
            ("失败通知回调命令（可选，任意 Agent/脚本）:", self.var_fail_cmd, 42),
        ]
        for i, (label, var, width) in enumerate(fields, start=2):
            ttk.Label(tab, text=label).grid(row=i, column=0, sticky="w", pady=5, padx=(0, 10))
            ttk.Entry(tab, textvariable=var, width=width).grid(row=i, column=1, sticky="w", pady=5)

        ttk.Button(tab, text="保存高级设置", command=self._save_advanced).grid(
            row=len(fields) + 2, column=0, sticky="w", pady=(10, 0)
        )

    # ---------------- Data & State sync ----------------
    def _load_config_into_ui(self) -> None:
        self.cfg = load_config()
        s = self.cfg["settings"]
        self.ent_acc.delete(0, "end")
        self.ent_acc.insert(0, self.cfg.get("account", ""))
        self.ent_domain.delete(0, "end")
        self.ent_domain.insert(0, s.get("domain", "@cme.gbl"))

        self.var_edge_policy.set(bool(s.get("use_edge_policy", True)))
        self.var_login_hint.set(bool(s.get("use_login_hint", False)))
        self.var_manual_sec.set(str(s.get("manual_fallback_sec", 60)))
        self.var_interval.set(str(s.get("check_interval_sec", 600)))
        self.var_force_hour.set(str(s.get("force_hour", 8)))
        self.var_cdp_port.set(str(s.get("cdp_port", 9222)))
        self.var_fallback_cmd.set(str(s.get("on_fallback_cmd", "")))
        self.var_fail_cmd.set(str(s.get("on_fail_cmd", "")))
        self._refresh_cert_tree()

    def _refresh_cert_tree(self) -> None:
        for item in self.tree.get_children():
            self.tree.delete(item)
        for i, c in enumerate(self.cfg.get("certs") or [], 1):
            pin_state = "已加密" if has_valid_pin(c) else "失效/未设"
            self.tree.insert("", "end", iid=str(i - 1), values=(i, c["match"], pin_state))

    def _apply_snapshot(self, snap: dict[str, Any]) -> None:
        level, label = format_status_banner(snap)
        bg = {"ok": "#16a34a", "warn": "#d97706", "error": "#dc2626"}.get(level, "#d97706")
        self.lbl_badge.configure(text=f" {label} ", bg=bg)
        self.tray.set_status(level, f"ePass Azure - {label}")

        _, email = normalize_account(
            self.cfg.get("account") or self.cfg["settings"].get("default_account"),
            self.cfg["settings"].get("domain", "@cme.gbl"),
        )
        self.var_account.set(snap.get("last_login_user") or email or "(未设置)")
        self.var_card.set(snap.get("card_summary", "未检测"))

        if not snap.get("running"):
            self.var_watch.set("未运行")
        elif snap.get("paused"):
            self.var_watch.set("已暂停")
        else:
            nxt = snap.get("next_check_ts") or 0.0
            nxt_s = datetime.datetime.fromtimestamp(nxt).strftime("%H:%M:%S") if nxt > 0 else "-"
            self.var_watch.set(f"运行中（下次检查 {nxt_s}）")

        if snap.get("pin_blocked"):
            mins = max(1, int((snap.get("pin_remaining_sec") or 0) // 60))
            self.var_pin.set(f"冷却中（剩 {mins} 分钟）")
        else:
            self.var_pin.set("正常")

        self.btn_toggle.configure(text="恢复守护" if snap.get("paused") else "暂停守护")
        self.btn_login.configure(state="disabled" if snap.get("busy") else "normal")

    def _append_log(self, line: str) -> None:
        self.txt_log.configure(state="normal")
        self.txt_log.insert("end", line + "\n")
        if int(self.txt_log.index("end-1c").split(".")[0]) > 1000:
            self.txt_log.delete("1.0", "200.0")
        self.txt_log.see("end")
        self.txt_log.configure(state="disabled")

    def _notify(self, title: str, msg: str) -> None:
        self.tray.notify(title, msg)

    # ---------------- Actions ----------------
    def _on_login_now(self) -> None:
        def worker():
            res = self.watcher.run_manual_login(skip_preflight=False)
            log(f"[ui] 手动登录结束: code={res.code} reason={res.reason}")

        threading.Thread(target=worker, daemon=True).start()

    def _on_toggle_watch(self) -> None:
        snap = self.watcher.snapshot()
        if not snap.get("running"):
            self.watcher.start()
        elif snap.get("paused"):
            self.watcher.resume()
        else:
            self.watcher.pause()

    def _on_clear_cooldown(self) -> None:
        self.store.clear_pin_cooldown()
        self.store.reset_backoff()
        log("[ui] 已清除 PIN 冷却与失败退避")
        self._apply_snapshot(self.watcher.snapshot())

    def _on_doctor(self) -> None:
        def worker():
            lines = [
                f"Python: {sys.version.split()[0]}",
                f"管理员权限: {'是' if is_admin() else '否'}",
                f"Azure CLI: {find_az() or '未找到'}",
            ]
            readers = list_smartcard_readers()
            lines.append(f"读卡器: {readers or '未检测到'}")
            try:
                certs = list_my_certs()
                lines.append(f"证书库有效证书 ({len(certs)}):")
                for c in certs[:8]:
                    lines.append("  - " + c.summary())
            except Exception as e:
                lines.append(f"证书库读取失败: {e!r}")
            report = "\n".join(lines)
            self.root.after(0, lambda: messagebox.showinfo("环境体检报告", report, parent=self.root))

        threading.Thread(target=worker, daemon=True).start()

    def _on_task_menu(self) -> None:
        ans = messagebox.askyesnocancel(
            "Windows 计划任务管理",
            "选择操作：\n\n[是] 注册/更新开机登录自启动计划任务（ePassLogin，无黑框）\n[否] 卸载已有计划任务\n[取消] 返回",
            parent=self.root,
        )
        if ans is None:
            return
        script = os.path.join(BASE_DIR, "Start.pyw")
        if ans:
            ok, msg = install_scheduled_task(sys.executable, script, BASE_DIR, args="--minimized", use_pythonw=True)
        else:
            ok, msg = uninstall_scheduled_task()
        if not ok and ("权限不足" in msg) and not is_admin():
            if messagebox.askyesno("需要管理员权限", msg + "\n\n是否立即以管理员身份重启控制台？", parent=self.root):
                self._on_relaunch_admin()
            return
        (messagebox.showinfo if ok else messagebox.showerror)("计划任务", msg, parent=self.root)

    def _on_relaunch_admin(self) -> None:
        script = os.path.join(BASE_DIR, "Start.pyw")
        # Release single-instance mutex BEFORE launching elevated process so it won't conflict
        self.watcher.stop()
        if relaunch_as_admin(script):
            self._on_exit()
        else:
            self.watcher.start()
            messagebox.showwarning("提权取消", "未能以管理员身份启动（可能取消了 UAC 确认）。", parent=self.root)

    def _save_account(self) -> None:
        dom = normalize_domain(self.ent_domain.get())
        acc, email = normalize_account(self.ent_acc.get(), dom)
        if not acc:
            messagebox.showwarning("提示", "主账号不能为空", parent=self.root)
            return
        self.cfg["account"] = acc
        self.cfg["settings"]["domain"] = dom
        save_config(self.cfg)
        log(f"[ui] 已保存账号: {email}")
        self._apply_snapshot(self.watcher.snapshot())

    def _selected_cert_index(self) -> int | None:
        sel = self.tree.selection()
        if not sel:
            messagebox.showinfo("提示", "请先选择一条证书记录", parent=self.root)
            return None
        return int(sel[0])

    def _add_cert(self) -> None:
        dlg = _PinDialog(self.root, "添加证书配置", ask_match=True)
        if not dlg.result_data:
            return
        match, pin = dlg.result_data
        if any(c["match"].lower() == match.lower() for c in self.cfg["certs"]):
            messagebox.showwarning("提示", "已存在相同匹配词", parent=self.root)
            return
        self.cfg["certs"].append({"match": match, "pin": encrypt_pin(pin)})
        save_config(self.cfg)
        self._refresh_cert_tree()
        log(f"[ui] 已添加证书配置: {match}")

    def _rename_cert(self) -> None:
        idx = self._selected_cert_index()
        if idx is None:
            return
        cur = self.cfg["certs"][idx]["match"]
        m = simpledialog.askstring("修改匹配词", "新的证书匹配词:", initialvalue=cur, parent=self.root)
        if not m or not m.strip():
            return
        m = m.strip()
        if any(i != idx and c["match"].lower() == m.lower() for i, c in enumerate(self.cfg["certs"])):
            messagebox.showwarning("提示", "匹配词重复", parent=self.root)
            return
        self.cfg["certs"][idx]["match"] = m
        save_config(self.cfg)
        self._refresh_cert_tree()

    def _change_pin(self) -> None:
        idx = self._selected_cert_index()
        if idx is None:
            return
        cur = self.cfg["certs"][idx]["match"]
        dlg = _PinDialog(self.root, f"修改 PIN - {cur}", match_default=cur, ask_match=False)
        if not dlg.result_data:
            return
        _, pin = dlg.result_data
        self.cfg["certs"][idx]["pin"] = encrypt_pin(pin)
        save_config(self.cfg)
        self.store.clear_pin_cooldown()
        self._refresh_cert_tree()
        log(f"[ui] 已更新证书 PIN 并清除冷却: {cur}")
        self._apply_snapshot(self.watcher.snapshot())

    def _delete_cert(self) -> None:
        idx = self._selected_cert_index()
        if idx is None:
            return
        cur = self.cfg["certs"][idx]["match"]
        if not messagebox.askyesno("确认删除", f"确认删除证书配置「{cur}」?", parent=self.root):
            return
        self.cfg["certs"].pop(idx)
        save_config(self.cfg)
        self._refresh_cert_tree()

    def _move_cert(self, delta: int) -> None:
        idx = self._selected_cert_index()
        if idx is None:
            return
        nxt = idx + delta
        if 0 <= nxt < len(self.cfg["certs"]):
            certs = self.cfg["certs"]
            certs[idx], certs[nxt] = certs[nxt], certs[idx]
            save_config(self.cfg)
            self._refresh_cert_tree()
            self.tree.selection_set(str(nxt))

    def _save_advanced(self) -> None:
        try:
            manual_sec = max(0, int(self.var_manual_sec.get()))
            interval = max(60, int(self.var_interval.get()))
            force_hour = min(23, max(0, int(self.var_force_hour.get())))
            cdp_port = min(65535, max(1024, int(self.var_cdp_port.get())))
        except ValueError:
            messagebox.showwarning("提示", "数值参数必须为整数", parent=self.root)
            return
        s = self.cfg["settings"]
        s["use_edge_policy"] = bool(self.var_edge_policy.get())
        s["use_login_hint"] = bool(self.var_login_hint.get())
        s["manual_fallback_sec"] = manual_sec
        s["check_interval_sec"] = interval
        s["force_hour"] = force_hour
        s["cdp_port"] = cdp_port
        s["on_fallback_cmd"] = self.var_fallback_cmd.get().strip()
        s["on_fail_cmd"] = self.var_fail_cmd.get().strip()
        save_config(self.cfg)
        log("[ui] 已保存高级与 Fallback 设置")
        messagebox.showinfo("已保存", "设置已保存并生效", parent=self.root)

    def _open_dumps(self) -> None:
        os.makedirs(DUMP_DIR, exist_ok=True)
        os.startfile(DUMP_DIR)

    def _open_log_file(self) -> None:
        if os.path.isfile(LOG_PATH):
            os.startfile(LOG_PATH)

    def _clear_log_view(self) -> None:
        self.txt_log.configure(state="normal")
        self.txt_log.delete("1.0", "end")
        self.txt_log.configure(state="disabled")

    def _hide_to_tray(self) -> None:
        if self.tray.active:
            self.root.withdraw()
        else:
            self.root.iconify()

    def show_window(self) -> None:
        self.root.deiconify()
        self.root.lift()
        self.root.focus_force()

    def _on_close_btn(self) -> None:
        if self.tray.active:
            self.root.withdraw()
        else:
            self._on_exit()

    def _on_exit(self) -> None:
        get_log_bus().unsubscribe(self._log_cb)
        self.watcher.stop()
        self.tray.stop()
        try:
            self.root.destroy()
        except Exception:
            pass

    def run(self) -> int:
        self.root.mainloop()
        return 0


def launch_ui(start_minimized: bool = False, auto_watch: bool = True) -> int:
    app = EPassApp(start_minimized=start_minimized, auto_watch=auto_watch)
    return app.run()
