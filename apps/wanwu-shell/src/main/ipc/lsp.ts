import { ipcMain, type BrowserWindow } from "electron";
import { LspSessionManager } from "../lsp/sessionManager.js";
import { hasLspMapping } from "../lsp/uri.js";

let manager: LspSessionManager | undefined;
let managerRoot: string | undefined;

function broadcast(win: BrowserWindow | null, channel: string, payload: unknown): void {
  win?.webContents.send(channel, payload);
}

function ensureManager(
  root: string,
  getWin: () => BrowserWindow | null,
): LspSessionManager {
  if (manager && managerRoot === root) return manager;
  disposeLsp();
  manager = new LspSessionManager({
    workspaceRoot: root,
    onDiagnostics: (payload) => broadcast(getWin(), "lsp:diagnostics", payload),
    onError: (message) => broadcast(getWin(), "lsp:error", message),
  });
  managerRoot = root;
  return manager;
}

export function disposeLsp(): void {
  manager?.dispose();
  manager = undefined;
  managerRoot = undefined;
}

export function onWorkspaceRootChangedForLsp(prev: string | null, next: string | null): void {
  if (prev && prev !== next) disposeLsp();
}

export function registerLspIpc(
  getRoot: () => string | null,
  getWin: () => BrowserWindow | null,
): void {
  ipcMain.handle("lsp:ensure", async () => {
    const root = getRoot();
    if (!root) return { ok: false, reason: "no-workspace" };
    const m = ensureManager(root, getWin);
    return { ok: true, servers: m.listServers().map((s) => s.id) };
  });

  ipcMain.handle("lsp:didOpen", async (_e, relPath: string, text: string) => {
    const root = getRoot();
    if (!root || !hasLspMapping(relPath)) return false;
    const m = ensureManager(root, getWin);
    return m.didOpen(relPath, text);
  });

  ipcMain.handle("lsp:didChange", async (_e, relPath: string, text: string) => {
    const root = getRoot();
    if (!root || !manager || !hasLspMapping(relPath)) return false;
    return manager.didChange(relPath, text);
  });

  ipcMain.handle("lsp:didClose", async (_e, relPath: string) => {
    if (!manager || !hasLspMapping(relPath)) return false;
    return manager.didClose(relPath);
  });

  ipcMain.handle("lsp:format", async (_e, relPath: string) => {
    const root = getRoot();
    if (!root || !hasLspMapping(String(relPath))) return { available: false, edits: [] };
    const m = ensureManager(root, getWin);
    try {
      const edits = await m.formatDocument(String(relPath));
      if (edits == null) return { available: false, edits: [] };
      return { available: true, edits };
    } catch {
      return { available: false, edits: [] };
    }
  });

  ipcMain.handle(
    "lsp:codeAction",
    async (
      _e,
      relPath: string,
      text: string,
      range: { start: { line: number; character: number }; end: { line: number; character: number } },
      diagnostic: { message: string; severity?: number; source?: string; code?: string | number },
    ) => {
      const root = getRoot();
      if (!root || !hasLspMapping(String(relPath))) return [];
      const m = ensureManager(root, getWin);
      try {
        return await m.codeAction(String(relPath), String(text), range, diagnostic);
      } catch {
        return [];
      }
    },
  );

  ipcMain.handle("lsp:dispose", async () => {
    disposeLsp();
    return true;
  });

  ipcMain.handle(
    "lsp:request",
    async (
      _e,
      relPath: string,
      method: string,
      line: number,
      character: number,
      extra?: Record<string, unknown>,
    ) => {
      const root = getRoot();
      if (!root || !hasLspMapping(relPath)) return undefined;
      const m = ensureManager(root, getWin);
      try {
        return await m.languageRequest(relPath, method, line, character, extra);
      } catch {
        return undefined;
      }
    },
  );
}
