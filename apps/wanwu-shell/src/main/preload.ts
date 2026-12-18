import { contextBridge, ipcRenderer, webUtils } from "electron";

export type WanwuBridge = {
  workspace: {
    getRoot: () => Promise<string | null>;
    openDialog: () => Promise<string | null>;
    openPath: (dir: string) => Promise<string>;
    existing: (dirs: string[]) => Promise<string[]>;
    /** Clear active workspace binding so a new chat starts in a fresh workspace on first prompt. */
    clear: () => Promise<boolean>;
    /** No folder open: create `Desktop/SR#<ticket>` (or `Desktop/Wanwu-<task>`) and use it as the workspace. */
    ensureDesktop: (prompt?: string) => Promise<{ root: string; created: boolean; ticketNumber?: string }>;
    onChanged: (cb: (root: string | null) => void) => () => void;
    onRenamed: (cb: (payload: { from: string; to: string; ticketNumber: string }) => void) => () => void;
  };
  fs: {
    list: (rel?: string) => Promise<{ name: string; path: string; type: "file" | "dir" }[]>;
    read: (rel: string) => Promise<string>;
    write: (rel: string, content: string) => Promise<boolean>;
    search: (query: string) => Promise<Array<{ path: string; line: number; text: string }>>;
    listFiles: () => Promise<string[]>;
    onChanged: (cb: (rel: string) => void) => () => void;
  };
  problems: {
    scan: () => Promise<{
      available: boolean;
      label?: string;
      note: string;
      problems: Array<{
        path: string;
        message: string;
        severity: "error" | "warning" | "info" | "hint";
        startLine: number;
        startCharacter: number;
        endLine: number;
        endCharacter: number;
        source?: string;
      }>;
    }>;
  };
  library: {
    list: () => Promise<{
      rules: Array<{ name: string; scope: "user" | "workspace"; body: string }>;
      memories: Array<{ index: number; text: string }>;
    }>;
    writeRule: (payload: { name: string; body: string; scope: "user" | "workspace" }) => Promise<{ ok: boolean }>;
    deleteRule: (name: string, scope: "user" | "workspace") => Promise<{ ok: boolean }>;
    deleteMemory: (index: number) => Promise<{ ok: boolean }>;
  };
  git: {
    status: () => Promise<Array<{ path: string; code: string; raw: string }>>;
    changes: () => Promise<{ repo: boolean; branch: string; files: Array<{ path: string; code: string; staged: boolean }> }>;
    diff: (rel: string) => Promise<string>;
    log: (rel: string) => Promise<Array<{ hash: string; subject: string }>>;
    blame: (rel: string, line: number) => Promise<{ text: string }>;
    stage: (rels: string[], staged: boolean) => Promise<{ ok: boolean; text: string }>;
    commit: (message: string) => Promise<{ ok: boolean; text: string }>;
    discard: (rel: string) => Promise<{ ok: boolean; text: string }>;
    sides: (rel: string) => Promise<{ original: string; modified: string; untracked: boolean }>;
    stageAll: () => Promise<{ ok: boolean; text: string }>;
    discardAll: () => Promise<{ ok: boolean; text: string }>;
    push: () => Promise<{ ok: boolean; text: string }>;
    pull: () => Promise<{ ok: boolean; text: string }>;
    hunks: (rel: string) => Promise<{ hunks: Array<{ index: number; header: string; preview: string }>; note: string }>;
    stageHunk: (rel: string, index: number) => Promise<{ ok: boolean; text: string }>;
  };
  ckpt: {
    list: () => Promise<Array<{ id: string; createdAt: string; files: number }>>;
    restore: (id?: string) => Promise<{
      id: string;
      restored: string[];
      deleted: string[];
      missing: string[];
    }>;
  };
  media: {
    saveImage: (payload: { name?: string; mime?: string; dataBase64: string }) => Promise<string>;
    pickImages: () => Promise<string[]>;
    pickFiles: () => Promise<
      Array<{
        kind: "image" | "file";
        name: string;
        path: string;
        sizeBytes: number;
        ext: string;
        preview?: string;
      }>
    >;
    saveFile: (payload: {
      name?: string;
      mime?: string;
      dataBase64?: string;
      sourcePath?: string;
    }) => Promise<{
      kind: "image" | "file";
      name: string;
      path: string;
      sizeBytes: number;
      ext: string;
      preview?: string;
    }>;
    openFile: (path: string) => Promise<{ ok: boolean; error?: string }>;
    getPathForFile: (file: File) => string;
    readDataUrl: (path: string) => Promise<string>;
  };
  browser: {
    register: (webContentsId: number) => Promise<boolean>;
    unregister: (webContentsId: number) => Promise<boolean>;
    syncTabs: (payload: {
      activeTabId: string;
      tabs: Array<{
        id: string;
        webContentsId?: number;
        url: string;
        title: string;
        loading: boolean;
      }>;
    }) => Promise<boolean>;
    readPage: () => Promise<{ ok: boolean; text: string }>;
    listDownloads: () => Promise<
      Array<{
        id: string;
        fileName: string;
        savePath: string;
        url: string;
        mimeType: string;
        totalBytes: number;
        receivedBytes: number;
        state: "progressing" | "completed" | "cancelled" | "interrupted";
        startedAt: number;
        completedAt?: number;
      }>
    >;
    openDownload: (savePath: string) => Promise<{ ok: boolean; error?: string }>;
    revealDownload: (savePath: string) => Promise<{ ok: boolean; error?: string }>;
    openDownloadsDir: () => Promise<{ ok: boolean; path?: string; error?: string }>;
    openExternal: (url: string) => Promise<{ ok: boolean; error?: string }>;
    downloadCurrent: () => Promise<{ ok: boolean; error?: string }>;
    onDownload: (
      cb: (item: {
        id: string;
        fileName: string;
        savePath: string;
        url: string;
        mimeType: string;
        totalBytes: number;
        receivedBytes: number;
        state: "progressing" | "completed" | "cancelled" | "interrupted";
        startedAt: number;
        completedAt?: number;
      }) => void,
    ) => () => void;
    onStatus: (cb: (text: string) => void) => () => void;
    onTabCommand: (
      cb: (cmd: {
        action: "open" | "switch" | "close";
        tabId?: string;
        url?: string;
        title?: string;
        activate?: boolean;
        reuseBlankActive?: boolean;
      }) => void,
    ) => () => void;
    onOpenPanel: (cb: (payload?: { url?: string }) => void) => () => void;
  };
  mail: {
    copyRich: (payload: { html: string; text?: string }) => Promise<{ ok: boolean }>;
    exportEml: (payload: {
      to?: string;
      cc?: string;
      subject: string;
      html: string;
      text: string;
      suggestedFileName?: string;
    }) => Promise<{ saved: boolean; path?: string }>;
    openEml: (payload: {
      to?: string;
      cc?: string;
      subject: string;
      html: string;
      text: string;
      suggestedFileName?: string;
    }) => Promise<{
      ok: boolean;
      method?: "outlook-com" | "eml" | "mailto";
      truncated?: boolean;
      path?: string;
      error?: string;
    }>;
    openMailto: (payload: {
      to?: string;
      cc?: string;
      subject: string;
      html: string;
      text: string;
      suggestedFileName?: string;
    }) => Promise<{ ok: boolean; truncated?: boolean; copiedRich?: boolean; url?: string; error?: string }>;
    getProfile: () => Promise<{
      engineerName: string;
      defaultCc: string;
      signature: string;
      autoOpenDraft: boolean;
      autoOpenMode: "mailto" | "outlook" | "off";
    }>;
    saveProfile: (patch: {
      engineerName?: string;
      defaultCc?: string;
      signature?: string;
      autoOpenDraft?: boolean;
      autoOpenMode?: "mailto" | "outlook" | "off";
    }) => Promise<{
      engineerName: string;
      defaultCc: string;
      signature: string;
      autoOpenDraft: boolean;
      autoOpenMode: "mailto" | "outlook" | "off";
    }>;
  };
  kusto: {
    getStatus: () => Promise<{
      enabled: boolean;
      cloud: "AzureChinaCloud" | "AzureCloud";
      authMethod: "azure-cli" | "service-principal";
      customClustersText: string;
      epassAutoRenew: boolean;
      builtinClusterCount: number;
      hasExternalOverride: boolean;
    }>;
    saveConfig: (patch: {
      enabled?: boolean;
      cloud?: "AzureChinaCloud" | "AzureCloud";
      authMethod?: "azure-cli" | "service-principal";
      customClustersText?: string;
      epassAutoRenew?: boolean;
    }) => Promise<{
      enabled: boolean;
      cloud: "AzureChinaCloud" | "AzureCloud";
      authMethod: "azure-cli" | "service-principal";
      customClustersText: string;
      epassAutoRenew: boolean;
      builtinClusterCount: number;
      hasExternalOverride: boolean;
    }>;
    checkAuth: () => Promise<{
      azInstalled: boolean;
      loggedIn: boolean;
      cloud?: string;
      user?: string;
      subscription?: string;
      tenantId?: string;
      error?: string;
    }>;
    login: (cloud?: "AzureChinaCloud" | "AzureCloud") => Promise<{
      azInstalled: boolean;
      loggedIn: boolean;
      cloud?: string;
      user?: string;
      subscription?: string;
      tenantId?: string;
      error?: string;
    }>;
  };
  epass: {
    getStatus: () => Promise<{
      available: boolean;
      isWindows: boolean;
      runtimeDir: string | null;
      configReady: boolean;
      accountConfigured: string;
      configuredCertCount: number;
      watching: boolean;
      status: {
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
      } | null;
      error?: string;
    }>;
    doctor: () => Promise<{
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
    }>;
    installDeps: () => Promise<{ ok: boolean; output: string }>;
    login: (opts?: { skipPreflight?: boolean }) => Promise<{
      ok: boolean;
      code: number;
      reason: string;
      user?: string;
      screenshotPath?: string;
      message: string;
    }>;
    openUi: () => Promise<{ ok: boolean; message: string }>;
    watchStart: () => Promise<{ ok: boolean; watching: boolean; message: string }>;
    watchStop: () => Promise<{ ok: boolean; watching: boolean; message: string }>;
    toggleTask: (install: boolean) => Promise<{ ok: boolean; message: string }>;
    openLogOrShot: (kind: "log" | "screenshot", targetPath?: string) => Promise<{ ok: boolean; error?: string }>;
    onEvent: (
      cb: (evt: {
        event: string;
        reason: string;
        cdpPort: number;
        screenshotPath: string;
        logPath: string;
        statePath: string;
        url: string;
        timestamp: number;
      }) => void,
    ) => () => void;
  };
  skills: {
    list: () => Promise<
      Array<{ id: string; name: string; source: "workspace" | "agents" | "user" | "pack"; summary: string }>
    >;
    pickMarkdown: () => Promise<{ id: string; name: string; path: string; summary: string } | null>;
    readMarkdown: (absPath: string) => Promise<{ id: string; name: string; path: string; summary: string }>;
    save: (req: {
      dest: "workspace" | "user";
      name?: string;
      body: string;
    }) => Promise<{ id: string; name: string; path: string }>;
    draft: (req: { brief: string; name?: string }) => Promise<{ markdown: string; model?: string; error?: string }>;
  };
  ai: {
    predict: (req: {
      prefix: string;
      suffix: string;
      cursorLine: number;
      cursorColumn: number;
      language?: string;
      path?: string;
      diagnostics?: string;
      recentEdits?: string;
    }) => Promise<{
      mode: "inline" | "jump" | "none";
      text: string;
      line?: number;
      column?: number;
      endLine?: number;
      endColumn?: number;
      action?: "insert" | "replace" | "none";
      model?: string;
      error?: string;
    }>;
    complete: (req: {
      prefix: string;
      suffix: string;
      language?: string;
      path?: string;
      diagnostics?: string;
    }) => Promise<{ text: string; model?: string; error?: string }>;
    inlineEdit: (req: {
      instruction: string;
      selection: string;
      language?: string;
      path?: string;
      before?: string;
      after?: string;
    }) => Promise<{ text: string; model?: string; error?: string }>;
    terminalAsk: (req: {
      instruction: string;
      output?: string;
    }) => Promise<{ text: string; model?: string; error?: string }>;
  };
  acp: {
    ensure: (resumeId?: string) => Promise<{ sessionId?: string; cwd?: string }>;
    newChat: () => Promise<{ sessionId?: string; cwd?: string }>;
    setSession: (sessionId: string) => Promise<{ sessionId?: string }>;
    prompt: (
      text: string,
      context?: { diagnostics?: string; terminal?: string; images?: string[]; files?: string[] },
      sessionId?: string,
    ) => Promise<{
      stopReason?: string;
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
        cacheReadTokens?: number;
        cacheCreationTokens?: number;
      };
      checkpointId?: string;
      sessionId?: string;
    }>;
    cancel: () => Promise<boolean>;
    compact: (sessionId?: string) => Promise<{
      compacted: boolean;
      beforeTokens: number;
      afterTokens: number;
      droppedCount: number;
      maskedToolOutputs: number;
      messageCount: number;
    }>;
    listSessions: () => Promise<{
      sessions: Array<{
        id: string;
        createdAt?: string;
        updatedAt?: string;
        messages?: number;
        preview?: string;
        title?: string;
      }>;
    }>;
    loadSession: (sessionId: string) => Promise<{ sessionId: string; history?: unknown[]; missing?: boolean }>;
    renameSession: (sessionId: string, title: string) => Promise<{ ok: boolean }>;
    deleteSession: (sessionId: string) => Promise<{ ok: boolean }>;
    respondPermission: (id: number, optionId: string) => Promise<boolean>;
    respondAskUser: (
      id: number,
      response: {
        cancelled?: boolean;
        answers: Array<{ question: string; selected: string[]; customText?: string }>;
      },
    ) => Promise<boolean>;
    dispose: () => Promise<boolean>;
    onMessage: (cb: (text: string) => void) => () => void;
    onThought: (cb: (text: string) => void) => () => void;
    onTool: (
      cb: (tool: { id?: string; title: string; status: string; detail?: string; subagentId?: string }) => void,
    ) => () => void;
    onError: (cb: (text: string) => void) => () => void;
    onSession: (cb: (info: { sessionId?: string; cwd?: string }) => void) => () => void;
    onPermission: (
      cb: (req: { id: number; toolName: string; summary: string; risk?: string }) => void,
    ) => () => void;
    onEdit: (
      cb: (edit: { path: string; before: string; after: string }) => void,
    ) => () => void;
    onWorkflow: (cb: (state: string) => void) => () => void;
    onSteps: (
      cb: (steps: Array<{ title: string; status: "pending" | "in_progress" | "done" | "skipped" | "failed" }>) => void,
    ) => () => void;
    onFocus: (cb: (focus: string) => void) => () => void;
    onArtifact: (
      cb: (artifact: {
        id: string;
        name: string;
        title: string;
        summary: string;
        kind: "plan" | "report" | "rca" | "doc";
        path: string;
        content: string;
        requestFeedback: boolean;
        createdAt: string;
      }) => void,
    ) => () => void;
    onAskUser: (
      cb: (req: {
        id: number;
        sessionId?: string;
        questions: Array<{ question: string; options: string[]; isMultiSelect?: boolean }>;
      }) => void,
    ) => () => void;
  };
  term: {
    start: (id: string, cols?: number, rows?: number) => Promise<boolean>;
    write: (id: string, data: string) => Promise<boolean>;
    resize: (id: string, cols: number, rows: number) => Promise<boolean>;
    stop: (id: string) => Promise<boolean>;
    onData: (cb: (payload: { id: string; data: string }) => void) => () => void;
  };
  voice: {
    getConfig: (forcePrivacyCheck?: boolean) => Promise<{
      engine: "auto" | "api" | "windows-winrt" | "windows-dictation";
      language: string;
      apiBaseUrl: string;
      apiModel: string;
      autoSend: boolean;
      hasApiKey: boolean;
      hasProviderApi: boolean;
      providerBaseUrl: string;
      isWindows: boolean;
      winrtPrivacyAccepted: boolean;
      resolvedAutoEngine: "api" | "windows-winrt" | "windows-dictation";
    }>;
    saveConfig: (patch: {
      engine?: "auto" | "api" | "windows-winrt" | "windows-dictation";
      language?: string;
      apiBaseUrl?: string;
      apiModel?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      autoSend?: boolean;
    }) => Promise<{
      engine: "auto" | "api" | "windows-winrt" | "windows-dictation";
      language: string;
      apiBaseUrl: string;
      apiModel: string;
      autoSend: boolean;
      hasApiKey: boolean;
      hasProviderApi: boolean;
      providerBaseUrl: string;
      isWindows: boolean;
      winrtPrivacyAccepted: boolean;
      resolvedAutoEngine: "api" | "windows-winrt" | "windows-dictation";
    }>;
    transcribeWav: (payload: { wavBase64: string; language?: string }) => Promise<{
      ok: boolean;
      text?: string;
      engine?: string;
      code?: string;
      error?: string;
    }>;
    startWinrt: (language?: string) => Promise<{ ok: boolean; lang?: string; code?: string; error?: string }>;
    stopWinrt: () => Promise<{ ok: boolean }>;
    triggerSystemDictation: () => Promise<{ ok: boolean; error?: string }>;
    openPrivacySettings: () => Promise<{ ok: boolean }>;
    onEvent: (
      cb: (evt: {
        type: "ready" | "partial" | "final" | "completed" | "stopped" | "error";
        text?: string;
        lang?: string;
        status?: string;
        code?: string;
        message?: string;
      }) => void,
    ) => () => void;
  };
  shell: {
    onFocusAgent: (cb: () => void) => () => void;
    onToggleTerminal: (cb: () => void) => () => void;
    onToggleVoice: (cb: () => void) => () => void;
  };
  settings: {
    get: () => Promise<{
      activeProvider: string;
      model: string;
      baseUrl: string;
      permissionMode: string;
      sandbox: string;
      imageInput: boolean;
      managedPolicy?: {
        maxPermissionMode?: string;
        enforcedSandbox?: string;
        allowedProviders?: string[];
        disableWebTools?: boolean;
        disableWorkspaceHooks?: boolean;
      };
      hasApiKey: boolean;
      configPath: string;
      sources: string[];
    }>;
    save: (patch: {
      activeProvider?: string;
      model?: string;
      baseUrl?: string;
      apiKey?: string;
      permissionMode?: string;
      sandbox?: string;
      imageInput?: boolean;
    }) => Promise<{
      activeProvider: string;
      model: string;
      baseUrl: string;
      permissionMode: string;
      sandbox: string;
      imageInput: boolean;
      managedPolicy?: {
        maxPermissionMode?: string;
        enforcedSandbox?: string;
        allowedProviders?: string[];
        disableWebTools?: boolean;
        disableWorkspaceHooks?: boolean;
      };
      hasApiKey: boolean;
      configPath: string;
      sources: string[];
    }>;
  };
  lsp: {
    ensure: () => Promise<{ ok: boolean; reason?: string }>;
    didOpen: (path: string, text: string) => Promise<boolean>;
    didChange: (path: string, text: string) => Promise<boolean>;
    didClose: (path: string) => Promise<boolean>;
    request: (
      path: string,
      method: string,
      line: number,
      character: number,
      extra?: Record<string, unknown>,
    ) => Promise<unknown>;
    codeAction: (
      path: string,
      text: string,
      range: {
        start: { line: number; character: number };
        end: { line: number; character: number };
      },
      diagnostic: { message: string; severity?: number; source?: string; code?: string | number },
    ) => Promise<Array<{ title: string; edit: unknown }>>;
    format: (path: string) => Promise<{
      available: boolean;
      edits: Array<{
        range: {
          start: { line: number; character: number };
          end: { line: number; character: number };
        };
        newText: string;
      }>;
    }>;
    dispose: () => Promise<boolean>;
    onDiagnostics: (
      cb: (payload: {
        path: string;
        uri: string;
        diagnostics: Array<{
          message: string;
          severity: "error" | "warning" | "info" | "hint";
          startLine: number;
          startCharacter: number;
          endLine: number;
          endCharacter: number;
          source?: string;
          code?: string | number;
        }>;
      }) => void,
    ) => () => void;
    onError: (cb: (text: string) => void) => () => void;
  };
};

function on(channel: string, cb: (...args: unknown[]) => void): () => void {
  const listener = (_: Electron.IpcRendererEvent, ...args: unknown[]) => cb(...args);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const bridge: WanwuBridge = {
  workspace: {
    getRoot: () => ipcRenderer.invoke("workspace:getRoot"),
    openDialog: () => ipcRenderer.invoke("workspace:openDialog"),
    openPath: (dir) => ipcRenderer.invoke("workspace:openPath", dir),
    existing: (dirs) => ipcRenderer.invoke("workspace:existing", dirs),
    clear: () => ipcRenderer.invoke("workspace:clear"),
    ensureDesktop: (prompt) => ipcRenderer.invoke("workspace:ensureDesktop", prompt),
    onChanged: (cb) => on("workspace:changed", (r) => cb(typeof r === "string" && r.trim() ? r : null)),
    onRenamed: (cb) =>
      on("workspace:renamed", (p) => cb(p as { from: string; to: string; ticketNumber: string })),
  },
  fs: {
    list: (rel) => ipcRenderer.invoke("fs:list", rel),
    read: (rel) => ipcRenderer.invoke("fs:read", rel),
    write: (rel, content) => ipcRenderer.invoke("fs:write", rel, content),
    search: (query) => ipcRenderer.invoke("fs:search", query),
    listFiles: () => ipcRenderer.invoke("fs:listFiles"),
    onChanged: (cb) => on("fs:changed", (rel) => cb(String(rel))),
  },
  problems: {
    scan: () => ipcRenderer.invoke("problems:scan"),
  },
  library: {
    list: () => ipcRenderer.invoke("library:list"),
    writeRule: (payload) => ipcRenderer.invoke("library:writeRule", payload),
    deleteRule: (name, scope) => ipcRenderer.invoke("library:deleteRule", name, scope),
    deleteMemory: (index) => ipcRenderer.invoke("library:deleteMemory", index),
  },
  git: {
    status: () => ipcRenderer.invoke("git:status"),
    changes: () => ipcRenderer.invoke("git:changes"),
    diff: (rel) => ipcRenderer.invoke("git:diff", rel),
    log: (rel) => ipcRenderer.invoke("git:log", rel),
    blame: (rel, line) => ipcRenderer.invoke("git:blame", rel, line),
    stage: (rels, staged) => ipcRenderer.invoke("git:stage", rels, staged),
    commit: (message) => ipcRenderer.invoke("git:commit", message),
    discard: (rel) => ipcRenderer.invoke("git:discard", rel),
    sides: (rel) => ipcRenderer.invoke("git:sides", rel),
    stageAll: () => ipcRenderer.invoke("git:stageAll"),
    discardAll: () => ipcRenderer.invoke("git:discardAll"),
    push: () => ipcRenderer.invoke("git:push"),
    pull: () => ipcRenderer.invoke("git:pull"),
    hunks: (rel) => ipcRenderer.invoke("git:hunks", rel),
    stageHunk: (rel, index) => ipcRenderer.invoke("git:stageHunk", rel, index),
  },
  ckpt: {
    list: () => ipcRenderer.invoke("ckpt:list"),
    restore: (id) => ipcRenderer.invoke("ckpt:restore", id),
  },
  media: {
    saveImage: (payload) => ipcRenderer.invoke("media:saveImage", payload),
    pickImages: () => ipcRenderer.invoke("media:pickImages"),
    pickFiles: () => ipcRenderer.invoke("media:pickFiles"),
    saveFile: (payload) => ipcRenderer.invoke("media:saveFile", payload),
    openFile: (p) => ipcRenderer.invoke("media:openFile", p),
    getPathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return "";
      }
    },
    readDataUrl: (p) => ipcRenderer.invoke("media:readDataUrl", p),
  },
  browser: {
    register: (id) => ipcRenderer.invoke("browser:register", id),
    unregister: (id) => ipcRenderer.invoke("browser:unregister", id),
    syncTabs: (payload) => ipcRenderer.invoke("browser:syncTabs", payload),
    readPage: () => ipcRenderer.invoke("browser:readPage"),
    listDownloads: () => ipcRenderer.invoke("browser:listDownloads"),
    openDownload: (savePath) => ipcRenderer.invoke("browser:openDownload", savePath),
    revealDownload: (savePath) => ipcRenderer.invoke("browser:revealDownload", savePath),
    openDownloadsDir: () => ipcRenderer.invoke("browser:openDownloadsDir"),
    openExternal: (url) => ipcRenderer.invoke("browser:openExternal", url),
    downloadCurrent: () => ipcRenderer.invoke("browser:downloadCurrent"),
    onDownload: (cb) => on("browser:download", (item) => cb(item as never)),
    onStatus: (cb) => on("browser:status", (text) => cb(String(text))),
    onTabCommand: (cb) => on("browser:tabCommand", (cmd) => cb(cmd as never)),
    onOpenPanel: (cb) => on("shell:open-browser", (p) => cb(p as { url?: string } | undefined)),
  },
  mail: {
    copyRich: (payload) => ipcRenderer.invoke("mail:copyRich", payload),
    exportEml: (payload) => ipcRenderer.invoke("mail:exportEml", payload),
    openEml: (payload) => ipcRenderer.invoke("mail:openEml", payload),
    openMailto: (payload) => ipcRenderer.invoke("mail:openMailto", payload),
    getProfile: () => ipcRenderer.invoke("mail:getProfile"),
    saveProfile: (patch) => ipcRenderer.invoke("mail:saveProfile", patch),
  },
  kusto: {
    getStatus: () => ipcRenderer.invoke("kusto:getStatus"),
    saveConfig: (patch) => ipcRenderer.invoke("kusto:saveConfig", patch),
    checkAuth: () => ipcRenderer.invoke("kusto:checkAuth"),
    login: (cloud) => ipcRenderer.invoke("kusto:login", cloud),
  },
  epass: {
    getStatus: () => ipcRenderer.invoke("epass:getStatus"),
    doctor: () => ipcRenderer.invoke("epass:doctor"),
    installDeps: () => ipcRenderer.invoke("epass:installDeps"),
    login: (opts) => ipcRenderer.invoke("epass:login", opts),
    openUi: () => ipcRenderer.invoke("epass:openUi"),
    watchStart: () => ipcRenderer.invoke("epass:watchStart"),
    watchStop: () => ipcRenderer.invoke("epass:watchStop"),
    toggleTask: (install) => ipcRenderer.invoke("epass:toggleTask", install),
    openLogOrShot: (kind, targetPath) => ipcRenderer.invoke("epass:openLogOrShot", kind, targetPath),
    onEvent: (cb) => on("epass:event", (evt) => cb(evt as never)),
  },
  skills: {
    list: () => ipcRenderer.invoke("skills:list"),
    pickMarkdown: () => ipcRenderer.invoke("skills:pickMarkdown"),
    readMarkdown: (absPath) => ipcRenderer.invoke("skills:readMarkdown", absPath),
    save: (req) => ipcRenderer.invoke("skills:save", req),
    draft: (req) => ipcRenderer.invoke("skills:draft", req),
  },
  ai: {
    predict: (req) => ipcRenderer.invoke("ai:predict", req),
    complete: (req) => ipcRenderer.invoke("ai:complete", req),
    inlineEdit: (req) => ipcRenderer.invoke("ai:inlineEdit", req),
    terminalAsk: (req) => ipcRenderer.invoke("ai:terminalAsk", req),
  },
  acp: {
    ensure: (resumeId) => ipcRenderer.invoke("acp:ensure", resumeId),
    newChat: () => ipcRenderer.invoke("acp:newChat"),
    setSession: (sessionId) => ipcRenderer.invoke("acp:setSession", sessionId),
    prompt: (text, context, sessionId) => ipcRenderer.invoke("acp:prompt", text, context, sessionId),
    cancel: () => ipcRenderer.invoke("acp:cancel"),
    compact: (sessionId) => ipcRenderer.invoke("acp:compact", sessionId),
    listSessions: () => ipcRenderer.invoke("acp:listSessions"),
    loadSession: (sessionId) => ipcRenderer.invoke("acp:loadSession", sessionId),
    renameSession: (sessionId, title) => ipcRenderer.invoke("acp:renameSession", sessionId, title),
    deleteSession: (sessionId) => ipcRenderer.invoke("acp:deleteSession", sessionId),
    respondPermission: (id, optionId) => {
      ipcRenderer.send("acp:respondPermission", id, optionId);
      return Promise.resolve(true);
    },
    respondAskUser: (id, response) => {
      ipcRenderer.send("acp:respondAskUser", id, response);
      return Promise.resolve(true);
    },
    dispose: () => ipcRenderer.invoke("acp:dispose"),
    onMessage: (cb) => on("acp:message", (t) => cb(String(t))),
    onThought: (cb) => on("acp:thought", (t) => cb(String(t))),
    onTool: (cb) => on("acp:tool", (t) => cb(t as never)),
    onError: (cb) => on("acp:error", (t) => cb(String(t))),
    onSession: (cb) => on("acp:session", (t) => cb(t as never)),
    onPermission: (cb) => on("acp:permission", (t) => cb(t as never)),
    onEdit: (cb) => on("acp:edit", (t) => cb(t as never)),
    onWorkflow: (cb) => on("acp:workflow", (s) => cb(String(s))),
    onSteps: (cb) => on("acp:steps", (s) => cb(s as never)),
    onFocus: (cb) => on("acp:focus", (f) => cb(String(f))),
    onArtifact: (cb) => on("acp:artifact", (a) => cb(a as never)),
    onAskUser: (cb) => on("acp:askUser", (r) => cb(r as never)),
  },
  term: {
    start: (id, cols, rows) => ipcRenderer.invoke("term:start", id, cols, rows),
    write: (id, data) => ipcRenderer.invoke("term:write", id, data),
    resize: (id, cols, rows) => ipcRenderer.invoke("term:resize", id, cols, rows),
    stop: (id) => ipcRenderer.invoke("term:stop", id),
    onData: (cb) => on("term:data", (p) => cb(p as never)),
  },
  voice: {
    getConfig: (force) => ipcRenderer.invoke("voice:getConfig", force),
    saveConfig: (patch) => ipcRenderer.invoke("voice:saveConfig", patch),
    transcribeWav: (payload) => ipcRenderer.invoke("voice:transcribeWav", payload),
    startWinrt: (language) => ipcRenderer.invoke("voice:startWinrt", language),
    stopWinrt: () => ipcRenderer.invoke("voice:stopWinrt"),
    triggerSystemDictation: () => ipcRenderer.invoke("voice:triggerSystemDictation"),
    openPrivacySettings: () => ipcRenderer.invoke("voice:openPrivacySettings"),
    onEvent: (cb) => on("voice:event", (evt) => cb(evt as never)),
  },
  shell: {
    onFocusAgent: (cb) => on("shell:focus-agent", () => cb()),
    onToggleTerminal: (cb) => on("shell:toggle-terminal", () => cb()),
    onToggleVoice: (cb) => on("shell:toggle-voice", () => cb()),
  },
  settings: {
    get: () => ipcRenderer.invoke("settings:get"),
    save: (patch) => ipcRenderer.invoke("settings:save", patch),
  },
  lsp: {
    ensure: () => ipcRenderer.invoke("lsp:ensure"),
    didOpen: (path, text) => ipcRenderer.invoke("lsp:didOpen", path, text),
    didChange: (path, text) => ipcRenderer.invoke("lsp:didChange", path, text),
    didClose: (path) => ipcRenderer.invoke("lsp:didClose", path),
    request: (path, method, line, character, extra) =>
      ipcRenderer.invoke("lsp:request", path, method, line, character, extra),
    codeAction: (path, text, range, diagnostic) =>
      ipcRenderer.invoke("lsp:codeAction", path, text, range, diagnostic),
    format: (path) => ipcRenderer.invoke("lsp:format", path),
    dispose: () => ipcRenderer.invoke("lsp:dispose"),
    onDiagnostics: (cb) => on("lsp:diagnostics", (p) => cb(p as never)),
    onError: (cb) => on("lsp:error", (t) => cb(String(t))),
  },
};

contextBridge.exposeInMainWorld("wanwu", bridge);
