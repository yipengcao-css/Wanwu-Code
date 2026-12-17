import type { PermissionMode } from "@wanwu/config";
import { assessBash, assessToolCall, type PermissionVerdict } from "../permission.js";
import { assessMcpReadResource, assessMcpToolCall } from "../mcp/policy.js";
import { peekMcpRegistry } from "../mcp/registry.js";
import { loadPermissionsFile, matchPermissionRule } from "../permissionsFile.js";
import { runHooks } from "../hooks.js";
import { send } from "./jsonRpcStdio.js";

type PermissionOptionId = "allow-once" | "allow-session" | "deny";

type PendingPermission = {
  resolve: (optionId: PermissionOptionId) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

const pending = new Map<number, PendingPermission>();
let nextRequestId = 1_000_000;

/** Accept hyphen or underscore ids from older Shell builds (`allow_once`). */
export function normalizePermissionOptionId(optionId: string): PermissionOptionId {
  const id = optionId.trim().replace(/_/g, "-").toLowerCase();
  if (id === "allow-once" || id === "allow-session" || id === "deny") return id;
  return "deny";
}

/** Called by acpServer when the client responds to session/request_permission. */
export function resolvePermissionRequest(
  id: number,
  optionId: string,
): boolean {
  const p = pending.get(id);
  if (!p) return false;
  pending.delete(id);
  clearTimeout(p.timer);
  p.resolve(normalizePermissionOptionId(optionId));
  return true;
}

function requestPermission(
  toolName: string,
  summary: string,
  verdict: PermissionVerdict,
  timeoutMs = 120_000,
  signal?: AbortSignal,
): Promise<PermissionOptionId> {
  if (signal?.aborted) {
    return Promise.reject(new Error("aborted"));
  }
  if (process.env.WANWU_ACP_STDIO !== "1") {
    return Promise.reject(
      new Error(
        "需要确认网络/工具权限，但当前进程没有 ACP 权限弹窗。请将 permission_mode 设为 accept-edits 或 accept-all，或在 .wanwu/permissions.toml 写入 allow 规则",
      ),
    );
  }
  const id = ++nextRequestId;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("permission request timed out"));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.set(id, {
      resolve: (opt) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(opt);
      },
      reject: (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
      timer,
    });
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        toolCall: { title: toolName, rawInput: summary },
        verdict: { risk: verdict.risk, reason: verdict.reason },
        options: [
          { id: "allow-once", label: "允许一次" },
          { id: "allow-session", label: "本会话允许" },
          { id: "deny", label: "拒绝" },
        ],
      },
    });
  });
}

export interface GateResult {
  allow: boolean;
  text?: string;
}

/** Session-scoped allow cache for "本会话允许" (allow-session). */
const sessionAllows = new Map<string, Set<string>>();

function bashPrefix(input: string): string {
  return input.trim().split(/\s+/).slice(0, 2).join(" ");
}

/** Record an allow-session choice (called after the user picks it). */
export function noteSessionAllow(sessionId: string, toolName: string, input: string): void {
  const set = sessionAllows.get(sessionId) ?? new Set<string>();
  set.add(`${toolName} ${input}`);
  if (toolName === "Bash") set.add(`Bash-prefix ${bashPrefix(input)}`);
  sessionAllows.set(sessionId, set);
}

export function clearSessionPermissions(sessionId: string): void {
  sessionAllows.delete(sessionId);
}

function hasSessionAllow(sessionId: string | undefined, toolName: string, input: string): boolean {
  if (!sessionId) return false;
  const set = sessionAllows.get(sessionId);
  if (!set) return false;
  if (set.has(`${toolName} ${input}`)) return true;
  if (toolName === "Bash" && set.has(`Bash-prefix ${bashPrefix(input)}`)) return true;
  return false;
}

/**
 * Enforce permission policy for a tool call.
 * - deny-first rules still block outright
 * - requiresPrompt → ACP session/request_permission round-trip
 * - accept-edits / accept-all auto-allow per existing policy
 */
export async function gateToolCall(
  toolName: string,
  input: string,
  permissionMode: PermissionMode,
  workspaceRoot?: string,
  sessionId?: string,
  signal?: AbortSignal,
): Promise<GateResult> {
  const hookCtx = { toolName, toolArgs: input, sessionId };
  const approved = (choice: string): GateResult => {
    if (workspaceRoot) {
      runHooks(workspaceRoot, "ToolCallApproved", { ...hookCtx, permissionChoice: choice });
    }
    return { allow: true };
  };
  const denied = (reason: string): GateResult => {
    if (workspaceRoot) {
      runHooks(workspaceRoot, "ToolCallDenied", { ...hookCtx, denyReason: reason });
    }
    return { allow: false, text: reason };
  };

  let verdict: PermissionVerdict;
  if (toolName === "Bash") {
    verdict = assessBash(input, permissionMode);
  } else if (toolName === "McpReadResource") {
    verdict = assessMcpReadResource(input, permissionMode);
  } else if (toolName.startsWith("mcp__")) {
    const meta = workspaceRoot ? peekMcpRegistry(workspaceRoot)?.getTool(toolName) : undefined;
    verdict = assessMcpToolCall(toolName, meta, permissionMode);
  } else {
    verdict = assessToolCall(toolName, input, permissionMode);
  }

  // Hard built-in DENY patterns (rm -rf /, ~/.ssh, pipe-to-shell, etc.) cannot be bypassed by workspace rules.
  if (!verdict.allow && !verdict.requiresPrompt) {
    return denied(`Blocked by permission: ${verdict.reason}`);
  }

  // Workspace rules can tighten policy (deny/ask) or allow promptable non-high-risk calls.
  if (workspaceRoot) {
    const file = loadPermissionsFile(workspaceRoot);
    const rule = matchPermissionRule(file, toolName, input);
    if (rule) {
      if (rule.action === "deny") {
        return denied(`Blocked by workspace rule: ${rule.reason ?? rule.pattern}`);
      }
      if (rule.action === "allow" && verdict.risk !== "high") {
        return approved("allow-rule");
      }
      if (rule.action === "ask") {
        if (hasSessionAllow(sessionId, toolName, input)) {
          return approved("allow-session-cached");
        }
        try {
          const choice = await requestPermission(
            toolName,
            input,
            {
              allow: false,
              risk: verdict.risk === "high" ? "high" : "medium",
              reason: rule.reason ?? rule.pattern,
              requiresPrompt: true,
            },
            120_000,
            signal,
          );
          if (choice === "deny") {
            return denied(`Denied by user: ${rule.reason ?? rule.pattern}`);
          }
          if (choice === "allow-session" && sessionId) {
            noteSessionAllow(sessionId, toolName, input);
          }
          return approved(choice);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { allow: false, text: `Permission request failed: ${msg}` };
        }
      }
    }
  }

  if (verdict.requiresPrompt) {
    if (hasSessionAllow(sessionId, toolName, input)) {
      return approved("allow-session-cached");
    }
    try {
      const choice = await requestPermission(toolName, input, verdict, 120_000, signal);
      if (choice === "deny") {
        return denied(`Denied by user: ${verdict.reason}`);
      }
      if (choice === "allow-session" && sessionId) {
        noteSessionAllow(sessionId, toolName, input);
      }
      return approved(choice);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { allow: false, text: `Permission request failed: ${msg}` };
    }
  }

  return approved("auto");
}
