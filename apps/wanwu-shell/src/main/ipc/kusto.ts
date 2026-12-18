import { ipcMain } from "electron";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { userEpassRoot } from "../epassInstall.js";
import { bundledPackStats } from "../skillPackInstall.js";
import { hasConfiguredEpass, runEpassLoginFromShell } from "./epass.js";

const execFileAsync = promisify(execFile);

export interface KustoConfig {
  enabled: boolean;
  cloud: "AzureChinaCloud" | "AzureCloud";
  authMethod: "azure-cli" | "service-principal";
  customClustersText: string;
  epassAutoRenew: boolean;
}

export interface KustoAuthSnapshot {
  azInstalled: boolean;
  loggedIn: boolean;
  cloud?: string;
  user?: string;
  subscription?: string;
  tenantId?: string;
  error?: string;
}

export interface KustoStatusSnapshot extends KustoConfig {
  builtinClusterCount: number;
  hasExternalOverride: boolean;
}

const DEFAULT_KUSTO_CONFIG: KustoConfig = {
  enabled: true,
  cloud: "AzureChinaCloud",
  authMethod: "azure-cli",
  customClustersText: "",
  epassAutoRenew: true,
};

function configFilePath(): string {
  return path.join(os.homedir(), ".wanwu", "kusto-config.json");
}

export function loadKustoConfig(): KustoConfig {
  try {
    const file = configFilePath();
    if (!existsSync(file)) return { ...DEFAULT_KUSTO_CONFIG };
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<KustoConfig>;
    return {
      enabled: parsed.enabled !== false,
      cloud: parsed.cloud === "AzureCloud" ? "AzureCloud" : "AzureChinaCloud",
      authMethod: parsed.authMethod === "service-principal" ? "service-principal" : "azure-cli",
      customClustersText: typeof parsed.customClustersText === "string" ? parsed.customClustersText : "",
      epassAutoRenew: parsed.epassAutoRenew !== false,
    };
  } catch {
    return { ...DEFAULT_KUSTO_CONFIG };
  }
}

export function saveKustoConfig(patch: Partial<KustoConfig>): KustoConfig {
  const cur = loadKustoConfig();
  const next: KustoConfig = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    cloud: patch.cloud === "AzureCloud" ? "AzureCloud" : patch.cloud === "AzureChinaCloud" ? "AzureChinaCloud" : cur.cloud,
    authMethod:
      patch.authMethod === "service-principal"
        ? "service-principal"
        : patch.authMethod === "azure-cli"
          ? "azure-cli"
          : cur.authMethod,
    customClustersText:
      patch.customClustersText !== undefined ? String(patch.customClustersText) : cur.customClustersText,
    epassAutoRenew:
      patch.epassAutoRenew !== undefined ? Boolean(patch.epassAutoRenew) : cur.epassAutoRenew,
  };
  const file = configFilePath();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2), "utf8");
  return next;
}

export function parseCustomClustersText(
  text: string,
): Array<{ KUSTO_CLUSTER_URL: string; KUSTO_DEFAULT_DATABASE: string }> {
  const out: Array<{ KUSTO_CLUSTER_URL: string; KUSTO_DEFAULT_DATABASE: string }> = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const [urlPart, dbPart] = line.split(/[,\s]+/).map((s) => s.trim());
    if (!urlPart || !/^https:\/\//i.test(urlPart)) continue;
    out.push({
      KUSTO_CLUSTER_URL: urlPart,
      KUSTO_DEFAULT_DATABASE: dbPart || "",
    });
  }
  return out;
}

function countBuiltinClusters(): number {
  try {
    const { dest, src } = bundledPackStats();
    for (const root of [dest, src].filter((x): x is string => Boolean(x))) {
      const file = path.join(root, "_shared", "clusters.json");
      if (!existsSync(file)) continue;
      const arr = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (Array.isArray(arr)) return arr.length;
    }
  } catch {
    /* fallback */
  }
  return 19;
}

function detectExternalKustoOverride(): boolean {
  const wanwuDir = path.join(os.homedir(), ".wanwu");
  for (const name of ["mcp.toml", "mcp.json"]) {
    const file = path.join(wanwuDir, name);
    if (!existsSync(file)) continue;
    try {
      const raw = readFileSync(file, "utf8");
      if (/\bkusto-mcp\b/.test(raw)) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

export function kustoConfigEnv(): Record<string, string> {
  const cfg = loadKustoConfig();
  const custom = parseCustomClustersText(cfg.customClustersText);
  const env: Record<string, string> = {
    WANWU_NATIVE_KUSTO: cfg.enabled ? "1" : "0",
    AZURE_CLOUD: cfg.cloud,
    KUSTO_AUTH_METHOD: cfg.authMethod,
    WANWU_EPASS_AUTO_RENEW: cfg.epassAutoRenew ? "1" : "0",
    WANWU_EPASS_DIR: userEpassRoot(),
  };
  if (custom.length) {
    env.WANWU_KUSTO_CUSTOM_CLUSTERS = JSON.stringify(custom);
  }
  return env;
}

function isAzMissingError(err: unknown): boolean {
  const e = err as { code?: string | number; stderr?: string; message?: string };
  if (e?.code === "ENOENT") return true;
  const text = `${e?.stderr ?? ""} ${e?.message ?? ""}`;
  return /['"]?az['"]?\s+is not recognized|不是内部或外部命令|not found|ENOENT/i.test(text);
}

export async function checkAzureCliAuth(): Promise<KustoAuthSnapshot> {
  try {
    const [acctRes, cloudRes] = await Promise.all([
      execFileAsync("az", ["account", "show", "--output", "json"], {
        shell: process.platform === "win32",
        timeout: 15_000,
        windowsHide: true,
      }),
      execFileAsync("az", ["cloud", "show", "--query", "name", "-o", "tsv"], {
        shell: process.platform === "win32",
        timeout: 15_000,
        windowsHide: true,
      }).catch(() => ({ stdout: "" })),
    ]);
    const acct = JSON.parse(acctRes.stdout) as {
      name?: string;
      tenantId?: string;
      user?: { name?: string };
    };
    return {
      azInstalled: true,
      loggedIn: true,
      cloud: cloudRes.stdout.trim() || undefined,
      user: acct.user?.name,
      subscription: acct.name,
      tenantId: acct.tenantId,
    };
  } catch (err) {
    if (isAzMissingError(err)) {
      return { azInstalled: false, loggedIn: false, error: "未检测到 Azure CLI (az)，请先安装 Azure CLI" };
    }
    const detail = (err as { stderr?: string })?.stderr?.trim() || (err instanceof Error ? err.message : String(err));
    return { azInstalled: true, loggedIn: false, error: detail.slice(0, 240) };
  }
}

export async function loginAzureCli(cloud: "AzureChinaCloud" | "AzureCloud"): Promise<KustoAuthSnapshot> {
  try {
    // On Windows China cloud, prefer the configured ePass2003 smart-card flow (with preflight & anti-lockout).
    if (cloud === "AzureChinaCloud" && loadKustoConfig().epassAutoRenew && hasConfiguredEpass()) {
      const ep = await runEpassLoginFromShell({ ensureChinaCloud: true });
      if (ep.ok) {
        return checkAzureCliAuth();
      }
      return {
        azInstalled: ep.reason !== "az_not_found",
        loggedIn: false,
        cloud,
        error: ep.message,
      };
    }
    await execFileAsync("az", ["cloud", "set", "--name", cloud], {
      shell: process.platform === "win32",
      timeout: 15_000,
      windowsHide: true,
    });
    await execFileAsync("az", ["login"], {
      shell: process.platform === "win32",
      timeout: 180_000,
      windowsHide: false,
    });
    return checkAzureCliAuth();
  } catch (err) {
    if (isAzMissingError(err)) {
      return { azInstalled: false, loggedIn: false, error: "未检测到 Azure CLI (az)，请先安装 Azure CLI" };
    }
    const detail = (err as { stderr?: string })?.stderr?.trim() || (err instanceof Error ? err.message : String(err));
    return { azInstalled: true, loggedIn: false, error: detail.slice(0, 260) };
  }
}

export function registerKustoIpc(): void {
  ipcMain.handle("kusto:getStatus", (): KustoStatusSnapshot => ({
    ...loadKustoConfig(),
    builtinClusterCount: countBuiltinClusters(),
    hasExternalOverride: detectExternalKustoOverride(),
  }));

  ipcMain.handle("kusto:saveConfig", (_e, patch: Partial<KustoConfig>): KustoStatusSnapshot => ({
    ...saveKustoConfig(patch),
    builtinClusterCount: countBuiltinClusters(),
    hasExternalOverride: detectExternalKustoOverride(),
  }));

  ipcMain.handle("kusto:checkAuth", () => checkAzureCliAuth());

  ipcMain.handle("kusto:login", (_e, cloud?: "AzureChinaCloud" | "AzureCloud") => {
    const target =
      cloud === "AzureCloud" || cloud === "AzureChinaCloud" ? cloud : loadKustoConfig().cloud;
    return loginAzureCli(target);
  });
}
