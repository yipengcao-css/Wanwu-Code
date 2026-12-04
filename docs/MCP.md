# MCP 工具面（Wanwu-native）

Wanwu 通过 **Model Context Protocol（stdio JSON-RPC）** 接入外部工具。本产品不是 Anthropic/OpenAI 官方发行；MCP 仅为开放协议桥接。

## 配置

**合并** 用户级与工作区级配置（同名 server 以工作区为准）：

1. `~/.wanwu/mcp.toml`
2. `~/.wanwu/mcp.json`
3. `~/.wanwu/mcp.d/*.toml` / `*.json`（按文件名排序，依次合并）
4. 工作区第一个存在的文件（**first-wins 选文件**；其内容与用户级合并，同名覆盖）：
   - `<cwd>/.wanwu/mcp.toml`
   - `<cwd>/.wanwu/mcp.json`
   - `<cwd>/.mcp.json`（Cursor 风格）

Azure Kusto 示例：复制 skill 包内 `mcp.kusto.example.toml` → `~/.wanwu/mcp.toml`（`npx kusto-mcp`）。无需把 MCP 仅放在工作区。

### TOML

```toml
[mcp.servers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "."]
```

### JSON

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}
```

`env` 可选：在 server 子进程环境中注入额外变量（密钥仍应来自本机环境 / `credentials.env`，勿写入仓库）。

### HTTP / SSE

`url` 存在时走 Streamable HTTP（JSON-RPC POST；响应可以是 JSON 或 SSE `data:`）。不要同时依赖本机 `command`。

```json
{
  "mcpServers": {
    "remote": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "X-Title": "wanwu" },
      "oauth": {
        "authorization_url": "https://example.com/oauth/authorize",
        "token_url": "https://example.com/oauth/token",
        "client_id": "wanwu",
        "client_secret_env": "WANWU_MCP_REMOTE_SECRET"
      }
    }
  }
}
```

登录（本机 `127.0.0.1` 随机端口回调，token 写 `~/.wanwu/mcp-oauth/<name>.json`，权限 0600）：

```bash
wanwu mcp-config login remote
```

`client_secret` 只从环境变量读，禁止写入仓库。

## 工具命名

暴露给 LLM 的工具名为：

```text
mcp__<server>__<tool>
```

示例：`mcp__filesystem__read_file`。

## Resources

MCP `resources/list` / `resources/read` 已接入：

- 启动 server 时列出资源，写入系统提示（最多 20 条）
- LLM 可调用 `McpReadResource`（参数 `uri`）读取内容
- server 不支持 resources 时静默跳过（空列表）

## 运行时

- `wanwu-native` ACP 在 `initialize` / 首次 LLM 回合时懒加载 MCP servers
- 工具调用走 `dispatchTool`，与内建工具一样经过 **PreToolUse / PostToolUse** hooks（附加层，不是唯一安全网）
- **Mode 门控**：Ask/Plan/Verify 中，未标注或变异类 `mcp__*` 不会出现在工具列表，调度也会被拒绝；带 MCP `readOnlyHint`（或等价 annotations）的只读工具可保留（类似只读 Bash）
- **权限弹窗**：变异、未标注或 `destructiveHint` 的 MCP 与 Bash/Edit 一样走 ACP `session/request_permission`（允许一次 / 本会话允许 / 拒绝），并支持 session 缓存与 `.wanwu/permissions.toml` 规则（例如 `pattern = "mcp__kusto*__execute-query"`）
- `McpReadResource` 视为只读资源读取，在受限 Mode 仍可用
- `wanwu doctor` / `wanwu inspect` 会报告配置路径与 server 列表（不会自动拉起进程做健康检查）

## 安全

任意 MCP server ≈ **用户级 RCE**。请：

- 只启用信任的 command
- 依赖 **Mode + ACP 权限 + `.wanwu/permissions.toml`** 作为默认门禁；可选用 `.wanwu/hooks.toml` PreToolUse 做额外策略
- Server 应尽量为工具标注 `readOnlyHint` / `destructiveHint`，未标注工具在 Ask/Plan/Verify 会被保守拦截
- 勿把 API 密钥写进 mcp 配置文件后提交到 git

## 验证

```bash
# 单元：fake stdio server
pnpm --filter @wanwu/cli exec vitest run src/mcp

# 手工：配置后 wanwu inspect | jq .mcpServers
wanwu doctor
```
