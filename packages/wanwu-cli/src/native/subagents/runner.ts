import { spawnSync } from "node:child_process";
import type { ChatMessage } from "@wanwu/providers";
import { disposeMcpRegistry } from "../../mcp/registry.js";
import { runLlmAgentLoop } from "../llmAgentLoop.js";
import { clampTurnBudget } from "../turnBudget.js";
import { runPlanAsync } from "../../plan.js";
import { runHooks } from "../../hooks.js";
import { emitSubagentComplete, emitSubagentStart } from "./emit.js";
import { isBashAllowedForKind, isToolAllowed, policyFor } from "./policy.js";
import type { SubagentResult, SubagentRunOptions, SubagentSpec } from "./types.js";
import { createSubagentWorktree } from "./worktree.js";

let counter = 0;

function inspectWorktreeDiff(worktreePath: string): { hasChanges: boolean; summary?: string } {
  const status = spawnSync("git", ["status", "--short"], {
    cwd: worktreePath,
    encoding: "utf8",
    windowsHide: true,
  });
  const statusText = (status.stdout ?? "").trim();
  if (!statusText) return { hasChanges: false };
  const stat = spawnSync("git", ["diff", "--stat"], {
    cwd: worktreePath,
    encoding: "utf8",
    windowsHide: true,
  });
  const statText = (stat.stdout ?? "").trim();
  const combined = [statusText, statText].filter(Boolean).join("\n").slice(0, 1500);
  return { hasChanges: true, summary: combined };
}

export async function runSubagent(
  spec: SubagentSpec,
  opts: SubagentRunOptions,
): Promise<SubagentResult> {
  const id = `sub-${Date.now().toString(36)}-${++counter}-${Math.random().toString(36).slice(2, 5)}`;
  const name = spec.name ?? spec.kind;
  const policy = policyFor(spec.kind);

  emitSubagentStart(opts.parentSessionId, id, spec.kind, name, spec.prompt);
  runHooks(opts.workspaceRoot, "SubagentStart", {
    sessionId: opts.parentSessionId,
    subagentId: id,
    subagentKind: spec.kind,
    subagentName: name,
  });

  // coder gets an isolated worktree; explore/plan stay in the main workspace
  const useWorktree = spec.kind === "coder";
  const wt = useWorktree ? createSubagentWorktree(opts.workspaceRoot, id) : undefined;
  // Fail closed when isolation was requested but unavailable (branch === ""
  // means git worktree creation failed and we fell back to the main checkout).
  if (useWorktree && wt && wt.branch === "" && process.env.WANWU_SUBAGENT_NO_WORKTREE !== "1") {
    const msg =
      "coder subagent requires git worktree isolation; creation failed. " +
      "Set WANWU_SUBAGENT_NO_WORKTREE=1 to allow running in the main checkout.";
    emitSubagentComplete(opts.parentSessionId, id, spec.kind, name, msg, false);
    runHooks(opts.workspaceRoot, "SubagentEnd", {
      sessionId: opts.parentSessionId,
      subagentId: id,
      subagentKind: spec.kind,
      subagentName: name,
      subagentOk: false,
    });
    return {
      id,
      kind: spec.kind,
      name,
      ok: false,
      summary: msg,
      toolsUsed: [],
      history: [],
      error: msg,
    };
  }
  const effectiveRoot = wt?.path ?? opts.workspaceRoot;

  const ctx = {
    workspaceRoot: effectiveRoot,
    sessionId: `${opts.parentSessionId}:${id}`,
    permissionMode: opts.permissionMode,
    mode: policy.mode,
    // Enforce the kind's tool allow-list at dispatch time.
    toolGuard: (toolName: string, argsJson: string): string | undefined => {
      if (!isToolAllowed(spec.kind, toolName)) {
        return `tool ${toolName} not allowed for ${spec.kind} subagent`;
      }
      if (toolName === "Bash") {
        try {
          const cmd = String((JSON.parse(argsJson) as { command?: unknown }).command ?? "");
          if (!isBashAllowedForKind(spec.kind, cmd)) {
            return `Bash not allowed for ${spec.kind} subagent (read-only commands only): ${cmd.slice(0, 80)}`;
          }
        } catch {
          return `invalid Bash args for ${spec.kind} subagent`;
        }
      }
      return undefined;
    },
  };

  try {
    if (spec.kind === "plan") {
      const planPath = await runPlanAsync(spec.prompt, opts.workspaceRoot, { quiet: true });
      const summary = `Plan written: ${planPath}`;
      emitSubagentComplete(opts.parentSessionId, id, spec.kind, name, summary, true);
      runHooks(opts.workspaceRoot, "SubagentEnd", {
        sessionId: opts.parentSessionId,
        subagentId: id,
        subagentKind: spec.kind,
        subagentName: name,
        subagentOk: true,
      });
      return {
        id,
        kind: spec.kind,
        name,
        ok: true,
        summary,
        toolsUsed: ["Plan"],
        history: [],
      };
    }

    const room = Math.max(policy.turnCeiling - policy.maxTurns, 0);
    const out = await runLlmAgentLoop(ctx, opts.config, spec.prompt, {
      turnBudget: clampTurnBudget({
        start: policy.maxTurns,
        ceiling: Math.max(policy.turnCeiling, policy.maxTurns),
        step: room === 0 ? 0 : Math.min(8, room),
      }),
      fetchImpl: opts.fetchImpl,
      signal: opts.signal,
      history: [],
      // Fixture fetchImpls return JSON, not SSE — keep them on the complete path.
      stream: opts.fetchImpl ? false : undefined,
    });

    const summary = out.text || "(no text output)";
    const diff = wt?.branch ? inspectWorktreeDiff(wt.path) : { hasChanges: false };
    let keepWorktree = diff.hasChanges;
    if (wt?.branch && !keepWorktree) {
      wt.cleanup();
    }
    emitSubagentComplete(opts.parentSessionId, id, spec.kind, name, summary, true);
    runHooks(opts.workspaceRoot, "SubagentEnd", {
      sessionId: opts.parentSessionId,
      subagentId: id,
      subagentKind: spec.kind,
      subagentName: name,
      subagentOk: true,
    });
    return {
      id,
      kind: spec.kind,
      name,
      ok: true,
      summary,
      toolsUsed: out.toolsUsed,
      history: out.messages.filter((m) => m.role !== "system"),
      worktree: keepWorktree ? wt?.path : undefined,
      branch: keepWorktree ? wt?.branch : undefined,
      diffSummary: diff.summary,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const diff = wt?.branch ? inspectWorktreeDiff(wt.path) : { hasChanges: false };
    if (wt?.branch && !diff.hasChanges) {
      wt.cleanup();
    }
    emitSubagentComplete(opts.parentSessionId, id, spec.kind, name, msg, false);
    runHooks(opts.workspaceRoot, "SubagentEnd", {
      sessionId: opts.parentSessionId,
      subagentId: id,
      subagentKind: spec.kind,
      subagentName: name,
      subagentOk: false,
    });
    return {
      id,
      kind: spec.kind,
      name,
      ok: false,
      summary: msg,
      toolsUsed: [],
      history: [] as ChatMessage[],
      error: msg,
      worktree: diff.hasChanges ? wt?.path : undefined,
      branch: diff.hasChanges ? wt?.branch : undefined,
      diffSummary: diff.summary,
    };
  } finally {
    if (wt?.path && wt.path !== opts.workspaceRoot) {
      disposeMcpRegistry(wt.path);
    }
  }
}
