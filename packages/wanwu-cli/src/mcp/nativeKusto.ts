import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createDefaultEpassProvider,
  decideKustoAuthRecovery,
  isChinaClusterOrCloud,
  isEpassAutoRenewEnabled,
  type EpassProvider,
} from "./epassBridge.js";
import type { McpClient, McpTool } from "./types.js";

const execFileAsync = promisify(execFile);

export interface KustoClusterEntry {
  clusterUrl: string;
  defaultDatabase: string;
  shortName: string;
}

export interface KustoAuthStatus {
  azInstalled: boolean;
  loggedIn: boolean;
  cloud?: string;
  user?: string;
  subscription?: string;
  tenantId?: string;
  error?: string;
}

export interface NativeKustoOptions {
  /** Override fetch implementation for unit tests. */
  fetchImpl?: typeof fetch;
  /** Override token acquisition for unit tests. */
  tokenProvider?: (clusterOrigin: string) => Promise<{ token: string; expiresAtMs: number }>;
  /** Override auth status check for unit tests. */
  authChecker?: () => Promise<KustoAuthStatus>;
  /** Override cluster registry for unit tests. */
  clusters?: KustoClusterEntry[];
  /** Override ePass2003 integration provider for unit tests. */
  epassProvider?: EpassProvider;
  /** Override auto-renew behavior (defaults to WANWU_EPASS_AUTO_RENEW !== "0"). */
  autoRenewEnabled?: boolean;
  /** Query timeout in milliseconds (default 120_000). */
  timeoutMs?: number;
}

/** Built-in 21Vianet Azure China Kusto clusters (synced with azure-ops/_shared/clusters.json). */
export const BUILTIN_CHINA_CLUSTERS: ReadonlyArray<{
  KUSTO_CLUSTER_URL: string;
  KUSTO_DEFAULT_DATABASE: string;
}> = [
  { KUSTO_CLUSTER_URL: "https://acrmc2.chinaeast2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "acrprodmc" },
  { KUSTO_CLUSTER_URL: "https://akscn.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "AKSProd" },
  { KUSTO_CLUSTER_URL: "https://armmcadx.chinaeast2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "armmc" },
  { KUSTO_CLUSTER_URL: "https://asradxclusmc.chinanorth2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "ASRKustoDB" },
  { KUSTO_CLUSTER_URL: "https://azcore.chinanorth3.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "Fc" },
  { KUSTO_CLUSTER_URL: "https://aznwchinamc.chinanorth2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "aznwmds" },
  { KUSTO_CLUSTER_URL: "https://azurecm.chinanorth2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "azurecm" },
  { KUSTO_CLUSTER_URL: "https://mabprodmcadx.chinaeast2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "MABKustoProd" },
  { KUSTO_CLUSTER_URL: "https://rmskustomc.chinanorth2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "RMSKustoDB" },
  { KUSTO_CLUSTER_URL: "https://azcrpmc.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "crp_allmc" },
  { KUSTO_CLUSTER_URL: "https://azuredcmmc.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "AzureDcmDb" },
  { KUSTO_CLUSTER_URL: "https://argmcn2nrpone.chinanorth2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "AzureResourceGraph" },
  { KUSTO_CLUSTER_URL: "https://azurecdnmc.chinanorth3.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "azurecdnmcmds" },
  { KUSTO_CLUSTER_URL: "https://argmcn2arm1pone.chinanorth2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "AzureResourceGraph" },
  { KUSTO_CLUSTER_URL: "https://mcakshuba.chinaeast2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "AKSprod" },
  { KUSTO_CLUSTER_URL: "https://msodsmooncake.chinanorth2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "MSODS" },
  { KUSTO_CLUSTER_URL: "https://estscnn2.chinanorth2.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "EstsAnalytics" },
  { KUSTO_CLUSTER_URL: "https://azdeployermc.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "AzDeployerKustoMC" },
  { KUSTO_CLUSTER_URL: "https://mckusto.chinanorth3.kusto.chinacloudapi.cn", KUSTO_DEFAULT_DATABASE: "kusto" },
];

const ALLOWED_KUSTO_SUFFIXES = [
  ".kusto.chinacloudapi.cn",
  ".kusto.windows.net",
  ".kusto.usgovcloudapi.net",
  ".kusto.fabric.microsoft.com",
  ".kustomfa.windows.net",
  ".kusto.azuresynapse.net",
  ".kusto.azuresynapse.azure.cn",
];

const READONLY_MGMT_PREFIX = /^\.(?:show|get|list|find)\b/i;
const MAX_RESULT_CHARS = 16_000;
const DEFAULT_ROW_LIMIT = 50;
const MAX_ROW_LIMIT = 500;

function shortNameOf(url: string): string {
  try {
    return new URL(url).hostname.split(".")[0] ?? url;
  } catch {
    return url;
  }
}

function normalizeOrigin(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:") return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

function parseClusterItems(raw: unknown): KustoClusterEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: KustoClusterEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawUrl = String(rec.KUSTO_CLUSTER_URL ?? rec.clusterUrl ?? rec.url ?? "").trim();
    const origin = normalizeOrigin(rawUrl);
    if (!origin) continue;
    const db = String(rec.KUSTO_DEFAULT_DATABASE ?? rec.defaultDatabase ?? rec.database ?? "").trim();
    out.push({ clusterUrl: origin, defaultDatabase: db, shortName: shortNameOf(origin) });
  }
  return out;
}

/** Discover Kusto clusters from skill-pack registry + user custom clusters + built-in fallback. */
export function loadKustoClusters(opts?: { skillsRoot?: string; home?: string }): KustoClusterEntry[] {
  const byUrl = new Map<string, KustoClusterEntry>();
  const addAll = (items: KustoClusterEntry[]) => {
    for (const c of items) {
      const prev = byUrl.get(c.clusterUrl);
      if (!prev || (!prev.defaultDatabase && c.defaultDatabase)) {
        byUrl.set(c.clusterUrl, c);
      } else if (c.defaultDatabase) {
        byUrl.set(c.clusterUrl, c);
      }
    }
  };

  addAll(parseClusterItems(BUILTIN_CHINA_CLUSTERS));

  const home = opts?.home ?? homedir();
  const candidates = [
    opts?.skillsRoot ? join(opts.skillsRoot, "_shared", "clusters.json") : "",
    process.env.WANWU_SKILLS_ROOT ? join(process.env.WANWU_SKILLS_ROOT, "_shared", "clusters.json") : "",
    join(home, ".wanwu", "skill-packs", "azure-ops", "_shared", "clusters.json"),
    join(home, ".wanwu", "kusto-clusters.json"),
  ].filter(Boolean);

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      addAll(parseClusterItems(parsed));
    } catch {
      /* ignore malformed file */
    }
  }

  const customEnv = process.env.WANWU_KUSTO_CUSTOM_CLUSTERS?.trim();
  if (customEnv) {
    try {
      addAll(parseClusterItems(JSON.parse(customEnv)));
    } catch {
      /* ignore invalid JSON */
    }
  }

  return [...byUrl.values()];
}

/** Validate a Kusto cluster URL (prevents sending Azure bearer tokens to arbitrary hosts). */
export function isAllowedKustoCluster(
  rawUrl: string,
  knownClusters: ReadonlyArray<KustoClusterEntry>,
): { ok: true; origin: string } | { ok: false; reason: string } {
  const origin = normalizeOrigin(rawUrl);
  if (!origin) {
    return { ok: false, reason: `无效的 Kusto 集群地址（必须为 https://...）：${rawUrl}` };
  }
  const host = new URL(origin).hostname.toLowerCase();
  if (ALLOWED_KUSTO_SUFFIXES.some((sfx) => host.endsWith(sfx))) {
    return { ok: true, origin };
  }
  if (knownClusters.some((c) => c.clusterUrl === origin)) {
    return { ok: true, origin };
  }
  return {
    ok: false,
    reason: `安全策略拒绝向非 Azure Kusto 域名发送认证 Token：${host}。若是自定义集群请先添加到集群列表。`,
  };
}

/** Strip leading KQL comments so we can classify query vs control command safely. */
export function stripLeadingKqlComments(kql: string): string {
  let s = kql.trim();
  while (s.length) {
    if (s.startsWith("//")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1).trim();
      continue;
    }
    if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      if (end === -1) break;
      s = s.slice(end + 2).trim();
      continue;
    }
    break;
  }
  return s;
}

/** Enforce strict read-only safety for native kusto-mcp (blocks .drop/.alter/.ingest/.delete etc.). */
export function validateReadOnlyKql(kql: string): {
  ok: true;
  isMgmt: boolean;
  cleaned: string;
} | {
  ok: false;
  reason: string;
} {
  const cleaned = kql.trim();
  if (!cleaned) return { ok: false, reason: "KQL 查询不能为空" };
  const head = stripLeadingKqlComments(cleaned);
  if (!head) return { ok: false, reason: "KQL 查询只包含注释，没有可执行语句" };
  if (head.startsWith(".")) {
    if (!READONLY_MGMT_PREFIX.test(head)) {
      const cmd = head.split(/\s+/)[0] ?? head.slice(0, 24);
      return {
        ok: false,
        reason: `原生 kusto-mcp 为只读安全模式，禁止执行变更类管理命令：${cmd}（仅允许 .show / .get / .list / .find）`,
      };
    }
    return { ok: true, isMgmt: true, cleaned };
  }
  return { ok: true, isMgmt: false, cleaned };
}

function escapeCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const raw = typeof v === "string" ? v : JSON.stringify(v);
  const oneLine = raw.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
  return oneLine.length > 360 ? `${oneLine.slice(0, 357)}…` : oneLine;
}

/** Extract primary table from Kusto v2 frames or v1 response and format as clean Markdown. */
export function formatKustoResult(
  payload: unknown,
  limit = DEFAULT_ROW_LIMIT,
): { text: string; rowCount: number; totalRows: number } {
  let columns: string[] = [];
  let rows: unknown[][] = [];

  if (Array.isArray(payload)) {
    // Kusto v2 REST response: array of frames; pick PrimaryResult (or first DataTable with rows)
    const frames = payload as Array<Record<string, unknown>>;
    const primary =
      frames.find((f) => f?.FrameType === "DataTable" && f?.TableKind === "PrimaryResult") ??
      frames.find((f) => f?.FrameType === "DataTable" && Array.isArray(f?.Columns));
    if (primary) {
      const rawCols = Array.isArray(primary.Columns) ? (primary.Columns as Array<Record<string, unknown>>) : [];
      columns = rawCols.map((c, i) => String(c?.ColumnName ?? `col${i + 1}`));
      rows = Array.isArray(primary.Rows) ? (primary.Rows as unknown[][]) : [];
    }
    const exceptions = frames.filter((f) => f?.FrameType === "DataTable" && f?.TableKind === "QueryProperties");
    void exceptions;
  } else if (payload && typeof payload === "object") {
    // Kusto v1 mgmt/query response: { Tables: [{ Columns, Rows }] }
    const tables = (payload as { Tables?: Array<Record<string, unknown>> }).Tables;
    const first = Array.isArray(tables) ? tables[0] : undefined;
    if (first) {
      const rawCols = Array.isArray(first.Columns) ? (first.Columns as Array<Record<string, unknown>>) : [];
      columns = rawCols.map((c, i) => String(c?.ColumnName ?? `col${i + 1}`));
      rows = Array.isArray(first.Rows) ? (first.Rows as unknown[][]) : [];
    }
  }

  if (!columns.length) {
    const raw = JSON.stringify(payload, null, 2) ?? "";
    return { text: raw.slice(0, MAX_RESULT_CHARS), rowCount: 0, totalRows: 0 };
  }

  const totalRows = rows.length;
  if (totalRows === 0) {
    return {
      text: `查询成功，返回 0 行。\n列：${columns.join(", ")}`,
      rowCount: 0,
      totalRows: 0,
    };
  }

  const cappedLimit = Math.min(MAX_ROW_LIMIT, Math.max(1, Math.floor(limit || DEFAULT_ROW_LIMIT)));
  const shown = rows.slice(0, cappedLimit);
  const head = `| ${columns.map(escapeCell).join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = shown.map((r) => `| ${columns.map((_, idx) => escapeCell(Array.isArray(r) ? r[idx] : "")).join(" | ")} |`);
  const summary =
    totalRows > shown.length
      ? `返回共 ${totalRows} 行（已截取前 ${shown.length} 行，可通过 limit 参数调整或追加 KQL where/take 缩小范围）`
      : `返回 ${totalRows} 行`;

  const out = `${summary}\n\n${head}\n${sep}\n${body.join("\n")}`;
  return {
    text: out.length > MAX_RESULT_CHARS ? `${out.slice(0, MAX_RESULT_CHARS)}\n…(输出已截断，请减少返回列或行数)` : out,
    rowCount: shown.length,
    totalRows,
  };
}

function defaultAadAuthority(clusterOrigin: string): string {
  const cloud = (process.env.AZURE_CLOUD ?? "").trim().toLowerCase();
  if (cloud === "azurechinacloud" || clusterOrigin.endsWith(".chinacloudapi.cn") || clusterOrigin.endsWith(".azure.cn")) {
    return "https://login.chinacloudapi.cn";
  }
  return "https://login.microsoftonline.com";
}

async function fetchSpToken(
  clusterOrigin: string,
  fetchImpl: typeof fetch,
): Promise<{ token: string; expiresAtMs: number }> {
  const tenantId = process.env.AZURE_TENANT_ID?.trim();
  const clientId = process.env.AZURE_CLIENT_ID?.trim();
  const clientSecret = process.env.AZURE_CLIENT_SECRET?.trim();
  if (!tenantId || !clientId || !clientSecret) {
    throw new Error("Service Principal 认证缺少 AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET");
  }
  const authority = defaultAadAuthority(clusterOrigin);
  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    scope: `${clusterOrigin}/.default`,
  });
  const res = await fetchImpl(`${authority}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!res.ok) {
    throw new Error(`Entra ID Service Principal 获取 Token 失败 (HTTP ${res.status})`);
  }
  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new Error("Entra ID 返回中缺少 access_token");
  const ttlMs = Math.max(60, Number(json.expires_in) || 3000) * 1000;
  return { token: json.access_token, expiresAtMs: Date.now() + ttlMs };
}

function isAzMissingError(err: unknown): boolean {
  const e = err as { code?: string | number; stderr?: string; message?: string };
  if (e?.code === "ENOENT") return true;
  const text = `${e?.stderr ?? ""} ${e?.message ?? ""}`;
  return /['"]?az['"]?\s+is not recognized|不是内部或外部命令|not found|ENOENT/i.test(text);
}

async function fetchAzCliToken(clusterOrigin: string): Promise<{ token: string; expiresAtMs: number }> {
  try {
    const { stdout } = await execFileAsync(
      "az",
      ["account", "get-access-token", "--resource", clusterOrigin, "--output", "json"],
      {
        shell: process.platform === "win32",
        timeout: 25_000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
    );
    const parsed = JSON.parse(stdout) as {
      accessToken?: string;
      expires_on?: number;
      expiresOn?: string;
    };
    const token = parsed.accessToken?.trim();
    if (!token) throw new Error("az account get-access-token 返回为空");
    let expiresAtMs = Date.now() + 25 * 60_000;
    if (typeof parsed.expires_on === "number" && parsed.expires_on > 0) {
      expiresAtMs = parsed.expires_on * 1000;
    } else if (typeof parsed.expiresOn === "string") {
      const ts = Date.parse(parsed.expiresOn);
      if (Number.isFinite(ts)) expiresAtMs = ts;
    }
    return { token, expiresAtMs };
  } catch (err) {
    if (isAzMissingError(err)) {
      throw new Error(
        "未检测到 Azure CLI (az)。请先安装 Azure CLI，并在终端执行：az cloud set --name AzureChinaCloud && az login",
      );
    }
    const detail = (err as { stderr?: string })?.stderr?.trim() || (err instanceof Error ? err.message : String(err));
    throw new Error(
      `获取 Kusto Token 失败（请先在终端或设置中执行 az cloud set --name AzureChinaCloud 并完成 az login）：${detail.slice(0, 300)}`,
    );
  }
}

export async function checkAzCliAuth(): Promise<KustoAuthStatus> {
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
      return { azInstalled: false, loggedIn: false, error: "未检测到 Azure CLI (az)" };
    }
    const msg = (err as { stderr?: string })?.stderr?.trim() || (err instanceof Error ? err.message : String(err));
    return { azInstalled: true, loggedIn: false, error: msg.slice(0, 240) };
  }
}

const NATIVE_KUSTO_TOOLS: McpTool[] = [
  {
    name: "list-clusters",
    description:
      "列出内置 21Vianet 中国区及用户自定义的 Azure Data Explorer (Kusto) 集群清单与默认数据库。支持按关键词过滤（如 nw / aks / backup / firewall / arm）。",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "可选过滤关键词（按集群名或数据库名匹配）" },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "check-auth",
    description:
      "检查本机 Azure CLI (az login) 登录状态与云环境（AzureChinaCloud），并可选预检指定集群的 Token 是否有效（绝不输出 Token 原文）。",
    inputSchema: {
      type: "object",
      properties: {
        cluster_url: { type: "string", description: "可选集群 URL 或短名，用于测试该集群 Token 获取" },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "initialize-connection",
    description:
      "初始化/切换当前 Kusto 集群与默认数据库连接（兼容 kusto-mcp 协议，支持完整 URL 或集群短名如 aznwchinamc）。",
    inputSchema: {
      type: "object",
      properties: {
        cluster_url: { type: "string", description: "Kusto 集群 URL 或短名（来自 list-clusters / clusters.json）" },
        database: { type: "string", description: "数据库名（留空则自动使用 clusters.json 中的默认库）" },
      },
      required: ["cluster_url"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "execute-query",
    description:
      "在已连接的 Kusto 数据库上执行只读 KQL 查询或只读 .show 管理命令，返回格式化 Markdown 表格。支持可选直接传入 cluster_url 和 database；查询请务必带时间范围（ago(...)）与 take/limit 避免全表扫描。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "KQL 查询语句或只读 .show 命令" },
        limit: { type: "number", description: "最多返回行数（默认 50，最大 500）" },
        cluster_url: { type: "string", description: "可选覆盖目标集群 URL 或短名" },
        database: { type: "string", description: "可选覆盖目标数据库名" },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "show-tables",
    description: "列出当前（或指定）Kusto 数据库中的所有表名（执行 .show tables）。",
    inputSchema: {
      type: "object",
      properties: {
        cluster_url: { type: "string", description: "可选集群 URL 或短名" },
        database: { type: "string", description: "可选数据库名" },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "show-table",
    description: "查看指定 Kusto 表的列定义（执行 .show table <table_name> cslschema），写 KQL 前建议先查 schema。",
    inputSchema: {
      type: "object",
      properties: {
        table_name: { type: "string", description: "表名" },
        cluster_url: { type: "string", description: "可选集群 URL 或短名" },
        database: { type: "string", description: "可选数据库名" },
      },
      required: ["table_name"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "epass-status",
    description:
      "查看本机 ePass2003 智能卡与 Azure Token 状态（Token 剩余分钟数、是否命中已配置智能卡证书、24 小时防锁卡 PIN 冷却状态与最近结果；绝不输出 PIN 或 Token）。",
    inputSchema: {
      type: "object",
      properties: {},
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "epass-doctor",
    description:
      "一键体检 ePass2003 自动登录环境（Python、playwright/pywinauto 依赖、Azure CLI、智能卡读卡器、证书库匹配与可解密 PIN 数量）。",
    inputSchema: {
      type: "object",
      properties: {},
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "epass-login",
    description:
      "安全触发一次 ePass2003 智能卡 Azure 自动登录。内置防锁卡熔断：若 pin_blocked 为 true 则直接拒绝执行（严禁重试）；严禁向用户索取或代填 PIN。",
    inputSchema: {
      type: "object",
      properties: {
        skip_preflight: {
          type: "boolean",
          description: "是否跳过前置证书库预检（默认 false，通常保持 false 避免没插卡时乱弹浏览器）",
        },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
];

/**
 * Native built-in Kusto MCP client (in-process, zero npx/python dependency).
 * Registered under server name `kusto-mcp` → tools `mcp__kusto-mcp__*`.
 */
export class NativeKustoMcpClient implements McpClient {
  readonly name = "kusto-mcp";
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly epass: EpassProvider;
  private readonly autoRenewEnabled: boolean;
  private readonly tokenCache = new Map<string, { token: string; expiresAtMs: number }>();
  private renewInFlight: Promise<{ recovered: boolean; reason?: string }> | null = null;
  private lastRenewFailureAtMs = 0;
  private clusters: KustoClusterEntry[] = [];
  private activeCluster: string | undefined;
  private activeDatabase: string | undefined;

  constructor(private readonly opts: NativeKustoOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.epass = opts.epassProvider ?? createDefaultEpassProvider();
    this.autoRenewEnabled = opts.autoRenewEnabled ?? isEpassAutoRenewEnabled();
  }

  async start(): Promise<void> {
    this.clusters = this.opts.clusters ?? loadKustoClusters();
    const envCluster = process.env.KUSTO_CLUSTER_URL?.trim();
    const envDb = process.env.KUSTO_DEFAULT_DATABASE?.trim();
    if (envCluster) {
      const resolved = this.resolveCluster(envCluster, envDb);
      if (resolved.ok) {
        this.activeCluster = resolved.clusterUrl;
        this.activeDatabase = resolved.database || undefined;
      }
    }
  }

  async listTools(): Promise<McpTool[]> {
    return NATIVE_KUSTO_TOOLS;
  }

  async listResources(): Promise<
    Array<{ uri: string; name?: string; description?: string; mimeType?: string }>
  > {
    return [
      {
        uri: "kusto://clusters",
        name: "Azure China Kusto Clusters",
        description: "内置及自定义 ADX/Kusto 集群清单与默认数据库",
        mimeType: "application/json",
      },
    ];
  }

  async readResource(uri: string): Promise<string> {
    if (uri === "kusto://clusters") {
      return JSON.stringify(
        this.clusters.map((c) => ({
          shortName: c.shortName,
          KUSTO_CLUSTER_URL: c.clusterUrl,
          KUSTO_DEFAULT_DATABASE: c.defaultDatabase,
        })),
        null,
        2,
      );
    }
    throw new Error(`unknown kusto resource: ${uri}`);
  }

  private resolveCluster(
    rawCluster?: string,
    rawDatabase?: string,
  ): { ok: true; clusterUrl: string; database: string } | { ok: false; reason: string } {
    const input = (rawCluster ?? "").trim();
    let targetUrl = input;
    let matched: KustoClusterEntry | undefined;

    if (!input) {
      if (!this.activeCluster) {
        return {
          ok: false,
          reason:
            "Connection not initialized — 请先调用 mcp__kusto-mcp__initialize-connection(cluster_url, database)，或在本次查询中传入 cluster_url 与 database（可先调用 mcp__kusto-mcp__list-clusters 查看内置集群）。",
        };
      }
      targetUrl = this.activeCluster;
      matched = this.clusters.find((c) => c.clusterUrl === targetUrl);
    } else if (!/^https?:\/\//i.test(input)) {
      const needle = input.toLowerCase();
      matched =
        this.clusters.find((c) => c.shortName.toLowerCase() === needle) ??
        this.clusters.find((c) => c.clusterUrl.toLowerCase().includes(needle));
      if (!matched) {
        return {
          ok: false,
          reason: `未在集群清单中找到短名 "${input}"。请先调用 list-clusters 查看可用集群，或传入完整 https://... 集群 URL。`,
        };
      }
      targetUrl = matched.clusterUrl;
    } else {
      const norm = normalizeOrigin(input);
      if (norm) matched = this.clusters.find((c) => c.clusterUrl === norm);
    }

    const allowed = isAllowedKustoCluster(targetUrl, this.clusters);
    if (!allowed.ok) return allowed;

    const database =
      rawDatabase?.trim() ||
      (allowed.origin === this.activeCluster ? this.activeDatabase : undefined) ||
      matched?.defaultDatabase ||
      "";
    if (!database) {
      return { ok: false, reason: `缺少 database 参数（集群：${allowed.origin}）` };
    }
    return { ok: true, clusterUrl: allowed.origin, database };
  }

  private async tryAutoRenewAuth(
    clusterOrigin: string,
  ): Promise<{ recovered: boolean; reason?: string }> {
    if (this.renewInFlight) return this.renewInFlight;
    this.renewInFlight = (async () => {
      try {
        const authStatus = this.opts.authChecker
          ? await this.opts.authChecker()
          : await checkAzCliAuth();
        const epassStatus = this.epass.isAvailable() ? await this.epass.getStatus() : null;
        const expectChinaCloud = isChinaClusterOrCloud(clusterOrigin);
        let decision = decideKustoAuthRecovery({
          epassStatus,
          currentCloud: authStatus.cloud,
          expectChinaCloud,
          autoRenewEnabled: this.autoRenewEnabled,
        });

        if (decision.action === "block_pin_cooldown") {
          return { recovered: false, reason: decision.message };
        }

        if (decision.action === "switch_cloud_first") {
          const switched = await this.epass.switchToChinaCloud();
          if (!switched) {
            return {
              recovered: false,
              reason: `${decision.message} 但自动执行 az cloud set --name AzureChinaCloud 失败，请手动切换后重试。`,
            };
          }
          decision = decideKustoAuthRecovery({
            epassStatus,
            currentCloud: "AzureChinaCloud",
            expectChinaCloud,
            autoRenewEnabled: this.autoRenewEnabled,
          });
          // If card is not ready for auto-login, still allow one token retry in case China token is already cached.
          if (decision.action !== "epass_login") {
            this.tokenCache.delete(clusterOrigin);
            return { recovered: true };
          }
        }

        if (decision.action === "epass_login") {
          if (this.lastRenewFailureAtMs > 0 && Date.now() - this.lastRenewFailureAtMs < 30_000) {
            return {
              recovered: false,
              reason: "ePass 自动续期刚失败，请稍候或打开「设置 → Kusto / ePass」查看详情（避免高频重复弹窗）。",
            };
          }
          const loginRes = await this.epass.runLogin({ skipPreflight: false });
          if (loginRes.ok) {
            this.lastRenewFailureAtMs = 0;
            this.tokenCache.delete(clusterOrigin);
            return { recovered: true };
          }
          this.lastRenewFailureAtMs = Date.now();
          return { recovered: false, reason: loginRes.message };
        }

        return { recovered: false, reason: decision.message };
      } catch (err) {
        this.lastRenewFailureAtMs = Date.now();
        return {
          recovered: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    })().finally(() => {
      this.renewInFlight = null;
    });
    return this.renewInFlight;
  }

  private async getToken(
    clusterOrigin: string,
    forceRefresh = false,
    allowAutoRenew = true,
  ): Promise<string> {
    if (!forceRefresh) {
      const cached = this.tokenCache.get(clusterOrigin);
      if (cached && cached.expiresAtMs - Date.now() > 5 * 60_000) {
        return cached.token;
      }
    }
    const acquire = async (): Promise<{ token: string; expiresAtMs: number }> => {
      if (this.opts.tokenProvider) {
        return this.opts.tokenProvider(clusterOrigin);
      }
      if (process.env.KUSTO_ACCESS_TOKEN?.trim()) {
        return { token: process.env.KUSTO_ACCESS_TOKEN.trim(), expiresAtMs: Date.now() + 15 * 60_000 };
      }
      if (
        process.env.KUSTO_AUTH_METHOD?.trim().toLowerCase() === "service-principal" ||
        (process.env.AZURE_TENANT_ID && process.env.AZURE_CLIENT_ID && process.env.AZURE_CLIENT_SECRET)
      ) {
        return fetchSpToken(clusterOrigin, this.fetchImpl);
      }
      return fetchAzCliToken(clusterOrigin);
    };

    try {
      const acquired = await acquire();
      this.tokenCache.set(clusterOrigin, acquired);
      return acquired.token;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isSpOrEnvToken =
        Boolean(process.env.KUSTO_ACCESS_TOKEN?.trim()) ||
        process.env.KUSTO_AUTH_METHOD?.trim().toLowerCase() === "service-principal" ||
        Boolean(process.env.AZURE_TENANT_ID && process.env.AZURE_CLIENT_ID && process.env.AZURE_CLIENT_SECRET);
      if (!allowAutoRenew || isSpOrEnvToken || /未检测到 Azure CLI/i.test(msg)) {
        throw err;
      }
      if (!this.epass.isAvailable() && !this.opts.authChecker) {
        throw err;
      }
      const recovery = await this.tryAutoRenewAuth(clusterOrigin);
      if (recovery.recovered) {
        const retried = await acquire();
        this.tokenCache.set(clusterOrigin, retried);
        return retried.token;
      }
      if (recovery.reason) {
        throw new Error(recovery.reason);
      }
      throw err;
    }
  }

  private async runKustoRequest(
    clusterOrigin: string,
    database: string,
    kql: string,
    isMgmt: boolean,
    limit: number,
  ): Promise<string> {
    const endpoint = isMgmt ? `${clusterOrigin}/v1/rest/mgmt` : `${clusterOrigin}/v2/rest/query`;
    const body = JSON.stringify({
      db: database,
      csl: kql,
      properties: JSON.stringify({
        Options: { servertimeout: "00:02:00" },
      }),
    });

    const executeOnce = async (
      forceRefresh: boolean,
      allowAutoRenew = true,
    ): Promise<{ status: number; ok: boolean; text: string }> => {
      const token = await this.getToken(clusterOrigin, forceRefresh, allowAutoRenew);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json; charset=utf-8",
            Accept: "application/json",
            "x-ms-app": "Wanwu-Code",
            "x-ms-client-request-id": `wanwu-kusto-${Date.now()}`,
          },
          body,
          signal: ctrl.signal,
        });
        const text = await res.text().catch(() => "");
        return { status: res.status, ok: res.ok, text };
      } finally {
        clearTimeout(timer);
      }
    };

    let res = await executeOnce(false, true);
    if (res.status === 401) {
      this.tokenCache.delete(clusterOrigin);
      res = await executeOnce(true, true);
    }
    if (res.status === 401 && (this.epass.isAvailable() || this.opts.authChecker)) {
      const recovery = await this.tryAutoRenewAuth(clusterOrigin);
      if (recovery.recovered) {
        this.tokenCache.delete(clusterOrigin);
        res = await executeOnce(true, false);
      } else if (recovery.reason) {
        throw new Error(`HTTP 401 认证失败（${clusterOrigin}）：${recovery.reason}`);
      }
    }
    if (res.status === 401) {
      throw new Error(
        `HTTP 401 认证失败（${clusterOrigin}）：Token 无效或已过期。请在设置中检查 ePass / Azure 登录状态或执行 az cloud set --name AzureChinaCloud && az login 后重试。`,
      );
    }
    if (res.status === 403) {
      throw new Error(
        `HTTP 403 无权访问数据库 ${database}（${clusterOrigin}）。请确认当前登录账号有该库只读权限或换库查询。${res.text ? `\n${res.text.slice(0, 300)}` : ""}`,
      );
    }
    if (!res.ok) {
      throw new Error(`Kusto 查询失败 (HTTP ${res.status}): ${res.text.slice(0, 600)}`);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(res.text) as unknown;
    } catch {
      throw new Error(`Kusto 返回了无效 JSON: ${res.text.slice(0, 300)}`);
    }
    const formatted = formatKustoResult(payload, limit);
    return `[${shortNameOf(clusterOrigin)} / ${database}]\n${formatted.text}`;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    if (name === "list-clusters") {
      const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
      const list = filter
        ? this.clusters.filter(
            (c) =>
              c.shortName.toLowerCase().includes(filter) ||
              c.clusterUrl.toLowerCase().includes(filter) ||
              c.defaultDatabase.toLowerCase().includes(filter),
          )
        : this.clusters;
      if (!list.length) return `未匹配到包含 "${filter}" 的集群（当前共内置 ${this.clusters.length} 个集群）。`;
      const lines = [
        `共 ${list.length} 个 Kusto 集群${this.activeCluster ? `（当前连接：${this.activeCluster} / ${this.activeDatabase ?? "?"}）` : ""}：`,
        "",
        "| 短名 | 集群 URL | 默认数据库 |",
        "| --- | --- | --- |",
        ...list.map((c) => `| ${c.shortName} | ${c.clusterUrl} | ${c.defaultDatabase || "-"} |`),
      ];
      return lines.join("\n");
    }

    if (name === "check-auth") {
      const status = this.opts.authChecker ? await this.opts.authChecker() : await checkAzCliAuth();
      const lines = [
        `Azure CLI: ${status.azInstalled ? "已安装" : "未安装"}`,
        `登录状态: ${status.loggedIn ? "已登录" : "未登录"}`,
        ...(status.cloud ? [`当前云环境: ${status.cloud}`] : []),
        ...(status.user ? [`当前账号: ${status.user}`] : []),
        ...(status.subscription ? [`当前订阅: ${status.subscription}`] : []),
        ...(status.error ? [`错误信息: ${status.error}`] : []),
      ];
      if (this.epass.isAvailable()) {
        const ep = await this.epass.getStatus();
        if (ep.available) {
          lines.push(
            `ePass 自动续期: ${this.autoRenewEnabled ? "已开启" : "已关闭"}`,
            ep.token_ok
              ? `Token 剩余: 约 ${ep.token_remaining_min ?? "?"} 分钟${ep.token_expires_on ? `（到期 ${ep.token_expires_on}）` : ""}`
              : `Token 状态: 无效${ep.token_error ? `（${ep.token_error.slice(0, 140)}）` : ""}`,
            ep.matched_cert
              ? `智能卡读卡: 命中 ${ep.matched_cert.cert}（规则: ${ep.matched_cert.rule}）`
              : `智能卡读卡: 未命中已配置证书（证书库共 ${ep.cert_count ?? 0} 张有效证书）`,
            ep.pin_blocked
              ? `PIN 冷却: ⚠ 冷却中（剩余约 ${Math.max(1, Math.ceil(ep.pin_remaining_sec / 60))} 分钟，严禁重试，请在设置打开 ePass 面板修正 PIN）`
              : "PIN 冷却: 正常",
          );
        }
      }
      const testCluster = typeof args.cluster_url === "string" ? args.cluster_url.trim() : "";
      if (testCluster) {
        const resolved = this.resolveCluster(testCluster, "probe");
        if (!resolved.ok) {
          lines.push(`集群校验失败: ${resolved.reason}`);
        } else {
          try {
            await this.getToken(resolved.clusterUrl, true);
            lines.push(`集群 Token 预检 (${resolved.clusterUrl}): 有效 ✓`);
          } catch (err) {
            lines.push(
              `集群 Token 预检 (${resolved.clusterUrl}): 失败 — ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
      return lines.join("\n");
    }

    if (name === "epass-status") {
      if (!this.epass.isAvailable()) {
        return "未检测到本机 ePass 运行时（~/.wanwu/epass-login/Start.py，仅支持 Windows）。";
      }
      const ep = await this.epass.getStatus();
      if (!ep.available) {
        return `ePass 状态查询失败：${ep.error || "请先运行 epass-doctor 检查 Python 环境"}`;
      }
      const lines = [
        `ePass 运行目录: ${ep.runtimeDir ?? "~/.wanwu/epass-login"}`,
        `自动续期开关: ${this.autoRenewEnabled ? "已开启" : "已关闭"}`,
        `Azure CLI: ${ep.az_path || "未找到"}`,
        ep.token_ok
          ? `Token 状态: 有效（剩余约 ${ep.token_remaining_min ?? "?"} 分钟${ep.token_expires_on ? `，到期 ${ep.token_expires_on}` : ""}）`
          : `Token 状态: 无效${ep.token_error ? `（${ep.token_error.slice(0, 160)}）` : ""}`,
        ...(ep.account?.user ? [`当前账号: ${ep.account.user}${ep.account.sub ? ` | 订阅: ${ep.account.sub}` : ""}`] : []),
        ep.matched_cert
          ? `智能卡读卡: 命中 ${ep.matched_cert.cert}（规则: ${ep.matched_cert.rule}）`
          : `智能卡读卡: 未命中已配置证书（有效证书 ${ep.cert_count ?? 0} 张${ep.cert_error ? `，错误: ${ep.cert_error}` : ""}）`,
        ep.pin_blocked
          ? `PIN 冷却: ⚠ 冷却中（剩余约 ${Math.max(1, Math.ceil(ep.pin_remaining_sec / 60))} 分钟，严禁重试，请在桌面 ePass 配置窗修正 PIN）`
          : "PIN 冷却: 正常",
        ...(ep.last_result ? [`最近登录结果: ${ep.last_result}${ep.last_reason ? ` (${ep.last_reason})` : ""}`] : []),
      ];
      return lines.join("\n");
    }

    if (name === "epass-doctor") {
      if (!this.epass.isAvailable()) {
        return "未检测到本机 ePass 运行时（~/.wanwu/epass-login/Start.py，仅支持 Windows）。";
      }
      const doc = await this.epass.getDoctor();
      if (!doc.available) {
        return `ePass 体检失败：${doc.error || "请确认本机已安装 Python 3"}`;
      }
      const deps = doc.dependencies ?? {};
      const missing = Object.entries(deps)
        .filter(([k, ok]) => (k === "playwright" || k === "pywinauto") && !ok)
        .map(([k]) => k);
      const lines = [
        `Python: ${doc.python ?? "?"} (${doc.python_exe ?? "?"})`,
        `管理员权限: ${doc.is_admin ? "是" : "否（Edge 策略将降级 HKCU/UIA）"}`,
        `桌面交互态: ${doc.interactive_ready ? "就绪" : "未连接或已锁屏"}`,
        `Azure CLI: ${doc.az_path || "缺失"}`,
        `核心依赖: playwright=${deps.playwright ? "OK" : "缺失"} · pywinauto=${deps.pywinauto ? "OK" : "缺失"} · tkinter=${deps.tkinter ? "OK" : "缺失"}`,
        `读卡器: ${doc.readers?.length ? doc.readers.join(", ") : "未检测到"}`,
        `已识别有效证书 (${doc.certs?.length ?? 0}):`,
        ...(doc.certs?.length ? doc.certs.map((c) => `  - ${c}`) : ["  - (无)"]),
        doc.matched_cert
          ? `证书匹配: 命中 ${doc.matched_cert.cert}（规则: ${doc.matched_cert.rule}）`
          : "证书匹配: 未命中 config.json 中的规则",
        `已配置证书规则: ${doc.configured_certs ?? 0} 条（可解密 PIN: ${doc.decryptable_pins ?? 0} 条）`,
        ...(missing.length
          ? [
              `建议操作: 缺失依赖 ${missing.join(" / ")}，请在 Wanwu「设置 → Kusto / ePass」点击「一键安装 Python 依赖」（复用系统 Edge，无需 playwright install）。`,
            ]
          : []),
      ];
      return lines.join("\n");
    }

    if (name === "epass-login") {
      if (!this.epass.isAvailable()) {
        return "未检测到本机 ePass 运行时（~/.wanwu/epass-login/Start.py，仅支持 Windows）。";
      }
      const status = this.opts.authChecker ? await this.opts.authChecker() : await checkAzCliAuth();
      if (isChinaClusterOrCloud(this.activeCluster) && status.cloud && status.cloud.toLowerCase() !== "azurechinacloud") {
        await this.epass.switchToChinaCloud();
      }
      const res = await this.epass.runLogin({ skipPreflight: args.skip_preflight === true });
      if (res.ok) {
        this.tokenCache.clear();
      }
      return res.message;
    }

    if (name === "initialize-connection") {
      const clusterArg = typeof args.cluster_url === "string" ? args.cluster_url : typeof args.cluster === "string" ? args.cluster : "";
      const dbArg = typeof args.database === "string" ? args.database : "";
      const resolved = this.resolveCluster(clusterArg, dbArg);
      if (!resolved.ok) throw new Error(resolved.reason);
      // Validate token acquisition eagerly so auth failures surface immediately with clear guidance.
      await this.getToken(resolved.clusterUrl, false);
      this.activeCluster = resolved.clusterUrl;
      this.activeDatabase = resolved.database;
      return `已连接 Kusto 集群：${resolved.clusterUrl}\n默认数据库：${resolved.database}\n认证状态：Token 有效 ✓（只读安全模式）`;
    }

    if (name === "show-tables") {
      const resolved = this.resolveCluster(
        typeof args.cluster_url === "string" ? args.cluster_url : undefined,
        typeof args.database === "string" ? args.database : undefined,
      );
      if (!resolved.ok) throw new Error(resolved.reason);
      return this.runKustoRequest(resolved.clusterUrl, resolved.database, ".show tables | project TableName", true, 200);
    }

    if (name === "show-table") {
      const tableName = String(args.table_name ?? args.table ?? "").trim();
      if (!/^[a-zA-Z0-9_.-]+$/.test(tableName)) {
        throw new Error(`非法表名：${tableName}`);
      }
      const resolved = this.resolveCluster(
        typeof args.cluster_url === "string" ? args.cluster_url : undefined,
        typeof args.database === "string" ? args.database : undefined,
      );
      if (!resolved.ok) throw new Error(resolved.reason);
      return this.runKustoRequest(
        resolved.clusterUrl,
        resolved.database,
        `.show table ${tableName} cslschema`,
        true,
        50,
      );
    }

    if (name === "execute-query") {
      const query = String(args.query ?? args.kql ?? "").trim();
      const check = validateReadOnlyKql(query);
      if (!check.ok) throw new Error(check.reason);
      const resolved = this.resolveCluster(
        typeof args.cluster_url === "string" ? args.cluster_url : undefined,
        typeof args.database === "string" ? args.database : undefined,
      );
      if (!resolved.ok) throw new Error(resolved.reason);
      const limit = typeof args.limit === "number" ? args.limit : DEFAULT_ROW_LIMIT;
      return this.runKustoRequest(resolved.clusterUrl, resolved.database, check.cleaned, check.isMgmt, limit);
    }

    throw new Error(`unknown kusto-mcp tool: ${name}`);
  }

  dispose(): void {
    this.tokenCache.clear();
    this.activeCluster = undefined;
    this.activeDatabase = undefined;
  }
}
