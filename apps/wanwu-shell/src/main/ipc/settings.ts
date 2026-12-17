import { ipcMain } from "electron";
import {
  hasStoredCredential,
  loadUserCredentials,
  loadWanwuConfig,
  saveUserConfig,
  saveUserCredentials,
  type ManagedPolicy,
  type PermissionMode,
  type ProviderId,
  type SandboxMode,
  userConfigPath,
} from "@wanwu/config";
import { skillPackEnv } from "@wanwu/skills";

export type SettingsSnapshot = {
  activeProvider: ProviderId;
  model: string;
  baseUrl: string;
  permissionMode: PermissionMode;
  sandbox: SandboxMode;
  imageInput: boolean;
  managedPolicy?: ManagedPolicy;
  hasApiKey: boolean;
  configPath: string;
  sources: string[];
};

function buildSnapshot(cwd: string): SettingsSnapshot {
  const { config, sources } = loadWanwuConfig(cwd);
  const provider = config.activeProvider;
  const provCfg = config.providers[provider];
  const defaultVision = provider === "openai" || provider === "anthropic" || provider === "xai";
  return {
    activeProvider: provider,
    model: config.model,
    baseUrl: provCfg?.baseUrl ?? "",
    permissionMode: config.permissionMode,
    sandbox: config.sandbox,
    imageInput: typeof provCfg?.imageInput === "boolean" ? provCfg.imageInput : defaultVision,
    managedPolicy: config.managedPolicy,
    hasApiKey: hasStoredCredential(provider),
    configPath: userConfigPath(),
    sources,
  };
}

export function registerSettingsIpc(getRoot: () => string | null): void {
  ipcMain.handle("settings:get", (): SettingsSnapshot => {
    const cwd = getRoot() ?? process.cwd();
    return buildSnapshot(cwd);
  });

  ipcMain.handle(
    "settings:save",
    (
      _e,
      patch: {
        activeProvider?: ProviderId;
        model?: string;
        baseUrl?: string;
        apiKey?: string;
        permissionMode?: PermissionMode;
        sandbox?: SandboxMode;
        imageInput?: boolean;
      },
    ): SettingsSnapshot => {
      const cwd = getRoot() ?? process.cwd();
      const provider = patch.activeProvider ?? loadWanwuConfig(cwd).config.activeProvider;
      saveUserConfig({
        activeProvider: patch.activeProvider,
        model: patch.model,
        baseUrl: patch.baseUrl,
        permissionMode: patch.permissionMode,
        sandbox: patch.sandbox,
        imageInput: patch.imageInput,
      });
      if (patch.apiKey !== undefined) {
        saveUserCredentials({ apiKey: patch.apiKey }, provider);
      }
      return buildSnapshot(cwd);
    },
  );
}

/** Env overlay for ACP child (credentials.env + process.env). */
export function acpCredentialEnv(): Record<string, string> {
  return { ...loadUserCredentials(), ...skillPackEnv() };
}
