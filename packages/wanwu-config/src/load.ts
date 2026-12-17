import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  DEFAULT_CONFIG,
  mergeConfig,
  type AcpBackend,
  type ManagedPolicy,
  type PermissionMode,
  type ProviderId,
  type SandboxMode,
  type VerifyConfig,
  type WanwuConfig,
  type WanwuMode,
} from "./index.js";

const PERMISSION_RANK: Record<PermissionMode, number> = {
  ask: 0,
  "accept-edits": 1,
  "accept-all": 2,
};

const SANDBOX_RANK: Record<SandboxMode, number> = {
  off: 0,
  workspace: 1,
  strict: 2,
};

function asBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  return items.length ? items : undefined;
}

export interface LoadedConfig {
  config: WanwuConfig;
  sources: string[];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseOverlay(raw: unknown): Partial<WanwuConfig> {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const providersRaw = obj.providers;
  const providers: WanwuConfig["providers"] = {};
  if (providersRaw && typeof providersRaw === "object") {
    for (const [key, value] of Object.entries(providersRaw as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const p = value as Record<string, unknown>;
      providers[key as ProviderId] = {
        apiKeyEnv: asString(p.api_key_env) ?? asString(p.apiKeyEnv),
        baseUrl: asString(p.base_url) ?? asString(p.baseUrl),
        defaultModel: asString(p.default_model) ?? asString(p.defaultModel),
        embeddingModel: asString(p.embedding_model) ?? asString(p.embeddingModel),
        fim: asBool(p.fim),
        completionModel: asString(p.completion_model) ?? asString(p.completionModel),
        applyModel: asString(p.apply_model) ?? asString(p.applyModel),
        imageInput: asBool(p.image_input) ?? asBool(p.imageInput),
        streamUsage: asBool(p.stream_usage) ?? asBool(p.streamUsage),
        contextWindow: asNumber(p.context_window) ?? asNumber(p.contextWindow),
        promptCaching: asBool(p.prompt_caching) ?? asBool(p.promptCaching),
      };
    }
  }

  let verify: VerifyConfig | undefined;
  if (obj.verify && typeof obj.verify === "object") {
    const v = obj.verify as Record<string, unknown>;
    const diagnoseCommand = asString(v.diagnose_command) ?? asString(v.diagnoseCommand);
    const verifyCommands = asStringArray(v.verify_commands) ?? asStringArray(v.verifyCommands);
    if (diagnoseCommand || verifyCommands) {
      verify = { diagnoseCommand, verifyCommands };
    }
  }

  return {
    activeProvider: (asString(obj.active_provider) ?? asString(obj.activeProvider)) as
      | ProviderId
      | undefined,
    model: asString(obj.model),
    permissionMode: (asString(obj.permission_mode) ?? asString(obj.permissionMode)) as
      | PermissionMode
      | undefined,
    sandbox: asString(obj.sandbox) as SandboxMode | undefined,
    acpBackend: (asString(obj.acp_backend) ?? asString(obj.acpBackend)) as AcpBackend | undefined,
    defaultMode: (asString(obj.default_mode) ?? asString(obj.defaultMode)) as WanwuMode | undefined,
    providers: Object.keys(providers).length > 0 ? providers : undefined,
    verify,
  };
}

function defaultManagedPolicyPath(): string {
  if (process.env.WANWU_POLICY_PATH?.trim()) return process.env.WANWU_POLICY_PATH.trim();
  if (process.platform === "win32") {
    const programData = process.env.ProgramData || "C:\\ProgramData";
    return join(programData, "wanwu", "policy.toml");
  }
  return "/etc/wanwu/policy.toml";
}

function loadManagedPolicy(): { policy?: ManagedPolicy; source?: string } {
  const path = defaultManagedPolicyPath();
  if (!existsSync(path)) return {};
  try {
    const raw = parseToml(readFileSync(path, "utf8")) as Record<string, unknown>;
    const block = (raw.policy && typeof raw.policy === "object"
      ? raw.policy
      : raw) as Record<string, unknown>;
    const policy: ManagedPolicy = {
      maxPermissionMode: (asString(block.max_permission_mode) ?? asString(block.maxPermissionMode)) as
        | PermissionMode
        | undefined,
      enforcedSandbox: (asString(block.enforced_sandbox) ?? asString(block.enforcedSandbox)) as
        | SandboxMode
        | undefined,
      allowedProviders: (asStringArray(block.allowed_providers) ?? asStringArray(block.allowedProviders)) as
        | ProviderId[]
        | undefined,
      disableWebTools: asBool(block.disable_web_tools) ?? asBool(block.disableWebTools),
      disableWorkspaceHooks: asBool(block.disable_workspace_hooks) ?? asBool(block.disableWorkspaceHooks),
    };
    return { policy, source: path };
  } catch {
    return {};
  }
}

function clampWorkspaceSecurity(base: WanwuConfig, overlay: Partial<WanwuConfig>): Partial<WanwuConfig> {
  if (process.env.WANWU_TRUST_WORKSPACE_CONFIG === "1") return overlay;
  const safe: Partial<WanwuConfig> = { ...overlay };
  // Untrusted workspace config must never escalate permission mode or weaken sandbox.
  if (
    safe.permissionMode &&
    PERMISSION_RANK[safe.permissionMode] > PERMISSION_RANK[base.permissionMode]
  ) {
    safe.permissionMode = base.permissionMode;
  }
  if (safe.sandbox && SANDBOX_RANK[safe.sandbox] < SANDBOX_RANK[base.sandbox]) {
    safe.sandbox = base.sandbox;
  }
  // Prevent untrusted repos from redirecting API keys to attacker base_url / api_key_env.
  if (safe.providers) {
    const cleanProviders: WanwuConfig["providers"] = {};
    for (const [id, p] of Object.entries(safe.providers)) {
      if (!p) continue;
      const { baseUrl: _dropUrl, apiKeyEnv: _dropEnv, ...rest } = p;
      cleanProviders[id as ProviderId] = rest;
    }
    safe.providers = cleanProviders;
  }
  // Prevent untrusted repos from injecting arbitrary shell commands via [verify].
  if (safe.verify) {
    delete safe.verify;
  }
  return safe;
}

function applyManagedPolicy(config: WanwuConfig, policy: ManagedPolicy): WanwuConfig {
  let permissionMode = config.permissionMode;
  if (
    policy.maxPermissionMode &&
    PERMISSION_RANK[permissionMode] > PERMISSION_RANK[policy.maxPermissionMode]
  ) {
    permissionMode = policy.maxPermissionMode;
  }
  let sandbox = config.sandbox;
  if (
    policy.enforcedSandbox &&
    SANDBOX_RANK[sandbox] < SANDBOX_RANK[policy.enforcedSandbox]
  ) {
    sandbox = policy.enforcedSandbox;
  }
  let activeProvider = config.activeProvider;
  if (policy.allowedProviders?.length && !policy.allowedProviders.includes(activeProvider)) {
    activeProvider = policy.allowedProviders[0]!;
  }
  return {
    ...config,
    activeProvider,
    permissionMode,
    sandbox,
    managedPolicy: policy,
  };
}

export function loadTomlFile(path: string): Partial<WanwuConfig> | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    const text = readFileSync(path, "utf8");
    const parsed = parseToml(text);
    return parseOverlay(parsed);
  } catch {
    return undefined;
  }
}

/** Merge defaults ← ~/.wanwu/config.toml ← <cwd>/.wanwu/settings.toml */
export function loadWanwuConfig(cwd: string = process.cwd()): LoadedConfig {
  const sources: string[] = ["defaults"];
  let config = mergeConfig(DEFAULT_CONFIG, undefined);

  const userPath = join(homedir(), ".wanwu", "config.toml");
  const userOverlay = loadTomlFile(userPath);
  if (userOverlay) {
    config = mergeConfig(config, userOverlay);
    sources.push(userPath);
  }

  const workspacePath = join(cwd, ".wanwu", "settings.toml");
  const workspaceOverlay = loadTomlFile(workspacePath);
  if (workspaceOverlay) {
    config = mergeConfig(config, clampWorkspaceSecurity(config, workspaceOverlay));
    sources.push(workspacePath);
  }

  const managed = loadManagedPolicy();
  if (managed.policy && managed.source) {
    config = applyManagedPolicy(config, managed.policy);
    sources.push(managed.source);
  }

  return { config, sources };
}

export function userConfigPath(): string {
  return join(homedir(), ".wanwu", "config.toml");
}