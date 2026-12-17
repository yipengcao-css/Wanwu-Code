import type { PermissionMode } from "@wanwu/config";

export type Risk = "low" | "medium" | "high";

export interface PermissionVerdict {
  allow: boolean;
  risk: Risk;
  reason: string;
  requiresPrompt: boolean;
}

const DENY_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\s+-f|-f\s+-r|--recursive[^\n]*--force|--force[^\n]*--recursive)\b[^\n]*\s+\/(?:\s|$|\*|[a-z]+\b)/i,
    reason: "destructive rm -rf on filesystem root-like path",
  },
  { re: /\brm\s+-[a-z]*r[a-z]*\b[^\n]*~[\\/]\.ssh/i, reason: "refuses to delete ~/.ssh" },
  { re: /(?:cat|type|get-content|gc)\s+[^\n]*[\\/]\.ssh[\\/]/i, reason: "refuses to read private SSH keys" },
  { re: /cat\s+~\/\.ssh\//i, reason: "refuses to read private SSH keys" },
  { re: /cat\s+\/etc\/shadow/i, reason: "refuses to read /etc/shadow" },
  { re: /curl\s+[^\n]*\|\s*(ba)?sh/i, reason: "pipe-to-shell download blocked" },
  { re: /wget\s+[^\n]*\|\s*(ba)?sh/i, reason: "pipe-to-shell download blocked" },
  { re: /\b(?:invoke-webrequest|iwr|irm|curl)\b[^\n]*\|\s*(?:iex|invoke-expression)\b/i, reason: "pipe-to-PowerShell download blocked" },
  { re: /git\s+push\s+[^\n]*--force/i, reason: "force push requires explicit high-trust mode" },
  { re: /dd\s+if=/i, reason: "raw disk dd blocked" },
  { re: /\bremove-item\b[^\n]*-(?:recurse|r)\b[^\n]*(?:[a-z]:[\\/]\s*$|[\\/]\.ssh\b)/i, reason: "destructive Remove-Item blocked" },
  { re: /\b(?:rd|rmdir)\s+\/s\s+\/q\s+[a-z]:[\\/]\s*$/i, reason: "destructive recursive delete on drive root blocked" },
  { re: /\bformat\s+[a-z]:/i, reason: "disk format blocked" },
];

const HIGH_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\s+-f|-f\s+-r)\b/i, reason: "recursive delete" },
  { re: /\bremove-item\b[^\n]*-(?:recurse|r)\b/i, reason: "recursive delete (PowerShell)" },
  { re: /\b(?:del|erase)\b[^\n]*\/s\b|\b(?:rd|rmdir)\b[^\n]*\/s\b/i, reason: "recursive delete (cmd)" },
  { re: /sudo\b/i, reason: "privilege escalation" },
  { re: /chmod\s+-R\s+777\b/i, reason: "world-writable chmod" },
  { re: /kubectl\s+delete\b/i, reason: "cluster delete" },
];

const SHELL_CHAIN_OR_REDIRECT = /[;&|`\r\n<>]|\$\(/;
const READONLY_BASH_HEAD =
  /^\s*(?:ls|dir|pwd|cat|head|tail|rg|grep|find|echo|node\s+-v|node\s+--version|pnpm\s+-v|npm\s+-v|git\s+(?:status|diff|log|show|rev-parse|branch))\b/i;
const READONLY_DANGEROUS_FLAGS =
  /\bfind\b[^\n]*-(?:exec|execdir|ok|okdir|delete|fprint|fls)\b|\bgit\s+branch\b[^\n]*(?:-[dDmMf]|--delete|--move|--force)\b|\brg\b[^\n]*--pre(?:=|\s|$)|\bgit\s+(?:diff|log|show)\b[^\n]*--output(?:=|\s|$)/i;

/**
 * Strict check for read-only shell commands (used in ask/plan/verify modes and explore subagents).
 * Rejects command chaining, pipes, subshells, redirections, and mutating flags.
 */
export function isReadOnlyBash(command: string): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  if (SHELL_CHAIN_OR_REDIRECT.test(cmd)) return false;
  if (!READONLY_BASH_HEAD.test(cmd)) return false;
  if (READONLY_DANGEROUS_FLAGS.test(cmd)) return false;
  return true;
}

const MEDIUM_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\b(npm|pnpm|yarn)\s+publish\b/i, reason: "package publish" },
  { re: /\bgit\s+push\b/i, reason: "remote push" },
  { re: /\bcurl\b|\bwget\b/i, reason: "network egress" },
];

export function assessBash(command: string, mode: PermissionMode = "ask"): PermissionVerdict {
  const cmd = command.trim();
  for (const p of DENY_PATTERNS) {
    if (p.re.test(cmd)) {
      return { allow: false, risk: "high", reason: p.reason, requiresPrompt: false };
    }
  }
  for (const p of HIGH_PATTERNS) {
    if (p.re.test(cmd)) {
      if (mode === "accept-all") {
        return { allow: true, risk: "high", reason: p.reason, requiresPrompt: false };
      }
      return { allow: false, risk: "high", reason: p.reason, requiresPrompt: true };
    }
  }
  for (const p of MEDIUM_PATTERNS) {
    if (p.re.test(cmd)) {
      if (mode === "accept-all" || mode === "accept-edits") {
        return { allow: true, risk: "medium", reason: p.reason, requiresPrompt: false };
      }
      return { allow: false, risk: "medium", reason: p.reason, requiresPrompt: true };
    }
  }
  return { allow: true, risk: "low", reason: "default allow", requiresPrompt: false };
}

export function assessToolCall(
  toolName: string,
  input: string,
  mode: PermissionMode = "ask",
): PermissionVerdict {
  if (toolName.startsWith("mcp__")) {
    // Full MCP policy is in gateToolCall + assessMcpToolCall (registry annotations).
    if (mode === "accept-all") {
      return {
        allow: true,
        risk: "high",
        reason: "MCP tool (accept-all)",
        requiresPrompt: false,
      };
    }
    return {
      allow: false,
      risk: "high",
      reason: "MCP tool requires registry-based assessment",
      requiresPrompt: true,
    };
  }
  if (toolName === "McpReadResource") {
    return { allow: true, risk: "low", reason: "MCP resource read", requiresPrompt: false };
  }
  const name = toolName.toLowerCase();
  if (name === "bash" || name === "shell" || name === "execute") {
    return assessBash(input, mode);
  }
  if (name === "read" && /(?:^|[\\/])\.ssh(?:[\\/]|$)/i.test(input)) {
    return {
      allow: false,
      risk: "high",
      reason: "refuses to read paths under .ssh",
      requiresPrompt: false,
    };
  }
  if (name === "browser") {
    const trimmed = input.trim().toLowerCase();
    if (
      trimmed === "read" ||
      trimmed === "find" ||
      trimmed === "downloads" ||
      trimmed === "snapshot" ||
      trimmed.startsWith("read ") ||
      trimmed.startsWith("find ") ||
      trimmed.startsWith("downloads ") ||
      trimmed.startsWith("snapshot ") ||
      trimmed.startsWith("scroll") ||
      trimmed.startsWith("wait")
    ) {
      return { allow: true, risk: "low", reason: "read-only browser inspection", requiresPrompt: false };
    }
    if (mode === "accept-all" || mode === "accept-edits") {
      return { allow: true, risk: "medium", reason: "browser interaction accepted by mode", requiresPrompt: false };
    }
    return {
      allow: false,
      risk: "medium",
      reason: "browser navigation/interaction requires confirmation in ask mode",
      requiresPrompt: true,
    };
  }
  if (name === "webfetch" || name === "websearch") {
    if (mode === "accept-all" || mode === "accept-edits") {
      return { allow: true, risk: "medium", reason: "network egress accepted by mode", requiresPrompt: false };
    }
    return {
      allow: false,
      risk: "medium",
      reason: "network egress requires confirmation in ask mode",
      requiresPrompt: true,
    };
  }
  if (name === "write" || name === "edit") {
    if (mode === "ask") {
      return {
        allow: false,
        risk: "medium",
        reason: "file mutation requires confirmation in ask mode",
        requiresPrompt: true,
      };
    }
    return { allow: true, risk: "medium", reason: "edits accepted by mode", requiresPrompt: false };
  }
  return { allow: true, risk: "low", reason: "tool default allow", requiresPrompt: false };
}