import {
  app,
  BrowserWindow,
  Menu,
  nativeTheme,
  session,
  shell,
} from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  finalizeAutoTicketWorkspace,
  noteQueriedTicketNumber,
  registerFsIpc,
  stopWatching,
} from "./ipc/fs.js";
import { disposeAcp, onWorkspaceRootChanged, registerAcpIpc } from "./ipc/acp.js";
import {
  disposeLsp,
  onWorkspaceRootChangedForLsp,
  registerLspIpc,
} from "./ipc/lsp.js";
import { disposeTerm, registerTermIpc } from "./ipc/term.js";
import { registerSettingsIpc } from "./ipc/settings.js";
import { registerAiIpc } from "./ipc/ai.js";
import { registerGitIpc } from "./ipc/git.js";
import { registerLibraryIpc } from "./ipc/library.js";
import { registerProblemsIpc } from "./ipc/problems.js";
import { registerCkptIpc } from "./ipc/ckpt.js";
import { registerMediaIpc } from "./ipc/media.js";
import { registerSkillsIpc } from "./ipc/skills.js";
import {
  attachBrowserWebContentsHandlers,
  disposeBrowserPopups,
  onBrowserTicketDetected,
  registerBrowserIpc,
} from "./ipc/browser.js";
import { registerMailIpc } from "./ipc/mail.js";
import { registerKustoIpc } from "./ipc/kusto.js";
import { disposeEpass, registerEpassIpc } from "./ipc/epass.js";
import { disposeVoice, registerVoiceIpc } from "./ipc/voice.js";
import { ensureUserSkillPackInstalled } from "./skillPackInstall.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let mainWindow: BrowserWindow | null = null;
let workspaceRoot: string | null =
  process.env.WANWU_SHELL_WORKSPACE?.trim() ||
  process.argv.find((a) => a.startsWith("--workspace="))?.slice("--workspace=".length) ||
  null;

nativeTheme.themeSource = "dark";

function send(channel: string): void {
  mainWindow?.webContents.send(channel);
}

function wireWindowHotkeys(win: BrowserWindow): void {
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = input.key.toLowerCase();
    // Alt+V toggles Antigravity-style voice dictation inside Agent Studio
    if (input.alt && !input.control && !input.meta && !input.shift && key === "v") {
      event.preventDefault();
      send("shell:toggle-voice");
      return;
    }
    const mod = input.control || input.meta;
    if (!mod) return;
    if (key === "i" && !input.alt && !input.shift) {
      event.preventDefault();
      send("shell:focus-agent");
    } else if (key === "`" && !input.alt) {
      event.preventDefault();
      send("shell:toggle-terminal");
    }
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    title: "Wanwu Code",
    backgroundColor: "#070B14",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
    },
  });

  Menu.setApplicationMenu(null);
  wireWindowHotkeys(mainWindow);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
        void shell.openExternal(parsed.toString()).catch(() => undefined);
      }
    } catch {
      /* ignore invalid URLs */
    }
    return { action: "deny" };
  });

  const devUrl = process.env.WANWU_SHELL_DEV_URL;
  if (devUrl) {
    const alts = [devUrl];
    try {
      const u = new URL(devUrl);
      if (u.hostname === "127.0.0.1") {
        u.hostname = "localhost";
        alts.push(u.toString());
      } else if (u.hostname === "localhost") {
        u.hostname = "127.0.0.1";
        alts.push(u.toString());
      }
    } catch {
      /* keep primary */
    }
    let tries = 0;
    const loadDev = (): void => {
      const url = alts[tries % alts.length] ?? devUrl;
      void mainWindow?.loadURL(url);
    };
    loadDev();
    mainWindow.webContents.on("did-fail-load", (_event, _code, desc, _url, isMainFrame) => {
      if (!isMainFrame || tries >= 24) return;
      if (!/ERR_CONNECTION_REFUSED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_RESET|ERR_NAME_NOT_RESOLVED/.test(desc)) {
        return;
      }
      tries += 1;
      setTimeout(loadDev, 350);
    });
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }

  mainWindow.webContents.on("did-finish-load", () => {
    // Default: focus Agent Studio after cold start
    setTimeout(() => send("shell:focus-agent"), 200);
  });

  mainWindow.on("closed", () => {
    disposeBrowserPopups();
    mainWindow = null;
  });
}

app.on("web-contents-created", (_event, contents) => {
  if (contents.getType() !== "webview") return;
  attachBrowserWebContentsHandlers(contents);
});

app.whenReady().then(() => {
  ensureUserSkillPackInstalled();
  // Grant microphone capture only to the main Wanwu shell renderer (never external webviews).
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    const isMainApp = Boolean(mainWindow && wc === mainWindow.webContents);
    if (isMainApp && permission === "media") {
      callback(true);
      return;
    }
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission) => {
    const isMainApp = Boolean(mainWindow && wc === mainWindow.webContents);
    return isMainApp && permission === "media";
  });
  registerFsIpc(
    () => workspaceRoot,
    (r) => {
      const prev = workspaceRoot;
      onWorkspaceRootChanged(prev, r);
      onWorkspaceRootChangedForLsp(prev, r);
      workspaceRoot = r;
      // Terminal cwd is bound at spawn time; force restart on workspace switch.
      disposeTerm();
      mainWindow?.webContents.send("workspace:changed", r);
    },
    () => mainWindow,
  );
  registerSettingsIpc(() => workspaceRoot);
  registerAiIpc(() => workspaceRoot);
  registerGitIpc(() => workspaceRoot);
  registerLibraryIpc(() => workspaceRoot);
  registerProblemsIpc(() => workspaceRoot);
  registerCkptIpc(() => workspaceRoot);
  registerMediaIpc(() => workspaceRoot);
  registerSkillsIpc(() => workspaceRoot);
  registerBrowserIpc(
    () => workspaceRoot,
    () => mainWindow,
  );
  onBrowserTicketDetected((ticket) => noteQueriedTicketNumber(ticket, 1));
  registerMailIpc(
    () => workspaceRoot,
    () => mainWindow,
  );
  registerKustoIpc();
  registerEpassIpc(() => mainWindow);
  registerVoiceIpc(
    () => workspaceRoot,
    () => mainWindow,
  );
  registerAcpIpc(
    () => workspaceRoot,
    () => mainWindow,
    () =>
      finalizeAutoTicketWorkspace({
        getRoot: () => workspaceRoot,
        beforeRename: () => {
          disposeAcp();
          disposeTerm();
        },
        applyRenamedRoot: (nextRoot) => {
          const prev = workspaceRoot;
          onWorkspaceRootChangedForLsp(prev, nextRoot);
          workspaceRoot = nextRoot;
        },
        getWin: () => mainWindow,
      }),
  );
  registerLspIpc(
    () => workspaceRoot,
    () => mainWindow,
  );
  registerTermIpc(
    () => workspaceRoot,
    () => mainWindow,
  );

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  stopWatching();
  disposeAcp();
  disposeLsp();
  disposeTerm();
  disposeEpass();
  disposeVoice();
  if (process.platform !== "darwin") app.quit();
});
