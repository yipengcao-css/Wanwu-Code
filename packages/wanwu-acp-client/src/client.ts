import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as readline from "node:readline";
import {
  extractArtifact,
  extractFocus,
  extractSteps,
  extractText,
  extractThought,
  extractTool,
  extractWorkflowState,
  formatPermissionSummary,
  type ExtractedArtifact,
  type ExtractedStep,
} from "./extract.js";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export interface AcpPermissionRequest {
  id: number;
  toolName: string;
  summary: string;
  risk?: string;
}

export interface AcpBrowserRequest {
  id: number;
  params: {
    action: string;
    url?: string;
    target?: string;
    query?: string;
    text?: string;
    selector?: string;
    direction?: string;
    waitMs?: number;
    pressEnter?: boolean;
    doubleClick?: boolean;
    path?: string;
  };
}

export interface AcpEditProposal {
  path: string;
  before: string;
  after: string;
}

export type AcpStepItem = ExtractedStep;
export type AcpArtifact = ExtractedArtifact;

export interface AcpAskUserQuestion {
  question: string;
  options: string[];
  isMultiSelect?: boolean;
}

export interface AcpAskUserRequest {
  id: number;
  sessionId?: string;
  questions: AcpAskUserQuestion[];
}

export interface AcpCompactResult {
  compacted: boolean;
  beforeTokens: number;
  afterTokens: number;
  droppedCount: number;
  maskedToolOutputs: number;
  messageCount: number;
}

export interface AcpClientOptions {
  clientName?: string;
  clientVersion?: string;
  protocolVersion?: string;
  hostBrowser?: boolean;
}

export class AcpClient extends EventEmitter {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private rl: readline.Interface | undefined;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly protocolVersion: string;
  private readonly hostBrowser: boolean;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    opts?: AcpClientOptions,
  ) {
    super();
    this.clientName = opts?.clientName ?? "wanwu-acp-client";
    this.clientVersion = opts?.clientVersion ?? "1.0.0-beta";
    this.protocolVersion = opts?.protocolVersion ?? "0.1.0-wanwu";
    this.hostBrowser = opts?.hostBrowser === true;
    this.rl = readline.createInterface({ input: child.stdout });
    this.rl.on("line", (line) => this.onLine(line));
    child.stderr.on("data", (buf: Buffer) => {
      this.emit("notification", "stderr", buf.toString("utf8"));
    });
    const failPending = (reason: string): void => {
      for (const [, p] of this.pending) {
        p.reject(new Error(reason));
      }
      this.pending.clear();
    };
    child.on("exit", (code) => {
      failPending(`ACP process exited (${code ?? "signal"})`);
      this.emit("exit", code);
    });
    child.on("error", (err) => {
      failPending(`ACP process error: ${err.message}`);
      this.emit("error", err);
    });
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch (err) {
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
      return;
    }

    if (
      typeof msg.id === "number" &&
      !("method" in msg) &&
      (msg.result !== undefined || msg.error !== undefined)
    ) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const e = msg.error as { message?: string };
        pending.reject(new Error(e.message ?? "ACP error"));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method === "string" && msg.id !== undefined) {
      if (msg.method === "session/request_permission") {
        const params = (msg.params ?? {}) as {
          toolCall?: { title?: string; rawInput?: string };
          verdict?: { risk?: string; reason?: string };
        };
        const toolName = params.toolCall?.title ?? "Tool";
        const raw = params.toolCall?.rawInput ?? "";
        const req: AcpPermissionRequest = {
          id: Number(msg.id),
          toolName,
          summary: formatPermissionSummary(toolName, raw, params.verdict?.reason),
          risk: params.verdict?.risk,
        };
        this.emit("permission", req);
        return;
      }
      if (msg.method === "host/browser") {
        const req: AcpBrowserRequest = {
          id: Number(msg.id),
          params: (msg.params ?? { action: "read" }) as AcpBrowserRequest["params"],
        };
        this.emit("browser", req);
        return;
      }
      if (msg.method === "session/ask_user") {
        const params = (msg.params ?? {}) as {
          sessionId?: string;
          questions?: AcpAskUserQuestion[];
        };
        const req: AcpAskUserRequest = {
          id: Number(msg.id),
          sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
          questions: Array.isArray(params.questions) ? params.questions : [],
        };
        this.emit("askUser", req);
        return;
      }
      this.emit("notification", msg.method, msg.params);
      return;
    }

    if (typeof msg.method === "string") {
      if (msg.method === "host/browser") {
        const req: AcpBrowserRequest = {
          id: Number(msg.id),
          params: (msg.params ?? { action: "read" }) as AcpBrowserRequest["params"],
        };
        this.emit("browser", req);
        return;
      }
      if (msg.method === "session/ask_user") {
        const params = (msg.params ?? {}) as {
          sessionId?: string;
          questions?: AcpAskUserQuestion[];
        };
        const req: AcpAskUserRequest = {
          id: Number(msg.id),
          sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
          questions: Array.isArray(params.questions) ? params.questions : [],
        };
        this.emit("askUser", req);
        return;
      }
      this.emit("notification", msg.method, msg.params);
      const tool = extractTool(msg.params);
      if (tool) {
        this.emit("tool", tool);
      }
      const edit = extractEdit(msg.params);
      if (edit) {
        this.emit("edit", edit);
      }
      const thought = extractThought(msg.params);
      if (thought) {
        this.emit("thought", thought);
      }
      const text = extractText(msg.params);
      if (text) {
        this.emit("message", text);
      }
      const workflowState = extractWorkflowState(msg.params);
      if (workflowState) {
        this.emit("workflow", workflowState);
      }
      const steps = extractSteps(msg.params);
      if (steps) {
        this.emit("steps", steps);
      }
      const focus = extractFocus(msg.params);
      if (focus !== undefined) {
        this.emit("focus", focus);
      }
      const artifact = extractArtifact(msg.params);
      if (artifact) {
        this.emit("artifact", artifact);
      }
    }
  }

  respond(id: number, result: unknown): void {
    if (this.child.killed || this.child.stdin.destroyed) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.child.killed || this.child.stdin.destroyed) {
      return Promise.reject(new Error(`ACP process not running (${method})`));
    }
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async initialize(): Promise<unknown> {
    return this.request("initialize", {
      protocolVersion: this.protocolVersion,
      clientInfo: { name: this.clientName, version: this.clientVersion },
      capabilities: { hostBrowser: this.hostBrowser },
    });
  }

  async newSession(cwd?: string): Promise<string> {
    const result = (await this.request("session/new", { cwd: cwd ?? process.cwd() })) as {
      sessionId?: string;
    };
    return result.sessionId ?? "unknown";
  }

  async renameSession(sessionId: string, title: string): Promise<boolean> {
    const result = (await this.request("session/rename", { sessionId, title })) as { ok?: boolean };
    return Boolean(result?.ok);
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const result = (await this.request("session/delete", { sessionId })) as { removed?: boolean };
    return Boolean(result?.removed);
  }

  async loadSession(sessionId: string): Promise<{ sessionId: string; history?: unknown[] }> {
    const result = (await this.request("session/load", { sessionId })) as {
      sessionId?: string;
      history?: unknown[];
    };
    return { sessionId: result.sessionId ?? sessionId, history: result.history };
  }

  async listSessions(): Promise<{
    sessions: Array<{
      id: string;
      createdAt?: string;
      updatedAt?: string;
      messages?: number;
      preview?: string;
      title?: string;
    }>;
  }> {
    const result = (await this.request("session/list", {})) as {
      sessions?: Array<{
        id: string;
        createdAt?: string;
        updatedAt?: string;
        messages?: number;
        preview?: string;
        title?: string;
      }>;
    };
    return { sessions: result.sessions ?? [] };
  }

  async cancelSession(sessionId?: string): Promise<void> {
    await this.request("session/cancel", sessionId ? { sessionId } : {});
  }

  async compactSession(sessionId?: string, keepRecent?: number): Promise<AcpCompactResult> {
    const result = (await this.request("session/compact", {
      ...(sessionId ? { sessionId } : {}),
      ...(keepRecent ? { keepRecent } : {}),
    })) as Partial<AcpCompactResult>;
    return {
      compacted: Boolean(result?.compacted),
      beforeTokens: Number(result?.beforeTokens ?? 0),
      afterTokens: Number(result?.afterTokens ?? 0),
      droppedCount: Number(result?.droppedCount ?? 0),
      maskedToolOutputs: Number(result?.maskedToolOutputs ?? 0),
      messageCount: Number(result?.messageCount ?? 0),
    };
  }

  async prompt(
    sessionId: string,
    text: string,
    context?: {
      diagnostics?: string;
      terminal?: string;
      images?: string[];
      files?: string[];
      attachments?: Array<{ path?: string; data?: string; mediaType?: string }>;
    },
  ): Promise<unknown> {
    return this.request("session/prompt", {
      sessionId,
      prompt: text,
      text,
      ...(context?.diagnostics ? { diagnostics: context.diagnostics } : {}),
      ...(context?.terminal ? { terminal: context.terminal } : {}),
      ...(context?.images?.length ? { images: context.images } : {}),
      ...(context?.files?.length ? { files: context.files } : {}),
      ...(context?.attachments?.length ? { attachments: context.attachments } : {}),
    });
  }

  dispose(): void {
    for (const [, p] of this.pending) {
      p.reject(new Error("ACP client disposed"));
    }
    this.pending.clear();
    this.rl?.close();
    if (!this.child.killed) {
      this.child.kill();
    }
  }
}

function extractEdit(params: unknown): AcpEditProposal | undefined {
  if (!params || typeof params !== "object") return undefined;
  const p = params as Record<string, unknown>;
  const update = p.update as Record<string, unknown> | undefined;
  if (update?.sessionUpdate !== "tool_call") return undefined;
  // Only pending diffs are review proposals; applied edits are informational.
  if (update.status !== "pending") return undefined;
  const content = update.content as Record<string, unknown> | undefined;
  if (content?.type !== "diff") return undefined;
  const path = content.path;
  const before = content.before;
  const after = content.after;
  if (typeof path !== "string" || typeof before !== "string" || typeof after !== "string") {
    return undefined;
  }
  return { path, before, after };
}
