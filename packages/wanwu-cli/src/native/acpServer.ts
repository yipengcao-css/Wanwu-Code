#!/usr/bin/env node
/**
 * Wanwu-native ACP stdio server — no grok binary required.
 */
import * as readline from "node:readline";
import { completeChat, type ChatMessage } from "@wanwu/providers";
import { loadWanwuConfig } from "@wanwu/config";
import { applyWanwuAgentEnv } from "../agentEnv.js";
import { disposeAllMcpRegistries, ensureMcpRegistry } from "../mcp/registry.js";
import { findWorkspaceRoot } from "../workspaceRoot.js";
import { runPlanAsync, writePlanArtifact } from "../plan.js";
import { runVerifyWithReview } from "../verify.js";
import { runDeterministicTurn } from "./agentLoop.js";
import { resolveAskUserResponse } from "./askUserRpc.js";
import { compactMessages, estimateMessagesTokens } from "./context/compact.js";
import { runLlmAgentLoop, shouldUseLlm } from "./llmAgentLoop.js";
import type { JsonRpc } from "./jsonRpcStdio.js";
import { sendError, sendResult, sessionUpdate } from "./jsonRpcStdio.js";
import { detectMode, stripModeTags } from "./mode.js";
import { resolveHostBrowserResponse, setHostBrowserEnabled } from "./hostBrowserRpc.js";
import { resolvePermissionRequest } from "./permissions.js";
import { deleteSession, listSessionSummaries, loadSession, renameSession, saveSession } from "./sessionStore.js";
import { runHooks } from "../hooks.js";
import {
  normalizePromptText,
  resolvePromptAttachments,
  resolvePromptFileContext,
} from "./promptAttachments.js";
import { bumpWorkflowAfterVerify, bumpWorkflowForMode } from "./workflowSession.js";
import type { AgentUiMode } from "@wanwu/workflow";
import { WorkflowMachine } from "@wanwu/workflow";

type SessionState = {
  id: string;
  /** Cross-prompt transcript for LLM (system messages stripped on use). */
  history: ChatMessage[];
  /** AbortController for the in-flight prompt, if any. */
  abort?: AbortController;
  /** True while a prompt is currently running on this session. */
  busy?: boolean;
  workflow: WorkflowMachine;
};

let stdioServerStarted = false;

export function startNativeAcpStdioServer(): void {
  // Never attach two readline/session-map instances to the same process.stdin.
  // Duplicate servers mint divergent sessionIds and reject each other's session/prompt with "unknown session".
  if (stdioServerStarted) {
    return;
  }
  stdioServerStarted = true;
  applyWanwuAgentEnv();
  process.env.WANWU_ACP_STDIO = "1";
  const workspaceRoot = process.env.WANWU_WORKSPACE_ROOT?.trim() || findWorkspaceRoot();
  const { config } = loadWanwuConfig(workspaceRoot);

  const sessions = new Map<string, SessionState>();
  let sessionCounter = 0;
  let mcpReady: Promise<void> | undefined;

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (line) => {
    void handleLine(line);
  });

  function warmMcp(): Promise<void> {
    if (!mcpReady) {
      mcpReady = ensureMcpRegistry(workspaceRoot)
        .then(() => undefined)
        .catch((err) => {
          mcpReady = undefined;
          throw err;
        });
    }
    return mcpReady;
  }

  async function handleLine(line: string): Promise<void> {
    if (!line.trim()) return;
    let msg: JsonRpc;
    try {
      msg = JSON.parse(line) as JsonRpc;
    } catch {
      return;
    }

    // Client response to a host/browser or session/request_permission request we initiated.
    if (
      typeof msg.id === "number" &&
      msg.method === undefined &&
      (msg.result !== undefined || msg.error !== undefined)
    ) {
      const errMsg =
        msg.error && typeof msg.error === "object" && "message" in msg.error
          ? String((msg.error as { message?: unknown }).message ?? "host error")
          : undefined;
      if (resolveHostBrowserResponse(msg.id, msg.result, errMsg)) {
        return;
      }
      if (resolveAskUserResponse(msg.id, msg.result)) {
        return;
      }
      const result = msg.result as { optionId?: string } | undefined;
      resolvePermissionRequest(msg.id, result?.optionId ?? "deny");
      return;
    }

    if (typeof msg.method !== "string" || msg.id === undefined) {
      return;
    }

    const id = msg.id as string | number;
    const method = msg.method;

    if (method === "initialize") {
      const params = (msg.params ?? {}) as {
        clientInfo?: { name?: string };
        capabilities?: { hostBrowser?: boolean };
      };
      if (params.capabilities?.hostBrowser === true || params.clientInfo?.name === "wanwu-shell") {
        setHostBrowserEnabled(true);
      }
      void warmMcp();
      sendResult(id, {
        protocolVersion: "0.1.0-wanwu-native",
        agentCapabilities: {
          loadSession: true,
          listSessions: true,
          hostBrowser: true,
          compactSession: true,
          askUser: true,
          artifacts: true,
        },
        agentInfo: { name: "wanwu-native", version: "1.0.0-beta" },
      });
      return;
    }

    if (method === "session/new" || method === "newSession") {
      const sessionId = `wanwu-${Date.now().toString(36)}-${(++sessionCounter).toString(36)}`;
      sessions.set(sessionId, { id: sessionId, history: [], workflow: new WorkflowMachine() });
      runHooks(workspaceRoot, "SessionStart", { sessionId, sessionSource: "new" });
      sendResult(id, { sessionId });
      return;
    }

    if (method === "session/list" || method === "listSessions") {
      sendResult(id, { sessions: listSessionSummaries(workspaceRoot) });
      return;
    }

    if (method === "session/rename" || method === "renameSession") {
      const params = (msg.params ?? {}) as { sessionId?: string; title?: string };
      const targetId = params.sessionId?.trim();
      const title = params.title?.trim();
      if (!targetId || !title) {
        sendError(id, -32602, "sessionId and title required");
        return;
      }
      sendResult(id, { ok: renameSession(workspaceRoot, targetId, title) });
      return;
    }

    if (method === "session/delete" || method === "deleteSession") {
      const params = (msg.params ?? {}) as { sessionId?: string };
      const targetId = params.sessionId?.trim();
      if (!targetId) {
        sendError(id, -32602, "sessionId required");
        return;
      }
      sessions.delete(targetId);
      const removed = deleteSession(workspaceRoot, targetId);
      sendResult(id, { removed });
      return;
    }

    if (method === "session/load" || method === "loadSession") {
      const params = (msg.params ?? {}) as { sessionId?: string };
      const targetId = params.sessionId;
      if (!targetId) {
        sendError(id, -32602, "sessionId required");
        return;
      }
      const stored = loadSession(workspaceRoot, targetId);
      if (!stored) {
        sendError(id, -32000, "session not found");
        return;
      }
      sessions.set(targetId, { id: targetId, history: stored.history, workflow: new WorkflowMachine() });
      runHooks(workspaceRoot, "SessionStart", { sessionId: targetId, sessionSource: "load" });
      sendResult(id, { sessionId: targetId, history: stored.history });
      return;
    }

    if (method === "session/cancel") {
      const params = (msg.params ?? {}) as { sessionId?: string };
      const targetId = params.sessionId ?? [...sessions.keys()][0];
      const session = targetId ? sessions.get(targetId) : undefined;
      if (session?.abort) {
        session.abort.abort();
        session.abort = undefined;
      }
      sendResult(id, {});
      return;
    }

    if (method === "session/compact") {
      const params = (msg.params ?? {}) as { sessionId?: string; keepRecent?: number };
      const targetId = params.sessionId ?? [...sessions.keys()][0];
      const session = targetId ? sessions.get(targetId) : undefined;
      if (!targetId || !session) {
        sendError(id, -32000, "unknown session");
        return;
      }
      if (session.busy) {
        sendError(id, -32002, "session is busy; wait for current turn to finish before compacting");
        return;
      }
      const beforeTokens = estimateMessagesTokens(session.history);
      const keepRecent = Math.max(4, Math.min(20, Number(params.keepRecent ?? 6) || 6));
      const summarize = shouldUseLlm(config)
        ? async (text: string): Promise<string> => {
            const r = await completeChat({
              config,
              request: {
                messages: [
                  {
                    role: "user",
                    content:
                      "Summarize this earlier agent conversation concisely in Chinese for continuity. Keep: user goals, ticket/SR IDs, decisions made, files changed, key findings, pending tasks. Keep <= 350 words.\n\n" +
                      text,
                  },
                ],
                temperature: 0.1,
                maxTokens: 1000,
              },
            });
            return r.text;
          }
        : undefined;
      const compacted = await compactMessages(session.history, {
        budgetTokens: 0,
        keepRecent,
        force: true,
        summarize,
      });
      if (compacted.compacted) {
        session.history = compacted.messages;
        saveSession({
          id: targetId,
          workspaceRoot,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          history: session.history,
        });
      }
      const afterTokens = estimateMessagesTokens(session.history);
      sendResult(id, {
        compacted: compacted.compacted,
        beforeTokens,
        afterTokens,
        droppedCount: compacted.droppedCount,
        maskedToolOutputs: compacted.maskedToolOutputs ?? 0,
        messageCount: session.history.length,
      });
      return;
    }

    if (method === "session/prompt" || method === "prompt") {
      const params = (msg.params ?? {}) as {
        sessionId?: string;
        prompt?: unknown;
        text?: unknown;
        images?: unknown;
        files?: unknown;
        attachments?: unknown;
        /** Host-provided context for @diagnostics / @terminal mentions. */
        diagnostics?: string;
        terminal?: string;
      };
      const sessionId = params.sessionId ?? [...sessions.keys()][0];
      if (!sessionId || !sessions.has(sessionId)) {
        sendError(id, -32000, "unknown session");
        return;
      }
      const session = sessions.get(sessionId)!;
      if (session.busy) {
        sendError(id, -32002, "session is busy; wait for current turn or cancel first");
        return;
      }
      session.busy = true;
      const rawText = normalizePromptText(params);
      const imageAttachments = resolvePromptAttachments(workspaceRoot, params);
      const { contextBlock: fileContextBlock, embeddedImages } = resolvePromptFileContext(workspaceRoot, params);
      const text = fileContextBlock ? `${rawText}\n\n${fileContextBlock}` : rawText;
      const attachments = [...imageAttachments, ...embeddedImages];
      const mode = detectMode(text, config.defaultMode);
      const executePlan = /按已批准的计划实施|按此计划执行/i.test(stripModeTags(text));
      bumpWorkflowForMode(session.workflow, sessionId, mode as AgentUiMode, { executePlan });
      runHooks(workspaceRoot, "UserPromptSubmit", { sessionId, prompt: text, mode });
      const ctx = {
        workspaceRoot,
        sessionId,
        permissionMode: config.permissionMode,
        mode: config.defaultMode,
        config,
      };
      try {
        // Plan without credentials: write a template and stop (no tool loop).
        // With credentials: skip the no-tools one-shot — the LLM explores first.
        if (mode === "plan" && !shouldUseLlm(config)) {
          const planPath = await runPlanAsync(stripModeTags(text) || "Untitled task", workspaceRoot, { quiet: true });
          sessionUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `已写入 Plan 工件：\n${planPath}\n` },
          });
          sendResult(id, { stopReason: "end_turn" });
          return;
        }
        if (mode === "verify") {
          sessionUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "正在运行隔离 Verify（typecheck → test → lint）…\n",
            },
          });
          const result = await runVerifyWithReview(workspaceRoot, { quiet: true });
          bumpWorkflowAfterVerify(session.workflow, sessionId, result.code === 0);
          sessionUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text:
                (result.code === 0 ? "Verify 通过。\n\n" : `Verify 失败（exit=${result.code}）。\n\n`) +
                result.log.slice(0, 6000) +
                (result.review ? `\n\n## 独立评审\n${result.review}` : ""),
            },
          });
          sendResult(id, { stopReason: "end_turn" });
          return;
        }

        if (shouldUseLlm(config)) {
          await warmMcp();
          session.abort = new AbortController();
          try {
            const out = await runLlmAgentLoop(ctx, config, text, {
              history: session.history,
              signal: session.abort.signal,
              attachments: attachments.length ? attachments : undefined,
              hostContext: {
                diagnostics: params.diagnostics ? () => params.diagnostics! : undefined,
                terminal: params.terminal ? () => params.terminal! : undefined,
              },
            });
            session.history = out.messages.filter((m) => m.role !== "system");
            if (mode === "plan" && out.text.trim()) {
              const planPath = writePlanArtifact({
                cwd: workspaceRoot,
                task: stripModeTags(text) || "Untitled task",
                body: out.text,
                generatedBy: `${out.provider}/${out.model}`,
                quiet: true,
              });
              sessionUpdate(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: `\n已写入 Plan 工件：${planPath}\n在 Agent 模式点击「按此计划执行」。\n`,
                },
              });
            }
            saveSession({
              id: sessionId,
              workspaceRoot,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              history: session.history,
            });
            sendResult(id, { stopReason: "end_turn", usage: out.usage, checkpointId: out.checkpointId });
            return;
          } finally {
            session.abort = undefined;
          }
        } else {
          runDeterministicTurn(ctx, text);
        }
        sendResult(id, { stopReason: "end_turn" });
      } catch (err) {
        runHooks(workspaceRoot, "Error", {
          sessionId,
          errorMessage: err instanceof Error ? err.message : String(err),
          errorSource: "session/prompt",
        });
        sendError(id, -32001, err instanceof Error ? err.message : String(err));
      } finally {
        session.busy = false;
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  }

  // Best-effort SessionEnd for all live sessions on shutdown (fires once).
  let ended = false;
  const onExit = (): void => {
    if (ended) return;
    ended = true;
    disposeAllMcpRegistries();
    for (const s of sessions.keys()) {
      try {
        runHooks(workspaceRoot, "SessionEnd", { sessionId: s });
      } catch {
        /* shutdown must not throw */
      }
    }
  };
  process.on("exit", onExit);
  rl.on("close", onExit);

  process.stderr.write(
    `[wanwu-native] ready workspace=${workspaceRoot} llm=${shouldUseLlm(config) ? "on" : "deterministic"}\n`,
  );
}

// Only auto-start when acpServer is executed directly (e.g. `tsx src/native/acpServer.ts`).
// Bundled/CLI entrypoints (`index.ts --wanwu-internal-acp`, `acpBridge.ts`) invoke startNativeAcpStdioServer() explicitly.
const isDirectEntry =
  typeof process.argv[1] === "string" &&
  /(?:^|[\\/])acpServer\.(?:[cm]?[jt]s)$/.test(process.argv[1]);

if (isDirectEntry) {
  startNativeAcpStdioServer();
}
