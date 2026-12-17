import { existsSync, readFileSync } from "node:fs";
import { completeChat } from "@wanwu/providers";
import type { WanwuMode } from "@wanwu/config";
import { runHooks } from "../hooks.js";
import { parseQualifiedMcpTool } from "../mcp/loadConfig.js";
import { isMcpBlockedInMode, mcpArgsSummary } from "../mcp/policy.js";
import { peekMcpRegistry } from "../mcp/registry.js";
import { isToolAllowedInMode } from "./modeTools.js";
import { assessToolCall, isReadOnlyBash } from "../permission.js";
import type { AgentContext } from "./agentLoop.js";
import { gateToolCall } from "./permissions.js";
import { runSubagents } from "./subagents/pool.js";
import type { SubagentSpec } from "./subagents/types.js";
import { materializeEdit, resolveApplyModel } from "./applyModel.js";
import { assertInsideWorkspace, isDirectory } from "./workspacePaths.js";
import {
  applyEditBlocks,
  toolBash,
  toolBashAsync,
  toolEdit,
  toolGlob,
  toolGrep,
  toolListDir,
  toolRead,
  toolWrite,
  type EditBlock,
  type ToolResult,
} from "./tools.js";
import { toolTodo, type TodoItem } from "./todo.js";
import { toolUpdateFocus, toolUpdateSteps } from "./progressTools.js";
import { toolCreateArtifact } from "./artifacts.js";
import { toolAskUser } from "./askUserRpc.js";
import { recordFileBackup } from "./checkpoints.js";

/** accept-edits / accept-all persist immediately; ask mode proposes for client review. */
function shouldApplyEdits(ctx: AgentContext): boolean {
  return ctx.permissionMode === "accept-edits" || ctx.permissionMode === "accept-all";
}

function readOriginal(root: string, pathArg: string): string | undefined {
  try {
    const abs = assertInsideWorkspace(root, pathArg, { writable: true });
    if (!existsSync(abs) || isDirectory(abs)) return undefined;
    return readFileSync(abs, "utf8");
  } catch {
    return undefined;
  }
}

async function completeApply(ctx: AgentContext, system: string, user: string): Promise<string> {
  if (!ctx.config) throw new Error("apply model needs provider config");
  const r = await completeChat({
    config: ctx.config,
    fetchImpl: ctx.fetchImpl,
    request: {
      model: resolveApplyModel(ctx.config),
      temperature: 0,
      maxTokens: 1400,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    },
  });
  return r.text;
}

async function blocksViaApply(
  ctx: AgentContext,
  pathArg: string,
  original: string,
  blocks: EditBlock[],
  intent: string,
): Promise<{ ok: true; blocks: EditBlock[] } | { ok: false; error: string }> {
  const exact = blocks.length > 0 && applyEditBlocks(original, blocks).ok;
  if (exact) return { ok: true, blocks };
  if (process.env.WANWU_APPLY === "0") {
    return blocks.length
      ? { ok: true, blocks }
      : { ok: false, error: "intent needs the apply model (WANWU_APPLY=0)" };
  }
  return materializeEdit({
    original,
    path: pathArg,
    intent: intent || "Apply the sketched edit to the file.",
    sketch: blocks,
    complete: (system, user) => completeApply(ctx, system, user),
  });
}

function parseEditBlocks(args: Record<string, unknown>): EditBlock[] | undefined {
  if (!Array.isArray(args.edits)) return undefined;
  const blocks: EditBlock[] = [];
  for (const raw of args.edits) {
    if (!raw || typeof raw !== "object") return undefined;
    const b = raw as Record<string, unknown>;
    if (typeof b.old_string !== "string" || typeof b.new_string !== "string") return undefined;
    blocks.push({
      old_string: b.old_string,
      new_string: b.new_string,
      replace_all: b.replace_all === true,
    });
  }
  return blocks.length ? blocks : undefined;
}

async function withHooks(
  ctx: AgentContext,
  name: string,
  argsJson: string,
  run: () => ToolResult | Promise<ToolResult>,
): Promise<ToolResult> {
  if (ctx.config?.managedPolicy?.disableWorkspaceHooks) {
    return run();
  }
  const pre = runHooks(ctx.workspaceRoot, "PreToolUse", {
    toolName: name,
    toolArgs: argsJson,
  });
  if (!pre.ok) {
    return {
      ok: false,
      title: name,
      text: `PreToolUse hook blocked tool ${name}\n${pre.outputs.join("\n")}`.trim(),
    };
  }
  const result = await run();
  const post = runHooks(ctx.workspaceRoot, "PostToolUse", {
    toolName: name,
    toolArgs: argsJson,
  });
  if (!post.ok) {
    return {
      ok: false,
      title: name,
      text: `${result.text}\n\nPostToolUse hook failed:\n${post.outputs.join("\n")}`.trim(),
    };
  }
  if (post.outputs.length) {
    return {
      ...result,
      text: `${result.text}\n\n[hooks]\n${post.outputs.join("\n")}`.trim(),
    };
  }
  return result;
}

async function dispatchMcp(
  ctx: AgentContext,
  mode: WanwuMode,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const parsed = parseQualifiedMcpTool(name);
  if (!parsed) {
    return { ok: false, title: name, text: `invalid MCP tool name: ${name}` };
  }
  const reg = peekMcpRegistry(ctx.workspaceRoot);
  if (!reg?.hasTool(name)) {
    return {
      ok: false,
      title: name,
      text: `MCP tool not available (server not started or unknown): ${name}`,
    };
  }
  const meta = reg.getTool(name);
  if (!isToolAllowedInMode(mode, name, (n) => reg.getTool(n))) {
    return {
      ok: false,
      title: name,
      text: isMcpBlockedInMode(mode, meta)
        ? `MCP tool blocked in mode=${mode} (read-only MCP allowed in Ask/Plan/Verify)`
        : `MCP tool blocked in mode=${mode}`,
    };
  }
  const gate = await gateToolCall(
    name,
    mcpArgsSummary(args),
    ctx.permissionMode,
    ctx.workspaceRoot,
    ctx.sessionId,
    ctx.signal,
  );
  if (!gate.allow) {
    return { ok: false, title: name, text: gate.text ?? "MCP tool denied" };
  }
  try {
    const text = await reg.callTool(name, args);
    return { ok: true, title: name, text };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, title: name, text: msg };
  }
}

export async function dispatchTool(
  ctx: AgentContext,
  mode: WanwuMode,
  name: string,
  argsJson: string,
): Promise<ToolResult> {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(argsJson || "{}") as Record<string, unknown>;
  } catch {
    return { ok: false, title: name, text: `invalid JSON arguments: ${argsJson}` };
  }

  const writeBlocked = mode === "plan" || mode === "ask" || mode === "verify";

  return withHooks(ctx, name, argsJson, async () => {
    // Hard policy guard (subagent allow-lists) — before any execution.
    const blocked = ctx.toolGuard?.(name, argsJson);
    if (blocked) {
      return { ok: false, title: name, text: blocked };
    }
    if (name.startsWith("mcp__")) {
      return dispatchMcp(ctx, mode, name, args);
    }
    switch (name) {
      case "Read": {
        const offset = args.offset !== undefined ? Number(args.offset) : undefined;
        const limit = args.limit !== undefined ? Number(args.limit) : undefined;
        return toolRead(ctx.workspaceRoot, String(args.path ?? ""), {
          offset: Number.isFinite(offset) ? offset : undefined,
          limit: Number.isFinite(limit) ? limit : undefined,
        });
      }
      case "ListDir":
        return toolListDir(
          ctx.workspaceRoot,
          String(args.path ?? "."),
          args.depth !== undefined ? Number(args.depth) : 1,
        );
      case "Glob":
        return toolGlob(ctx.workspaceRoot, String(args.pattern ?? "**/*"));
      case "Grep":
        return toolGrep(
          ctx.workspaceRoot,
          String(args.pattern ?? ""),
          args.glob ? String(args.glob) : "**/*",
        );
      case "Edit": {
        if (writeBlocked) {
          return {
            ok: false,
            title: "Edit",
            text: `Edit blocked in mode=${mode}`,
            applied: false,
          };
        }
        const pathArg = String(args.path ?? "");
        const blocks = parseEditBlocks(args) ?? [];
        const intent = typeof args.intent === "string" ? args.intent.trim() : "";
        if (!blocks.length && !intent) {
          return {
            ok: false,
            title: "Edit",
            text: "Edit requires edits or intent",
            applied: false,
          };
        }
        const gate = await gateToolCall(
          "Edit",
          pathArg,
          ctx.permissionMode,
          ctx.workspaceRoot,
          ctx.sessionId,
          ctx.signal,
        );
        if (!gate.allow) {
          return { ok: false, title: "Edit", text: gate.text ?? "Edit denied", applied: false };
        }
        const original = readOriginal(ctx.workspaceRoot, pathArg);
        if (original === undefined) {
          return {
            ok: false,
            title: "Edit",
            text: `file does not exist: ${pathArg} (use Write to create it)`,
            applied: false,
          };
        }
        const resolved = await blocksViaApply(ctx, pathArg, original, blocks, intent);
        if (!resolved.ok) {
          return { ok: false, title: "Edit", text: resolved.error, applied: false };
        }
        const apply = shouldApplyEdits(ctx);
        if (apply && ctx.turnId) {
          recordFileBackup(ctx.workspaceRoot, ctx.turnId, ctx.sessionId, pathArg);
        }
        return toolEdit(ctx.workspaceRoot, pathArg, resolved.blocks, { apply });
      }
      case "Write": {
        if (writeBlocked) {
          return {
            ok: false,
            title: "Write",
            text: `Write blocked in mode=${mode}`,
            applied: false,
          };
        }
        const gate = await gateToolCall(
          "Write",
          String(args.path ?? ""),
          ctx.permissionMode,
          ctx.workspaceRoot,
          ctx.sessionId,
          ctx.signal,
        );
        if (!gate.allow) {
          return { ok: false, title: "Write", text: gate.text ?? "Write denied", applied: false };
        }
        const apply = shouldApplyEdits(ctx);
        const pathArg = String(args.path ?? "");
        const intent = typeof args.intent === "string" ? args.intent.trim() : "";
        const original = readOriginal(ctx.workspaceRoot, pathArg);
        if (intent && original !== undefined && process.env.WANWU_APPLY !== "0") {
          const resolved = await blocksViaApply(ctx, pathArg, original, [], intent);
          if (resolved.ok) {
            if (apply && ctx.turnId) {
              recordFileBackup(ctx.workspaceRoot, ctx.turnId, ctx.sessionId, pathArg);
            }
            return toolEdit(ctx.workspaceRoot, pathArg, resolved.blocks, { apply });
          }
        }
        if (apply && ctx.turnId) {
          recordFileBackup(ctx.workspaceRoot, ctx.turnId, ctx.sessionId, pathArg);
        }
        return toolWrite(ctx.workspaceRoot, pathArg, String(args.content ?? ""), {
          apply,
        });
      }
      case "Bash": {
        const command = String(args.command ?? "");
        if (writeBlocked && !isReadOnlyBash(command)) {
          return {
            ok: false,
            title: "Bash",
            text: `Bash blocked in mode=${mode} (only read-only commands allowed)`,
          };
        }
        const gate = await gateToolCall("Bash", command, ctx.permissionMode, ctx.workspaceRoot, ctx.sessionId, ctx.signal);
        if (!gate.allow) {
          return { ok: false, title: "Bash", text: gate.text ?? "Bash denied" };
        }
        return toolBashAsync(
          ctx.workspaceRoot,
          command,
          ctx.permissionMode,
          ctx.config?.sandbox ?? "workspace",
          { preApproved: true, signal: ctx.signal },
        );
      }
      case "Diagnose": {
        const { toolDiagnose } = await import("./diagnose.js");
        return toolDiagnose(ctx.workspaceRoot);
      }
      case "SearchCodebase": {
        const query = String(args.query ?? "");
        if (!query.trim()) {
          return { ok: false, title: "SearchCodebase", text: "empty query" };
        }
        const { searchCodebase, formatSearchHits } = await import("./codebaseIndex/search.js");
        const r = await searchCodebase(ctx.workspaceRoot, query, {
          config: ctx.config,
          limit: Number(args.limit ?? "8") || 8,
        });
        return {
          ok: true,
          title: "SearchCodebase",
          text: `[index ${r.stats}]\n${formatSearchHits(r.hits)}`,
        };
      }
      case "Todo": {
        const items = Array.isArray(args.items) ? (args.items as TodoItem[]) : [];
        return toolTodo(ctx.workspaceRoot, ctx.sessionId, items);
      }
      case "UpdateSteps": {
        return toolUpdateSteps(ctx.sessionId, args.steps);
      }
      case "UpdateFocus": {
        return toolUpdateFocus(ctx.sessionId, args.focus);
      }
      case "CreateArtifact": {
        return toolCreateArtifact(ctx.workspaceRoot, ctx.sessionId, {
          name: typeof args.name === "string" ? args.name : undefined,
          title: typeof args.title === "string" ? args.title : undefined,
          summary: typeof args.summary === "string" ? args.summary : undefined,
          kind: typeof args.kind === "string" ? args.kind : undefined,
          content: typeof args.content === "string" ? args.content : undefined,
          requestFeedback: args.requestFeedback === true,
        });
      }
      case "AskUser": {
        return toolAskUser(ctx.sessionId, args.questions, ctx.signal);
      }
      case "WebFetch": {
        if (ctx.config?.managedPolicy?.disableWebTools) {
          return { ok: false, title: "WebFetch", text: "Blocked by managed policy: web tools disabled" };
        }
        const url = String(args.url ?? "");
        const gate = await gateToolCall("WebFetch", url, ctx.permissionMode, ctx.workspaceRoot, ctx.sessionId, ctx.signal);
        if (!gate.allow) {
          return { ok: false, title: "WebFetch", text: gate.text ?? "WebFetch denied" };
        }
        const { toolWebFetch } = await import("./web.js");
        return toolWebFetch(url);
      }
      case "WebSearch": {
        if (ctx.config?.managedPolicy?.disableWebTools) {
          return { ok: false, title: "WebSearch", text: "Blocked by managed policy: web tools disabled" };
        }
        const query = String(args.query ?? "");
        const gate = await gateToolCall("WebSearch", query, ctx.permissionMode, ctx.workspaceRoot, ctx.sessionId, ctx.signal);
        if (!gate.allow) {
          return { ok: false, title: "WebSearch", text: gate.text ?? "WebSearch denied" };
        }
        const { toolWebSearch } = await import("./web.js");
        return toolWebSearch(query);
      }
      case "Browser": {
        if (ctx.config?.managedPolicy?.disableWebTools) {
          return { ok: false, title: "Browser", text: "Blocked by managed policy: web tools disabled" };
        }
        const action = typeof args.action === "string" ? args.action : "read";
        const targetSummary = [
          action,
          typeof args.url === "string" ? args.url : "",
          typeof args.query === "string" ? args.query : "",
          typeof args.target === "string" ? args.target : "",
        ]
          .filter(Boolean)
          .join(" ");
        const gate = await gateToolCall("Browser", targetSummary, ctx.permissionMode, ctx.workspaceRoot, ctx.sessionId, ctx.signal);
        if (!gate.allow) {
          return { ok: false, title: "Browser", text: gate.text ?? "Browser denied" };
        }
        const { toolBrowser } = await import("./browser.js");
        return toolBrowser(ctx.workspaceRoot, {
          action,
          url: typeof args.url === "string" ? args.url : undefined,
          path: typeof args.path === "string" ? args.path : undefined,
          target: typeof args.target === "string" ? args.target : undefined,
          query: typeof args.query === "string" ? args.query : undefined,
          text: typeof args.text === "string" ? args.text : undefined,
          selector: typeof args.selector === "string" ? args.selector : undefined,
          direction: typeof args.direction === "string" ? args.direction : undefined,
          waitMs: typeof args.waitMs === "number" ? args.waitMs : undefined,
          pressEnter: args.pressEnter === true,
          doubleClick: args.doubleClick === true,
        });
      }
      case "DraftEmail": {
        const { toolDraftEmail } = await import("./mailTemplates.js");
        return toolDraftEmail(ctx.workspaceRoot, {
          template: typeof args.template === "string" ? args.template : undefined,
          srNumber: typeof args.srNumber === "string" ? args.srNumber : undefined,
          caseTitle: typeof args.caseTitle === "string" ? args.caseTitle : undefined,
          subject: typeof args.subject === "string" ? args.subject : undefined,
          to: typeof args.to === "string" ? args.to : undefined,
          cc: typeof args.cc === "string" ? args.cc : undefined,
          customerName: typeof args.customerName === "string" ? args.customerName : undefined,
          engineerName: typeof args.engineerName === "string" ? args.engineerName : undefined,
          severity: typeof args.severity === "string" ? args.severity : undefined,
          issueDefinition: typeof args.issueDefinition === "string" ? args.issueDefinition : undefined,
          issueScope: typeof args.issueScope === "string" ? args.issueScope : undefined,
          initialFeedback: typeof args.initialFeedback === "string" ? args.initialFeedback : undefined,
          actionPlan: typeof args.actionPlan === "string" ? args.actionPlan : undefined,
          msTicketId: typeof args.msTicketId === "string" ? args.msTicketId : undefined,
          body: typeof args.body === "string" ? args.body : undefined,
          html: typeof args.html === "string" ? args.html : undefined,
          signature: typeof args.signature === "string" ? args.signature : undefined,
          missingFields: Array.isArray(args.missingFields)
            ? args.missingFields.map((x) => String(x))
            : undefined,
        });
      }
      case "Debug": {
        if (mode !== "debug") {
          return { ok: false, title: "Debug", text: `Debug tool is only available in debug mode (mode=${mode})` };
        }
        const { toolDebug } = await import("./debug.js");
        return toolDebug(ctx.workspaceRoot, ctx.sessionId, {
          phase: typeof args.phase === "string" ? args.phase : undefined,
          hypotheses: args.hypotheses,
          notes: typeof args.notes === "string" ? args.notes : undefined,
          waiting: args.waiting === true,
        });
      }
      case "Task": {
        if (writeBlocked) {
          return {
            ok: false,
            title: "Task",
            text: `Task blocked in mode=${mode} (coder subagents can write files)`,
          };
        }
        if (!ctx.config) {
          return { ok: false, title: "Task", text: "Task requires LLM config context" };
        }
        const agents = Array.isArray(args.agents) ? (args.agents as SubagentSpec[]) : [];
        if (!agents.length) {
          return { ok: false, title: "Task", text: "Task requires agents array" };
        }
        const concurrency = Number(args.concurrency ?? "2") || 2;
        const result = await runSubagents(agents, {
          parentSessionId: ctx.sessionId,
          workspaceRoot: ctx.workspaceRoot,
          permissionMode: ctx.permissionMode,
          config: ctx.config,
          concurrency,
          signal: ctx.signal,
        });
        return { ok: true, title: "Task", text: result.aggregateText };
      }
      case "McpReadResource": {
        const uri = String(args.uri ?? "");
        const reg = peekMcpRegistry(ctx.workspaceRoot);
        if (!uri) return { ok: false, title: "McpReadResource", text: "uri required" };
        if (!reg) return { ok: false, title: "McpReadResource", text: "MCP not started" };
        if (!isToolAllowedInMode(mode, "McpReadResource")) {
          return {
            ok: false,
            title: "McpReadResource",
            text: `McpReadResource blocked in mode=${mode}`,
          };
        }
        const gate = await gateToolCall(
          "McpReadResource",
          uri,
          ctx.permissionMode,
          ctx.workspaceRoot,
          ctx.sessionId,
          ctx.signal,
        );
        if (!gate.allow) {
          return { ok: false, title: "McpReadResource", text: gate.text ?? "McpReadResource denied" };
        }
        try {
          const text = await reg.readResource(uri);
          return { ok: true, title: "McpReadResource", text };
        } catch (err) {
          return {
            ok: false,
            title: "McpReadResource",
            text: err instanceof Error ? err.message : String(err),
          };
        }
      }
      default:
        return { ok: false, title: name, text: `unknown tool: ${name}` };
    }
  });
}

/** Sync wrapper for deterministic paths that cannot await (agentLoop). */
export function dispatchToolSync(
  ctx: AgentContext,
  mode: WanwuMode,
  name: string,
  argsJson: string,
): ToolResult {
  // For sync callers we skip the async permission prompt and rely on
  // assessToolCall/assessBash policy only (no interactive gate).
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(argsJson || "{}") as Record<string, unknown>;
  } catch {
    return { ok: false, title: name, text: `invalid JSON arguments: ${argsJson}` };
  }
  const writeBlocked = mode === "plan" || mode === "ask" || mode === "verify";
  const guardBlocked = ctx.toolGuard?.(name, argsJson);
  if (guardBlocked) {
    return { ok: false, title: name, text: guardBlocked };
  }
  const pre = runHooks(ctx.workspaceRoot, "PreToolUse", {
    toolName: name,
    toolArgs: argsJson,
  });
  if (!pre.ok) {
    return {
      ok: false,
      title: name,
      text: `PreToolUse hook blocked tool ${name}\n${pre.outputs.join("\n")}`.trim(),
    };
  }
  let result: ToolResult;
  switch (name) {
    case "Read":
      result = toolRead(ctx.workspaceRoot, String(args.path ?? ""), {
        offset: args.offset !== undefined ? Number(args.offset) : undefined,
        limit: args.limit !== undefined ? Number(args.limit) : undefined,
      });
      break;
    case "ListDir":
      result = toolListDir(
        ctx.workspaceRoot,
        String(args.path ?? "."),
        args.depth !== undefined ? Number(args.depth) : 1,
      );
      break;
    case "Glob":
      result = toolGlob(ctx.workspaceRoot, String(args.pattern ?? "**/*"));
      break;
    case "Grep":
      result = toolGrep(
        ctx.workspaceRoot,
        String(args.pattern ?? ""),
        args.glob ? String(args.glob) : "**/*",
      );
      break;
    case "Edit": {
      if (writeBlocked) {
        result = { ok: false, title: "Edit", text: `Edit blocked in mode=${mode}`, applied: false };
        break;
      }
      const blocks = parseEditBlocks(args);
      if (!blocks) {
        result = {
          ok: false,
          title: "Edit",
          text: "Edit requires edits: [{old_string, new_string, replace_all?}]",
          applied: false,
        };
        break;
      }
      const verdict = assessToolCall("Edit", String(args.path ?? ""), ctx.permissionMode);
      if (!verdict.allow) {
        result = {
          ok: false,
          title: "Edit",
          text: `Blocked by permission: ${verdict.reason}${
            verdict.requiresPrompt ? " (requires confirmation)" : ""
          }`,
          applied: false,
        };
        break;
      }
      result = toolEdit(ctx.workspaceRoot, String(args.path ?? ""), blocks, {
        apply: shouldApplyEdits(ctx),
      });
      break;
    }
    case "Write": {
      if (writeBlocked) {
        result = { ok: false, title: "Write", text: `Write blocked in mode=${mode}`, applied: false };
        break;
      }
      const verdict = assessToolCall("Edit", String(args.path ?? ""), ctx.permissionMode);
      if (!verdict.allow) {
        result = {
          ok: false,
          title: "Write",
          text: `Blocked by permission: ${verdict.reason}${
            verdict.requiresPrompt ? " (requires confirmation)" : ""
          }`,
          applied: false,
        };
        break;
      }
      result = toolWrite(ctx.workspaceRoot, String(args.path ?? ""), String(args.content ?? ""), {
        apply: shouldApplyEdits(ctx),
      });
      break;
    }
    case "Bash": {
      const command = String(args.command ?? "");
      if (writeBlocked && !isReadOnlyBash(command)) {
        result = {
          ok: false,
          title: "Bash",
          text: `Bash blocked in mode=${mode} (only read-only commands allowed)`,
        };
        break;
      }
      result = toolBash(
        ctx.workspaceRoot,
        command,
        ctx.permissionMode,
        ctx.config?.sandbox ?? "workspace",
      );
      break;
    }
    case "Todo": {
      const items = Array.isArray(args.items) ? (args.items as TodoItem[]) : [];
      result = toolTodo(ctx.workspaceRoot, ctx.sessionId, items);
      break;
    }
    case "UpdateSteps": {
      result = toolUpdateSteps(ctx.sessionId, args.steps);
      break;
    }
    case "UpdateFocus": {
      result = toolUpdateFocus(ctx.sessionId, args.focus);
      break;
    }
    case "CreateArtifact": {
      result = toolCreateArtifact(ctx.workspaceRoot, ctx.sessionId, {
        name: typeof args.name === "string" ? args.name : undefined,
        title: typeof args.title === "string" ? args.title : undefined,
        summary: typeof args.summary === "string" ? args.summary : undefined,
        kind: typeof args.kind === "string" ? args.kind : undefined,
        content: typeof args.content === "string" ? args.content : undefined,
        requestFeedback: args.requestFeedback === true,
      });
      break;
    }
    case "WebFetch":
    case "WebSearch": {
      // Sync path has no interactive gate — policy only.
      const input = name === "WebFetch" ? String(args.url ?? "") : String(args.query ?? "");
      const verdict = assessToolCall(name, input, ctx.permissionMode);
      if (!verdict.allow) {
        result = {
          ok: false,
          title: name,
          text: `Blocked by permission: ${verdict.reason}${
            verdict.requiresPrompt ? " (requires confirmation)" : ""
          }`,
        };
        break;
      }
      result = {
        ok: false,
        title: name,
        text: `${name} is async-only in the deterministic path; use the LLM agent`,
      };
      break;
    }
    case "Task":
      result = {
        ok: false,
        title: "Task",
        text: writeBlocked
          ? `Task blocked in mode=${mode} (coder subagents can write files)`
          : "Task is async-only in the deterministic path; use the LLM agent",
      };
      break;
    default:
      result = { ok: false, title: name, text: `unknown tool: ${name}` };
  }
  const post = runHooks(ctx.workspaceRoot, "PostToolUse");
  if (!post.ok) {
    return {
      ok: false,
      title: name,
      text: `${result.text}\n\nPostToolUse hook failed:\n${post.outputs.join("\n")}`.trim(),
    };
  }
  if (post.outputs.length) {
    return {
      ...result,
      text: `${result.text}\n\n[hooks]\n${post.outputs.join("\n")}`.trim(),
    };
  }
  return result;
}
