import type { WanwuMode } from "@wanwu/config";
import type { Risk, PermissionVerdict } from "../permission.js";
import type { McpListedTool, McpTool } from "./types.js";

/** MCP `tools/list` entry annotations (protocol hints). */
export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export function extractMcpAnnotations(tool: McpTool): McpToolAnnotations | undefined {
  const raw = (tool as McpTool & { annotations?: unknown }).annotations;
  if (!raw || typeof raw !== "object") return undefined;
  const a = raw as Record<string, unknown>;
  const out: McpToolAnnotations = {};
  if (a.readOnlyHint === true) out.readOnlyHint = true;
  if (a.destructiveHint === true) out.destructiveHint = true;
  if (a.idempotentHint === true) out.idempotentHint = true;
  if (a.openWorldHint === true) out.openWorldHint = true;
  return Object.keys(out).length ? out : undefined;
}

export function isMcpQualifiedName(name: string): boolean {
  return name.startsWith("mcp__");
}

/** Read-only MCP may run in Ask/Plan/Verify; unannotated tools are treated as mutating. */
export function isMcpToolReadOnly(meta: McpListedTool | undefined): boolean {
  if (!meta) return false;
  return extractMcpAnnotations(meta)?.readOnlyHint === true;
}

const RESTRICTED_MODES = new Set<WanwuMode>(["ask", "plan", "verify"]);

export function isMcpBlockedInMode(mode: WanwuMode, meta: McpListedTool | undefined): boolean {
  if (!RESTRICTED_MODES.has(mode)) return false;
  return !isMcpToolReadOnly(meta);
}

export function mcpArgsSummary(args: Record<string, unknown>): string {
  try {
    const s = JSON.stringify(args);
    return s.length > 400 ? `${s.slice(0, 397)}…` : s;
  } catch {
    return "{}";
  }
}

export function assessMcpToolCall(
  _qualifiedName: string,
  meta: McpListedTool | undefined,
  mode: import("@wanwu/config").PermissionMode,
): PermissionVerdict {
  const ann = meta ? extractMcpAnnotations(meta) : undefined;
  if (ann?.readOnlyHint === true) {
    return {
      allow: true,
      risk: "low",
      reason: "MCP readOnlyHint",
      requiresPrompt: false,
    };
  }

  const destructive = ann?.destructiveHint === true;
  const unannotated = !ann;
  const risk: Risk = destructive || unannotated ? "high" : "medium";
  const reason = destructive
    ? "destructive MCP tool"
    : unannotated
      ? "unannotated MCP tool (treated as mutating)"
      : "mutating MCP tool";

  if (mode === "accept-all") {
    return { allow: true, risk, reason: `${reason} (accept-all)`, requiresPrompt: false };
  }

  return { allow: false, risk, reason, requiresPrompt: true };
}

export function assessMcpReadResource(uri: string, _mode: import("@wanwu/config").PermissionMode): PermissionVerdict {
  if (!uri.trim()) {
    return { allow: false, risk: "low", reason: "empty resource uri", requiresPrompt: false };
  }
  return { allow: true, risk: "low", reason: "MCP resource read", requiresPrompt: false };
}