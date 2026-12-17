import { app, BrowserWindow, dialog, ipcMain } from "electron";
import fs from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import {
  createDesktopWorkspace,
  extractTicketNumber,
  normalizeTicketNumber,
  promoteAutoDesktopWorkspace,
  resolveTicketForNewWorkspace,
} from "../desktopWorkspace.js";
import { peekActiveBrowserTicketNumber } from "./browser.js";
import { existingDirectories } from "../existingDirs.js";
import { LIST_SKIP, shouldListEntry } from "../listFilter.js";
import { resolveInsideRoot } from "../pathSandbox.js";

export type DirEntry = {
  name: string;
  path: string;
  type: "file" | "dir";
};

async function listDir(root: string, rel = "."): Promise<DirEntry[]> {
  const abs = resolveInsideRoot(root, rel);
  const names = await fs.readdir(abs);
  const out: DirEntry[] = [];
  for (const name of names.sort()) {
    if (!shouldListEntry(name)) continue;
    const childAbs = path.join(abs, name);
    let st;
    try {
      st = await fs.stat(childAbs);
    } catch {
      continue;
    }
    const childRel = path.relative(root, childAbs).split(path.sep).join("/");
    out.push({
      name,
      path: childRel,
      type: st.isDirectory() ? "dir" : "file",
    });
  }
  return out;
}

const SEARCH_MAX_RESULTS = 200;
const SEARCH_MAX_FILE_BYTES = 512 * 1024;

async function walkForSearch(root: string, dir: string, out: string[], cap: number): Promise<void> {
  if (out.length >= cap) return;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (LIST_SKIP.has(name)) continue;
    const abs = path.join(dir, name);
    let st;
    try {
      st = await fs.stat(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      await walkForSearch(root, abs, out, cap);
    } else if (st.isFile() && st.size <= SEARCH_MAX_FILE_BYTES) {
      out.push(path.relative(root, abs).split(path.sep).join("/"));
      if (out.length >= cap) return;
    }
  }
}

export type SearchHit = { path: string; line: number; text: string };

async function searchInWorkspace(root: string, query: string): Promise<SearchHit[]> {
  const files: string[] = [];
  await walkForSearch(root, root, files, 2000);
  let re: RegExp;
  try {
    re = new RegExp(query, "i");
  } catch {
    re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
  const hits: SearchHit[] = [];
  for (const rel of files) {
    if (hits.length >= SEARCH_MAX_RESULTS) break;
    let text: string;
    try {
      text = await fs.readFile(path.join(root, rel), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue; // binary
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (re.test(lines[i]!)) {
        hits.push({ path: rel, line: i + 1, text: lines[i]!.trim().slice(0, 200) });
        if (hits.length >= SEARCH_MAX_RESULTS) break;
      }
    }
  }
  return hits;
}

let watcher: FSWatcher | undefined;
let watchTimer: ReturnType<typeof setTimeout> | undefined;
const pendingChangedPaths = new Set<string>();
/** Set only when Wanwu auto-created a temporary `Desktop/Wanwu-...` folder waiting for a queried SR#. */
let autoPendingRenameRoot: string | null = null;
let pendingQueriedTicket: { number: string; priority: number } | null = null;
/** Remember the workspace left when starting a new chat so stale browser tabs don't bounce back to it. */
let previousSessionWorkspaceRoot: string | null = null;

export function clearAutoWorkspaceTracking(): void {
  autoPendingRenameRoot = null;
  pendingQueriedTicket = null;
}

/**
 * Record a full ticket/SR number discovered during an agent turn.
 * Higher priority (e.g. DraftEmail=2) overrides lower priority (browser=1, assistant text=0).
 */
export function noteQueriedTicketNumber(raw?: string | null, priority = 1): void {
  if (!autoPendingRenameRoot) return;
  const sr = normalizeTicketNumber(raw) ?? extractTicketNumber(raw);
  if (!sr) return;
  if (!pendingQueriedTicket || priority >= pendingQueriedTicket.priority) {
    pendingQueriedTicket = { number: sr, priority };
  }
}

export async function finalizeAutoTicketWorkspace(opts: {
  getRoot: () => string | null;
  applyRenamedRoot: (nextRoot: string) => void;
  beforeRename: () => void;
  getWin: () => BrowserWindow | null;
}): Promise<{ from: string; to: string; ticketNumber: string } | null> {
  const fromDir = autoPendingRenameRoot;
  const ticket = pendingQueriedTicket?.number;
  if (!fromDir || !ticket) return null;
  const active = opts.getRoot();
  if (!active || path.resolve(active).toLowerCase() !== path.resolve(fromDir).toLowerCase()) {
    clearAutoWorkspaceTracking();
    return null;
  }

  stopWatching();
  opts.beforeRename();

  const promoted = await promoteAutoDesktopWorkspace(fromDir, ticket);
  clearAutoWorkspaceTracking();
  if (!promoted) {
    startWatching(active, opts.getWin);
    return null;
  }

  opts.applyRenamedRoot(promoted.root);
  startWatching(promoted.root, opts.getWin);
  opts.getWin()?.webContents.send("workspace:renamed", {
    from: fromDir,
    to: promoted.root,
    ticketNumber: promoted.ticketNumber,
  });
  return { from: fromDir, to: promoted.root, ticketNumber: promoted.ticketNumber };
}

export function stopWatching(): void {
  watcher?.close();
  watcher = undefined;
  if (watchTimer) {
    clearTimeout(watchTimer);
    watchTimer = undefined;
  }
  pendingChangedPaths.clear();
}

function startWatching(root: string, getWin: () => BrowserWindow | null): void {
  stopWatching();
  try {
    watcher = watch(root, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const rel = filename.split(path.sep).join("/");
      const first = rel.split("/")[0] ?? "";
      if (LIST_SKIP.has(first)) return;
      pendingChangedPaths.add(rel);
      // Debounce bursts (saves, formatter runs) without dropping earlier dirty paths.
      if (watchTimer) clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        watchTimer = undefined;
        const batch = [...pendingChangedPaths];
        pendingChangedPaths.clear();
        const win = getWin();
        if (!win || win.isDestroyed()) return;
        for (const changed of batch.slice(0, 20)) {
          win.webContents.send("fs:changed", changed);
        }
      }, 250);
    });
  } catch {
    // recursive watch unsupported (old Linux Node) — degrade silently
  }
}

export function registerFsIpc(
  getRoot: () => string | null,
  setRoot: (r: string | null) => void,
  getWin?: () => BrowserWindow | null,
): void {
  const setRootAndWatch = (r: string | null): void => {
    if (!r) {
      stopWatching();
      setRoot(null);
      return;
    }
    setRoot(r);
    if (getWin) startWatching(r, getWin);
  };

  ipcMain.handle("workspace:getRoot", () => getRoot());

  ipcMain.handle("workspace:clear", () => {
    const prev = getRoot();
    if (prev) previousSessionWorkspaceRoot = prev;
    clearAutoWorkspaceTracking();
    setRootAndWatch(null);
    return true;
  });

  ipcMain.handle("workspace:existing", (_e, dirs: unknown) => {
    const list = Array.isArray(dirs) ? dirs.map((item) => String(item)) : [];
    return existingDirectories(list);
  });

  ipcMain.handle("workspace:openDialog", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts = { properties: ["openDirectory" as const] };
    const result =
      win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts);
    if (result.canceled || !result.filePaths[0]) return null;
    previousSessionWorkspaceRoot = null;
    clearAutoWorkspaceTracking();
    setRootAndWatch(result.filePaths[0]);
    return result.filePaths[0];
  });

  ipcMain.handle("workspace:openPath", async (_e, dirPath: string) => {
    const abs = path.resolve(dirPath);
    let st;
    try {
      st = await fs.stat(abs);
    } catch {
      throw new Error(`工作区目录不存在：${abs}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`目标路径不是文件夹：${abs}`);
    }
    previousSessionWorkspaceRoot = null;
    clearAutoWorkspaceTracking();
    setRootAndWatch(abs);
    return abs;
  });

  ipcMain.handle("workspace:ensureDesktop", async (_e, prompt?: string) => {
    const current = getRoot();
    if (current) return { root: current, created: false };
    const desktop = app.getPath("desktop");
    const promptText = typeof prompt === "string" ? prompt : "task";
    const browserTicket = await peekActiveBrowserTicketNumber();
    const detectedTicket = resolveTicketForNewWorkspace(
      promptText,
      browserTicket,
      previousSessionWorkspaceRoot,
    );
    const created = createDesktopWorkspace(desktop, promptText, detectedTicket);
    previousSessionWorkspaceRoot = null;
    if (created.isTicketWorkspace) {
      clearAutoWorkspaceTracking();
    } else {
      autoPendingRenameRoot = created.dir;
      pendingQueriedTicket = null;
    }
    setRootAndWatch(created.dir);
    return {
      root: created.dir,
      created: true,
      ticketNumber: created.ticketNumber ?? undefined,
    };
  });

  ipcMain.handle("fs:list", async (_e, rel?: string) => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    return listDir(root, rel ?? ".");
  });

  ipcMain.handle("fs:read", async (_e, rel: string) => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    const abs = resolveInsideRoot(root, rel);
    return fs.readFile(abs, "utf8");
  });

  ipcMain.handle("fs:write", async (_e, rel: string, content: string) => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    const abs = resolveInsideRoot(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
    return true;
  });

  ipcMain.handle("fs:search", async (_e, query: string) => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    if (!query.trim()) return [];
    return searchInWorkspace(root, query.trim());
  });

  ipcMain.handle("fs:listFiles", async () => {
    const root = getRoot();
    if (!root) throw new Error("no workspace open");
    const files: string[] = [];
    await walkForSearch(root, root, files, 500);
    return files;
  });

  // Watch workspace for external changes (formatter, git checkout, agent edits).
  const root = getRoot();
  if (root && getWin) startWatching(root, getWin);
}
