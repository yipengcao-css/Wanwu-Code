import { app, ipcMain, Notification, shell, type BrowserWindow } from "electron";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ensureEpassLoginInstalled, epassEventsDir, userEpassRoot } from "../epassInstall.js";

const execFileAsync = promisify(execFile);

export interface EpassHookEvent {
  event: "handover" | "fail" | "pin_rejected" | string;
  reason: string;
  cdpPort: number;
  screenshotPath: string;
  logPath: string;
  statePath: string;
  url: string;
  timestamp: number;
}

export interface EpassCliStatus {
  az_path?: string | null;
  token_ok?: boolean;
  token_expires_on?: string | null;
  token_remaining_min?: number | null;
  token_error?: string;
  account?: { user?: string; sub?: string; id?: string } | null;
  pin_blocked: boolean;
  pin_remaining_sec: number;
  cert_count?: number;
  matched_cert?: { cert: string; rule: string } | null;
  cert_error?: string;
  last_result?: string;
  last_reason?: string;
}

export interface EpassShellStatus {
  available: boolean;
  isWindows: boolean;
  runtimeDir: string | null;
  configReady: boolean;
  accountConfigured: string;
  configuredCertCount: number;
  watching: boolean;
  status: EpassCliStatus | null;
  error?: string;
}

export interface EpassDoctorResult {
  available: boolean;
  runtimeDir: string | null;
  python?: string;
  python_exe?: string;
  is_admin?: boolean;
  interactive_ready?: boolean;
  az_path?: string | null;
  dependencies: Record<string, boolean>;
  missingDeps: string[];
  readers: string[];
  certs: string[];
  matched_cert?: { cert: string; rule: string } | null;
  cert_error?: string;
  configured_certs: number;
  decryptable_pins: number;
  error?: string;
}

export interface EpassLoginOutcome {
  ok: boolean;
  code: number;
  reason: string;
  user?: string;
  screenshotPath?: string;
  message: string;
}

let eventsWatcher: FSWatcher | undefined;
let watchChild: ChildProcess | undefined;
const processedEvents = new Set<string>();

function currentAppPaths() {
  return {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  };
}

function resolveRuntimeDir(): string | null {
  const custom = process.env.WANWU_EPASS_DIR?.trim();
  if (custom && existsSync(path.join(custom, "Start.py"))) return custom;
  const userDir = userEpassRoot();
  if (existsSync(path.join(userDir, "Start.py"))) return userDir;
  return ensureEpassLoginInstalled(currentAppPaths());
}

function pythonCandidates(): Array<{ cmd: string; prefix: string[] }> {
  const out: Array<{ cmd: string; prefix: string[] }> = [];
  const custom = process.env.WANWU_EPASS_PYTHON?.trim();
  if (custom) out.push({ cmd: custom, prefix: [] });
  if (process.platform === "win32") {
    out.push({ cmd: "python", prefix: [] });
    out.push({ cmd: "py", prefix: ["-3"] });
  } else {
    out.push({ cmd: "python3", prefix: [] });
    out.push({ cmd: "python", prefix: [] });
  }
  return out;
}

function parseLastJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* continue */
    }
  }
  return null;
}

async function execEpass(
  runtimeDir: string,
  args: string[],
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; pythonCmd: string }> {
  const script = path.join(runtimeDir, "Start.py");
  let lastErr: unknown;
  for (const cand of pythonCandidates()) {
    try {
      const { stdout, stderr } = await execFileAsync(cand.cmd, [...cand.prefix, script, ...args], {
        cwd: runtimeDir,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      });
      return { exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "", pythonCmd: cand.cmd };
    } catch (err) {
      const e = err as { code?: string | number; stdout?: string; stderr?: string; message?: string };
      if (e?.code === "ENOENT") {
        lastErr = err;
        continue;
      }
      return {
        exitCode: typeof e?.code === "number" ? e.code : -1,
        stdout: String(e?.stdout ?? ""),
        stderr: String(e?.stderr ?? e?.message ?? ""),
        pythonCmd: cand.cmd,
      };
    }
  }
  return {
    exitCode: -1,
    stdout: "",
    stderr: lastErr instanceof Error ? lastErr.message : "未找到 Python 3（python / py -3）",
    pythonCmd: "",
  };
}

/** Read non-sensitive metadata from config.json (account & cert count only — NEVER reads PIN). */
function readConfigSummary(runtimeDir: string): { account: string; certCount: number } {
  const cfgPath = path.join(runtimeDir, "config.json");
  if (!existsSync(cfgPath)) return { account: "", certCount: 0 };
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "")) as {
      account?: unknown;
      certs?: unknown;
      settings?: { domain?: unknown };
    };
    const rawAcc = typeof parsed.account === "string" ? parsed.account.trim() : "";
    const dom = typeof parsed.settings?.domain === "string" ? parsed.settings.domain.trim() : "@cme.gbl";
    const account = rawAcc ? (rawAcc.includes("@") ? rawAcc : `${rawAcc}${dom.startsWith("@") ? dom : `@${dom}`}`) : "";
    const certCount = Array.isArray(parsed.certs) ? parsed.certs.length : 0;
    return { account, certCount };
  } catch {
    return { account: "", certCount: 0 };
  }
}

function formatLoginMessage(code: number, reason: string, user?: string, screenshotPath?: string): string {
  const shot = screenshotPath ? `（已保存现场截图）` : "";
  if (code === 0) return `ePass 登录成功 ✓${user ? `（${user}）` : ""}`;
  if (code === 6 || reason === "pin_rejected") {
    return `智能卡 PIN 被拒，已进入 24 小时防锁卡冷却（严禁重试）${shot}，请点「配置账号与智能卡 PIN」修正。`;
  }
  if (code === 2) {
    return `ePass 尚未配置账号或智能卡证书（${reason}），请先点「配置账号与智能卡 PIN」。`;
  }
  if (code === 3) {
    return reason === "cert_not_matched"
      ? "检测到证书但未匹配 ePass 规则，请点「体检 ePass」查看证书并在配置窗更新匹配词。"
      : "未检测到已插入的 ePass2003 智能卡（no_card），请检查插卡或 RDP 智能卡透传。";
  }
  if (code === 5) return "Edge 调试端口未就绪（cdp_not_ready），请检查系统 Edge 或清理残留进程。";
  return `ePass 登录失败（code=${code}, reason=${reason || "unknown"}）${shot}`;
}

export async function runEpassLoginFromShell(opts?: {
  skipPreflight?: boolean;
  ensureChinaCloud?: boolean;
}): Promise<EpassLoginOutcome> {
  if (process.platform !== "win32") {
    return { ok: false, code: -1, reason: "unsupported_os", message: "ePass2003 自动登录仅支持 Windows。" };
  }
  const runtimeDir = resolveRuntimeDir();
  if (!runtimeDir) {
    return { ok: false, code: -1, reason: "not_installed", message: "未找到内置 ePass 运行时目录。" };
  }
  // Pre-check pin_blocked BEFORE invoking login (hard anti-lockout circuit breaker)
  const stRes = await execEpass(runtimeDir, ["status", "--json"], 20_000);
  const stJson = parseLastJson(stRes.stdout);
  if (stJson?.pin_blocked === true) {
    const mins = Math.max(1, Math.ceil((Number(stJson.pin_remaining_sec ?? 0) || 0) / 60));
    return {
      ok: false,
      code: 6,
      reason: "pin_blocked",
      message: `智能卡正处于 24h 防锁卡冷却期（剩余约 ${mins} 分钟），严禁重试！请打开 ePass 配置窗核对并更新 PIN。`,
    };
  }
  if (opts?.ensureChinaCloud !== false) {
    await execFileAsync("az", ["cloud", "set", "--name", "AzureChinaCloud"], {
      shell: true,
      timeout: 15_000,
      windowsHide: true,
    }).catch(() => undefined);
  }
  const args = ["login", "--json", ...(opts?.skipPreflight ? ["--skip-preflight"] : [])];
  const res = await execEpass(runtimeDir, args, 210_000);
  const json = parseLastJson(res.stdout);
  const code = typeof json?.code === "number" ? json.code : res.exitCode;
  const reason = typeof json?.reason === "string" ? json.reason : res.stderr.trim().slice(0, 200) || "login_failed";
  const user = typeof json?.user === "string" ? json.user : undefined;
  const screenshotPath = typeof json?.screenshot_path === "string" ? json.screenshot_path : undefined;
  return {
    ok: code === 0,
    code,
    reason,
    user,
    screenshotPath,
    message: formatLoginMessage(code, reason, user, screenshotPath),
  };
}

export function hasConfiguredEpass(): boolean {
  if (process.platform !== "win32") return false;
  const runtimeDir = resolveRuntimeDir();
  if (!runtimeDir) return false;
  const summary = readConfigSummary(runtimeDir);
  return Boolean(summary.account && summary.certCount > 0);
}

function startEventsWatcher(getWin: () => BrowserWindow | null): void {
  const dir = epassEventsDir();
  mkdirSync(dir, { recursive: true });

  // Clean up stale event files older than 1 hour on startup
  const now = Date.now();
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      const full = path.join(dir, file);
      try {
        const parsed = JSON.parse(readFileSync(full, "utf8")) as Partial<EpassHookEvent>;
        if (!parsed.timestamp || now - parsed.timestamp > 3600_000) {
          unlinkSync(full);
        }
      } catch {
        try {
          unlinkSync(full);
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }

  const consumeEvents = (): void => {
    let files: string[] = [];
    try {
      files = readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .sort();
    } catch {
      return;
    }
    for (const file of files) {
      if (processedEvents.has(file)) continue;
      processedEvents.add(file);
      const full = path.join(dir, file);
      try {
        const parsed = JSON.parse(readFileSync(full, "utf8")) as Partial<EpassHookEvent>;
        try {
          unlinkSync(full);
        } catch {
          /* ignore */
        }
        const evt: EpassHookEvent = {
          event: String(parsed.event || "fail"),
          reason: String(parsed.reason || ""),
          cdpPort: Number(parsed.cdpPort || 0) || 0,
          screenshotPath: String(parsed.screenshotPath || ""),
          logPath: String(parsed.logPath || ""),
          statePath: String(parsed.statePath || ""),
          url: String(parsed.url || ""),
          timestamp: Number(parsed.timestamp || Date.now()),
        };
        const win = getWin();
        if (win && !win.isDestroyed()) {
          win.webContents.send("epass:event", evt);
        }
        if (Notification.isSupported() && (evt.event === "pin_rejected" || evt.event === "handover")) {
          const title = evt.event === "pin_rejected" ? "ePass PIN 被拒（已进入 24h 防锁卡冷却）" : "ePass 登录遇阻（60s 接力窗）";
          const body =
            evt.event === "pin_rejected"
              ? "严禁自动重试！请打开 Wanwu 设置中的 ePass 配置窗核对并更新 PIN。"
              : `原因：${evt.reason || "page_stalled"}，可在 Wanwu 界面查看现场截图或手动接力。`;
          try {
            new Notification({ title, body }).show();
          } catch {
            /* ignore OS notification errors */
          }
        }
      } catch {
        processedEvents.delete(file);
      }
    }
  };

  try {
    eventsWatcher?.close();
    eventsWatcher = watch(dir, () => {
      setTimeout(consumeEvents, 120);
    });
  } catch {
    /* fallback silent */
  }
}

export function disposeEpass(): void {
  try {
    eventsWatcher?.close();
  } catch {
    /* ignore */
  }
  eventsWatcher = undefined;
  if (watchChild && !watchChild.killed) {
    try {
      watchChild.kill();
    } catch {
      /* ignore */
    }
  }
  watchChild = undefined;
}

export function registerEpassIpc(getWin: () => BrowserWindow | null): void {
  if (process.platform === "win32") {
    ensureEpassLoginInstalled(currentAppPaths());
    startEventsWatcher(getWin);
  }

  ipcMain.handle("epass:getStatus", async (): Promise<EpassShellStatus> => {
    const isWindows = process.platform === "win32";
    if (!isWindows) {
      return {
        available: false,
        isWindows: false,
        runtimeDir: null,
        configReady: false,
        accountConfigured: "",
        configuredCertCount: 0,
        watching: false,
        status: null,
        error: "ePass2003 自动登录仅支持 Windows",
      };
    }
    const runtimeDir = resolveRuntimeDir();
    if (!runtimeDir) {
      return {
        available: false,
        isWindows: true,
        runtimeDir: null,
        configReady: false,
        accountConfigured: "",
        configuredCertCount: 0,
        watching: false,
        status: null,
        error: "未找到 ePass 运行时目录",
      };
    }
    const cfg = readConfigSummary(runtimeDir);
    const res = await execEpass(runtimeDir, ["status", "--json"], 25_000);
    const json = parseLastJson(res.stdout);
    const status: EpassCliStatus | null = json
      ? {
          az_path: (json.az_path as string | null) ?? null,
          token_ok: Boolean(json.token_ok),
          token_expires_on: (json.token_expires_on as string | null) ?? null,
          token_remaining_min: typeof json.token_remaining_min === "number" ? json.token_remaining_min : null,
          token_error: typeof json.token_error === "string" ? json.token_error : "",
          account: (json.account as EpassCliStatus["account"]) ?? null,
          pin_blocked: Boolean(json.pin_blocked),
          pin_remaining_sec: Number(json.pin_remaining_sec ?? 0) || 0,
          cert_count: typeof json.cert_count === "number" ? json.cert_count : 0,
          matched_cert: (json.matched_cert as EpassCliStatus["matched_cert"]) ?? null,
          cert_error: typeof json.cert_error === "string" ? json.cert_error : "",
          last_result: typeof json.last_result === "string" ? json.last_result : "",
          last_reason: typeof json.last_reason === "string" ? json.last_reason : "",
        }
      : null;

    return {
      available: Boolean(status),
      isWindows: true,
      runtimeDir,
      configReady: Boolean(cfg.account && cfg.certCount > 0),
      accountConfigured: cfg.account,
      configuredCertCount: cfg.certCount,
      watching: Boolean(watchChild && !watchChild.killed),
      status,
      error: status ? undefined : (res.stderr || res.stdout || "需要安装 Python 3").trim().slice(0, 240),
    };
  });

  ipcMain.handle("epass:doctor", async (): Promise<EpassDoctorResult> => {
    const runtimeDir = resolveRuntimeDir();
    if (process.platform !== "win32" || !runtimeDir) {
      return {
        available: false,
        runtimeDir,
        dependencies: {},
        missingDeps: [],
        readers: [],
        certs: [],
        configured_certs: 0,
        decryptable_pins: 0,
        error: process.platform !== "win32" ? "仅支持 Windows" : "未找到 ePass 运行时目录",
      };
    }
    const res = await execEpass(runtimeDir, ["doctor", "--json"], 25_000);
    const json = parseLastJson(res.stdout);
    if (!json) {
      return {
        available: false,
        runtimeDir,
        dependencies: {},
        missingDeps: [],
        readers: [],
        certs: [],
        configured_certs: 0,
        decryptable_pins: 0,
        error: (res.stderr || res.stdout || "Python 3 未就绪").trim().slice(0, 260),
      };
    }
    const deps = (json.dependencies as Record<string, boolean>) ?? {};
    const missingDeps = ["playwright", "pywinauto"].filter((k) => deps[k] !== true);
    return {
      available: true,
      runtimeDir,
      python: typeof json.python === "string" ? json.python : undefined,
      python_exe: typeof json.python_exe === "string" ? json.python_exe : undefined,
      is_admin: Boolean(json.is_admin),
      interactive_ready: Boolean(json.interactive_ready),
      az_path: (json.az_path as string | null) ?? null,
      dependencies: deps,
      missingDeps,
      readers: Array.isArray(json.readers) ? json.readers.map(String) : [],
      certs: Array.isArray(json.certs) ? json.certs.map(String) : [],
      matched_cert: (json.matched_cert as EpassDoctorResult["matched_cert"]) ?? null,
      cert_error: typeof json.cert_error === "string" ? json.cert_error : "",
      configured_certs: typeof json.configured_certs === "number" ? json.configured_certs : 0,
      decryptable_pins: typeof json.decryptable_pins === "number" ? json.decryptable_pins : 0,
    };
  });

  ipcMain.handle("epass:installDeps", async (): Promise<{ ok: boolean; output: string }> => {
    const runtimeDir = resolveRuntimeDir();
    if (process.platform !== "win32" || !runtimeDir) {
      return { ok: false, output: "仅支持 Windows 且需 ePass 运行时就绪。" };
    }
    const reqFile = path.join(runtimeDir, "requirements.txt");
    for (const cand of pythonCandidates()) {
      try {
        const { stdout, stderr } = await execFileAsync(
          cand.cmd,
          [...cand.prefix, "-m", "pip", "install", "-r", reqFile],
          {
            cwd: runtimeDir,
            timeout: 240_000,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024,
          },
        );
        return { ok: true, output: `${stdout}\n${stderr}`.trim().slice(-800) || "依赖安装完成（复用系统 Edge，无需 playwright install）" };
      } catch (err) {
        const e = err as { code?: string | number; stdout?: string; stderr?: string; message?: string };
        if (e?.code === "ENOENT") continue;
        return {
          ok: false,
          output: `${e?.stderr ?? ""}\n${e?.stdout ?? ""}\n${e?.message ?? ""}`.trim().slice(-800),
        };
      }
    }
    return { ok: false, output: "未检测到 Python 3，请先安装 Python 3 并加入 PATH。" };
  });

  ipcMain.handle("epass:login", (_e, opts?: { skipPreflight?: boolean }) =>
    runEpassLoginFromShell({ skipPreflight: opts?.skipPreflight, ensureChinaCloud: true }),
  );

  ipcMain.handle("epass:openUi", async (): Promise<{ ok: boolean; message: string }> => {
    const runtimeDir = resolveRuntimeDir();
    if (process.platform !== "win32" || !runtimeDir) {
      return { ok: false, message: "仅支持 Windows" };
    }
    // `python Start.py` spawns detached pythonw.exe Start.pyw with no black console window and exits immediately.
    const res = await execEpass(runtimeDir, ["ui"], 15_000);
    if (res.exitCode === 0) {
      return {
        ok: true,
        message: "已启动 ePass 本地配置窗（请在「账号与证书」页手动配置主账号与智能卡 PIN，Agent 不接触 PIN）。",
      };
    }
    return {
      ok: false,
      message: (res.stderr || res.stdout || "无法启动 ePass 配置窗，请先检查 Python 环境").trim().slice(0, 240),
    };
  });

  ipcMain.handle("epass:watchStart", async (): Promise<{ ok: boolean; watching: boolean; message: string }> => {
    const runtimeDir = resolveRuntimeDir();
    if (process.platform !== "win32" || !runtimeDir) {
      return { ok: false, watching: false, message: "仅支持 Windows" };
    }
    if (watchChild && !watchChild.killed) {
      return { ok: true, watching: true, message: "ePass 后台自动续期守护已在运行中。" };
    }
    const script = path.join(runtimeDir, "Start.py");
    const cand = pythonCandidates()[0]!;
    try {
      const child = spawn(cand.cmd, [...cand.prefix, script, "watch"], {
        cwd: runtimeDir,
        windowsHide: true,
        stdio: "ignore",
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      });
      watchChild = child;
      child.once("exit", () => {
        if (watchChild === child) watchChild = undefined;
      });
      return { ok: true, watching: true, message: "已启动 ePass 后台守护（Token 到期前 10 分钟自动续期 + 插卡/RDP 重连即唤醒）。" };
    } catch (err) {
      return {
        ok: false,
        watching: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle("epass:watchStop", async (): Promise<{ ok: boolean; watching: boolean; message: string }> => {
    if (watchChild && !watchChild.killed) {
      try {
        watchChild.kill();
      } catch {
        /* ignore */
      }
    }
    watchChild = undefined;
    return { ok: true, watching: false, message: "已停止由 Wanwu 托管的 ePass 后台守护。" };
  });

  ipcMain.handle("epass:toggleTask", async (_e, install: boolean): Promise<{ ok: boolean; message: string }> => {
    const runtimeDir = resolveRuntimeDir();
    if (process.platform !== "win32" || !runtimeDir) {
      return { ok: false, message: "仅支持 Windows" };
    }
    const args = install ? ["install-task"] : ["uninstall-task"];
    const res = await execEpass(runtimeDir, args, 20_000);
    const msg = (res.stdout || res.stderr || (res.exitCode === 0 ? "操作完成" : "操作失败")).trim();
    return { ok: res.exitCode === 0, message: msg.slice(0, 260) };
  });

  ipcMain.handle("epass:openLogOrShot", async (_e, kind: "log" | "screenshot", targetPath?: string): Promise<{ ok: boolean; error?: string }> => {
    const runtimeDir = resolveRuntimeDir();
    if (!runtimeDir) return { ok: false, error: "ePass 目录不存在" };
    const logsRoot = path.resolve(runtimeDir, "logs");
    const target = kind === "log" ? path.join(logsRoot, "epass.log") : path.resolve(String(targetPath || ""));
    const rel = path.relative(logsRoot, target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, error: "仅允许打开 ePass logs 目录下的日志或截图" };
    }
    if (!existsSync(target)) {
      return { ok: false, error: "文件尚未生成或已被清理" };
    }
    const err = await shell.openPath(target);
    return err ? { ok: false, error: err } : { ok: true };
  });
}
