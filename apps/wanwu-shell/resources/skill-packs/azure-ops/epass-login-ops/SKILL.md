---
name: epass-login-ops
description: Diagnose, monitor, and assist ePass2003 smart-card Azure China CLI (az login) automatic authentication inside Wanwu-Code. Covers Kusto 401/token expiry recovery, smart-card preflight, cloud mismatch fixes, handover alerts, and strict anti-lockout PIN safety rules.
---

# ePass2003 Azure 自动登录运维与 Kusto 续期 Skill（Wanwu-Code 集成版）

本 Skill 集成自 `epass_login`，用于在 Windows（含 RDP 透传 ePass2003 智能卡）环境下管理 Azure China (`az login`) 登录态、保障原生 `kusto-mcp` 查询不因 Token 过期中断，并严格遵守防锁卡安全红线。

## 1. 优先使用 Wanwu-Code 原生内置工具

Wanwu-Code 已随包内置 `epass_login`（自动同步到 `~/.wanwu/epass-login`），并在原生 `kusto-mcp` 中暴露以下工具：

- **检查整体登录与智能卡状态**：优先调用 `mcp__kusto-mcp__epass-status` 或 `mcp__kusto-mcp__check-auth`（可查看 Azure CLI 登录状态、Token 剩余时间、读卡器/证书匹配情况、PIN 24h 冷却状态）。
- **一键环境体检**：调用 `mcp__kusto-mcp__epass-doctor`（检查 Python、`playwright`、`pywinauto`、`az` 路径、读卡器列表、已识别证书、桌面交互态及可解密 PIN 数量）。
- **安全单次触发登录**：仅当 `pin_blocked == false` 且用户明确要求登录或 Kusto 认证失效时，调用 `mcp__kusto-mcp__epass-login`。工具内部会自动拦截 PIN 冷却态并按退出码返回结构化诊断。
- **命令行兜底（仅当工具不可用时）**：
  - `python ~/.wanwu/epass-login/Start.py status --json`
  - `python ~/.wanwu/epass-login/Start.py doctor --json`
  - `python ~/.wanwu/epass-login/Start.py login --json`（仅在 `pin_blocked == false` 时）

## 2. Kusto 认证失效 / 故障排查决策表

遇到 Kusto `HTTP 401`、Token 失效或用户反馈 ePass 登录异常时，先查 `mcp__kusto-mcp__epass-status` / `mcp__kusto-mcp__epass-doctor`（以及 `~/.wanwu/epass-login/logs/epass.log` 尾部和现场截图），严格按以下决策树处理：

| 现象 / 原因码 | 根因判断 | Agent 应执行的动作 |
| :--- | :--- | :--- |
| `cloud != AzureChinaCloud` 或 URL 指向 `login.microsoftonline.com` | 本机 `az` 指向国际版云而非世纪互联中国区 | 先切回中国区（`az cloud set --name AzureChinaCloud`），再复检或触发一次 `epass-login` |
| `pin_blocked == true` 或 `pin_rejected`（退出码 `6`） | 智能卡 PIN 校验被拒，已持久化 24h 冷却 | **严禁重试！** 立刻提醒用户打开「设置 → Kusto / ePass → 配置账号与智能卡 PIN」核对并更新 PIN（保存后自动解除冷却） |
| `account_not_configured` / `no_valid_certs`（退出码 `2`） | 尚未在桌面配置主账号、证书匹配词或 DPAPI PIN | 引导用户点击 Wanwu「设置 → Kusto / ePass → 配置账号与智能卡 PIN」手动录入，**严禁在对话中索要 PIN** |
| `no_card` / `card_not_read`（退出码 `3`） | 未插卡或 RDP 智能卡未透传 | 检查 `epass-doctor` 的 `readers` 与 `certs`；确认无卡时安静提示用户检查插卡或重连 RDP，勿反复拉起浏览器 |
| `cert_not_matched`（退出码 `3`） | 已读到证书，但与 `config.json` 匹配词不一致 | 把 `epass-doctor` 读到的证书列表展示给用户，引导其在 ePass 配置窗更新证书匹配词 |
| `page_stalled` / `handover` | 登录页停留在未知提示框（60s 接力窗） | 读取 `EPASS_SCREENSHOT`（用 `Read` 查看图片）分析页面状态；若为安全/合规拦截则立刻汇报用户 |
| 日志含 `53003` | Azure 条件访问要求已注册/合规设备 | 属于企业合规策略拦截，无法绕过，直接汇报用户 |
| 停在 `Loading https://mc.sts.chinacloudapi.cn/...` | 当前网络/内网/专线无法连通 ADFS | 属于网络/VPN 问题，无需反复重试，通知用户检查网络 |
| `cdp_not_ready`（退出码 `5`） | Edge 未找到或残留自动化进程/端口占用 | 告知用户检查系统 Edge 安装，或在 ePass 面板清理后重试 |
| 缺失 `playwright` / `pywinauto` | 本机 Python 依赖未装齐 | 引导用户在 Wanwu「设置 → Kusto / ePass」点击「一键安装 Python 依赖」（复用系统 Edge，无需 `playwright install`） |

## 3. 告警分级与简洁汇报模板

- **必须立刻提示**：`pin_rejected` / `pin_blocked`（防锁卡熔断）、`53003` 合规拦截、证书不匹配/过期、网络不通 ADFS。
- **静默/轻量提示**：单次续期成功继续完成 Kusto 查询、日常未插卡静默等待（退出码 `3`）。
- 汇报时保持简明（**严禁包含 PIN 或原始 Token**）：
  1. 状态/原因（一句话中文根因）
  2. 当前读卡与环境摘要（读卡器/证书/云环境）
  3. 唯一明确的下一步建议（如「请在设置中打开 ePass 面板修正 PIN」或「请检查 RDP 智能卡透传」）

## 4. 安全与防锁卡硬性红线（必须严格遵守）

1. **严禁配置、索取、读取、打印或代填 PIN 码**：主账号、证书与 PIN 必须由用户在本地桌面界面（DPAPI 加密）手动录入；Agent 绝不可操作 `Verify User PIN` 弹窗，也绝不可打印 `access_token`。
2. **`pin_rejected` / `pin_blocked` 严禁自动重试**：一旦进入 24h 冷却，禁止再次触发登录（防智能卡锁死），只汇报并引导用户在 UI 更新 PIN。
3. **严禁擅自修改 `~/.wanwu/epass-login/epass/` 下的防锁卡与 DPAPI 加密源码**。
