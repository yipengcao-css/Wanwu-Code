import { sessionUpdate } from "./jsonRpcStdio.js";
import type { ToolResult } from "./tools.js";

export type StepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface LiveStepItem {
  title: string;
  status: StepStatus;
}

const VALID_STATUS = new Set<StepStatus>(["pending", "in_progress", "done", "skipped", "failed"]);

function normalizeStatus(raw: unknown): StepStatus {
  const s = String(raw ?? "pending").trim().toLowerCase();
  if (s === "completed") return "done";
  return VALID_STATUS.has(s as StepStatus) ? (s as StepStatus) : "pending";
}

function statusIcon(status: StepStatus): string {
  switch (status) {
    case "done":
      return "✓";
    case "in_progress":
      return "◐";
    case "failed":
      return "✕";
    case "skipped":
      return "−";
    default:
      return "○";
  }
}

export function normalizeSteps(raw: unknown): LiveStepItem[] {
  if (!Array.isArray(raw)) return [];
  const out: LiveStepItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const title = String(rec.title ?? rec.content ?? "").trim().slice(0, 120);
    if (!title) continue;
    out.push({ title, status: normalizeStatus(rec.status) });
    if (out.length >= 12) break;
  }
  return out;
}

export function toolUpdateSteps(sessionId: string, rawSteps: unknown): ToolResult {
  const steps = normalizeSteps(rawSteps);
  if (!steps.length) {
    return { ok: false, title: "UpdateSteps", text: "steps must be a non-empty array of { title, status }" };
  }
  sessionUpdate(sessionId, {
    sessionUpdate: "steps_update",
    steps,
  });
  const doneCount = steps.filter((s) => s.status === "done").length;
  const active = steps.find((s) => s.status === "in_progress");
  const lines = [
    `${doneCount}/${steps.length} done${active ? ` · 当前：${active.title}` : ""}`,
    ...steps.map((s) => `${statusIcon(s.status)} ${s.title}`),
  ];
  return {
    ok: true,
    title: "UpdateSteps",
    text: lines.join("\n"),
  };
}

export function toolUpdateFocus(sessionId: string, rawFocus: unknown): ToolResult {
  const focus = String(rawFocus ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!focus) {
    return { ok: false, title: "UpdateFocus", text: "focus must be a non-empty string" };
  }
  sessionUpdate(sessionId, {
    sessionUpdate: "focus_update",
    focus,
  });
  return {
    ok: true,
    title: "UpdateFocus",
    text: focus,
  };
}
