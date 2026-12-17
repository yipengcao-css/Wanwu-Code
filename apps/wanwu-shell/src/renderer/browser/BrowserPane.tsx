import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  activateBrowserTab,
  closeBrowserTab,
  createInitialTabsState,
  displayBrowserTabTitle,
  normalizeBrowserInputUrl,
  openBrowserTab,
  serializeTabsState,
  updateBrowserTab,
  type BrowserTabItem,
  type BrowserTabsState,
} from "./browserTabs";

interface ElectronWebviewElement extends HTMLElement {
  src: string;
  partition: string;
  getURL(): string;
  getTitle(): string;
  getWebContentsId(): number;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  stop(): void;
  loadURL(url: string): Promise<void>;
}

interface TabController {
  loadURL: (url: string) => void;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  stop: () => void;
}

interface DownloadItem {
  id: string;
  fileName: string;
  savePath: string;
  mimeType: string;
  totalBytes: number;
  receivedBytes: number;
  state: "progressing" | "completed" | "cancelled" | "interrupted";
  startedAt: number;
}

const LAST_URL_KEY = "wanwu.browser.lastUrl";
const TABS_STORAGE_KEY = "wanwu.browser.tabs.v1";

function formatDownloadSize(bytes: number): string {
  if (!bytes || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const BrowserTabWebview = memo(function BrowserTabWebview(props: {
  tabId: string;
  initialUrl: string;
  active: boolean;
  registerController: (tabId: string, controller: TabController | null) => void;
  onWebContentsReady: (tabId: string, webContentsId: number) => void;
  onWebContentsDestroyed: (tabId: string, webContentsId: number | null) => void;
  onMetaChange: (tabId: string, patch: Partial<Omit<BrowserTabItem, "id">>) => void;
  onStatus: (text: string) => void;
}) {
  const {
    tabId,
    active,
    registerController,
    onWebContentsReady,
    onWebContentsDestroyed,
    onMetaChange,
    onStatus,
  } = props;
  const initialSrcRef = useRef<string>(props.initialUrl || "about:blank");
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const readyRef = useRef(false);
  const registeredIdRef = useRef<number | null>(null);
  const pendingUrlRef = useRef<string | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    const el = webviewRef.current;
    if (!active && el && document.activeElement === el) {
      el.blur();
    }
  }, [active]);

  useEffect(() => {
    const el = webviewRef.current;
    if (!el) return;
    if (!el.hasAttribute("allowpopups")) {
      el.setAttribute("allowpopups", "true");
    }

    const controller: TabController = {
      loadURL: (target: string) => {
        if (!target) return;
        if (readyRef.current) {
          void el.loadURL(target).catch((err: unknown) => {
            if (activeRef.current) {
              onStatus(`无法打开地址：${err instanceof Error ? err.message : String(err)}`);
            }
          });
        } else {
          pendingUrlRef.current = target;
          el.src = target;
        }
      },
      goBack: () => {
        if (readyRef.current && el.canGoBack()) el.goBack();
      },
      goForward: () => {
        if (readyRef.current && el.canGoForward()) el.goForward();
      },
      reload: () => {
        if (readyRef.current) el.reload();
      },
      stop: () => {
        if (readyRef.current) el.stop();
      },
    };
    registerController(tabId, controller);

    const syncNav = (loadingOverride?: boolean) => {
      try {
        const rawUrl = el.getURL();
        const cleanUrl = rawUrl && rawUrl !== "about:blank" ? rawUrl : "";
        const patch: Partial<Omit<BrowserTabItem, "id">> = {
          canBack: el.canGoBack(),
          canForward: el.canGoForward(),
        };
        if (cleanUrl) {
          patch.url = cleanUrl;
        }
        const title = el.getTitle() || "";
        if (title && title.toLowerCase() !== "about:blank") {
          patch.title = title;
        }
        if (typeof loadingOverride === "boolean") {
          patch.loading = loadingOverride;
        }
        onMetaChange(tabId, patch);
      } catch {
        /* webview guest not attached yet */
      }
    };

    const onDomReady = () => {
      readyRef.current = true;
      try {
        const id = el.getWebContentsId();
        registeredIdRef.current = id;
        onWebContentsReady(tabId, id);
      } catch {
        /* ignore */
      }
      syncNav();
      if (pendingUrlRef.current) {
        const target = pendingUrlRef.current;
        pendingUrlRef.current = null;
        if (el.getURL() !== target) {
          void el.loadURL(target).catch(() => undefined);
        }
      }
    };

    const onStartLoading = () => onMetaChange(tabId, { loading: true });
    const onStopLoading = () => syncNav(false);
    const onNavigate = () => syncNav();
    const onTitleUpdated = () => syncNav();
    const onFaviconUpdated = (ev: Event) => {
      const e = ev as Event & { favicons?: string[] };
      const first = Array.isArray(e.favicons)
        ? e.favicons.find((u) => typeof u === "string" && /^(?:https?:|data:image\/)/i.test(u))
        : undefined;
      if (first) {
        onMetaChange(tabId, { favicon: first });
      }
    };
    const onFailLoad = (ev: Event) => {
      const e = ev as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
      if (e.isMainFrame === false || e.errorCode === -3) return; // -3 = ERR_ABORTED
      onMetaChange(tabId, { loading: false });
      if (activeRef.current) {
        onStatus(`页面加载失败：${e.errorDescription || e.errorCode || "未知错误"}`);
      }
    };

    el.addEventListener("dom-ready", onDomReady);
    el.addEventListener("did-start-loading", onStartLoading);
    el.addEventListener("did-stop-loading", onStopLoading);
    el.addEventListener("did-navigate", onNavigate);
    el.addEventListener("did-navigate-in-page", onNavigate);
    el.addEventListener("page-title-updated", onTitleUpdated);
    el.addEventListener("page-favicon-updated", onFaviconUpdated);
    el.addEventListener("did-fail-load", onFailLoad);

    return () => {
      el.removeEventListener("dom-ready", onDomReady);
      el.removeEventListener("did-start-loading", onStartLoading);
      el.removeEventListener("did-stop-loading", onStopLoading);
      el.removeEventListener("did-navigate", onNavigate);
      el.removeEventListener("did-navigate-in-page", onNavigate);
      el.removeEventListener("page-title-updated", onTitleUpdated);
      el.removeEventListener("page-favicon-updated", onFaviconUpdated);
      el.removeEventListener("did-fail-load", onFailLoad);
      registerController(tabId, null);
      onWebContentsDestroyed(tabId, registeredIdRef.current);
      registeredIdRef.current = null;
    };
  }, [tabId, registerController, onWebContentsReady, onWebContentsDestroyed, onMetaChange, onStatus]);

  return (
    <webview
      ref={webviewRef as never}
      src={initialSrcRef.current}
      partition="persist:wanwu-browser"
      allowpopups={"true" as unknown as boolean}
      className={active ? "browser-webview active" : "browser-webview inactive"}
    />
  );
});

export function BrowserPane(props: {
  visible: boolean;
  requestedUrl?: { url: string; n: number } | null;
  onClose: () => void;
  onStatus: (text: string) => void;
}) {
  const [tabsState, setTabsState] = useState<BrowserTabsState>(() => {
    try {
      const persisted = localStorage.getItem(TABS_STORAGE_KEY);
      const legacy = localStorage.getItem(LAST_URL_KEY);
      return createInitialTabsState(persisted, legacy);
    } catch {
      return createInitialTabsState(null, null);
    }
  });

  const activeTab = tabsState.tabs.find((t) => t.id === tabsState.activeId) ?? tabsState.tabs[0]!;
  const [urlInput, setUrlInput] = useState(activeTab.url);
  const [latestDownload, setLatestDownload] = useState<DownloadItem | null>(null);
  const [wcVersion, setWcVersion] = useState(0);

  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const controllersRef = useRef<Map<string, TabController>>(new Map());
  const webContentsIdsRef = useRef<Map<string, number>>(new Map());
  const tabsStateRef = useRef(tabsState);
  tabsStateRef.current = tabsState;

  // Keep address bar in sync when switching tabs or when the active tab navigates
  useEffect(() => {
    setUrlInput(activeTab.url || "");
  }, [activeTab.id, activeTab.url]);

  // Persist open tabs & notify main process of active WebContents + full tab roster
  useEffect(() => {
    try {
      localStorage.setItem(TABS_STORAGE_KEY, serializeTabsState(tabsState));
      if (activeTab.url) {
        localStorage.setItem(LAST_URL_KEY, activeTab.url);
      }
    } catch {
      /* ignore storage quota errors */
    }
    void window.wanwu.browser.syncTabs({
      activeTabId: tabsState.activeId,
      tabs: tabsState.tabs.map((t) => ({
        id: t.id,
        webContentsId: webContentsIdsRef.current.get(t.id),
        url: t.url,
        title: t.title,
        loading: t.loading,
      })),
    });
  }, [tabsState, activeTab.url, wcVersion]);

  const registerController = useCallback((tabId: string, controller: TabController | null) => {
    if (controller) controllersRef.current.set(tabId, controller);
    else controllersRef.current.delete(tabId);
  }, []);

  const handleWebContentsReady = useCallback((tabId: string, webContentsId: number) => {
    webContentsIdsRef.current.set(tabId, webContentsId);
    if (tabsStateRef.current.activeId === tabId) {
      void window.wanwu.browser.register(webContentsId);
    }
    setWcVersion((v) => v + 1);
  }, []);

  const handleWebContentsDestroyed = useCallback((tabId: string, webContentsId: number | null) => {
    webContentsIdsRef.current.delete(tabId);
    if (webContentsId != null) {
      void window.wanwu.browser.unregister(webContentsId);
    }
    setWcVersion((v) => v + 1);
  }, []);

  const handleTabMetaChange = useCallback((tabId: string, patch: Partial<Omit<BrowserTabItem, "id">>) => {
    setTabsState((prev) => updateBrowserTab(prev, tabId, patch));
  }, []);

  const openNewTab = useCallback(
    (opts?: { url?: string; title?: string; activate?: boolean; reuseBlankActive?: boolean; focusAddressBar?: boolean }) => {
      const res = openBrowserTab(tabsStateRef.current, opts);
      tabsStateRef.current = res.state;
      setTabsState(res.state);
      if (res.reused && opts?.url) {
        const targetUrl = normalizeBrowserInputUrl(opts.url);
        if (targetUrl) {
          setTimeout(() => {
            controllersRef.current.get(res.openedTabId)?.loadURL(targetUrl);
          }, 0);
        }
      }
      if (opts?.focusAddressBar) {
        setTimeout(() => {
          urlInputRef.current?.focus();
          urlInputRef.current?.select();
        }, 30);
      }
    },
    [],
  );

  // Listen to download events, main-process status notifications, and main-process tab commands
  useEffect(() => {
    const offDownload = window.wanwu.browser.onDownload((item) => {
      setLatestDownload(item);
      if (item.state === "completed") {
        props.onStatus(`已下载附件：${item.fileName}`);
      } else if (item.state === "interrupted") {
        props.onStatus(`附件下载中断：${item.fileName}`);
      }
    });
    const offStatus = window.wanwu.browser.onStatus((text) => {
      if (text) props.onStatus(text);
    });
    const offTabCmd = window.wanwu.browser.onTabCommand((cmd) => {
      if (cmd.action === "open") {
        openNewTab({
          url: cmd.url,
          title: cmd.title,
          activate: cmd.activate,
          reuseBlankActive: cmd.reuseBlankActive,
        });
      } else if (cmd.action === "switch" && cmd.tabId) {
        setTabsState((prev) => activateBrowserTab(prev, cmd.tabId!));
      } else if (cmd.action === "close") {
        setTabsState((prev) => closeBrowserTab(prev, cmd.tabId || prev.activeId));
      }
    });
    return () => {
      offDownload();
      offStatus();
      offTabCmd();
    };
  }, [openNewTab]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const reqUrl = props.requestedUrl?.url?.trim();
    if (!reqUrl) return;
    openNewTab({ url: reqUrl, activate: true, reuseBlankActive: true });
  }, [props.requestedUrl, openNewTab]);

  function navigateActiveTab(raw: string): void {
    const target = normalizeBrowserInputUrl(raw);
    if (!target) return;
    setUrlInput(target);
    setTabsState((prev) => updateBrowserTab(prev, prev.activeId, { url: target, loading: true }));
    controllersRef.current.get(activeTab.id)?.loadURL(target);
  }

  function triggerAgentPrompt(prompt: string, userLabel: string): void {
    window.dispatchEvent(
      new CustomEvent("wanwu-browser-prompt", {
        detail: { prompt, userLabel },
      }),
    );
  }

  const activeController = controllersRef.current.get(activeTab.id);
  const mailCleanRule =
    "注意：请分析提炼 comment 中的实际问题内容，不要把“本案例有附件注意查看”和“OrgId:xxxxx”写进邮件正文；缺失字段请在 missingFields 中列出，不要编造。";

  return (
    <div
      className="browser-pane"
      style={{ display: props.visible ? "flex" : "none" }}
      aria-label="内置浏览器面板"
    >
      <div
        className="browser-tabs"
        role="tablist"
        aria-label="浏览器标签页"
        onDoubleClick={(e) => {
          if (e.target === e.currentTarget) {
            openNewTab({ activate: true, focusAddressBar: true });
          }
        }}
      >
        <div className="browser-tabs-scroll">
          {tabsState.tabs.map((tab) => {
            const isActive = tab.id === activeTab.id;
            const label = displayBrowserTabTitle(tab);
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                className={`browser-tab${isActive ? " active" : ""}`}
                title={tab.url ? `${label}\n${tab.url}` : label}
                onClick={() => setTabsState((prev) => activateBrowserTab(prev, tab.id))}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    setTabsState((prev) => closeBrowserTab(prev, tab.id));
                  }
                }}
              >
                {tab.loading ? (
                  <span className="browser-tab-dot loading" aria-hidden="true" />
                ) : tab.favicon ? (
                  <img
                    src={tab.favicon}
                    alt=""
                    className="browser-tab-favicon"
                    onError={(ev) => {
                      (ev.currentTarget as HTMLImageElement).style.display = "none";
                    }}
                  />
                ) : (
                  <span className="browser-tab-dot" aria-hidden="true" />
                )}
                <span className="browser-tab-title">{label}</span>
                <button
                  type="button"
                  className="browser-tab-close"
                  aria-label={`关闭标签页 ${label}`}
                  title="关闭标签页（中键也可关闭）"
                  onClick={(e) => {
                    e.stopPropagation();
                    setTabsState((prev) => closeBrowserTab(prev, tab.id));
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="browser-tab-add"
            onClick={() => openNewTab({ activate: true, focusAddressBar: true })}
            title="新建标签页"
            aria-label="新建标签页"
          >
            +
          </button>
        </div>
      </div>

      <div className="browser-bar">
        <div className="browser-nav-btns">
          <button
            type="button"
            className="scm-mini-btn"
            disabled={!activeTab.canBack}
            onClick={() => activeController?.goBack()}
            title="后退"
          >
            ←
          </button>
          <button
            type="button"
            className="scm-mini-btn"
            disabled={!activeTab.canForward}
            onClick={() => activeController?.goForward()}
            title="前进"
          >
            →
          </button>
          <button
            type="button"
            className="scm-mini-btn"
            onClick={() => (activeTab.loading ? activeController?.stop() : activeController?.reload())}
            title={activeTab.loading ? "停止加载" : "刷新当前标签页"}
          >
            {activeTab.loading ? "✕" : "↻"}
          </button>
        </div>
        <form
          className="browser-url-form"
          onSubmit={(e) => {
            e.preventDefault();
            navigateActiveTab(urlInput);
          }}
        >
          <input
            ref={urlInputRef}
            type="text"
            className="browser-url-input"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="输入公司内网系统地址（多标签共享登录态 / SSO），按 Enter 打开…"
            aria-label="浏览器地址栏"
          />
          <button type="submit" className="scm-mini-btn">
            前往
          </button>
        </form>
        <button
          type="button"
          className="scm-mini-btn"
          onClick={() => void window.wanwu.browser.openDownloadsDir()}
          title="打开内置浏览器附件下载目录"
        >
          下载目录
        </button>
        <button
          type="button"
          className="scm-mini-btn"
          disabled={!activeTab.url || !/^https?:\/\//i.test(activeTab.url)}
          onClick={() => {
            if (activeTab.url) void window.wanwu.browser.openExternal(activeTab.url);
          }}
          title="用系统默认浏览器打开当前标签页地址"
        >
          ↗
        </button>
        <button
          type="button"
          className="scm-mini-btn"
          onClick={props.onClose}
          title="隐藏浏览器面板（保留所有标签页与登录态）"
        >
          关闭
        </button>
      </div>

      <div className="browser-quick-bar">
        <span className="browser-quick-label" title={activeTab.url || "未打开网页"}>
          {activeTab.title
            ? `${activeTab.title.slice(0, 26)}${activeTab.title.length > 26 ? "…" : ""}`
            : `内网登录态已持久化 · ${tabsState.tabs.length} 个标签`}
        </span>
        <div className="browser-quick-actions">
          <button
            type="button"
            className="scm-mini-btn browser-ai-btn"
            onClick={() =>
              triggerAgentPrompt(
                "请先调用 Browser({ action: 'read' }) 读取当前内置浏览器页面的实际显示内容，忽略 comment 中的“本案例有附件注意查看”和“OrgId:xxxxx”，分析总结关键工单信息（案例号、严重级别、客户姓名、收件人/抄送邮箱、实际问题描述及资源信息）。",
                "读取当前浏览器页面内容",
              )
            }
            title="让右侧 Agent 立即读取当前标签页的实际内容"
          >
            读取当前页
          </button>
          <button
            type="button"
            className="scm-mini-btn browser-ai-btn"
            onClick={() =>
              triggerAgentPrompt(
                "请帮我获取并分析当前工单的附件：先点击页面上的 TOOLKIT，再点击“获取附件”下载文件（若弹出附件列表请下载对应附件）；下载完成后调用 Read 工具打开读取下载的图片或文件，并总结其中的关键信息与报错线索。",
                "获取并读取工单附件（TOOLKIT）",
              )
            }
            title="自动点击 TOOLKIT → 获取附件，下载并用 AI 读取图片或文件内容"
          >
            获取附件
          </button>
          <button
            type="button"
            className="scm-mini-btn browser-mail-btn"
            onClick={() =>
              triggerAgentPrompt(
                `请先调用 Browser({ action: 'read' }) 读取当前内置浏览器页面内容，提取案例号(srNumber)、案例标题(caseTitle)、客户姓名(customerName)、收件人邮箱(to)、抄送邮箱(cc)与问题描述(issueDefinition)，归纳一句话处理范围(issueScope)，然后调用 DraftEmail 工具（template='sev-a'）生成 Sev A 中文首响邮件。${mailCleanRule}`,
                "读取当前页 → 生成 Sev A 邮件",
              )
            }
            title="读取当前标签页并套用 Sev A 中文模板生成邮件"
          >
            Sev A
          </button>
          <button
            type="button"
            className="scm-mini-btn browser-mail-btn"
            onClick={() =>
              triggerAgentPrompt(
                `请先调用 Browser({ action: 'read' }) 读取当前内置浏览器页面内容，提取案例号(srNumber)、案例标题(caseTitle)、客户姓名(customerName)、收件人邮箱(to)、抄送邮箱(cc)与问题描述(issueDefinition)，归纳一句话处理范围(issueScope)，然后调用 DraftEmail 工具（template='sev-b'）生成 Sev B 中文首响邮件。${mailCleanRule}`,
                "读取当前页 → 生成 Sev B 邮件",
              )
            }
            title="读取当前标签页并套用 Sev B 中文模板生成邮件"
          >
            Sev B
          </button>
          <button
            type="button"
            className="scm-mini-btn browser-mail-btn"
            onClick={() =>
              triggerAgentPrompt(
                `请先调用 Browser({ action: 'read' }) 读取当前内置浏览器页面内容，提取案例号(srNumber)、案例标题(caseTitle)、客户姓名(customerName)、收件人邮箱(to)、抄送邮箱(cc)与问题描述(issueDefinition)，归纳一句话处理范围(issueScope)，然后调用 DraftEmail 工具（template='sev-c'）生成 Sev C 中文首响邮件。${mailCleanRule}`,
                "读取当前页 → 生成 Sev C 邮件",
              )
            }
            title="读取当前标签页并套用 Sev C 中文模板生成邮件"
          >
            Sev C
          </button>
          <button
            type="button"
            className="scm-mini-btn browser-mail-btn"
            onClick={() =>
              triggerAgentPrompt(
                `请先调用 Browser({ action: 'read' }) 读取当前内置浏览器页面内容，提取案例号(srNumber)、案例标题(caseTitle)、客户姓名(customerName)、收件人邮箱(to)、抄送邮箱(cc)、严重级别(severity)、问题描述(issueDefinition)和微软转单号(msTicketId，如有)，用英文归纳处理范围(issueScope)，然后调用 DraftEmail 工具（template='convert-en'）生成英文转微软技术团队邮件。${mailCleanRule}`,
                "读取当前页 → 生成 Convert 英文转单邮件",
              )
            }
            title="读取当前标签页并套用 Convert 英文转微软模板生成邮件"
          >
            Convert
          </button>
        </div>
      </div>

      <div className="browser-stage">
        {tabsState.tabs.map((tab) => (
          <BrowserTabWebview
            key={tab.id}
            tabId={tab.id}
            initialUrl={tab.url}
            active={tab.id === activeTab.id}
            registerController={registerController}
            onWebContentsReady={handleWebContentsReady}
            onWebContentsDestroyed={handleWebContentsDestroyed}
            onMetaChange={handleTabMetaChange}
            onStatus={props.onStatus}
          />
        ))}
        {!activeTab.url && !activeTab.loading && (
          <div className="browser-blank-state">
            <div className="browser-blank-card">
              <div className="browser-blank-title">内置多标签浏览器</div>
              <div className="browser-blank-desc">
                在上方地址栏输入公司内网工单系统或文档地址按 Enter 打开。所有标签页共享 SSO 登录态；页面内点击新窗口链接将自动在新标签页打开，附件跳转链接自动静默下载。
              </div>
              <div className="browser-blank-tips">
                <span>• 点击顶部「+」或双击标签栏空白处新建标签</span>
                <span>• 鼠标中键或点击「×」关闭标签页</span>
                <span>• 右键任意链接支持「在新标签页打开」或「下载链接附件」</span>
              </div>
            </div>
          </div>
        )}
      </div>

      {latestDownload && (
        <div className="browser-download-bar" role="status">
          <span className="browser-download-info" title={latestDownload.savePath}>
            📎 {latestDownload.fileName}
            {latestDownload.state === "progressing"
              ? "（下载中…）"
              : latestDownload.state === "completed"
                ? `（已下载 ${formatDownloadSize(latestDownload.totalBytes || latestDownload.receivedBytes)}）`
                : `（${latestDownload.state}）`}
          </span>
          <div className="browser-download-actions">
            {latestDownload.state === "completed" && (
              <>
                <button
                  type="button"
                  className="scm-mini-btn browser-ai-btn"
                  onClick={() =>
                    triggerAgentPrompt(
                      `请调用 Read 工具读取我刚下载的工单附件：${latestDownload.savePath}，分析其中的图片画面或文件内容并给出关键结论。`,
                      `AI 读取附件：${latestDownload.fileName}`,
                    )
                  }
                >
                  AI 读取
                </button>
                <button
                  type="button"
                  className="scm-mini-btn"
                  onClick={() => void window.wanwu.browser.openDownload(latestDownload.savePath)}
                >
                  打开
                </button>
                <button
                  type="button"
                  className="scm-mini-btn"
                  onClick={() => void window.wanwu.browser.revealDownload(latestDownload.savePath)}
                >
                  目录
                </button>
              </>
            )}
            <button
              type="button"
              className="scm-mini-btn"
              onClick={() => setLatestDownload(null)}
              title="关闭下载提示"
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
