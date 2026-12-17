import type { LspTextEdit } from "../../shared/lspEdits.js";
import type { LspDiagnosticsPayload, LspServerDef } from "./types.js";
import { BUILTIN_LSP_SERVERS, serverForLanguage } from "./registry.js";
import { loadLspServers } from "./loadLspConfig.js";
import { resolveLspServer } from "./resolveServer.js";
import { StdioLspClient } from "./stdioLspClient.js";
import { languageIdFor } from "./uri.js";

export type LspSessionManagerOptions = {
  workspaceRoot: string;
  onDiagnostics: (payload: LspDiagnosticsPayload) => void;
  onError?: (message: string) => void;
  /** Override built-in registry (tests). */
  servers?: LspServerDef[];
};

/**
 * Owns one StdioLspClient per server id for a workspace.
 * Routes documents by languageId → server.
 */
export class LspSessionManager {
  private readonly clients = new Map<string, StdioLspClient>();
  private readonly servers: LspServerDef[];
  private readonly starting = new Map<string, Promise<StdioLspClient | undefined>>();
  private disposed = false;

  constructor(private readonly opts: LspSessionManagerOptions) {
    const custom = loadLspServers(opts.workspaceRoot).servers;
    const builtins = opts.servers ?? BUILTIN_LSP_SERVERS;
    const customIds = new Set(custom.map((s) => s.id));
    const byId = new Map<string, LspServerDef>();
    for (const s of builtins) {
      // optIn builtins (json/css/html) only activate when the workspace
      // config explicitly defines them — keeps default surface minimal.
      if (s.optIn && !customIds.has(s.id)) continue;
      byId.set(s.id, s);
    }
    for (const s of custom) byId.set(s.id, s);
    this.servers = [...byId.values()];
  }

  listServers(): LspServerDef[] {
    return this.servers.slice();
  }

  serverForPath(relPath: string): LspServerDef | undefined {
    const lang = languageIdFor(relPath);
    return serverForLanguage(lang, this.servers);
  }

  async ensureForPath(relPath: string): Promise<StdioLspClient | undefined> {
    const def = this.serverForPath(relPath);
    if (!def) return undefined;
    return this.ensureServer(def.id);
  }

  async ensureServer(serverId: string): Promise<StdioLspClient | undefined> {
    if (this.disposed) return undefined;
    const existing = this.clients.get(serverId);
    if (existing) return existing;
    const pending = this.starting.get(serverId);
    if (pending) return pending;

    const def = this.servers.find((s) => s.id === serverId);
    if (!def) return undefined;

    const promise = (async () => {
      const launch = resolveLspServer(def);
      if (!launch) {
        this.opts.onError?.(`LSP server 不可用：${def.id}（${def.command}）`);
        return undefined;
      }
      const client = new StdioLspClient({
        workspaceRoot: this.opts.workspaceRoot,
        serverId: def.id,
        launch,
        onDiagnostics: this.opts.onDiagnostics,
        onError: this.opts.onError,
      });
      try {
        await client.start();
        if (this.disposed) {
          client.dispose();
          return undefined;
        }
        this.clients.set(def.id, client);
        return client;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.opts.onError?.(`LSP 启动失败 ${def.id}：${msg}`);
        client.dispose();
        return undefined;
      } finally {
        this.starting.delete(serverId);
      }
    })();

    this.starting.set(serverId, promise);
    return promise;
  }

  async didOpen(relPath: string, text: string): Promise<boolean> {
    const client = await this.ensureForPath(relPath);
    if (!client) return false;
    await client.didOpen(relPath, text);
    return true;
  }

  async didChange(relPath: string, text: string): Promise<boolean> {
    const def = this.serverForPath(relPath);
    if (!def) return false;
    const client = this.clients.get(def.id);
    if (!client) return false;
    await client.didChange(relPath, text);
    return true;
  }

  async didClose(relPath: string): Promise<boolean> {
    const def = this.serverForPath(relPath);
    if (!def) return false;
    const client = this.clients.get(def.id);
    if (!client) return false;
    await client.didClose(relPath);
    return true;
  }

  async formatDocument(relPath: string): Promise<LspTextEdit[] | null> {
    const client = await this.ensureForPath(relPath);
    if (!client) return null;
    return client.formatDocument(relPath);
  }

  async codeAction(
    relPath: string,
    text: string,
    range: { start: { line: number; character: number }; end: { line: number; character: number } },
    diagnostic: { message: string; severity?: number; source?: string; code?: string | number },
  ): Promise<Array<{ title: string; edit: unknown }>> {
    const client = await this.ensureForPath(relPath);
    if (!client) return [];
    return client.codeAction(relPath, text, range, diagnostic);
  }

  /** Route a language-feature request to the server for this path. */
  async languageRequest(
    relPath: string,
    method: string,
    line: number,
    character: number,
    extra?: Record<string, unknown>,
  ): Promise<unknown> {
    const client = await this.ensureForPath(relPath);
    if (!client) return undefined;
    return client.languageRequest(method, relPath, line, character, extra);
  }

  dispose(): void {
    this.disposed = true;
    for (const c of this.clients.values()) c.dispose();
    this.clients.clear();
    this.starting.clear();
  }
}
