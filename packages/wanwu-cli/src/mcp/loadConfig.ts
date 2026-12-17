import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { McpOAuthConfig, McpServerConfig, McpTransport } from "./types.js";

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}

function asEnv(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "string") out[k] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

function asOauth(v: unknown): McpOAuthConfig | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const authorizationUrl = asString(o.authorizationUrl) ?? asString(o.authorization_url);
  const tokenUrl = asString(o.tokenUrl) ?? asString(o.token_url);
  const clientId = asString(o.clientId) ?? asString(o.client_id);
  if (!authorizationUrl || !tokenUrl || !clientId) return undefined;
  return {
    authorizationUrl,
    tokenUrl,
    clientId,
    clientSecretEnv: asString(o.clientSecretEnv) ?? asString(o.client_secret_env),
    scope: asString(o.scope),
  };
}

function asTransport(v: unknown): McpTransport | undefined {
  return v === "stdio" || v === "http" || v === "sse" ? v : undefined;
}

function normalizeServer(name: string, raw: Record<string, unknown>): McpServerConfig | undefined {
  const command = asString(raw.command);
  const url = asString(raw.url);
  if (!command && !url) return undefined;
  return {
    name,
    command,
    args: asStringArray(raw.args),
    env: asEnv(raw.env),
    url,
    transport: asTransport(raw.transport) ?? (url ? "http" : "stdio"),
    headers: asEnv(raw.headers),
    oauth: asOauth(raw.oauth),
  };
}

/** Cursor-style `.mcp.json` / `.wanwu/mcp.json`: `{ "mcpServers": { name: { command, args } } }` */
function parseMcpJson(text: string): McpServerConfig[] {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const block =
    (parsed.mcpServers as Record<string, unknown> | undefined) ??
    (parsed.servers as Record<string, unknown> | undefined) ??
    {};
  const out: McpServerConfig[] = [];
  for (const [name, value] of Object.entries(block)) {
    if (!value || typeof value !== "object") continue;
    const s = normalizeServer(name, value as Record<string, unknown>);
    if (s) out.push(s);
  }
  return out;
}

/** PLAN-style toml: `[mcp.servers.name] command=... args=[...]` or top-level `[servers.name]` */
function parseMcpToml(text: string): McpServerConfig[] {
  const parsed = parseToml(text) as Record<string, unknown>;
  const mcp = (parsed.mcp as Record<string, unknown> | undefined) ?? {};
  const servers =
    (mcp.servers as Record<string, unknown> | undefined) ??
    (parsed.servers as Record<string, unknown> | undefined) ??
    {};
  const out: McpServerConfig[] = [];
  for (const [name, value] of Object.entries(servers)) {
    if (!value || typeof value !== "object") continue;
    const s = normalizeServer(name, value as Record<string, unknown>);
    if (s) out.push(s);
  }
  return out;
}

function loadServersFromFile(path: string): McpServerConfig[] {
  try {
    const text = readFileSync(path, "utf8");
    return path.endsWith(".toml") ? parseMcpToml(text) : parseMcpJson(text);
  } catch {
    return [];
  }
}

function mergeServersByName(
  base: McpServerConfig[],
  overlay: McpServerConfig[],
): McpServerConfig[] {
  const map = new Map<string, McpServerConfig>();
  for (const s of base) map.set(s.name, s);
  for (const s of overlay) map.set(s.name, s);
  return [...map.values()];
}

export function userMcpConfigCandidates(home = homedir()): string[] {
  const wanwu = join(home, ".wanwu");
  const dir = join(wanwu, "mcp.d");
  const out = [join(wanwu, "mcp.toml"), join(wanwu, "mcp.json")];
  try {
    if (existsSync(dir)) {
      for (const name of readdirSync(dir).sort()) {
        if (name.endsWith(".toml") || name.endsWith(".json")) out.push(join(dir, name));
      }
    }
  } catch {
    /* skip */
  }
  return out;
}

export function mcpConfigCandidates(cwd: string): string[] {
  return [join(cwd, ".wanwu", "mcp.toml"), join(cwd, ".wanwu", "mcp.json"), join(cwd, ".mcp.json")];
}

/**
 * Load MCP servers: merge user `~/.wanwu/mcp.*` then workspace configs (workspace overrides same name).
 */
export function loadMcpServers(
  cwd: string,
  opts?: { home?: string },
): { servers: McpServerConfig[]; source?: string; sources?: string[] } {
  const home = opts?.home ?? homedir();
  let servers: McpServerConfig[] = [];
  const sources: string[] = [];
  for (const path of userMcpConfigCandidates(home)) {
    if (!existsSync(path)) continue;
    servers = mergeServersByName(servers, loadServersFromFile(path));
    sources.push(path);
  }
  for (const path of mcpConfigCandidates(cwd)) {
    if (!existsSync(path)) continue;
    servers = mergeServersByName(servers, loadServersFromFile(path));
    sources.push(path);
    return {
      servers,
      source: sources.join(" + "),
      sources,
    };
  }
  return {
    servers,
    source: sources.length ? sources.join(" + ") : undefined,
    sources,
  };
}

export function qualifyMcpTool(server: string, tool: string): string {
  const safeServer = server.replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeTool = tool.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `mcp__${safeServer}__${safeTool}`;
}

export function parseQualifiedMcpTool(
  name: string,
): { server: string; tool: string } | undefined {
  if (!name.startsWith("mcp__")) return undefined;
  const rest = name.slice("mcp__".length);
  const idx = rest.indexOf("__");
  if (idx <= 0) return undefined;
  const server = rest.slice(0, idx);
  const tool = rest.slice(idx + 2);
  if (!server || !tool) return undefined;
  return { server, tool };
}