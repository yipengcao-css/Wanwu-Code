---
name: kusto-adx
description: 查询/探测 21Vianet 中国区 Azure Data Explorer (ADX / Kusto) 集群：先读共享集群清单确认 cluster + database，优先走 kusto-mcp MCP（~/.wanwu/mcp.toml），不可用时用 _shared 脚本回退。
---

# kusto-adx

本技能不含集群清单。**唯一事实来源**：`$WANWU_SKILLS_ROOT/_shared/`（Wanwu Shell 会自动设置 `WANWU_SKILLS_ROOT`）。

## 共享资产

| 路径 | 用途 |
|------|------|
| `$WANWU_SKILLS_ROOT/_shared/clusters.json` | 集群 URL + 默认库 |
| `$WANWU_SKILLS_ROOT/_shared/get_kusto_token.py` | az token 预检 |
| `$WANWU_SKILLS_ROOT/_shared/scripts/query-adx.py` | 单次 KQL（MCP 回退） |
| `$WANWU_SKILLS_ROOT/_shared/scripts/kusto_probe.py` | 批量探测 |
| `$WANWU_SKILLS_ROOT/_shared/mcp.kusto.example.toml` | 复制为 `~/.wanwu/mcp.toml`（`npx kusto-mcp`） |

## 使用顺序

1. **读清单**：用 Read 读取 `$WANWU_SKILLS_ROOT/_shared/clusters.json`（可用环境变量展开后的绝对路径）。从 URL 主机名首段得到 MCP 短名，例如 `mabprodmcadx`。
2. **首选 MCP**：在 `~/.wanwu/mcp.toml` 配置 `kusto-mcp`（模板见上）。工具名形如 `kusto-mcp__execute-query` 或按你注册的 server 名。
3. **脚本回退**（先 `az login` 且 `az cloud set --name AzureChinaCloud`）：

```powershell
python $env:WANWU_SKILLS_ROOT\_shared\get_kusto_token.py https://mabprodmcadx.chinaeast2.kusto.chinacloudapi.cn
python $env:WANWU_SKILLS_ROOT\_shared\scripts\query-adx.py https://mabprodmcadx.chinaeast2.kusto.chinacloudapi.cn MABKustoProd ".show tables"
python $env:WANWU_SKILLS_ROOT\_shared\scripts\kusto_probe.py --mgmt
```

## 结果判定

| 现象 | 含义 |
| --- | --- |
| HTTP 200 | 认证 + 授权通过 |
| HTTP 401 | token 无效 → 让用户 `az login`（AzureChinaCloud） |
| HTTP 403 | 无库权限 → 换库或申请权限 |
| mgmt 200 且 Rows 空 | 无可见库 |

## 硬性约束

- 不打印 token；集群/库名只来自 `clusters.json`。
- 查询默认加时间范围，避免全表扫描。
