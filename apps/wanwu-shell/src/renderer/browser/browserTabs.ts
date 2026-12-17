export interface BrowserTabItem {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  favicon?: string;
}

export interface BrowserTabsState {
  tabs: BrowserTabItem[];
  activeId: string;
}

export const MAX_BROWSER_TABS = 16;

let tabSeq = 0;

export function nextBrowserTabId(): string {
  tabSeq += 1;
  return `btab-${Date.now().toString(36)}-${tabSeq}`;
}

export function normalizeBrowserInputUrl(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function displayBrowserTabTitle(tab: Pick<BrowserTabItem, "title" | "url">): string {
  const t = String(tab.title ?? "").trim();
  if (t && t.toLowerCase() !== "about:blank") return t;
  const u = String(tab.url ?? "").trim();
  if (u && u.toLowerCase() !== "about:blank") {
    try {
      const parsed = new URL(u);
      return parsed.hostname || u;
    } catch {
      return u;
    }
  }
  return "新标签页";
}

function makeTab(url = "", title = ""): BrowserTabItem {
  const cleanUrl = url && url.toLowerCase() !== "about:blank" ? url : "";
  return {
    id: nextBrowserTabId(),
    url: cleanUrl,
    title: cleanUrl ? title : "",
    loading: false,
    canBack: false,
    canForward: false,
  };
}

export function createInitialTabsState(
  persistedJson: string | null | undefined,
  legacyLastUrl?: string | null,
): BrowserTabsState {
  if (persistedJson) {
    try {
      const parsed = JSON.parse(persistedJson) as {
        tabs?: Array<{ url?: string; title?: string }>;
        activeIndex?: number;
      };
      if (Array.isArray(parsed?.tabs) && parsed.tabs.length > 0) {
        const restored = parsed.tabs
          .slice(0, MAX_BROWSER_TABS)
          .map((item) => makeTab(String(item?.url ?? "").trim(), String(item?.title ?? "").trim()));
        const idx =
          typeof parsed.activeIndex === "number" && parsed.activeIndex >= 0 && parsed.activeIndex < restored.length
            ? parsed.activeIndex
            : 0;
        return {
          tabs: restored,
          activeId: restored[idx]!.id,
        };
      }
    } catch {
      /* ignore corrupt storage and fall back */
    }
  }

  const initialTab = makeTab(String(legacyLastUrl ?? "").trim());
  return {
    tabs: [initialTab],
    activeId: initialTab.id,
  };
}

export function serializeTabsState(state: BrowserTabsState): string {
  const activeIndex = Math.max(
    0,
    state.tabs.findIndex((t) => t.id === state.activeId),
  );
  return JSON.stringify({
    activeIndex,
    tabs: state.tabs.slice(0, MAX_BROWSER_TABS).map((t) => ({
      url: t.url && t.url.toLowerCase() !== "about:blank" ? t.url : "",
      title: t.title || "",
    })),
  });
}

export function openBrowserTab(
  state: BrowserTabsState,
  opts?: {
    url?: string;
    title?: string;
    activate?: boolean;
    reuseBlankActive?: boolean;
  },
): { state: BrowserTabsState; openedTabId: string; reused: boolean } {
  const cleanUrl = normalizeBrowserInputUrl(opts?.url ?? "");
  const title = String(opts?.title ?? "").trim();
  const activate = opts?.activate !== false;

  if (opts?.reuseBlankActive && cleanUrl) {
    const active = state.tabs.find((t) => t.id === state.activeId);
    if (active && (!active.url || active.url === "about:blank")) {
      const nextTabs = state.tabs.map((t) =>
        t.id === active.id ? { ...t, url: cleanUrl, title: title || t.title } : t,
      );
      return {
        state: { tabs: nextTabs, activeId: active.id },
        openedTabId: active.id,
        reused: true,
      };
    }
  }

  if (state.tabs.length >= MAX_BROWSER_TABS) {
    // If maxed out, focus matching URL tab if present, else replace active tab if blank, else last tab
    const existing = cleanUrl ? state.tabs.find((t) => t.url === cleanUrl) : undefined;
    if (existing) {
      return {
        state: activate ? { ...state, activeId: existing.id } : state,
        openedTabId: existing.id,
        reused: true,
      };
    }
    const target = state.tabs[state.tabs.length - 1]!;
    const nextTabs = state.tabs.map((t) =>
      t.id === target.id
        ? { ...t, url: cleanUrl, title, loading: Boolean(cleanUrl), canBack: false, canForward: false, favicon: undefined }
        : t,
    );
    return {
      state: { tabs: nextTabs, activeId: activate ? target.id : state.activeId },
      openedTabId: target.id,
      reused: true,
    };
  }

  const created = makeTab(cleanUrl, title);
  return {
    state: {
      tabs: [...state.tabs, created],
      activeId: activate ? created.id : state.activeId,
    },
    openedTabId: created.id,
    reused: false,
  };
}

export function closeBrowserTab(state: BrowserTabsState, tabId: string): BrowserTabsState {
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return state;

  if (state.tabs.length === 1) {
    const fresh = makeTab();
    return { tabs: [fresh], activeId: fresh.id };
  }

  const nextTabs = state.tabs.filter((t) => t.id !== tabId);
  if (state.activeId !== tabId) {
    return { tabs: nextTabs, activeId: state.activeId };
  }

  const nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)]!;
  return { tabs: nextTabs, activeId: nextActive.id };
}

export function activateBrowserTab(state: BrowserTabsState, tabId: string): BrowserTabsState {
  if (!state.tabs.some((t) => t.id === tabId)) return state;
  if (state.activeId === tabId) return state;
  return { ...state, activeId: tabId };
}

export function updateBrowserTab(
  state: BrowserTabsState,
  tabId: string,
  patch: Partial<Omit<BrowserTabItem, "id">>,
): BrowserTabsState {
  let changed = false;
  const nextTabs = state.tabs.map((t) => {
    if (t.id !== tabId) return t;
    const next = { ...t, ...patch };
    if (
      next.url !== t.url ||
      next.title !== t.title ||
      next.loading !== t.loading ||
      next.canBack !== t.canBack ||
      next.canForward !== t.canForward ||
      next.favicon !== t.favicon
    ) {
      changed = true;
      return next;
    }
    return t;
  });
  return changed ? { ...state, tabs: nextTabs } : state;
}

export function matchBrowserTab<T extends { id: string; url: string; title: string }>(
  tabs: T[],
  rawTarget: string,
): T | undefined {
  const needle = String(rawTarget ?? "").trim();
  if (!needle || !tabs.length) return undefined;

  const numMatch = needle.match(/^#?(\d+)$/);
  if (numMatch?.[1]) {
    const num = Number(numMatch[1]);
    if (num >= 1 && num <= tabs.length) {
      return tabs[num - 1];
    }
  }

  const byId = tabs.find((t) => t.id === needle);
  if (byId) return byId;

  const low = needle.toLowerCase();
  return (
    tabs.find((t) => t.title.toLowerCase().includes(low)) ??
    tabs.find((t) => t.url.toLowerCase().includes(low))
  );
}
