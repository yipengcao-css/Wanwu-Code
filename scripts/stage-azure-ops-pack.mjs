#!/usr/bin/env node
/**
 * Build a clean Azure ops skill pack under apps/wanwu-shell/resources/skill-packs/azure-ops
 */
import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const dest = join(repo, "apps/wanwu-shell/resources/skill-packs/azure-ops");
const PACK_REVISION = "3";
const defaultZips = [
  join(process.env.HOME ?? "/tmp", ".cursor/projects/agent-repos-wanwu-code/uploads/wanwu-skills-pack_ac22.zip"),
  join(process.env.HOME ?? "/tmp", ".cursor/projects/agent-repos-wanwu-code/uploads/wanwu-skills-pack_8bc4.zip"),
];
const zipPath =
  process.env.WANWU_AZURE_PACK_ZIP?.trim() || defaultZips.find((p) => existsSync(p)) || defaultZips[0];

function scrubPaths(text) {
  let out = text;
  out = out.replace(/skills\/_shared/g, "$WANWU_SKILLS_ROOT/_shared");
  out = out.replace(/skills\\_shared/g, "$WANWU_SKILLS_ROOT\\_shared");
  out = out.replace(/\.\.\/_shared\//g, "$WANWU_SKILLS_ROOT/_shared/");
  out = out.replace(/Read\s+\.\.\/_shared\//gi, "Read $WANWU_SKILLS_ROOT/_shared/");
  out = out.replace(/C:\\Users\\cao\.yipeng[^\s`"']*/gi, "$WANWU_SKILLS_ROOT");
  out = out.replace(/C:\/Users\/cao\.yipeng[^\s`"']*/gi, "$WANWU_SKILLS_ROOT");
  out = out.replace(/file:\/\/\/C:\/Users\/cao\.yipeng[^\s"']*/gi, "");
  out = out.replace(
    /\$WANWU_SKILLS_ROOT\/_shared\/mcp\.servers\.generated\.json/g,
    "~/.wanwu/mcp.toml（模板见 $WANWU_SKILLS_ROOT/_shared/mcp.kusto.example.toml）",
  );
  out = out.replace(
    /`[^`]*mcp\.servers\.generated\.json[^`]*`/g,
    "`~/.wanwu/mcp.toml`（由 `_shared/mcp.kusto.example.toml` 复制，使用 `npx kusto-mcp`）",
  );
  return out;
}

function shouldSkip(name) {
  return (
    name === "__pycache__" ||
    name === ".wanwu" ||
    name === ".agents" ||
    name === "frontend-design-3" ||
    name === "mcp.servers.generated.json" ||
    name === "verify-server.mjs" ||
    name.startsWith(".")
  );
}

function copyTree(src, dst, opts = { rewrite: true }) {
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(src)) {
    if (shouldSkip(name)) continue;
    const from = join(src, name);
    const to = join(dst, name);
    const st = statSync(from);
    if (st.isDirectory()) {
      if (name === "kusto-adx") continue;
      copyTree(from, to, opts);
      continue;
    }
    if (opts.rewrite && /\.(md|mdx|py|ps1|mjs|cjs|json|kql)$/i.test(name)) {
      writeFileSync(to, scrubPaths(readFileSync(from, "utf8")), "utf8");
    } else {
      cpSync(from, to);
    }
  }
}

function normalizeAzureCn(srcRoot, destRoot, folder, outName, instructionFile) {
  const src = join(srcRoot, folder);
  if (!existsSync(src)) return;
  const out = join(destRoot, outName);
  mkdirSync(out, { recursive: true });
  const instr = join(src, instructionFile);
  const skillMd = join(src, "SKILL.md");
  let skillBody = "";
  if (existsSync(skillMd)) skillBody = readFileSync(skillMd, "utf8");
  else if (existsSync(instr)) {
    const raw = readFileSync(instr, "utf8");
    skillBody = `---\nname: ${outName}\ndescription: "Azure China ${outName} operations"\n---\n\n${raw}`;
  }
  if (skillBody) writeFileSync(join(out, "SKILL.md"), scrubPaths(skillBody), "utf8");
  for (const name of readdirSync(src)) {
    if (name === "SKILL.md" || name === instructionFile || name === "instructions.md") continue;
    if (shouldSkip(name)) continue;
    const from = join(src, name);
    const to = join(out, name);
    const st = statSync(from);
    if (st.isDirectory()) copyTree(from, to);
    else if (/\.(md|py|ps1)$/i.test(name)) writeFileSync(to, scrubPaths(readFileSync(from, "utf8")), "utf8");
    else cpSync(from, to);
  }
}

const KUSTO_ADX_SKILL = `---
name: kusto-adx
description: 查询/探测 21Vianet 中国区 Azure Data Explorer (ADX / Kusto) 集群：先读共享集群清单确认 cluster + database，优先走 kusto-mcp MCP（~/.wanwu/mcp.toml），不可用时用 _shared 脚本回退。
---

# kusto-adx

本技能不含集群清单。**唯一事实来源**：\`$WANWU_SKILLS_ROOT/_shared/\`（Wanwu Shell 会自动设置 \`WANWU_SKILLS_ROOT\`）。

## 共享资产

| 路径 | 用途 |
|------|------|
| \`$WANWU_SKILLS_ROOT/_shared/clusters.json\` | 集群 URL + 默认库 |
| \`$WANWU_SKILLS_ROOT/_shared/get_kusto_token.py\` | az token 预检 |
| \`$WANWU_SKILLS_ROOT/_shared/scripts/query-adx.py\` | 单次 KQL（MCP 回退） |
| \`$WANWU_SKILLS_ROOT/_shared/scripts/kusto_probe.py\` | 批量探测 |
| \`$WANWU_SKILLS_ROOT/_shared/mcp.kusto.example.toml\` | 复制为 \`~/.wanwu/mcp.toml\`（\`npx kusto-mcp\`） |

## 使用顺序

1. **读清单**：用 Read 读取 \`$WANWU_SKILLS_ROOT/_shared/clusters.json\`（可用环境变量展开后的绝对路径）。从 URL 主机名首段得到 MCP 短名，例如 \`mabprodmcadx\`。
2. **首选 MCP**：在 \`~/.wanwu/mcp.toml\` 配置 \`kusto-mcp\`（模板见上）。工具名形如 \`kusto-mcp__execute-query\` 或按你注册的 server 名。
3. **脚本回退**（先 \`az login\` 且 \`az cloud set --name AzureChinaCloud\`）：

\`\`\`powershell
python $env:WANWU_SKILLS_ROOT\\_shared\\get_kusto_token.py https://mabprodmcadx.chinaeast2.kusto.chinacloudapi.cn
python $env:WANWU_SKILLS_ROOT\\_shared\\scripts\\query-adx.py https://mabprodmcadx.chinaeast2.kusto.chinacloudapi.cn MABKustoProd ".show tables"
python $env:WANWU_SKILLS_ROOT\\_shared\\scripts\\kusto_probe.py --mgmt
\`\`\`

## 结果判定

| 现象 | 含义 |
| --- | --- |
| HTTP 200 | 认证 + 授权通过 |
| HTTP 401 | token 无效 → 让用户 \`az login\`（AzureChinaCloud） |
| HTTP 403 | 无库权限 → 换库或申请权限 |
| mgmt 200 且 Rows 空 | 无可见库 |

## 硬性约束

- 不打印 token；集群/库名只来自 \`clusters.json\`。
- 查询默认加时间范围，避免全表扫描。
`;

function patchGenMcpServers(destShared) {
  const file = join(destShared, "gen_mcp_servers.cjs");
  if (!existsSync(file)) return;
  let body = readFileSync(file, "utf8");
  body = body.replace(
    /const KUSTO_MCP_INDEX[\s\S]*?;/,
    "// kusto-mcp via npx (portable); optional local install: npm i -g kusto-mcp",
  );
  body = body.replace(
    /servers\["kusto-" \+ short\] = \{[\s\S]*?\};/,
    `servers["kusto-" + short] = {
    command: "npx",
    args: ["-y", "kusto-mcp"],
    env,
  };`,
  );
  body = scrubPaths(body);
  writeFileSync(file, body, "utf8");
}

function patchVerifyKustoMcp(destShared) {
  const file = join(destShared, "verify-kusto-mcp.mjs");
  if (!existsSync(file)) return;
  writeFileSync(
    file,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const clustersPath = join(here, "clusters.json");
const clusters = JSON.parse(readFileSync(clustersPath, "utf8"));
console.log("clusters.json entries:", clusters.length);
if (process.argv.includes("--list")) {
  for (const c of clusters.slice(0, 5)) console.log(c.KUSTO_CLUSTER_URL);
}
`,
    "utf8",
  );
}

function patchSharedAgents(destShared) {
  const file = join(destShared, "AGENTS.md");
  if (!existsSync(file)) return;
  writeFileSync(
    file,
    `# _shared helpers（非 Skill）

- \`clusters.json\` / \`tables.json\`：集群与表元数据
- \`get_kusto_token.py\`、\`scripts/*.py\`：MCP 不可用时的回退
- \`mcp.kusto.example.toml\`：复制到 \`~/.wanwu/mcp.toml\`（\`npx kusto-mcp\`）
- \`gen_mcp_servers.cjs\`：可选，为旧式多集群 JSON 生成条目（输出勿提交；推荐直接用 example toml + npx）

**kusto-adx** Skill 位于包根目录 \`kusto-adx/SKILL.md\`，不在 \`_shared/\` 下。
`,
    "utf8",
  );
}

function main() {
  if (!existsSync(zipPath)) {
    console.error(`missing pack zip: ${zipPath}`);
    process.exit(1);
  }
  const staging = join(repo, ".tmp-azure-pack");
  rmSync(staging, { recursive: true, force: true });
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  execSync(`unzip -q ${JSON.stringify(zipPath)} -d ${JSON.stringify(staging)}`, { stdio: "inherit" });

  const root = join(staging, "skills - Copy");
  const skillsSrc = join(root, "skills");
  if (!existsSync(skillsSrc)) {
    console.error("zip missing skills - Copy/skills/");
    process.exit(1);
  }

  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(skillsSrc)) {
    if (shouldSkip(name)) continue;
    if (name === "_shared") {
      const sharedDst = join(dest, "_shared");
      copyTree(join(skillsSrc, "_shared"), sharedDst);
      rmSync(join(sharedDst, ".agents"), { recursive: true, force: true });
      rmSync(join(sharedDst, ".wanwu"), { recursive: true, force: true });
      rmSync(join(sharedDst, "kusto-adx"), { recursive: true, force: true });
      patchGenMcpServers(sharedDst);
      patchVerifyKustoMcp(sharedDst);
      patchSharedAgents(sharedDst);
      continue;
    }
    const from = join(skillsSrc, name);
    if (!statSync(from).isDirectory()) continue;
    copyTree(from, join(dest, name));
  }

  mkdirSync(join(dest, "kusto-adx"), { recursive: true });
  writeFileSync(join(dest, "kusto-adx", "SKILL.md"), KUSTO_ADX_SKILL, "utf8");

  normalizeAzureCn(root, dest, "Azure_CN_AzCopy_Skill", "azure-cn-azcopy", "instruction.md");
  normalizeAzureCn(root, dest, "Azure_CN_keyvault_Skill", "azure-cn-keyvault", "instruction.md");
  normalizeAzureCn(root, dest, "Azure_CN_Network_Skill", "azure-cn-network", "instruction.md");
  normalizeAzureCn(root, dest, "Azure_CN_PaaS_Skill", "azure-cn-paas", "instructions.md");
  normalizeAzureCn(root, dest, "Azure_CN_VM_Skill", "azure-cn-vm", "instruction.md");

  const mcpExample = `[mcp.servers.kusto-mcp]
command = "npx"
args = ["-y", "kusto-mcp"]
env = { KUSTO_AUTH_METHOD = "azure-cli" }

# Copy this file to ~/.wanwu/mcp.toml. Per-query cluster URLs come from
# $WANWU_SKILLS_ROOT/_shared/clusters.json (initialize in skill steps).
`;
  writeFileSync(join(dest, "_shared", "mcp.kusto.example.toml"), mcpExample, "utf8");
  writeFileSync(join(dest, ".pack-revision"), `${PACK_REVISION}\n`, "utf8");
  writeFileSync(
    join(dest, "README.md"),
    `# Azure ops skill pack (Wanwu)

Revision **${PACK_REVISION}**. Installed to \`~/.wanwu/skill-packs/azure-ops/\` (refreshed when bundled revision is newer).

- \`WANWU_SKILLS_ROOT\` → this folder
- Skill **kusto-adx** at \`kusto-adx/SKILL.md\`
- Helpers: \`$WANWU_SKILLS_ROOT/_shared/\`
`,
    "utf8",
  );

  rmSync(staging, { recursive: true, force: true });
  const skills = readdirSync(dest).filter((n) => existsSync(join(dest, n, "SKILL.md")));
  console.log(`OK: staged azure-ops pack → ${dest} (${skills.length} skills, rev ${PACK_REVISION})`);
  if (!existsSync(join(dest, "kusto-adx", "SKILL.md"))) {
    console.error("missing kusto-adx at pack root");
    process.exit(1);
  }
}

main();