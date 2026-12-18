import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface EpassStatusSnapshot {
  available: boolean;
  runtimeDir?: string;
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
  error?: string;
}

export interface EpassDoctorSnapshot {
  available: boolean;
  runtimeDir?: string;
  python?: string;
  python_exe?: string;
  is_admin?: boolean;
  interactive_ready?: boolean;
  az_path?: string | null;
  dependencies?: Record<string, boolean>;
  readers?: string[];
  certs?: string[];
  matched_cert?: { cert: string; rule: string } | null;
  cert_error?: string;
  configured_certs?: number;
  decryptable_pins?: number;
  error?: string;
}

export interface EpassLoginResult {
  ok: boolean;
  code: number;
  reason: string;
  user?: string;
  screenshot_path?: string;
  message: string;
}

export interface EpassProvider {
  isAvailable(): boolean;
  getStatus(): Promise<EpassStatusSnapshot>;
  getDoctor(): Promise<EpassDoctorSnapshot>;
  runLogin(opts?: { skipPreflight?: boolean }): Promise<EpassLoginResult>;
  switchToChinaCloud(): Promise<boolean>;
}

export type KustoRecoveryDecision =
  | { action: "block_pin_cooldown"; message: string; remainingMinutes: number }
  | { action: "switch_cloud_first"; message: string }
  | { action: "epass_login"; message: string }
  | { action: "no_card"; message: string }
  | { action: "cert_not_matched"; message: string }
  | { action: "manual_login"; message: string };

/** Resolve local ePass runtime directory (env override first, then ~/.wanwu/epass-login). */
export function resolveEpassDir(opts?: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (p: string) => boolean;
}): string | null {
  const env = opts?.env ?? process.env;
  const home = opts?.home ?? homedir();
  const exists = opts?.exists ?? existsSync;
  const candidates = [
    env.WANWU_EPASS_DIR?.trim() || "",
    join(home, ".wanwu", "epass-login"),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (exists(join(dir, "Start.py"))) {
      return dir;
    }
  }
  return null;
}

export function isEpassAutoRenewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.WANWU_EPASS_AUTO_RENEW ?? "1").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

export function isChinaClusterOrCloud(
  clusterOrigin?: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const cloud = (env.AZURE_CLOUD ?? "").trim().toLowerCase();
  if (cloud === "azurechinacloud") return true;
  if (!clusterOrigin) return cloud === "";
  const lower = clusterOrigin.toLowerCase();
  return lower.endsWith(".chinacloudapi.cn") || lower.endsWith(".azure.cn");
}

/** Extract the final JSON object from CLI stdout (tolerating preceding log lines). */
export function parseLastJsonObject(stdout: string): Record<string, unknown> | null {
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
      /* try earlier line */
    }
  }
  try {
    const parsed = JSON.parse(stdout.trim()) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** Format an ePass login exit code + reason into concise Chinese actionable guidance (never includes PIN/tokens). */
export function formatEpassLoginOutcome(res: {
  code: number;
  reason: string;
  user?: string;
  screenshot_path?: string;
}): string {
  const shot = res.screenshot_path ? `（现场截图：${res.screenshot_path}）` : "";
  if (res.code === 0) {
    return `ePass 自动登录成功 ✓${res.user ? `（账号：${res.user}）` : ""}`;
  }
  if (res.code === 6 || res.reason === "pin_rejected") {
    return (
      `ePass 智能卡 PIN 被拒，已触发 24 小时防锁卡冷却（退出码 6）${shot}。` +
      `严禁自动重试！请打开 Wanwu「设置 → Kusto / ePass → 配置账号与智能卡 PIN」核对并修正 PIN（保存后自动解除冷却）。`
    );
  }
  if (res.code === 2) {
    if (res.reason === "az_not_found") {
      return "未检测到 Azure CLI (az)，请先安装 Azure CLI 后重试。";
    }
    return (
      `ePass 尚未完成账号或智能卡证书配置（${res.reason}）。` +
      `请打开 Wanwu「设置 → Kusto / ePass → 配置账号与智能卡 PIN」手动录入（Agent 不接触 PIN）。`
    );
  }
  if (res.code === 3) {
    if (res.reason === "cert_not_matched") {
      return (
        "已读到智能卡证书，但未匹配 ePass 配置规则（cert_not_matched）。" +
        "请运行 epass-doctor 查看已识别证书，并在 ePass 桌面配置窗更新证书匹配词。"
      );
    }
    return "未检测到已插入的 ePass2003 智能卡证书（no_card）。请确认智能卡已插好或 RDP 智能卡透传已开启。";
  }
  if (res.code === 5 || res.reason === "cdp_not_ready") {
    return "Microsoft Edge 自动化调试端口未就绪（cdp_not_ready）。请确认系统已安装 Edge 且无残留异常进程后重试。";
  }
  if (/53003/.test(res.reason)) {
    return `Azure 条件访问策略拦截（53003：要求已注册/合规设备）${shot}，属于企业合规限制，无法绕过。`;
  }
  return `ePass 自动登录未完成（code=${res.code}, reason=${res.reason || "unknown"}）${shot}。请查看 ~/.wanwu/epass-login/logs/epass.log 或在设置中手动检查。`;
}

/**
 * Pure behavioral decision tree for Kusto auth/401 recovery using ePass2003 preflight status.
 * Strictly enforces:
 * 1) NEVER retry when pin_blocked == true (anti-lockout hard stop)
 * 2) Auto-fix cloud mismatch (AzureCloud -> AzureChinaCloud) before retrying
 * 3) Auto-run single-shot ePass login ONLY when card is inserted & matched and autoRenewEnabled == true
 * 4) Quietly report no_card / cert_not_matched instead of spamming browser windows
 */
export function decideKustoAuthRecovery(input: {
  epassStatus: EpassStatusSnapshot | null;
  currentCloud?: string;
  expectChinaCloud: boolean;
  autoRenewEnabled: boolean;
}): KustoRecoveryDecision {
  const { epassStatus, currentCloud, expectChinaCloud, autoRenewEnabled } = input;

  // Rule 1: Anti-lockout circuit breaker ALWAYS wins.
  if (epassStatus?.pin_blocked) {
    const mins = Math.max(1, Math.ceil((epassStatus.pin_remaining_sec || 0) / 60));
    return {
      action: "block_pin_cooldown",
      remainingMinutes: mins,
      message:
        `ePass 智能卡处于防锁卡冷却期（剩余约 ${mins} 分钟），已禁止自动登录重试。` +
        `请打开 Wanwu「设置 → Kusto / ePass → 配置账号与智能卡 PIN」核对并更新 PIN 后再试。`,
    };
  }

  // Rule 2: Fix Azure cloud mismatch before attempting login.
  const normCloud = (currentCloud ?? "").trim().toLowerCase();
  if (expectChinaCloud && normCloud && normCloud !== "azurechinacloud") {
    return {
      action: "switch_cloud_first",
      message: `检测到当前 Azure CLI 云环境为 ${currentCloud}（非中国区 AzureChinaCloud），将先切回 AzureChinaCloud。`,
    };
  }

  // Rule 3: Card inserted & matched + auto-renew enabled -> safe single-shot ePass renewal.
  if (autoRenewEnabled && epassStatus?.available && epassStatus.matched_cert) {
    return {
      action: "epass_login",
      message: `检测到已匹配智能卡证书（${epassStatus.matched_cert.rule}），准备执行 ePass 自动续期。`,
    };
  }

  // Rule 4: ePass installed, but card absent or unmatched -> actionable guidance without popping Edge.
  if (epassStatus?.available && !epassStatus.matched_cert) {
    if ((epassStatus.cert_count ?? 0) === 0) {
      return {
        action: "no_card",
        message:
          "Kusto Token 已失效，且未检测到 ePass2003 智能卡（no_card）。请插入智能卡或检查 RDP 智能卡透传后重试。",
      };
    }
    return {
      action: "cert_not_matched",
      message:
        `Kusto Token 已失效；当前检测到 ${epassStatus.cert_count} 张证书但均未匹配 ePass 规则。` +
        `请打开 Wanwu「设置 → Kusto / ePass → 配置账号与智能卡 PIN」添加/更新证书匹配词。`,
    };
  }

  // Rule 5: Fallback when ePass is unavailable or auto-renew disabled.
  return {
    action: "manual_login",
    message:
      "Kusto Token 无效或已过期。请在 Wanwu「设置 → Kusto / ePass」或终端执行 az cloud set --name AzureChinaCloud && az login。",
  };
}

function pythonCandidates(env: NodeJS.ProcessEnv = process.env): Array<{ cmd: string; prefix: string[] }> {
  const out: Array<{ cmd: string; prefix: string[] }> = [];
  const custom = env.WANWU_EPASS_PYTHON?.trim();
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

async function execEpassCli(
  runtimeDir: string,
  subArgs: string[],
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; pythonCmd: string }> {
  const script = join(runtimeDir, "Start.py");
  let lastErr: unknown;
  for (const cand of pythonCandidates()) {
    try {
      const { stdout, stderr } = await execFileAsync(cand.cmd, [...cand.prefix, script, ...subArgs], {
        cwd: runtimeDir,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      });
      return { exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "", pythonCmd: cand.cmd };
    } catch (err) {
      const e = err as {
        code?: string | number;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      if (e?.code === "ENOENT") {
        lastErr = err;
        continue;
      }
      const exitCode = typeof e?.code === "number" ? e.code : -1;
      return {
        exitCode,
        stdout: String(e?.stdout ?? ""),
        stderr: String(e?.stderr ?? e?.message ?? ""),
        pythonCmd: cand.cmd,
      };
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : "未找到 Python 3（python / py -3）";
  return { exitCode: -1, stdout: "", stderr: msg, pythonCmd: "" };
}

export function createDefaultEpassProvider(): EpassProvider {
  return {
    isAvailable(): boolean {
      return process.platform === "win32" && resolveEpassDir() !== null;
    },

    async getStatus(): Promise<EpassStatusSnapshot> {
      if (process.platform !== "win32") {
        return { available: false, pin_blocked: false, pin_remaining_sec: 0, error: "ePass2003 仅支持 Windows" };
      }
      const dir = resolveEpassDir();
      if (!dir) {
        return {
          available: false,
          pin_blocked: false,
          pin_remaining_sec: 0,
          error: "未找到 ~/.wanwu/epass-login/Start.py",
        };
      }
      const res = await execEpassCli(dir, ["status", "--json"], 25_000);
      const json = parseLastJsonObject(res.stdout);
      if (!json) {
        return {
          available: false,
          runtimeDir: dir,
          pin_blocked: false,
          pin_remaining_sec: 0,
          error: (res.stderr || res.stdout || "ePass status 返回解析失败").trim().slice(0, 300),
        };
      }
      return {
        available: true,
        runtimeDir: dir,
        az_path: (json.az_path as string | null) ?? null,
        token_ok: Boolean(json.token_ok),
        token_expires_on: (json.token_expires_on as string | null) ?? null,
        token_remaining_min: typeof json.token_remaining_min === "number" ? json.token_remaining_min : null,
        token_error: typeof json.token_error === "string" ? json.token_error : "",
        account: (json.account as EpassStatusSnapshot["account"]) ?? null,
        pin_blocked: Boolean(json.pin_blocked),
        pin_remaining_sec: Number(json.pin_remaining_sec ?? 0) || 0,
        cert_count: typeof json.cert_count === "number" ? json.cert_count : 0,
        matched_cert: (json.matched_cert as EpassStatusSnapshot["matched_cert"]) ?? null,
        cert_error: typeof json.cert_error === "string" ? json.cert_error : "",
        last_result: typeof json.last_result === "string" ? json.last_result : "",
        last_reason: typeof json.last_reason === "string" ? json.last_reason : "",
      };
    },

    async getDoctor(): Promise<EpassDoctorSnapshot> {
      if (process.platform !== "win32") {
        return { available: false, error: "ePass2003 仅支持 Windows" };
      }
      const dir = resolveEpassDir();
      if (!dir) {
        return { available: false, error: "未找到 ~/.wanwu/epass-login/Start.py" };
      }
      const res = await execEpassCli(dir, ["doctor", "--json"], 25_000);
      const json = parseLastJsonObject(res.stdout);
      if (!json) {
        return {
          available: false,
          runtimeDir: dir,
          error: (res.stderr || res.stdout || "ePass doctor 返回解析失败").trim().slice(0, 300),
        };
      }
      return {
        available: true,
        runtimeDir: dir,
        python: typeof json.python === "string" ? json.python : undefined,
        python_exe: typeof json.python_exe === "string" ? json.python_exe : undefined,
        is_admin: Boolean(json.is_admin),
        interactive_ready: Boolean(json.interactive_ready),
        az_path: (json.az_path as string | null) ?? null,
        dependencies: (json.dependencies as Record<string, boolean>) ?? {},
        readers: Array.isArray(json.readers) ? json.readers.map(String) : [],
        certs: Array.isArray(json.certs) ? json.certs.map(String) : [],
        matched_cert: (json.matched_cert as EpassDoctorSnapshot["matched_cert"]) ?? null,
        cert_error: typeof json.cert_error === "string" ? json.cert_error : "",
        configured_certs: typeof json.configured_certs === "number" ? json.configured_certs : 0,
        decryptable_pins: typeof json.decryptable_pins === "number" ? json.decryptable_pins : 0,
      };
    },

    async runLogin(opts?: { skipPreflight?: boolean }): Promise<EpassLoginResult> {
      if (process.platform !== "win32") {
        return { ok: false, code: -1, reason: "unsupported_os", message: "ePass2003 仅支持 Windows" };
      }
      const dir = resolveEpassDir();
      if (!dir) {
        return { ok: false, code: -1, reason: "epass_not_installed", message: "未找到 ~/.wanwu/epass-login/Start.py" };
      }
      // Hard anti-lockout precheck BEFORE invoking login.
      const pre = await this.getStatus();
      if (pre.pin_blocked) {
        const mins = Math.max(1, Math.ceil(pre.pin_remaining_sec / 60));
        return {
          ok: false,
          code: 6,
          reason: "pin_blocked",
          message:
            `ePass 智能卡处于 24 小时防锁卡冷却期（剩余约 ${mins} 分钟），严禁重试登录！` +
            `请打开 Wanwu「设置 → Kusto / ePass → 配置账号与智能卡 PIN」修正 PIN。`,
        };
      }

      const args = ["login", "--json", ...(opts?.skipPreflight ? ["--skip-preflight"] : [])];
      const res = await execEpassCli(dir, args, 210_000);
      const json = parseLastJsonObject(res.stdout);
      const code = typeof json?.code === "number" ? json.code : res.exitCode;
      const reason = typeof json?.reason === "string" ? json.reason : res.stderr.trim().slice(0, 200) || "login_failed";
      const user = typeof json?.user === "string" ? json.user : undefined;
      const screenshot_path = typeof json?.screenshot_path === "string" ? json.screenshot_path : undefined;
      return {
        ok: code === 0,
        code,
        reason,
        user,
        screenshot_path,
        message: formatEpassLoginOutcome({ code, reason, user, screenshot_path }),
      };
    },

    async switchToChinaCloud(): Promise<boolean> {
      try {
        await execFileAsync("az", ["cloud", "set", "--name", "AzureChinaCloud"], {
          shell: process.platform === "win32",
          timeout: 15_000,
          windowsHide: true,
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}
