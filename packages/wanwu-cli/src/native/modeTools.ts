import type { WanwuMode } from "@wanwu/config";
import type { ToolSpec } from "@wanwu/providers";
import type { McpListedTool } from "../mcp/types.js";
import { isMcpBlockedInMode, isMcpQualifiedName } from "../mcp/policy.js";

/** Write / spawn-write tools. Hidden from the model in Ask/Plan/Verify (Cursor-style). */
export const WRITE_TOOLS = new Set(["Edit", "Write", "Task"]);

export type McpToolLookup = (qualifiedName: string) => McpListedTool | undefined;

/**
 * Tools the model must not see (and dispatch must reject) per mode.
 * Ask also hides Bash so Q&A cannot run a shell; Plan keeps read-only Bash.
 * Debug keeps Edit/Write/Bash for instrumentation but hides Task (no nested agents).
 * The Debug tool is only visible in debug mode.
 */
export function hiddenToolsForMode(mode: WanwuMode): ReadonlySet<string> {
  switch (mode) {
    case "ask":
      return new Set(["Edit", "Write", "Task", "Bash", "Debug"]);
    case "plan":
    case "verify":
      return new Set(["Edit", "Write", "Task", "Debug"]);
    case "debug":
      return new Set(["Task"]);
    default:
      return new Set(["Debug"]);
  }
}

export function isToolAllowedInMode(
  mode: WanwuMode,
  name: string,
  mcpLookup?: McpToolLookup,
): boolean {
  if (hiddenToolsForMode(mode).has(name)) return false;
  if (name === "McpReadResource") return true;
  if (!isMcpQualifiedName(name)) return true;
  const meta = mcpLookup?.(name);
  if (!mcpLookup) {
    // No registry: hide mutating MCP in restricted modes (conservative).
    if (mode === "ask" || mode === "plan" || mode === "verify") return false;
    return true;
  }
  return !isMcpBlockedInMode(mode, meta);
}

/** Filter OpenAI-compat tool specs so the model cannot even propose blocked tools. */
export function toolsForMode(
  mode: WanwuMode,
  specs: ToolSpec[],
  mcpLookup?: McpToolLookup,
): ToolSpec[] {
  return specs.filter((s) => isToolAllowedInMode(mode, s.name, mcpLookup));
}