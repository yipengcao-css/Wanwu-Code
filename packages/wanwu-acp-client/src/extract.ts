function updateOf(params: unknown): Record<string, unknown> | undefined {
  if (!params || typeof params !== "object") return undefined;
  const update = (params as { update?: unknown }).update;
  return update && typeof update === "object" ? (update as Record<string, unknown>) : undefined;
}

function contentText(update: Record<string, unknown>): string | undefined {
  const content = update.content as Record<string, unknown> | undefined;
  return typeof content?.text === "string" ? content.text : undefined;
}

/** Only assistant answer tokens — never tool dumps or thoughts. */
export function extractText(params: unknown): string | undefined {
  const update = updateOf(params);
  if (update?.sessionUpdate !== "agent_message_chunk") return undefined;
  return contentText(update);
}

export function extractThought(params: unknown): string | undefined {
  const update = updateOf(params);
  if (update?.sessionUpdate !== "agent_thought_chunk") return undefined;
  return contentText(update);
}

/** Turn tool args into a short line a person can approve. */
export function formatPermissionSummary(toolName: string, raw: string, reason?: string): string {
  let body = raw.trim();
  if (body.startsWith("{") || body.startsWith("[")) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const picked = parsed.command ?? parsed.url ?? parsed.path ?? parsed.query ?? parsed.action;
      if (typeof picked === "string" && picked.trim()) body = picked.trim();
    } catch {
      /* keep raw */
    }
  }
  const head =
    toolName === "Bash"
      ? "将运行命令"
      : toolName === "Edit" || toolName === "Write"
        ? "将改文件"
        : toolName === "WebFetch" || toolName === "WebSearch" || toolName === "Browser"
          ? "将访问网络"
          : `将调用 ${toolName}`;
  const lines = [head, body || "(空)"];
  if (reason?.trim()) lines.push(`原因：${reason.trim()}`);
  return lines.join("\n");
}

export function extractTool(
  params: unknown,
): { id?: string; title: string; status: string; detail?: string; subagentId?: string } | undefined {
  const update = updateOf(params);
  if (update?.sessionUpdate !== "tool_call") return undefined;
  const title = update.title;
  const status = update.status;
  const detail = contentText(update);
  const content = update.content as Record<string, unknown> | undefined;
  if (typeof title !== "string" || typeof status !== "string") return undefined;
  const subagentId = typeof content?.subagentId === "string" ? content.subagentId : undefined;
  return {
    id: typeof update.toolCallId === "string" ? update.toolCallId : undefined,
    title,
    status,
    detail:
      typeof detail === "string"
        ? detail.slice(0, title === "DraftEmail" || title === "CreateArtifact" ? 64_000 : 4000)
        : undefined,
    ...(subagentId ? { subagentId } : {}),
  };
}

export function extractWorkflowState(params: unknown): string | undefined {
  const update = updateOf(params);
  if (update?.sessionUpdate !== "workflow_state") return undefined;
  const state = update.workflowState;
  return typeof state === "string" ? state : undefined;
}

export interface ExtractedStep {
  title: string;
  status: "pending" | "in_progress" | "done" | "skipped" | "failed";
}

export function extractSteps(params: unknown): ExtractedStep[] | undefined {
  const update = updateOf(params);
  if (update?.sessionUpdate !== "steps_update") return undefined;
  if (!Array.isArray(update.steps)) return undefined;
  const out: ExtractedStep[] = [];
  for (const s of update.steps) {
    if (!s || typeof s !== "object") continue;
    const rec = s as Record<string, unknown>;
    if (typeof rec.title !== "string" || !rec.title.trim()) continue;
    const st = String(rec.status ?? "pending");
    const status =
      st === "in_progress" || st === "done" || st === "skipped" || st === "failed"
        ? st
        : "pending";
    out.push({ title: rec.title.trim(), status });
  }
  return out;
}

export function extractFocus(params: unknown): string | undefined {
  const update = updateOf(params);
  if (update?.sessionUpdate !== "focus_update") return undefined;
  return typeof update.focus === "string" ? update.focus : undefined;
}

export interface ExtractedArtifact {
  id: string;
  name: string;
  title: string;
  summary: string;
  kind: "plan" | "report" | "rca" | "doc";
  path: string;
  content: string;
  requestFeedback: boolean;
  createdAt: string;
}

export function extractArtifact(params: unknown): ExtractedArtifact | undefined {
  const update = updateOf(params);
  if (update?.sessionUpdate !== "artifact_update") return undefined;
  const art = update.artifact;
  if (!art || typeof art !== "object") return undefined;
  const rec = art as Record<string, unknown>;
  if (typeof rec.title !== "string" || typeof rec.content !== "string") return undefined;
  const k = String(rec.kind ?? "doc");
  const kind = k === "plan" || k === "report" || k === "rca" ? k : "doc";
  return {
    id: typeof rec.id === "string" ? rec.id : `art-${Date.now().toString(36)}`,
    name: typeof rec.name === "string" ? rec.name : "artifact.md",
    title: rec.title,
    summary: typeof rec.summary === "string" ? rec.summary : "",
    kind,
    path: typeof rec.path === "string" ? rec.path : "",
    content: rec.content,
    requestFeedback: rec.requestFeedback === true,
    createdAt: typeof rec.createdAt === "string" ? rec.createdAt : new Date().toISOString(),
  };
}
