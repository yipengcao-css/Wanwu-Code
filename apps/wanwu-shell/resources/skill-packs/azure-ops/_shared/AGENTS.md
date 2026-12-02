# _shared helpers（非 Skill）

- `clusters.json` / `tables.json`：集群与表元数据
- `get_kusto_token.py`、`scripts/*.py`：MCP 不可用时的回退
- `mcp.kusto.example.toml`：复制到 `~/.wanwu/mcp.toml`（`npx kusto-mcp`）
- `gen_mcp_servers.cjs`：可选，为旧式多集群 JSON 生成条目（输出勿提交；推荐直接用 example toml + npx）

**kusto-adx** Skill 位于包根目录 `kusto-adx/SKILL.md`，不在 `_shared/` 下。
