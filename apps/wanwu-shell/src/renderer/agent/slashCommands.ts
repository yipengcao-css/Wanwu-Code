import type { WanwuMode } from "../layout/OrbitBar";

export interface SlashCommandDef {
  name: string;
  label: string;
  description: string;
  usage: string;
  action: "compact" | "clear" | "undo" | "prompt";
  mode?: WanwuMode;
  promptTemplate?: (arg: string) => string;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  {
    name: "compact",
    label: "/compact",
    description: "压缩当前会话上下文，折叠早期输出并释放 Token 空间",
    usage: "/compact",
    action: "compact",
  },
  {
    name: "plan",
    label: "/plan",
    description: "切换到 Plan 模式，探索代码并生成可一键审批的执行计划 Artifact",
    usage: "/plan <任务描述>",
    action: "prompt",
    mode: "plan",
    promptTemplate: (arg) =>
      arg
        ? `请先使用只读工具调研相关代码，然后调用 CreateArtifact(kind="plan", requestFeedback=true) 生成清晰的分步实施计划（包含目标、涉及文件、步骤、验证与风险），等待我点击「批准并执行」。\n\n任务：${arg}`
        : "请梳理当前待办任务并调用 CreateArtifact(kind=\"plan\", requestFeedback=true) 生成可执行计划，等待我审批。",
  },
  {
    name: "rca",
    label: "/rca",
    description: "综合内置浏览器工单、附件与 Kusto 日志生成结构化 RCA 根因分析报告",
    usage: "/rca [工单尾号或主题]",
    action: "prompt",
    mode: "agent",
    promptTemplate: (arg) =>
      `请针对${arg ? `「${arg}」` : "当前打开的工单"}进行深度根因分析（RCA）：先读取浏览器工单页面及必要附件，必要时调用原生 kusto-mcp 查询相关日志，最后调用 CreateArtifact(kind="rca") 输出完整的结构化根因分析报告（包含现象摘要、时间线、关键日志证据、根因结论与修复建议）。`,
  },
  {
    name: "mail",
    label: "/mail",
    description: "读取当前工单页面与附件，调用 DraftEmail 生成邮件并自动 mailto 启动",
    usage: "/mail [工单尾号或模板说明]",
    action: "prompt",
    mode: "agent",
    promptTemplate: (arg) =>
      `请读取${arg ? `工单「${arg}」` : "当前内置浏览器工单"}的页面信息（含必要附件内容），分析核心技术问题后调用 DraftEmail 生成规范邮件草稿（严禁写入“本案例有附件注意查看”或“OrgId:xxxxx”等系统模板字样）。`,
  },
  {
    name: "kusto",
    label: "/kusto",
    description: "检查 Azure CLI 登录并调用原生 Kusto MCP 查询日志",
    usage: "/kusto <查询目标或 KQL 意图>",
    action: "prompt",
    mode: "agent",
    promptTemplate: (arg) =>
      arg
        ? `请使用原生 kusto-mcp 工具（先 check-auth / list-clusters，再 initialize-connection 与 execute-query，务必带时间范围和 take 限制）完成以下查询：\n${arg}`
        : "请调用 mcp__kusto-mcp__check-auth 检查当前 Azure CLI 登录与云环境，并列出可用的内置 Kusto 集群。",
  },
  {
    name: "verify",
    label: "/verify",
    description: "切换到 Verify 模式运行隔离检查（typecheck / test / lint）与独立评审",
    usage: "/verify",
    action: "prompt",
    mode: "verify",
    promptTemplate: (arg) =>
      arg
        ? `请运行隔离 Verify（typecheck / test / lint）并重点验证：${arg}`
        : "请运行隔离 Verify（typecheck / test / lint）并对本轮变更做独立评审。",
  },
  {
    name: "undo",
    label: "/undo",
    description: "回滚上一轮 Agent 对工作区文件的修改（检查点恢复）",
    usage: "/undo",
    action: "undo",
  },
  {
    name: "clear",
    label: "/clear",
    description: "开启独立新会话并重置工作区绑定",
    usage: "/clear",
    action: "clear",
  },
];

/** Match `/` slash-command prefix when typing at the start of the composer. */
export function matchSlashQuery(text: string, cursor: number): SlashCommandDef[] {
  const before = text.slice(0, cursor);
  const m = before.match(/^\/([a-zA-Z0-9_-]*)$/);
  if (!m) return [];
  const q = (m[1] ?? "").toLowerCase();
  return SLASH_COMMANDS.filter(
    (c) => !q || c.name.startsWith(q) || c.description.toLowerCase().includes(q),
  );
}

export function parseSlashSubmission(
  text: string,
): { cmd: SlashCommandDef; arg: string } | null {
  const trimmed = text.trim();
  const m = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const name = (m[1] ?? "").toLowerCase();
  const cmd = SLASH_COMMANDS.find((c) => c.name === name);
  if (!cmd) return null;
  return { cmd, arg: (m[2] ?? "").trim() };
}
