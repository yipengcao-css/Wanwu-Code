export type ProviderId = "xai" | "openai" | "anthropic" | "ollama" | "custom";
export type AcpBackend = "grok" | "wanwu-native";
export type WanwuMode = "ask" | "plan" | "agent" | "verify" | "debug";
export type PermissionMode = "ask" | "accept-edits" | "accept-all";
export type SandboxMode = "off" | "workspace" | "strict";

export interface ProviderConfig {
  apiKeyEnv?: string;
  baseUrl?: string;
  defaultModel?: string;
  /** Embedding model for codebase indexing (OpenAI-compat /embeddings). */
  embeddingModel?: string;
  /** Use FIM /completions for inline completion (DeepSeek/Codestral style). */
  fim?: boolean;
  /** Dedicated model for inline completion (defaults to chat model). */
  completionModel?: string;
  /** Fast model that turns an edit intent into exact search/replace hunks. */
  applyModel?: string;
  /** Explicitly declare image/vision support (essential for custom/ollama enterprise gateways). */
  imageInput?: boolean;
  /** Send stream_options.include_usage on OpenAI-compat SSE (set false for legacy gateways). */
  streamUsage?: boolean;
  /** Override context window token budget for this provider. */
  contextWindow?: number;
  /** Enable provider prompt caching hints (default true for Anthropic). */
  promptCaching?: boolean;
}

export interface VerifyConfig {
  /** Custom fast static check command (e.g. "pnpm typecheck"). */
  diagnoseCommand?: string;
  /** Custom full verification commands run sequentially in Verify mode. */
  verifyCommands?: string[];
}

export interface ManagedPolicy {
  /** Ceiling for permissionMode (e.g. "ask" or "accept-edits"). */
  maxPermissionMode?: PermissionMode;
  /** Minimum enforced sandbox mode ("workspace" or "strict"). */
  enforcedSandbox?: SandboxMode;
  /** Restrict allowed providers to an enterprise allowlist. */
  allowedProviders?: ProviderId[];
  /** Disable WebFetch/WebSearch/Browser tools for air-gapped or internal-only use. */
  disableWebTools?: boolean;
  /** Disable repository-level .wanwu/hooks.toml execution. */
  disableWorkspaceHooks?: boolean;
}

export interface WanwuConfig {
  activeProvider: ProviderId;
  model: string;
  permissionMode: PermissionMode;
  sandbox: SandboxMode;
  acpBackend: AcpBackend;
  defaultMode: WanwuMode;
  providers: Partial<Record<ProviderId, ProviderConfig>>;
  verify?: VerifyConfig;
  managedPolicy?: ManagedPolicy;
}

/** Fresh install: no product-chosen provider/model — users configure BYOK in Shell or config.toml. */
export const DEFAULT_CONFIG: WanwuConfig = {
  activeProvider: "custom",
  model: "",
  permissionMode: "ask",
  sandbox: "workspace",
  acpBackend: "wanwu-native",
  defaultMode: "agent",
  providers: {
    xai: { apiKeyEnv: "XAI_API_KEY" },
    openai: { apiKeyEnv: "OPENAI_API_KEY" },
    anthropic: { apiKeyEnv: "ANTHROPIC_API_KEY" },
    ollama: {},
    custom: { apiKeyEnv: "WANWU_API_KEY", baseUrl: "" },
  },
};

/** Shallow-merge user overlay onto defaults (workspace overrides user later). */
export function mergeConfig(
  base: WanwuConfig,
  overlay: Partial<WanwuConfig> | undefined,
): WanwuConfig {
  if (!overlay) {
    return { ...base, providers: { ...base.providers } };
  }
  const mergedProviders: WanwuConfig["providers"] = { ...base.providers };
  if (overlay.providers) {
    for (const [k, v] of Object.entries(overlay.providers) as Array<[ProviderId, ProviderConfig | undefined]>) {
      if (!v) continue;
      mergedProviders[k] = { ...(mergedProviders[k] ?? {}), ...v };
    }
  }
  return {
    activeProvider: overlay.activeProvider ?? base.activeProvider,
    model: overlay.model ?? base.model,
    permissionMode: overlay.permissionMode ?? base.permissionMode,
    sandbox: overlay.sandbox ?? base.sandbox,
    acpBackend: overlay.acpBackend ?? base.acpBackend,
    defaultMode: overlay.defaultMode ?? base.defaultMode,
    providers: mergedProviders,
    verify: overlay.verify ? { ...(base.verify ?? {}), ...overlay.verify } : base.verify,
    managedPolicy: overlay.managedPolicy ?? base.managedPolicy,
  };
}

export function resolveActiveModel(config: WanwuConfig): string {
  const explicit = config.model?.trim();
  if (explicit) return explicit;
  const fallback = config.providers[config.activeProvider]?.defaultModel?.trim();
  return fallback ?? "";
}

export function listConfiguredProviders(config: WanwuConfig): ProviderId[] {
  return (Object.keys(config.providers) as ProviderId[]).sort();
}

export {
  loadTomlFile,
  loadWanwuConfig,
  userConfigPath,
  type LoadedConfig,
} from "./load.js";

export {
  saveUserConfig,
  saveUserCredentials,
  loadUserCredentials,
  hasStoredCredential,
  type UserSettingsPatch,
  type CredentialPatch,
} from "./save.js";