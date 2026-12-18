# ePass Azure 自动登录工具

用于 Windows（RDP 透传 ePass2003 智能卡）下自动完成 `az login` 并保持 Token 有效。

---

## 快速上手（3 步）

### 1. 安装依赖（仅 2 个）
```powershell
pip install -r requirements.txt
```
> 直接复用系统自带的 Microsoft Edge，**无需**执行 `playwright install`。  
> 如需失败时自动截屏，可额外安装 `pip install Pillow`（不装也能正常运行）。

### 2. 启动控制台
- **推荐**：直接双击 **`Start.pyw`**（无黑框，关闭窗口自动缩到右下角托盘）
- **命令行**：运行 `python Start.py`（后台启动后终端立刻释放，可直接关掉）

### 3. 配置账号与开机自启
1. 在界面的 **「账号与证书」** 页填入主账号，点击「添加证书」下拉选择已自动识别的智能卡并录入 PIN。
2. 点击顶部 **「计划任务」** 按钮，即可一键注册开机无黑框自启。

---

## 给本地 AI Agent 的一键接管指南

如果你正在作为本地 AI Agent（如 OpenClaw / Claude Code / Codex / Antigravity / Cursor 等）协助用户部署本项目，收到类似 **“阅读 README，安装 skill、配置回调并启动程序”** 的指令时，请严格按以下 4 步执行：

1. **检查并安装依赖**：运行 `python Start.py doctor --json` 检查 `dependencies`；若缺失 `playwright` 或 `pywinauto`，执行 `pip install -r requirements.txt`（无需执行 `playwright install`）。
2. **安装 Skill**：将本目录下的 `agent/SKILL.md` 安装到你自身 Harness 的 skills 目录中（建议目录名 `epass-login-ops/SKILL.md`），并阅读遵守其中的安全红线。
3. **自动配置回调命令**：根据你自身所处的 Harness 命令行格式，使用 `set-hooks` 写入回调（详见 `agent/SKILL.md` 中的各 Harness 模板）：
   ```powershell
   python Start.py set-hooks --on-fallback "<你的遇阻接力命令>" --on-fail "<你的失败通知命令>" --json
   ```
   > 回调只会在遇阻（`EPASS_EVENT=handover`）或失败（`EPASS_EVENT=fail/pin_rejected`）时异步触发，**不会影响现有 UI，也不会修改账号/证书/PIN**。
4. **启动程序并交回用户**：运行 `python Start.py`（自动以 `pythonw.exe` 后台无黑框拉起桌面控制台并立即返回），然后提示用户：**“程序已启动，请在桌面窗口「账号与证书」页手动配置主账号、智能卡证书与 PIN，并按需点击「计划任务」开启开机自启。”**
   - **严禁**尝试自动填写、猜测或索要用户的智能卡 PIN。

---

## 工作机制（简明说明）

- **没插卡不打扰**：启动浏览器前会先检查本机证书库；没插卡或不是已配置的卡就直接安静等待，不乱弹窗口。
- **自动续期 + 插卡即登**：根据 Token 过期时间提前 10 分钟自动刷新；插入智能卡或 RDP 重连解锁时立刻唤醒检查。
- **无遮挡 + 多级兜底**：优先 Edge 策略自动选证 + UIA 原生协议（被其他窗口盖住也能操作）；网页卡住时默认保留 60 秒窗口方便人工或 Agent 接力。
- **严格防锁卡**：PIN 经 Windows DPAPI 加密绑定当前系统用户，不存明文；一旦 PIN 被拒立即停止并冷却 24 小时（重启不失效），在界面改对 PIN 后自动解除冷却。

---

## 常用命令行

| 命令 | 作用 |
| :--- | :--- |
| 双击 `Start.pyw` | 无黑框打开桌面控制台与托盘 |
| `python Start.py` | 后台无黑框启动控制台（终端自动释放） |
| `python Start.py login [--json]` | 手动执行一次登录 |
| `python Start.py status [--json]` | 查看 Token 剩余时间、读卡与冷却状态 |
| `python Start.py doctor [--json]` | 一键体检环境与证书匹配情况 |
| `python Start.py set-hooks ...` | 配置遇阻/失败外部回调（`--on-fallback` / `--on-fail` / `--clear`） |
| `python Start.py install-task` | 注册开机自启计划任务（`uninstall-task` 卸载） |

---

## 目录说明

- `Start.pyw` — 双击无黑框启动入口
- `Start.py` — 命令行统一入口
- `epass/` — 核心程序模块
- `agent/SKILL.md` — 跨 Harness 通用的本地 Agent 接入与运维 Skill
- `config.example.json` — 配置示例（首次保存后自动生成 `config.json`）
- `requirements.txt` — 依赖清单
- `logs/` — 运行后自动生成，存放日志（`epass.log`）、冷却状态与失败截图
