import { app, ipcMain, type BrowserWindow } from "electron";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AcpClient,
  type AcpArtifact,
  type AcpAskUserRequest,
  type AcpBrowserRequest,
  type AcpEditProposal,
  type AcpPermissionRequest,
  type AcpStepItem,
} from "@wanwu/acp-client";
import { resolveShellAcpLaunch } from "../acpLaunch.js";
import {
  isUnknownSessionError,
  planSessionBind,
  shouldCreateFreshSession,
  shouldResetAcpSession,
} from "../acpSession.js";
import { executeHostBrowserAction } from "./browser.js";
import { noteQueriedTicketNumber } from "./fs.js";
import { kustoConfigEnv } from "./kusto.js";
import { mailProfileEnv } from "./mail.js";
import { acpCredentialEnv } from "./settings.js";
import { extractTicketNumber, extractUnambiguousTicketNumber } from "../desktopWorkspace.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/** apps/wanwu-shell/dist/electron → repo root (dev / unpacked). */
function findRepoRoot(): string {
  return path.resolve(here, "../../../../");
}

let client: AcpClient | undefined;
let child: ChildProcessWithoutNullStreams | undefined;
let sessionId: string | undefined;
/** Session ids created or loaded in the current ACP process. */
const liveSessions = new Set<string>();
/** Workspace cwd the current ACP child was launched with. */
let clientCwd: string | undefined;
/** In-flight boot so two ensure() calls share one child. */
let booting: Promise<void> | undefined;
let bootGeneration = 0;
let turnAssistantBuffer = "";
let capturingTurnText = false;

function inspectToolForTicket(tool: { title?: string; detail?: string; status?: string }): void {
  const detail = tool.detail ?? "";
  if (!detail) return;
  if (tool.title === "DraftEmail") {
    const start = detail.indexOf("[[WANWU_MAIL_DRAFT]]");
    const end = detail.indexOf("[[/WANWU_MAIL_DRAFT]]");
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(detail.slice(start + "[[WANWU_MAIL_DRAFT]]".length, end)) as {
          subject?: string;
        };
        const sr = extractTicketNumber(parsed.subject);
        if (sr) {
          noteQueriedTicketNumber(sr, 2);
          return;
        }
      } catch {
        /* ignore */
      }
    }
    const fallback = extractTicketNumber(detail);
    if (fallback) noteQueriedTicketNumber(fallback, 2);
  }
}

function broadcast(win: BrowserWindow | null, channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

function startNativeAcp(cwd: string): AcpClient {
  const plan = resolveShellAcpLaunch({
    workspaceRoot: cwd,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    execPath: process.execPath,
    repoRoot: app.isPackaged ? undefined : findRepoRoot(),
  });
  child = spawn(plan.command, plan.args, {
    cwd: plan.spawnCwd,
    env: {
      ...process.env,
      ...acpCredentialEnv(),
      ...mailProfileEnv(),
      ...kustoConfigEnv(),
      ...plan.env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  return new AcpClient(child, {
    clientName: "wanwu-shell",
    clientVersion: "1.0.0-beta",
    protocolVersion: "0.1.0-wanwu",
    hostBrowser: true,
  });
}

function rememberSession(id: string, getWin: () => BrowserWindow | null, cwd: string): string {
  sessionId = id;
  liveSessions.add(id);
  broadcast(getWin(), "acp:session", { sessionId: id, cwd });
  return id;
}

async function bootClient(root: string, getWin: () => BrowserWindow | null): Promise<void> {
  if (client && shouldResetAcpSession(clientCwd, root)) {
    disposeAcp();
  }
  if (client) return;
  const generation = bootGeneration;
  if (!booting) {
    booting = (async () => {
      const next = startNativeAcp(root);
      client = next;
      clientCwd = root;
      next.on("message", (text: string) => {
        if (capturingTurnText && turnAssistantBuffer.length < 16_000) {
          turnAssistantBuffer += text;
        }
        broadcast(getWin(), "acp:message", text);
      });
      next.on("thought", (text: string) => broadcast(getWin(), "acp:thought", text));
      next.on("tool", (tool) => {
        inspectToolForTicket(tool);
        broadcast(getWin(), "acp:tool", tool);
      });
      next.on("error", (err: Error) => broadcast(getWin(), "acp:error", err.message));
      // Always re-read the window: a captured `win` is null if ensure() raced createWindow.
      next.on("permission", (req: AcpPermissionRequest) =>
        broadcast(getWin(), "acp:permission", req),
      );
      next.on("browser", (req: AcpBrowserRequest) => {
        void executeHostBrowserAction(req.params, getWin)
          .then((res) => next.respond(req.id, res))
          .catch((err: unknown) =>
            next.respond(req.id, {
              ok: false,
              text: err instanceof Error ? err.message : String(err),
            }),
          );
      });
      next.on("edit", (edit: AcpEditProposal) => broadcast(getWin(), "acp:edit", edit));
      next.on("workflow", (state: string) => broadcast(getWin(), "acp:workflow", state));
      next.on("steps", (steps: AcpStepItem[]) => broadcast(getWin(), "acp:steps", steps));
      next.on("focus", (focus: string) => broadcast(getWin(), "acp:focus", focus));
      next.on("artifact", (artifact: AcpArtifact) => broadcast(getWin(), "acp:artifact", artifact));
      next.on("askUser", (req: AcpAskUserRequest) => broadcast(getWin(), "acp:askUser", req));
      next.once("exit", () => {
        if (client === next) disposeAcp();
      });
      try {
        await next.initialize();
      } catch (err) {
        if (client === next) disposeAcp();
        throw err;
      }
    })().finally(() => {
      if (bootGeneration === generation) booting = undefined;
    });
  }
  await booting;
}

/** Serializes session create/load so two ensure() calls cannot mint two ids. */
let binding: Promise<void> | undefined;

/** Select a live session, or load it from disk. Optionally mint a new one if the file is gone. */
async function bindSession(
  root: string,
  getWin: () => BrowserWindow | null,
  requestedId: string | undefined,
  fallbackNew: boolean,
): Promise<string | undefined> {
  while (binding) await binding;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  binding = gate;
  try {
    return await bindSessionUnlocked(root, getWin, requestedId, fallbackNew);
  } finally {
    if (binding === gate) binding = undefined;
    release();
  }
}

async function bindSessionUnlocked(
  root: string,
  getWin: () => BrowserWindow | null,
  requestedId: string | undefined,
  fallbackNew: boolean,
): Promise<string | undefined> {
  if (!client) throw new Error("ACP not ready");
  const plan = planSessionBind(requestedId, liveSessions);
  if (plan === "use") {
    sessionId = requestedId!.trim();
    return sessionId;
  }
  if (plan === "load") {
    try {
      const loaded = await client.loadSession(requestedId!.trim());
      return rememberSession(loaded.sessionId, getWin, clientCwd ?? root);
    } catch (err) {
      if (!fallbackNew) throw err;
    }
  }
  if (shouldCreateFreshSession(plan, sessionId)) {
    const created = await client.newSession(root);
    return rememberSession(created, getWin, root);
  }
  return sessionId;
}

async function ensureClient(
  root: string,
  getWin: () => BrowserWindow | null,
  resumeId?: string,
  opts?: { fallbackNew?: boolean },
): Promise<string | undefined> {
  await bootClient(root, getWin);
  if (!client) throw new Error("ACP not ready");
  return bindSession(root, getWin, resumeId, opts?.fallbackNew !== false);
}

export function registerAcpIpc(
  getRoot: () => string | null,
  getWin: () => BrowserWindow | null,
  onPromptComplete?: () => Promise<{ from: string; to: string; ticketNumber: string } | null>,
): void {
  ipcMain.handle("acp:ensure", async (_e, resumeId?: string) => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    const id = await ensureClient(root, getWin, resumeId);
    return { sessionId: id, cwd: clientCwd };
  });

  ipcMain.handle(
    "acp:prompt",
    async (
      _e,
      text: string,
      context?: { diagnostics?: string; terminal?: string; images?: string[]; files?: string[] },
      targetSessionId?: string,
    ) => {
      const root = getRoot();
      if (!root) throw new Error("no workspace open");
      const boundId = await ensureClient(root, getWin, targetSessionId?.trim() || sessionId, {
        fallbackNew: true,
      });
      if (!client || !boundId) throw new Error("ACP not ready");
      let activeId = boundId;
      sessionId = activeId;
      const send = async (): Promise<unknown> => {
        if (!client || !activeId || !liveSessions.has(activeId)) {
          const rebound = await ensureClient(root, getWin, activeId, { fallbackNew: true });
          if (!client || !rebound) throw new Error("ACP not ready");
          activeId = rebound;
          sessionId = activeId;
        }
        const out = await client.prompt(activeId, text, context);
        if (out && typeof out === "object") {
          return { ...(out as Record<string, unknown>), sessionId: activeId };
        }
        return out;
      };
      const runPromptWithRecovery = async (): Promise<unknown> => {
        turnAssistantBuffer = "";
        capturingTurnText = true;
        try {
          try {
            return await send();
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (!isUnknownSessionError(message) || !activeId) throw err;
            liveSessions.delete(activeId);
            const recovered = await ensureClient(root, getWin, activeId, { fallbackNew: true });
            if (!recovered) throw err;
            activeId = recovered;
            sessionId = activeId;
            return await send();
          }
        } finally {
          capturingTurnText = false;
        }
      };

      const result = await runPromptWithRecovery();
      const assistantTicket = extractUnambiguousTicketNumber(turnAssistantBuffer);
      if (assistantTicket) noteQueriedTicketNumber(assistantTicket, 0);
      await onPromptComplete?.().catch(() => null);
      return result;
    },
  );

  /** Start a fresh ACP session on the existing backend (keeps process; clears model history). */
  ipcMain.handle("acp:newChat", async () => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    await bootClient(root, getWin);
    if (!client) throw new Error("ACP not ready");
    const created = await client.newSession(root);
    rememberSession(created, getWin, root);
    return { sessionId, cwd: root };
  });

  ipcMain.handle("acp:cancel", async () => {
    if (!client || !sessionId) return false;
    await client.cancelSession(sessionId);
    return true;
  });

  ipcMain.handle("acp:compact", async (_e, targetSessionId?: string) => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    const activeId = targetSessionId?.trim() || sessionId;
    if (!client || !activeId) {
      return {
        compacted: false,
        beforeTokens: 0,
        afterTokens: 0,
        droppedCount: 0,
        maskedToolOutputs: 0,
        messageCount: 0,
      };
    }
    return client.compactSession(activeId);
  });

  ipcMain.handle("acp:setSession", async (_e, nextId: string) => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    const id = await ensureClient(root, getWin, String(nextId), { fallbackNew: false });
    return { sessionId: id };
  });

  ipcMain.handle("acp:listSessions", async () => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    await bootClient(root, getWin);
    if (!client) throw new Error("ACP not ready");
    return client.listSessions();
  });

  ipcMain.handle("acp:loadSession", async (_e, nextId: string) => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    await bootClient(root, getWin);
    if (!client) throw new Error("ACP not ready");
    try {
      const loaded = await client.loadSession(String(nextId));
      rememberSession(loaded.sessionId, getWin, root);
      return loaded;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/session not found/i.test(message)) {
        return { sessionId: String(nextId), missing: true, history: [] as unknown[] };
      }
      throw err;
    }
  });

  ipcMain.handle("acp:renameSession", async (_e, rawId: string, title: string) => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    await bootClient(root, getWin);
    if (!client) throw new Error("ACP not ready");
    const ok = await client.renameSession(String(rawId), String(title));
    return { ok };
  });

  ipcMain.handle("acp:deleteSession", async (_e, rawId: string) => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    const id = String(rawId).trim();
    if (!/^[\w.-]+$/.test(id)) throw new Error("invalid session id");
    liveSessions.delete(id);
    if (sessionId === id) sessionId = undefined;
    if (client) {
      try {
        await client.deleteSession(id);
        return { ok: true };
      } catch {
        /* Older backends have no session/delete; remove the file locally. */
      }
    }
    const file = path.join(root, ".wanwu", "sessions", `${id}.json`);
    const rel = path.relative(root, file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("invalid session path");
    if (existsSync(file)) unlinkSync(file);
    return { ok: true };
  });

  // send/on — not invoke/handle. Nested invoke behind an in-flight acp:prompt
  // deadlocks on Electron (permission click never reaches the ACP child → 120s timeout).
  ipcMain.on("acp:respondPermission", (_e, id: number, optionId: string) => {
    client?.respond(Number(id), { optionId: String(optionId) });
  });

  ipcMain.on(
    "acp:respondAskUser",
    (
      _e,
      id: number,
      response: {
        cancelled?: boolean;
        answers?: Array<{ question: string; selected: string[]; customText?: string }>;
      },
    ) => {
      client?.respond(Number(id), response ?? { cancelled: true, answers: [] });
    },
  );

  ipcMain.handle("acp:dispose", () => {
    disposeAcp();
    return true;
  });
}

export function disposeAcp(): void {
  bootGeneration += 1;
  client?.dispose();
  client = undefined;
  child = undefined;
  sessionId = undefined;
  liveSessions.clear();
  clientCwd = undefined;
  booting = undefined;
}

/** Call when the shell workspace root changes or clears (breaks ACP singleton). */
export function onWorkspaceRootChanged(prev: string | null, next: string | null): void {
  if (!next || shouldResetAcpSession(prev ?? clientCwd, next) || shouldResetAcpSession(clientCwd, next)) {
    disposeAcp();
  }
}
