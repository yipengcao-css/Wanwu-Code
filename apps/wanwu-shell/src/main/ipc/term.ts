import { ipcMain, type BrowserWindow } from "electron";
import type { IPty } from "node-pty";
import { resolveShell } from "../shellResolve.js";

const ptys = new Map<string, IPty>();
const startingPtys = new Map<string, Promise<boolean>>();

async function loadPty(): Promise<typeof import("node-pty")> {
  return import("node-pty");
}

function sendTermData(getWin: () => BrowserWindow | null, id: string, data: string): void {
  const win = getWin();
  if (win && !win.isDestroyed()) {
    win.webContents.send("term:data", { id, data });
  }
}

export function registerTermIpc(getRoot: () => string | null, getWin: () => BrowserWindow | null): void {
  ipcMain.handle("term:start", async (_e, id: string, cols?: number, rows?: number) => {
    const termId = id || "t1";
    if (ptys.has(termId)) return true;
    const inflight = startingPtys.get(termId);
    if (inflight) return inflight;
    const startPromise = (async () => {
      const cwd = getRoot() ?? process.cwd();
      const shell = resolveShell();
      const pty = await loadPty();
      if (ptys.has(termId)) return true;
      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        TERM_PROGRAM: "Wanwu-Code",
        PYTHONIOENCODING: process.env.PYTHONIOENCODING || "utf-8",
      };
      if (!env.LANG) env.LANG = "en_US.UTF-8";
      const proc = pty.spawn(shell.file, shell.args, {
        name: "xterm-256color",
        cols: Math.max(2, cols ?? 80),
        rows: Math.max(1, rows ?? 24),
        cwd,
        env,
      });
      ptys.set(termId, proc);
      proc.onData((data) => {
        sendTermData(getWin, termId, data);
      });
      proc.onExit(({ exitCode }) => {
        sendTermData(getWin, termId, `\r\n[shell exited ${exitCode} · ${shell.label}]\r\n`);
        if (ptys.get(termId) === proc) {
          ptys.delete(termId);
        }
      });
      return true;
    })().finally(() => {
      startingPtys.delete(termId);
    });
    startingPtys.set(termId, startPromise);
    return startPromise;
  });

  ipcMain.handle("term:write", (_e, id: string, data: string) => {
    const proc = ptys.get(id || "t1");
    if (!proc) return false;
    proc.write(data);
    return true;
  });

  ipcMain.handle("term:resize", (_e, id: string, cols: number, rows: number) => {
    const proc = ptys.get(id || "t1");
    if (!proc) return false;
    try {
      proc.resize(Math.max(2, cols), Math.max(1, rows));
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle("term:stop", (_e, id: string) => {
    const termId = id || "t1";
    const proc = ptys.get(termId);
    if (proc) {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      ptys.delete(termId);
    }
    return true;
  });
}

export function disposeTerm(): void {
  for (const proc of ptys.values()) {
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
  }
  ptys.clear();
}
