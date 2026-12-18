---
name: epass-login-ops
description: Install, configure event hooks, monitor, diagnose, and assist ePass2003 + Azure CLI automatic login on Windows via standard JSON CLI. Compatible with any local agent harness (OpenClaw, Claude Code, Codex, Antigravity, Cursor, or custom scripts).
---

# ePass Azure 自动登录运维与兜底 Skill

本 Skill 适用于任意本地 Agent Harness（OpenClaw / Claude Code / Codex / Antigravity / Cursor / 本地脚本），通过标准命令行 `--json` 输出和 `set-hooks` 回调机制对接 `epass_login`。

## 1. 首次接管部署流程（Agent 一键执行）

当用户要求“安装 skill、配置回调并启动程序”时，按顺序执行：

1. **环境检查与依赖安装**：
   ```powershell
   python Start.py doctor --json
   ```
   若 `dependencies.playwright` 或 `dependencies.pywinauto` 为 `false`，运行 `pip install -r requirements.txt`（复用系统 Edge，无需 `playwright install`）。
2. **安装本 Skill**：将 `agent/SKILL.md` 复制到当前 Agent 自身的 skills 目录（如 `epass-login-ops/SKILL.md`）。
3. **配置事件回调**（仅写回调，不会触碰主账号、证书和 PIN）：
   ```powershell
   python Start.py set-hooks --on-fallback "<回调命令>" --on-fail "<回调命令>" --json
   ```
   常见 Harness 回调命令参考（可按当前环境调整）：
   - **OpenClaw**：`openclaw agent --message "ePass事件:%EPASS_EVENT% 原因:%EPASS_REASON% 截图:%EPASS_SCREENSHOT% CDP:%EPASS_CDP_PORT% 请按epass-login-ops处理，严禁触碰PIN框"`
   - **Claude Code**：`claude -p "ePass事件:%EPASS_EVENT% 原因:%EPASS_REASON% 截图:%EPASS_SCREENSHOT% 日志:%EPASS_LOG_PATH% 请按epass-login-ops处理，严禁触碰PIN框"`
   - **Codex CLI**：`codex exec "ePass事件:%EPASS_EVENT% 原因:%EPASS_REASON% 截图:%EPASS_SCREENSHOT% 请诊断并汇报，严禁触碰PIN框"`
   - **通用脚本/其他 Harness**：`powershell -NoProfile -ExecutionPolicy Bypass -File "<你的脚本路径>"`
4. **启动桌面控制台并交回人工**：
   ```powershell
   python Start.py
   ```
   命令会以 `pythonw.exe` 后台无黑框拉起 UI 并立刻返回。启动后请明确提示用户在 UI「账号与证书」页**手动配置主账号、智能卡证书与 PIN**。

## 2. 日常查询与触发命令（Pull）

- 查看状态：`python Start.py status --json`
- 环境体检：`python Start.py doctor --json`
- 手动触发单次登录（仅当 `pin_blocked == false`）：`python Start.py login --json`
- 清空回调：`python Start.py set-hooks --clear --json`

## 3. 回调触发时注入的环境变量（Push）

- `EPASS_EVENT`：`handover`（进入 60s 接力窗）/ `fail`（失败）/ `pin_rejected`（PIN 被拒）
- `EPASS_REASON`：具体原因（如 `page_stalled`、`card_not_read`、`cert_not_matched`、`pin_rejected`）
- `EPASS_CDP_PORT`：当前自动化 Edge 的本地 CDP 调试端口（`http://127.0.0.1:<port>`）
- `EPASS_SCREENSHOT`：现场截图路径
- `EPASS_LOG_PATH`：日志路径（`logs/epass.log`）
- `EPASS_STATE_PATH`：持久化状态路径（`logs/state.json`）
- `EPASS_URL`：脱敏后的当前页面 URL

## 4. 故障排查决策表（Troubleshooting）

收到回调或用户反馈异常时，先读取 `EPASS_SCREENSHOT`、`EPASS_LOG_PATH` 尾部 50 行，并运行 `python Start.py doctor --json`，按以下对照表处理：

| 现象 / `EPASS_REASON` | 根因判断 | Agent 应执行的动作 |
| :--- | :--- | :--- |
| `EPASS_URL` 指向 `login.microsoftonline.com` | 本机 `az` 指向国际版云而非中国区云 | 直接执行 `az cloud set --name AzureChinaCloud`，然后可重新触发一次登录 |
| 截图/日志停在 `Loading https://mc.sts.chinacloudapi.cn/...` | 目标机当前网络/内网/专线无法连通 ADFS | 属于网络问题，无需反复重试，直接通知用户检查网络/VPN |
| `page_stalled`（`EPASS_EVENT=handover`） | 微软登录页出现未知提示框（如新版确认/跳过） | 查看 `EPASS_SCREENSHOT`，若确认是无害提示，可在 60s 内通过 `http://127.0.0.1:<EPASS_CDP_PORT>` 接力点掉；若涉及安全拦截则直接通知用户 |
| `no_card` / `card_not_read` | 未插卡或 RDP 智能卡未透传 | 检查 `doctor --json` 的 `readers` 与 `certs`；若确实无卡，通知用户检查插卡或重连 RDP |
| `cert_not_matched` | 已读到证书，但和 `config.json` 匹配词不一致 | 对比 `doctor --json` 中的 `certs` 列表，把实际读到的证书名发给用户，提示其在 UI 更新匹配词 |
| 日志含 `53003` | Azure 条件访问要求已注册/合规设备 | 属于企业合规策略拦截，无法绕过，直接汇报用户 |
| `cdp_not_ready`（退出码 `5`） | Edge 未找到或残留进程/端口异常 | 运行 `doctor --json` 检查 Edge 路径，清理残留自动化 Edge 进程后汇报 |
| `pin_rejected`（退出码 `6`） | 智能卡 PIN 校验被拒，已持久化 24h 冷却 | **严禁重试**！立即通知用户到桌面 UI「账号与证书」页核对并更新 PIN |

## 5. 通知渠道与告警规范（Tunnel / Channel）

1. **自动复用已有通知通道**：如果当前 Agent Harness 已接入任意用户通知渠道/Tunnel（如飞书、企业微信、钉钉、Telegram、Slack、邮件或内置推送工具），按以下分级主动发送通知；若无外部渠道，则在当前会话直接汇报。
2. **告警分级（避免刷屏骚扰）**：
   - **必须立刻通知**：`pin_rejected`（防锁卡熔断）、`53003` 合规拦截、证书过期/不匹配、网络不通 ADFS。
   - **接力失败后通知**：`handover` 无法自动处理或连续失败 ≥ 2 次。
   - **静默不通知**：`code=3`（日常未插卡等待）或单次瞬时波动后已自动登录成功。
3. **标准通知模板**（简明 4 行，若通道支持发图可附带 `EPASS_SCREENSHOT`，**严禁包含 PIN 或原始 token**）：
   ```text
   【ePass 登录告警】
   状态/原因：<EPASS_EVENT> / <一句话中文根因>
   当前读卡与环境：<读卡器/证书摘要或网络状态>
   建议操作：<需要用户做的唯一一步动作，如“请在 UI 更新 PIN”或“请检查 RDP 插卡透传”>
   ```

## 6. 安全与防锁卡硬性红线（必须遵守）

1. **严禁配置、索取、读取或输入 PIN 码**：主账号、证书与 PIN 必须由用户在桌面 UI 中手动录入；Agent 绝对不可操作 `Verify User PIN` 弹窗。
2. **`pin_rejected` 严禁自动重试**：一旦 `EPASS_EVENT=pin_rejected` 或 `pin_blocked=true`，只向用户汇报并提醒在 UI 中更新 PIN，禁止再次调用 `Start.py login`（防锁卡）。
3. **严禁随意修改核心源码**：遇到环境/网络/策略问题优先按第 4 节排查与通知，不要擅自改动 `epass/` 下的防锁卡与 DPAPI 逻辑。
