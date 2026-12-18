# -*- coding: utf-8 -*-
"""Unified CLI entrypoint: ui / watch / login / manage / status / doctor / install-task."""

from __future__ import annotations

import argparse
import datetime
import getpass
import json
import os
import sys

from .az_client import find_az, get_current_account, get_token_status
from .cert_store import list_my_certs, list_smartcard_readers, match_certs
from .config import (
    BASE_DIR,
    CONFIG_FILE,
    DEFAULT_ACCOUNT,
    encrypt_pin,
    has_valid_pin,
    load_config,
    normalize_account,
    save_config,
)
from .login_flow import run_login
from .state import StateStore
from .ui import launch_ui
from .watcher import run_watch_forever
from .win_sys import (
    install_scheduled_task,
    is_admin,
    is_interactive_ready,
    is_running_under_pythonw,
    relaunch_as_admin,
    spawn_detached_ui,
    uninstall_scheduled_task,
)


def _ask(prompt: str, default: str = "") -> str:
    try:
        s = input(prompt + (f" [{default}]" if default else "") + ": ").strip()
    except EOFError:
        raise SystemExit(0)
    return s or default


def cmd_ui(args: argparse.Namespace) -> int:
    foreground = bool(getattr(args, "foreground", False))
    minimized = bool(getattr(args, "minimized", False))
    no_watch = bool(getattr(args, "no_watch", False))
    want_admin = bool(getattr(args, "admin", False))
    pyw = os.path.join(BASE_DIR, "Start.pyw")
    if want_admin and not is_admin():
        if relaunch_as_admin(pyw, minimized=minimized, no_watch=no_watch):
            print("已请求以管理员身份在后台无窗启动 ePass 控制台。")
            return 0
        print("管理员提权启动失败或被取消。")
        return 1
    if not foreground and not is_running_under_pythonw():
        pid = spawn_detached_ui(pyw, minimized=minimized, no_watch=no_watch)
        print(f"ePass 控制台已在后台无窗启动 (pid={pid})，现在可以安全关闭当前终端。")
        return 0
    return launch_ui(start_minimized=minimized, auto_watch=not no_watch)


def cmd_watch(_args: argparse.Namespace) -> int:
    return run_watch_forever()


def cmd_login(args: argparse.Namespace) -> int:
    res = run_login(skip_preflight=bool(args.skip_preflight))
    if getattr(args, "as_json", False):
        print(
            json.dumps(
                {
                    "code": res.code,
                    "reason": res.reason,
                    "user": res.user,
                    "screenshot_path": res.screenshot_path,
                },
                ensure_ascii=False,
            )
        )
    return res.code


def cmd_status(args: argparse.Namespace) -> int:
    cfg = load_config()
    store = StateStore()
    st = store.load()
    az = find_az()
    tok_ok, exp_dt, err = get_token_status(az)
    acct = get_current_account(az) if tok_ok else None
    blocked, rem_sec = store.is_pin_blocked()

    matched_summary = None
    cert_count = 0
    cert_err = ""
    try:
        certs = list_my_certs()
        cert_count = len(certs)
        ci, cc = match_certs(certs, cfg.get("certs") or [])
        if ci and cc:
            matched_summary = {"cert": ci.summary(), "rule": cc["match"]}
    except Exception as e:
        cert_err = repr(e)

    if getattr(args, "as_json", False):
        rem_min = None
        if exp_dt:
            rem_min = max(0, int((exp_dt - datetime.datetime.now()).total_seconds() // 60))
        payload = {
            "az_path": az,
            "token_ok": tok_ok,
            "token_expires_on": exp_dt.strftime("%Y-%m-%d %H:%M:%S") if exp_dt else None,
            "token_remaining_min": rem_min,
            "token_error": err if not tok_ok else "",
            "account": acct,
            "pin_blocked": blocked,
            "pin_remaining_sec": int(rem_sec),
            "cert_count": cert_count,
            "matched_cert": matched_summary,
            "cert_error": cert_err,
            "last_result": st.get("last_result") or "",
            "last_reason": st.get("last_reason") or "",
        }
        print(json.dumps(payload, ensure_ascii=False))
        return 0

    print("=== ePass Azure 状态 ===")
    print(f"Azure CLI : {az or '(未找到)'}")
    if tok_ok:
        rem = ""
        if exp_dt:
            mins = max(0, int((exp_dt - datetime.datetime.now()).total_seconds() // 60))
            rem = f" (剩余约 {mins} 分钟, 到期 {exp_dt.strftime('%H:%M:%S')})"
        print(f"Token     : 有效{rem}")
        if acct:
            print(f"当前账号  : {acct.get('user')} | 订阅: {acct.get('sub')}")
    else:
        print(f"Token     : 无效 ({err or '未登录'})")

    if blocked:
        print(f"PIN 冷却  : 冷却中（剩余 {int(rem_sec // 60)} 分钟）")
    else:
        print("PIN 冷却  : 正常")

    if cert_err:
        print(f"当前读卡  : 检测异常 ({cert_err})")
    elif matched_summary:
        print(f"当前读卡  : 命中 {matched_summary['cert']} (规则: {matched_summary['rule']})")
    else:
        print(f"当前读卡  : 未命中已配置证书（证书库共 {cert_count} 张有效证书）")

    print(f"最近结果  : {st.get('last_result') or '-'} ({st.get('last_reason') or '无异常'})")
    return 0


def cmd_doctor(args: argparse.Namespace) -> int:
    cfg = load_config()
    az = find_az()
    admin = is_admin()
    interactive = is_interactive_ready()
    deps = {}
    for mod in ("playwright", "pywinauto", "tkinter"):
        try:
            __import__(mod)
            deps[mod] = True
        except Exception:
            deps[mod] = False
    readers = list_smartcard_readers()
    certs_list = []
    matched = None
    cert_err = ""
    try:
        certs = list_my_certs()
        certs_list = [c.summary() for c in certs[:10]]
        ci, cc = match_certs(certs, cfg.get("certs") or [])
        if ci and cc:
            matched = {"cert": ci.summary(), "rule": cc["match"]}
    except Exception as e:
        cert_err = repr(e)
    valid_pins = sum(1 for c in (cfg.get("certs") or []) if has_valid_pin(c))

    if getattr(args, "as_json", False):
        print(
            json.dumps(
                {
                    "python": sys.version.split()[0],
                    "python_exe": sys.executable,
                    "is_admin": admin,
                    "interactive_ready": interactive,
                    "az_path": az,
                    "dependencies": deps,
                    "readers": readers,
                    "certs": certs_list,
                    "matched_cert": matched,
                    "cert_error": cert_err,
                    "configured_certs": len(cfg.get("certs") or []),
                    "decryptable_pins": valid_pins,
                },
                ensure_ascii=False,
            )
        )
        return 0

    print("=== ePass 环境体检 ===")
    print(f"Python     : {sys.version.split()[0]} ({sys.executable})")
    print(f"管理员权限 : {'是' if admin else '否（Edge 自动选证策略将降级 HKCU/UIA）'}")
    print(f"桌面交互态 : {'就绪' if interactive else '未连接或已锁屏'}")
    print(f"Azure CLI  : {az or '缺失'}")

    for mod, ok in deps.items():
        print(f"依赖 {mod:<10}: {'OK' if ok else '缺失'}")

    print(f"读卡器     : {readers if readers else '未检测到'}")
    if cert_err:
        print(f"证书库检查 : 失败 ({cert_err})")
    else:
        print(f"有效证书   : {len(certs_list)} 张")
        for s in certs_list:
            print(f"  - {s}")
        if matched:
            print(f"匹配结果   : 命中 -> {matched['cert']} (规则: {matched['rule']})")
        else:
            print("匹配结果   : 当前未命中 config.json 中的任何规则")

    print(f"配置证书   : {len(cfg.get('certs') or [])} 条（PIN 可解密: {valid_pins} 条）")
    return 0


def cmd_install_task(args: argparse.Namespace) -> int:
    if getattr(args, "headless", False):
        script = os.path.join(BASE_DIR, "Start.py")
        ok, msg = install_scheduled_task(sys.executable, script, BASE_DIR, args="watch", use_pythonw=True)
    else:
        script = os.path.join(BASE_DIR, "Start.pyw")
        ok, msg = install_scheduled_task(sys.executable, script, BASE_DIR, args="--minimized", use_pythonw=True)
    print(msg)
    return 0 if ok else 1


def cmd_uninstall_task(_args: argparse.Namespace) -> int:
    ok, msg = uninstall_scheduled_task()
    print(msg)
    return 0 if ok else 1


def cmd_set_hooks(args: argparse.Namespace) -> int:
    """Programmatically configure on_fallback_cmd / on_fail_cmd without touching account/certs/PIN."""
    cfg = load_config()
    settings = cfg["settings"]
    if getattr(args, "clear", False):
        settings["on_fallback_cmd"] = ""
        settings["on_fail_cmd"] = ""
    else:
        if args.on_fallback is not None:
            settings["on_fallback_cmd"] = args.on_fallback.strip()
        if args.on_fail is not None:
            settings["on_fail_cmd"] = args.on_fail.strip()
    save_config(cfg)
    payload = {
        "on_fallback_cmd": settings.get("on_fallback_cmd", ""),
        "on_fail_cmd": settings.get("on_fail_cmd", ""),
    }
    if getattr(args, "as_json", False):
        print(json.dumps(payload, ensure_ascii=False))
    else:
        print("已更新外部回调配置:")
        print(f"  on_fallback_cmd: {payload['on_fallback_cmd'] or '(空)'}")
        print(f"  on_fail_cmd    : {payload['on_fail_cmd'] or '(空)'}")
    return 0


def cmd_manage(_args: argparse.Namespace) -> int:
    if os.path.isfile(CONFIG_FILE):
        try:
            with open(CONFIG_FILE, "r", encoding="utf-8-sig") as f:
                json.load(f)
        except Exception as e:
            print(f"config.json 解析失败，已停止（避免覆盖）: {e!r}")
            return 1

    cfg = load_config()
    store = StateStore()
    if not cfg["account"] and DEFAULT_ACCOUNT:
        cfg["account"] = DEFAULT_ACCOUNT
        save_config(cfg)

    def show() -> None:
        _, email = normalize_account(cfg["account"], cfg["settings"]["domain"])
        print(f"\n主账号: {email or '(未设置)'}")
        print(f"证书: {len(cfg['certs'])} 张")
        for i, c in enumerate(cfg["certs"], 1):
            print(f"  {i}) {c['match']:<32} PIN {'****' if has_valid_pin(c) else '(失效/未设)'}")

    def pick() -> int | None:
        show()
        if not cfg["certs"]:
            return None
        try:
            i = int(_ask("选择编号")) - 1
        except Exception:
            return None
        if 0 <= i < len(cfg["certs"]):
            return i
        print("编号无效")
        return None

    while True:
        print("\n=== ePass 配置管理 ===")
        print("1) 设置主账号")
        print("2) 查看证书配置")
        print("3) 添加证书配置")
        print("4) 修改证书 / PIN")
        print("5) 删除证书配置")
        print("6) 清除 PIN 冷却")
        print("0) 退出")
        ch = _ask("选择")
        if ch == "1":
            raw = _ask("请输入主账号（前缀或完整邮箱）", cfg["account"])
            acc, email = normalize_account(raw, cfg["settings"]["domain"])
            if acc:
                cfg["account"] = acc
                save_config(cfg)
                print(f"已设置主账号: {email}")
        elif ch == "2":
            show()
        elif ch == "3":
            m = _ask("证书匹配词（姓名 / 序列号片段）")
            if not m or any(x["match"].lower() == m.lower() for x in cfg["certs"]):
                print("匹配词为空或已存在")
                continue
            p1 = getpass.getpass("PIN: ")
            p2 = getpass.getpass("再输一次: ")
            if not p1 or p1 != p2:
                print("PIN 为空或两次不一致")
                continue
            cfg["certs"].append({"match": m, "pin": encrypt_pin(p1)})
            save_config(cfg)
            print(f"已添加: {m}")
        elif ch == "4":
            i = pick()
            if i is None:
                continue
            c = cfg["certs"][i]
            sub = _ask("1) 改匹配词  2) 改 PIN  0) 取消")
            if sub == "1":
                m = _ask("新匹配词", c["match"])
                if m:
                    c["match"] = m
                    save_config(cfg)
                    print("已修改")
            elif sub == "2":
                p1 = getpass.getpass("新 PIN: ")
                p2 = getpass.getpass("再输一次: ")
                if p1 and p1 == p2:
                    c["pin"] = encrypt_pin(p1)
                    save_config(cfg)
                    store.clear_pin_cooldown()
                    print("已更新 PIN 并清除冷却")
                else:
                    print("PIN 为空或两次不一致")
        elif ch == "5":
            i = pick()
            if i is None:
                continue
            c = cfg["certs"][i]
            if _ask(f"确认删除 {c['match']} ? (y/N)").lower() == "y":
                cfg["certs"].pop(i)
                save_config(cfg)
                print("已删除")
        elif ch == "6":
            store.clear_pin_cooldown()
            store.reset_backoff()
            print("已清除 PIN 冷却与失败退避")
        elif ch == "0":
            return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="Start.py", description="ePass2003 + Azure CLI 自动登录工具")
    sub = p.add_subparsers(dest="command")

    p_ui = sub.add_parser("ui", help="启动统一桌面 UI 控制台与系统托盘（默认后台无窗启动）")
    p_ui.add_argument("--minimized", action="store_true", help="启动后直接最小化到系统托盘")
    p_ui.add_argument("--no-watch", action="store_true", help="仅打开界面，不自动启动守护")
    p_ui.add_argument("--foreground", action="store_true", help="在前台终端运行（调试用）")
    p_ui.add_argument("--admin", action="store_true", help="通过 UAC 以管理员身份无窗启动")

    sub.add_parser("watch", help="无界面运行事件驱动守护进程")

    p_login = sub.add_parser("login", help="执行单次自动登录")
    p_login.add_argument("--skip-preflight", action="store_true", help="跳过前置证书库预检，强制拉起浏览器")
    p_login.add_argument("--json", dest="as_json", action="store_true", help="以 JSON 格式输出结果（供 Agent 调用）")

    sub.add_parser("manage", help="命令行交互式配置管理")
    p_status = sub.add_parser("status", help="查看当前 Token、读卡与冷却状态")
    p_status.add_argument("--json", dest="as_json", action="store_true", help="以 JSON 格式输出状态（供 Agent 调用）")

    p_doc = sub.add_parser("doctor", help="一键环境与智能卡体检")
    p_doc.add_argument("--json", dest="as_json", action="store_true", help="以 JSON 格式输出体检结果（供 Agent 调用）")

    p_inst = sub.add_parser("install-task", help="注册开机登录自启动计划任务")
    p_inst.add_argument("--headless", action="store_true", help="以无界面 watch 模式注册计划任务")
    sub.add_parser("uninstall-task", help="卸载计划任务")

    p_hooks = sub.add_parser("set-hooks", help="配置遇阻/失败外部回调命令（供 Agent 自动配置，不动账号和 PIN）")
    p_hooks.add_argument("--on-fallback", dest="on_fallback", default=None, help="设置遇阻接力回调命令")
    p_hooks.add_argument("--on-fail", dest="on_fail", default=None, help="设置失败通知回调命令")
    p_hooks.add_argument("--clear", action="store_true", help="清空全部回调命令")
    p_hooks.add_argument("--json", dest="as_json", action="store_true", help="以 JSON 格式输出结果")
    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    cmd = args.command or "ui"
    if cmd == "ui":
        for attr in ("minimized", "no_watch", "foreground", "admin"):
            if not hasattr(args, attr):
                setattr(args, attr, False)
        return cmd_ui(args)
    dispatch = {
        "watch": cmd_watch,
        "login": cmd_login,
        "manage": cmd_manage,
        "status": cmd_status,
        "doctor": cmd_doctor,
        "install-task": cmd_install_task,
        "uninstall-task": cmd_uninstall_task,
        "set-hooks": cmd_set_hooks,
    }
    return dispatch[cmd](args)
