import {
  clipboard,
  ipcMain,
  Menu,
  session,
  shell,
  webContents,
  type BrowserWindow,
  type DidCreateWindowDetails,
  type MenuItemConstructorOptions,
  type WebContents,
  type WebFrameMain,
} from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveInsideRoot } from "../pathSandbox.js";
import { rankBrowserCandidates, type FuzzyCandidate } from "../browserMatch.js";
import { extractTicketNumber, extractUnambiguousTicketNumber } from "../desktopWorkspace.js";
import {
  allocateUniqueDownloadPath,
  formatBytes,
  getBrowserDownloadsDir,
  inferDownloadFileName,
  isAttachmentTriggerText,
  isInsideDownloadsDir,
  listDownloadedFilesOnDisk,
  type BrowserDownloadRecord,
} from "../browserDownloads.js";
import {
  classifyPopupRequest,
  isDirectAttachmentContentType,
  isSafePopupNavigationUrl,
  resolveHtmlPopupAction,
  rewriteContentDispositionForAttachment,
} from "../browserPopupPolicy.js";

export interface HostBrowserParams {
  action: string;
  url?: string;
  target?: string;
  query?: string;
  text?: string;
  selector?: string;
  direction?: string;
  waitMs?: number;
  pressEnter?: boolean;
  doubleClick?: boolean;
  path?: string;
}

export interface HostBrowserResult {
  ok: boolean;
  text: string;
}

interface TrackedDownload {
  record: BrowserDownloadRecord;
  donePromise: Promise<BrowserDownloadRecord>;
}

interface ManagedPopup {
  id: number;
  win: BrowserWindow;
  wc: WebContents;
  openerWc: WebContents;
  openerUrl: string;
  startedAt: number;
  details: {
    url: string;
    disposition: string;
    frameName: string;
    features: string;
    hasPostBody: boolean;
    isBlankInitial: boolean;
  };
  shown: boolean;
  downloadStarted: boolean;
  activeDownloads: number;
  inlineSaveAttempted: boolean;
  settled: boolean;
  title: string;
  revealTimer: NodeJS.Timeout | null;
  hardTimer: NodeJS.Timeout | null;
}

interface SyncedBrowserTab {
  id: string;
  webContentsId?: number;
  url: string;
  title: string;
  loading: boolean;
}

interface BrowserTabCommand {
  action: "open" | "switch" | "close";
  tabId?: string;
  url?: string;
  title?: string;
  activate?: boolean;
  reuseBlankActive?: boolean;
}

const BROWSER_PARTITION = "persist:wanwu-browser";
const MAX_TRACKED_DOWNLOADS = 40;
let activeWebContentsId: number | null = null;
let syncedActiveTabId: string | null = null;
let syncedTabs: SyncedBrowserTab[] = [];
let lastForegroundTabOpenAt = 0;
let sessionConfigured = false;
let currentGetRoot: () => string | null = () => null;
let currentGetWin: () => BrowserWindow | null = () => null;
let ticketDetectedListener: ((ticketNumber: string) => void) | null = null;
let downloadSeq = 0;
const recentDownloads: TrackedDownload[] = [];
const managedPopups = new Map<number, ManagedPopup>();
const wiredWebContents = new WeakSet<WebContents>();
const pendingPopupFeatures = new WeakMap<WebContents, Array<{ features: string; isBlankInitial: boolean }>>();
const lastMainFrameHeaders = new Map<
  number,
  { url: string; contentType: string; contentDisposition: string; statusCode: number }
>();

/** Close all managed browser popups when the main window closes so hidden popups never hang exit. */
export function disposeBrowserPopups(): void {
  for (const popup of managedPopups.values()) {
    clearPopupTimers(popup);
    popup.settled = true;
    if (!popup.win.isDestroyed()) {
      popup.win.destroy();
    }
  }
  managedPopups.clear();
  lastMainFrameHeaders.clear();
}

export function onBrowserTicketDetected(cb: (ticketNumber: string) => void): void {
  ticketDetectedListener = cb;
}

function reportDetectedTicket(raw?: string | null): void {
  if (!raw || !ticketDetectedListener) return;
  ticketDetectedListener(raw);
}

/**
 * Inspect the currently open built-in browser page for an unambiguous ticket/SR number.
 * Checks URL and title first; falls back to body text only when a single unique SR appears
 * (so a multi-ticket list page never causes a false match).
 */
export async function peekActiveBrowserTicketNumber(): Promise<string | null> {
  const wc = getActiveWebContents();
  if (!wc) return null;
  const url = wc.getURL();
  if (!url || url === "about:blank") return null;
  const fromUrl = extractTicketNumber(url);
  if (fromUrl) return fromUrl;
  const fromTitle = extractTicketNumber(wc.getTitle());
  if (fromTitle) return fromTitle;
  try {
    const snippet = (await wc.executeJavaScript(
      `(document.body?.innerText || "").slice(0, 6000)`,
      true,
    )) as string;
    return extractUnambiguousTicketNumber(snippet);
  } catch {
    return null;
  }
}

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::254",
]);

function isCorporateIntranetHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (!h.includes(".")) return true;
  if (/\.(?:local|internal|corp|lan|intranet)$/i.test(h)) return true;
  return false;
}

export function validateBrowserUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "URL 不能为空" };
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: `无效 URL：${raw}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `禁止访问非 http(s) 协议：${parsed.protocol}` };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, reason: `安全策略禁止访问云元数据地址：${host}` };
  }
  return { ok: true, url: parsed.toString() };
}

function notifyDownload(record: BrowserDownloadRecord): void {
  const win = currentGetWin();
  if (win && !win.isDestroyed()) {
    win.webContents.send("browser:download", { ...record });
  }
}

function notifyBrowserStatus(text: string): void {
  const win = currentGetWin();
  if (win && !win.isDestroyed()) {
    win.webContents.send("browser:status", text);
  }
}

function sendTabCommand(cmd: BrowserTabCommand): boolean {
  const win = currentGetWin();
  if (!win || win.isDestroyed()) return false;
  if (cmd.action === "open" && cmd.activate !== false) {
    lastForegroundTabOpenAt = Date.now();
  }
  win.webContents.send("browser:tabCommand", cmd);
  return true;
}

function matchSyncedTab(rawTarget: string): SyncedBrowserTab | undefined {
  const needle = String(rawTarget ?? "").trim();
  if (!needle || !syncedTabs.length) return undefined;
  const numMatch = needle.match(/^#?(\d+)$/);
  if (numMatch?.[1]) {
    const idx = Number(numMatch[1]);
    if (idx >= 1 && idx <= syncedTabs.length) return syncedTabs[idx - 1];
  }
  const byId = syncedTabs.find((t) => t.id === needle);
  if (byId) return byId;
  const low = needle.toLowerCase();
  return (
    syncedTabs.find((t) => (t.title || "").toLowerCase().includes(low)) ??
    syncedTabs.find((t) => (t.url || "").toLowerCase().includes(low))
  );
}

function formatTabsSummary(): string {
  if (!syncedTabs.length) {
    const wc = getActiveWebContents();
    if (!wc) return "当前内置浏览器暂无已打开标签页。";
    return `当前打开 1 个标签页：\n1. (当前) ${wc.getTitle() || "(无标题)"} — ${wc.getURL() || "about:blank"}`;
  }
  return [
    `当前内置浏览器共打开 ${syncedTabs.length} 个标签页（可用 switch_tab 传编号/标题关键词切换，或 new_tab/close_tab 管理）：`,
    ...syncedTabs.map((t, idx) => {
      const activeMark = t.id === syncedActiveTabId ? " (当前)" : "";
      const loadingMark = t.loading ? " [加载中]" : "";
      const title = t.title || (t.url ? t.url : "新标签页");
      const urlPart = t.url ? ` — ${t.url}` : "";
      return `${idx + 1}.${activeMark}${loadingMark} ${title}${urlPart}`;
    }),
  ].join("\n");
}

function recordSyntheticDownload(
  savePath: string,
  url: string,
  mimeType: string,
  byteLength: number,
  startedAt: number,
): BrowserDownloadRecord {
  const record: BrowserDownloadRecord = {
    id: `dl-${Date.now().toString(36)}-${++downloadSeq}`,
    fileName: path.basename(savePath),
    savePath,
    url,
    mimeType,
    totalBytes: byteLength,
    receivedBytes: byteLength,
    state: "completed",
    startedAt,
    completedAt: Date.now(),
  };
  recentDownloads.unshift({ record, donePromise: Promise.resolve(record) });
  if (recentDownloads.length > MAX_TRACKED_DOWNLOADS) {
    recentDownloads.length = MAX_TRACKED_DOWNLOADS;
  }
  notifyDownload(record);
  return record;
}

function clearPopupTimers(popup: ManagedPopup): void {
  if (popup.revealTimer) {
    clearTimeout(popup.revealTimer);
    popup.revealTimer = null;
  }
  if (popup.hardTimer) {
    clearTimeout(popup.hardTimer);
    popup.hardTimer = null;
  }
}

function scheduleCloseHiddenPopup(popup: ManagedPopup, delayMs = 350): void {
  setTimeout(() => {
    if (!popup.win.isDestroyed() && !popup.shown && popup.activeDownloads === 0) {
      popup.win.close();
    }
  }, delayMs);
}

async function savePopupInlineAttachment(
  popup: ManagedPopup,
  finalUrl: string,
  contentType: string,
): Promise<boolean> {
  if (popup.win.isDestroyed() || popup.wc.isDestroyed()) return false;
  const dlStart = Date.now() - 50;
  try {
    popup.wc.downloadURL(finalUrl);
  } catch {
    /* fallback below */
  }

  // Wait briefly for Electron's native will-download to catch downloadURL
  const nativeDeadline = Date.now() + 2600;
  while (Date.now() < nativeDeadline) {
    if (popup.downloadStarted) break;
    const hit = recentDownloads.find((d) => d.record.startedAt >= dlStart);
    if (hit) break;
    await delay(100);
  }

  const nativeMatch = recentDownloads.find((d) => d.record.startedAt >= dlStart);
  if (nativeMatch) {
    const done = await Promise.race([
      nativeMatch.donePromise,
      delay(25_000).then(() => nativeMatch.record),
    ]);
    if (done.state === "completed" && (done.receivedBytes > 0 || done.totalBytes > 0)) {
      popup.downloadStarted = true;
      popup.settled = true;
      scheduleCloseHiddenPopup(popup, 300);
      return true;
    }
  }

  // Fallback for one-time expiring signed URLs or already-rendered inline content
  if (popup.win.isDestroyed() || popup.wc.isDestroyed()) return false;
  try {
    const dataUrl = (await popup.wc.executeJavaScript(
      `(async () => {
        try {
          const res = await fetch(location.href, { credentials: "include", cache: "force-cache" });
          if (res.ok) {
            const blob = await res.blob();
            if (blob && blob.size > 0) {
              return await new Promise((resolve) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : "");
                reader.readAsDataURL(blob);
              });
            }
          }
        } catch {}
        try {
          const img = document.querySelector("img");
          if (img && img.complete && img.naturalWidth > 0) {
            const c = document.createElement("canvas");
            c.width = img.naturalWidth;
            c.height = img.naturalHeight;
            const ctx = c.getContext("2d");
            if (ctx) {
              ctx.drawImage(img, 0, 0);
              return c.toDataURL("image/png");
            }
          }
        } catch {}
        return "";
      })()`,
      true,
    )) as string;

    const dir = getBrowserDownloadsDir();
    const inferredName = inferDownloadFileName("", finalUrl, contentType);
    const match = typeof dataUrl === "string" ? dataUrl.match(/^data:([^;]*);base64,(.+)$/) : null;
    if (match?.[2]) {
      const effectiveMime = match[1] || contentType;
      const buf = Buffer.from(match[2], "base64");
      if (buf.length > 0) {
        const savePath = allocateUniqueDownloadPath(dir, inferredName, effectiveMime);
        await fs.writeFile(savePath, buf);
        recordSyntheticDownload(savePath, finalUrl, effectiveMime, buf.length, dlStart + 1);
        popup.downloadStarted = true;
        popup.settled = true;
        scheduleCloseHiddenPopup(popup, 250);
        return true;
      }
    }

    const cleanCt = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (cleanCt.startsWith("text/") || cleanCt === "application/json" || cleanCt === "application/xml") {
      const bodyText = (await popup.wc.executeJavaScript(
        `String(document.body?.innerText ?? "")`,
        true,
      )) as string;
      if (bodyText.length > 0) {
        const buf = Buffer.from(bodyText, "utf8");
        const savePath = allocateUniqueDownloadPath(dir, inferredName, cleanCt);
        await fs.writeFile(savePath, buf);
        recordSyntheticDownload(savePath, finalUrl, cleanCt, buf.length, dlStart + 1);
        popup.downloadStarted = true;
        popup.settled = true;
        scheduleCloseHiddenPopup(popup, 250);
        return true;
      }
    }

    if (cleanCt.startsWith("image/")) {
      const img = await popup.wc.capturePage();
      const buf = img.toPNG();
      if (buf.length > 0) {
        const savePath = allocateUniqueDownloadPath(dir, inferredName, "image/png");
        await fs.writeFile(savePath, buf);
        recordSyntheticDownload(savePath, finalUrl, "image/png", buf.length, dlStart + 1);
        popup.downloadStarted = true;
        popup.settled = true;
        scheduleCloseHiddenPopup(popup, 250);
        return true;
      }
    }
  } catch {
    /* fall through and reveal popup so user can still access the document */
  }
  return false;
}

function manageBrowserPopupWindow(
  childWindow: BrowserWindow,
  openerWc: WebContents,
  details: DidCreateWindowDetails,
): void {
  const childWc = childWindow.webContents;
  const openerUrl = !openerWc.isDestroyed() ? openerWc.getURL() : "";
  const rawUrl = String(details.url ?? "").trim();
  const queuedMeta = pendingPopupFeatures.get(openerWc)?.shift();
  const isBlankInitial = queuedMeta?.isBlankInitial ?? (!rawUrl || rawUrl.toLowerCase() === "about:blank");

  const popup: ManagedPopup = {
    id: childWc.id,
    win: childWindow,
    wc: childWc,
    openerWc,
    openerUrl,
    startedAt: Date.now(),
    details: {
      url: rawUrl,
      disposition: String(details.disposition ?? "default"),
      frameName: String(details.frameName ?? ""),
      features: queuedMeta?.features ?? "",
      hasPostBody: Boolean(details.postBody),
      isBlankInitial,
    },
    shown: false,
    downloadStarted: false,
    activeDownloads: 0,
    inlineSaveAttempted: false,
    settled: false,
    title: "",
    revealTimer: null,
    hardTimer: null,
  };

  managedPopups.set(childWc.id, popup);
  childWindow.setMenuBarVisibility(false);
  childWindow.removeMenu();
  attachBrowserWebContentsHandlers(childWc);

  const revealPopup = (titleHint?: string) => {
    if (popup.win.isDestroyed() || popup.downloadStarted || popup.shown) return;
    clearPopupTimers(popup);
    popup.shown = true;
    popup.settled = true;
    const finalTitle = titleHint || popup.wc.getTitle() || popup.wc.getURL() || "Wanwu Browser";
    popup.title = finalTitle;
    popup.win.setTitle(finalTitle);
    popup.win.show();
    popup.win.focus();
  };

  const closeHiddenNow = () => {
    clearPopupTimers(popup);
    popup.settled = true;
    if (!popup.shown && !popup.win.isDestroyed()) {
      popup.win.close();
    }
  };

  const guardNavigation = (event: Electron.Event, targetUrl: string) => {
    if (!isSafePopupNavigationUrl(targetUrl)) {
      event.preventDefault();
      notifyBrowserStatus(`已拦截不安全的跳转地址：${targetUrl}`);
      closeHiddenNow();
      return;
    }
    if (targetUrl && targetUrl.toLowerCase() !== "about:blank" && popup.revealTimer) {
      clearTimeout(popup.revealTimer);
      popup.revealTimer = null;
    }
  };

  childWc.on("will-navigate", guardNavigation);
  childWc.on("will-redirect", guardNavigation);
  childWc.on("did-start-navigation", (_ev, navUrl, _isInPlace, isMainFrame) => {
    if (!isMainFrame) return;
    if (navUrl && navUrl.toLowerCase() !== "about:blank" && popup.revealTimer) {
      clearTimeout(popup.revealTimer);
      popup.revealTimer = null;
    }
  });

  childWc.on("did-fail-load", (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    // -3 (ERR_ABORTED) is normal when Chromium converts a redirect/navigation into will-download
    // or when a script/meta redirect supersedes an in-flight navigation.
    if (errorCode === -3) return;
    if (!popup.downloadStarted && !popup.shown) {
      const targetLabel = validatedURL || popup.details.url || "目标链接";
      notifyBrowserStatus(`附件跳转链接加载失败（${errorDescription || errorCode}）：${targetLabel}`);
      closeHiddenNow();
    }
  });

  childWc.on("did-stop-loading", async () => {
    if (popup.win.isDestroyed() || popup.wc.isDestroyed() || popup.downloadStarted || popup.shown) return;

    const currentUrl = popup.wc.getURL() || "";
    const cachedHdr = lastMainFrameHeaders.get(popup.id);
    let docInfo = {
      href: currentUrl,
      contentType: cachedHdr?.contentType || "",
      title: popup.wc.getTitle() || "",
      textLen: 0,
      hasMetaRefresh: false,
      hasAutoForm: false,
      hasEmbedPdf: false,
    };

    try {
      const probed = (await popup.wc.executeJavaScript(
        `(() => ({
          href: String(location.href || ""),
          contentType: String(document.contentType || ""),
          title: String(document.title || ""),
          textLen: String(document.body?.innerText || "").trim().length,
          hasMetaRefresh: Boolean(document.querySelector('meta[http-equiv="refresh" i]')),
          hasAutoForm: Boolean(document.querySelector("form")),
          hasEmbedPdf: Boolean(document.querySelector('embed[type="application/pdf"], iframe[src*=".pdf"]')),
        }))()`,
        true,
      )) as typeof docInfo;
      if (probed) {
        docInfo = {
          ...probed,
          href: probed.href || currentUrl,
          contentType: probed.contentType || cachedHdr?.contentType || "",
        };
      }
    } catch {
      /* PDF viewer or detached frame: keep cached main-frame header info */
    }

    if (popup.win.isDestroyed() || popup.downloadStarted || popup.shown) return;

    const finalUrl = docInfo.href || currentUrl;
    const isStillBlank = !finalUrl || finalUrl.toLowerCase() === "about:blank";
    if (isStillBlank && docInfo.textLen === 0 && !docInfo.hasAutoForm) {
      // Initial `window.open("", "_blank")` awaiting parent page's async fetch() -> win.location.href
      return;
    }

    const headerOk = !cachedHdr || (cachedHdr.statusCode >= 200 && cachedHdr.statusCode < 300);
    if (headerOk && (isDirectAttachmentContentType(docInfo.contentType, finalUrl) || docInfo.hasEmbedPdf)) {
      if (!popup.inlineSaveAttempted) {
        popup.inlineSaveAttempted = true;
        if (popup.revealTimer) {
          clearTimeout(popup.revealTimer);
          popup.revealTimer = null;
        }
        const effectiveCt = docInfo.hasEmbedPdf && !docInfo.contentType ? "application/pdf" : docInfo.contentType;
        notifyBrowserStatus("检测到跳转附件，正在自动保存到下载目录…");
        const saved = await savePopupInlineAttachment(popup, finalUrl, effectiveCt);
        if (!saved && !popup.win.isDestroyed() && !popup.downloadStarted && !popup.shown) {
          revealPopup(docInfo.title || finalUrl);
        }
      }
      return;
    }

    // HTML document: allow a short grace window for JS/meta redirect trampolines before adopting or showing
    if (popup.revealTimer) clearTimeout(popup.revealTimer);
    const graceMs = docInfo.hasMetaRefresh || docInfo.textLen < 40 ? 2200 : 1000;
    popup.revealTimer = setTimeout(() => {
      popup.revealTimer = null;
      if (popup.win.isDestroyed() || popup.wc.isDestroyed() || popup.downloadStarted || popup.shown) return;
      if (popup.wc.isLoadingMainFrame()) return;

      const settledUrl = popup.wc.getURL() || finalUrl;
      if ((!settledUrl || settledUrl.toLowerCase() === "about:blank") && docInfo.textLen === 0) return;

      const route = resolveHtmlPopupAction(popup.details, settledUrl);
      if (route.kind === "open-tab") {
        const sent = sendTabCommand({
          action: "open",
          url: settledUrl,
          title: popup.wc.getTitle() || docInfo.title || "",
          activate: route.activate,
        });
        if (sent) {
          popup.settled = true;
          clearPopupTimers(popup);
          popup.win.close();
          return;
        }
      }

      revealPopup(popup.wc.getTitle() || docInfo.title || settledUrl);
    }, graceMs);
  });

  // Safety guard so no hidden popup can ever leak indefinitely
  popup.hardTimer = setTimeout(() => {
    popup.hardTimer = null;
    if (popup.win.isDestroyed() || popup.downloadStarted || popup.shown) return;
    const u = popup.wc.getURL() || "";
    if (u && u.toLowerCase() !== "about:blank") {
      revealPopup(popup.wc.getTitle() || u);
    } else {
      closeHiddenNow();
    }
  }, 15_000);

  childWindow.on("closed", () => {
    clearPopupTimers(popup);
    popup.settled = true;
    managedPopups.delete(popup.id);
    lastMainFrameHeaders.delete(popup.id);
  });
}

function buildBrowserContextMenu(wc: WebContents, params: Electron.ContextMenuParams): Menu {
  const items: MenuItemConstructorOptions[] = [];
  const linkUrl = (params.linkURL || "").trim();
  const isHttpLink = /^https?:\/\//i.test(linkUrl);
  const isDownloadableLink = isHttpLink || /^blob:https?:\/\//i.test(linkUrl) || /^data:/i.test(linkUrl);

  if (isDownloadableLink) {
    if (isHttpLink) {
      items.push({
        label: "在新标签页中打开链接",
        click: () => {
          const checked = validateBrowserUrl(linkUrl);
          if (checked.ok) {
            sendTabCommand({ action: "open", url: checked.url, activate: true });
          }
        },
      });
    }
    items.push({
      label: "下载链接附件",
      click: () => {
        if (!wc.isDestroyed()) {
          notifyBrowserStatus("正在下载所选链接附件…");
          wc.downloadURL(linkUrl);
        }
      },
    });
    items.push({
      label: "复制链接地址",
      click: () => {
        clipboard.writeText(linkUrl);
        notifyBrowserStatus("已复制链接地址");
      },
    });
    if (isHttpLink) {
      items.push({
        label: "用系统默认浏览器打开链接",
        click: () => {
          const checked = validateBrowserUrl(linkUrl);
          if (checked.ok) {
            void shell.openExternal(checked.url).catch(() => undefined);
          }
        },
      });
    }
    items.push({ type: "separator" });
  }

  if (params.mediaType === "image" && params.srcURL) {
    items.push({
      label: "下载图片到附件目录",
      click: () => {
        if (!wc.isDestroyed()) {
          notifyBrowserStatus("正在下载图片…");
          wc.downloadURL(params.srcURL);
        }
      },
    });
    items.push({ type: "separator" });
  }

  if (params.selectionText) {
    items.push({ role: "copy", label: "复制选中内容" });
  }
  if (params.isEditable) {
    items.push(
      { role: "cut", label: "剪切" },
      { role: "paste", label: "粘贴" },
      { role: "selectAll", label: "全选" },
    );
  }
  if (params.selectionText || params.isEditable) {
    items.push({ type: "separator" });
  }

  const pageUrl = wc.isDestroyed() ? "" : wc.getURL();
  if (/^https?:\/\//i.test(pageUrl)) {
    items.push({
      label: "下载当前页面 / 文件",
      click: () => {
        if (!wc.isDestroyed()) {
          notifyBrowserStatus("正在下载当前页面/文件…");
          wc.downloadURL(pageUrl);
        }
      },
    });
    items.push({
      label: "用系统默认浏览器打开当前页",
      click: () => {
        const checked = validateBrowserUrl(pageUrl);
        if (checked.ok) {
          void shell.openExternal(checked.url).catch(() => undefined);
        }
      },
    });
    items.push({
      label: "复制当前页面地址",
      click: () => {
        clipboard.writeText(pageUrl);
        notifyBrowserStatus("已复制当前页面地址");
      },
    });
    items.push({ type: "separator" });
  }

  items.push(
    {
      label: "返回",
      enabled: !wc.isDestroyed() && wc.navigationHistory.canGoBack(),
      click: () => {
        if (!wc.isDestroyed() && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      },
    },
    {
      label: "刷新",
      click: () => {
        if (!wc.isDestroyed()) wc.reload();
      },
    },
    {
      label: "打开附件下载目录",
      click: () => {
        const dir = getBrowserDownloadsDir();
        void fs
          .mkdir(dir, { recursive: true })
          .then(() => shell.openPath(dir))
          .catch(() => undefined);
      },
    },
  );

  return Menu.buildFromTemplate(items);
}

/**
 * Attach popup redirect-download handling and right-click download menu to the built-in
 * `<webview>` WebContents (and recursively to any managed child popup windows).
 */
export function attachBrowserWebContentsHandlers(wc: WebContents): void {
  if (wiredWebContents.has(wc)) return;
  wiredWebContents.add(wc);
  configureBrowserSession();

  wc.setWindowOpenHandler((details) => {
    const decision = classifyPopupRequest({
      url: details.url,
      disposition: details.disposition,
      frameName: details.frameName,
      features: details.features,
      hasPostBody: Boolean(details.postBody),
    });

    if (decision.kind === "deny") {
      notifyBrowserStatus(`已拦截不安全跳转：${decision.reason}`);
      return { action: "deny" };
    }
    if (decision.kind === "open-external") {
      void shell.openExternal(decision.url).catch(() => undefined);
      return { action: "deny" };
    }
    if (decision.kind === "direct-download") {
      notifyBrowserStatus("正在下载附件…");
      wc.downloadURL(decision.url);
      return { action: "deny" };
    }

    const queue = pendingPopupFeatures.get(wc) ?? [];
    queue.push({ features: String(details.features ?? ""), isBlankInitial: decision.isBlankInitial });
    if (queue.length > 10) queue.shift();
    pendingPopupFeatures.set(wc, queue);

    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        show: false,
        width: 1140,
        height: 780,
        autoHideMenuBar: true,
        backgroundColor: "#070B14",
        title: "Wanwu Browser",
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
        },
      },
    };
  });

  wc.on("did-create-window", (childWindow, details) => {
    manageBrowserPopupWindow(childWindow, wc, details);
  });

  wc.on("context-menu", (_event, params) => {
    if (wc.isDestroyed()) return;
    const menu = buildBrowserContextMenu(wc, params);
    menu.popup();
  });

  wc.once("destroyed", () => {
    lastMainFrameHeaders.delete(wc.id);
  });
}

function hasUnsettledPopupsSince(sinceMs: number): boolean {
  for (const p of managedPopups.values()) {
    if (p.startedAt >= sinceMs - 200 && !p.settled && !p.win.isDestroyed()) {
      return true;
    }
  }
  return false;
}

function getShownPopupsSince(sinceMs: number): Array<{ title: string; url: string }> {
  const out: Array<{ title: string; url: string }> = [];
  for (const p of managedPopups.values()) {
    if (p.startedAt >= sinceMs - 200 && p.shown && !p.win.isDestroyed() && !p.wc.isDestroyed()) {
      out.push({
        title: p.wc.getTitle() || p.title || "(新窗口)",
        url: p.wc.getURL() || p.details.url || "",
      });
    }
  }
  return out;
}

function configureBrowserSession(): void {
  if (sessionConfigured) return;
  sessionConfigured = true;
  const ses = session.fromPartition(BROWSER_PARTITION);
  ses.setCertificateVerifyProc((req, callback) => {
    if (isCorporateIntranetHost(req.hostname)) {
      callback(0);
      return;
    }
    callback(-3);
  });

  // Record main-frame response headers AND convert inline direct-attachment responses on hidden
  // redirect popups directly into `Content-Disposition: attachment` so single-use signed URLs,
  // POST downloads, and large PDFs/images stream straight to `will-download` on the first request.
  ses.webRequest.onHeadersReceived({ urls: ["http://*/*", "https://*/*"], types: ["mainFrame"] }, (details, callback) => {
    const wcId = details.webContentsId;
    const rawHeaders = details.responseHeaders || {};
    let ct = "";
    let cd = "";
    for (const [k, v] of Object.entries(rawHeaders)) {
      const low = k.toLowerCase();
      const val = Array.isArray(v) ? v[0] || "" : String(v || "");
      if (low === "content-type") ct = val;
      else if (low === "content-disposition") cd = val;
    }

    if (typeof wcId === "number") {
      lastMainFrameHeaders.set(wcId, {
        url: details.url,
        contentType: ct,
        contentDisposition: cd,
        statusCode: details.statusCode,
      });

      const popup = managedPopups.get(wcId);
      if (
        popup &&
        !popup.shown &&
        details.statusCode >= 200 &&
        details.statusCode < 300 &&
        !/^attachment\b/i.test(cd.trim()) &&
        isDirectAttachmentContentType(ct, details.url)
      ) {
        const nextHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(rawHeaders)) {
          if (k.toLowerCase() === "content-disposition") continue;
          nextHeaders[k] = v;
        }
        nextHeaders["Content-Disposition"] = [rewriteContentDispositionForAttachment(cd)];
        callback({ responseHeaders: nextHeaders });
        return;
      }
    }
    callback({});
  });

  // Intercept all browser downloads automatically (no blocking OS Save-As dialog!)
  ses.on("will-download", (_event, item, dlWc) => {
    const popup = dlWc ? managedPopups.get(dlWc.id) : undefined;
    if (popup) {
      popup.downloadStarted = true;
      popup.activeDownloads += 1;
      popup.settled = true;
      clearPopupTimers(popup);
    }

    const dir = getBrowserDownloadsDir();
    const mimeType = item.getMimeType() || "";
    const inferredName = inferDownloadFileName(item.getFilename(), item.getURL(), mimeType);
    const savePath = allocateUniqueDownloadPath(dir, inferredName, mimeType);
    item.setSavePath(savePath);

    const record: BrowserDownloadRecord = {
      id: `dl-${Date.now().toString(36)}-${++downloadSeq}`,
      fileName: path.basename(savePath),
      savePath,
      url: item.getURL(),
      mimeType,
      totalBytes: item.getTotalBytes(),
      receivedBytes: item.getReceivedBytes(),
      state: "progressing",
      startedAt: Date.now(),
    };

    let resolveDone!: (rec: BrowserDownloadRecord) => void;
    const donePromise = new Promise<BrowserDownloadRecord>((resolve) => {
      resolveDone = resolve;
    });

    recentDownloads.unshift({ record, donePromise });
    if (recentDownloads.length > MAX_TRACKED_DOWNLOADS) {
      recentDownloads.length = MAX_TRACKED_DOWNLOADS;
    }
    notifyDownload(record);

    let lastEmit = 0;
    item.on("updated", (_ev, state) => {
      record.receivedBytes = item.getReceivedBytes();
      record.totalBytes = item.getTotalBytes() || record.totalBytes;
      if (state === "interrupted") record.state = "interrupted";
      const now = Date.now();
      if (now - lastEmit > 300) {
        lastEmit = now;
        notifyDownload(record);
      }
    });

    item.once("done", (_ev, state) => {
      record.receivedBytes = item.getReceivedBytes();
      record.totalBytes = item.getTotalBytes() || record.receivedBytes;
      record.state = state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "interrupted";
      record.completedAt = Date.now();
      notifyDownload(record);
      resolveDone(record);

      if (popup) {
        popup.activeDownloads = Math.max(0, popup.activeDownloads - 1);
        if (!popup.shown && popup.activeDownloads === 0) {
          scheduleCloseHiddenPopup(popup, 350);
        }
      }
    });
  });
}

function getActiveWebContents(): WebContents | null {
  if (activeWebContentsId == null) return null;
  const wc = webContents.fromId(activeWebContentsId);
  if (!wc || wc.isDestroyed()) {
    activeWebContentsId = null;
    return null;
  }
  return wc;
}

function getAllLiveFrames(wc: WebContents): WebFrameMain[] {
  const frames: WebFrameMain[] = [];
  try {
    const subtree = wc.mainFrame?.framesInSubtree ?? [];
    for (const f of subtree) {
      if (!f || f.isDestroyed()) continue;
      if (f !== wc.mainFrame) {
        const u = f.url || "";
        if (!u || u === "about:blank" || u.startsWith("javascript:")) continue;
      }
      frames.push(f);
    }
  } catch {
    if (wc.mainFrame && !wc.mainFrame.isDestroyed()) {
      frames.push(wc.mainFrame);
    }
  }
  return frames.slice(0, 12);
}

async function ensureActiveWebContents(
  getWin: () => BrowserWindow | null,
  openUrl?: string,
): Promise<WebContents | null> {
  let wc = getActiveWebContents();
  if (wc) return wc;
  const win = getWin();
  if (win && !win.isDestroyed()) {
    win.webContents.send("shell:open-browser", openUrl ? { url: openUrl } : {});
  }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    await delay(120);
    wc = getActiveWebContents();
    if (wc) return wc;
  }
  return null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDownloadsSince(
  sinceMs: number,
  waitFirstMs = 600,
  maxFinishMs = 25_000,
): Promise<BrowserDownloadRecord[]> {
  const pick = () => recentDownloads.filter((d) => d.record.startedAt >= sinceMs);
  if (pick().length === 0 && (waitFirstMs > 0 || hasUnsettledPopupsSince(sinceMs))) {
    const startDeadline = Date.now() + waitFirstMs;
    const popupDeadline = sinceMs + 14_000;
    while (pick().length === 0) {
      const now = Date.now();
      const withinInitial = now < startDeadline;
      const awaitingRedirectPopup = now < popupDeadline && hasUnsettledPopupsSince(sinceMs);
      if (!withinInitial && !awaitingRedirectPopup) break;
      await delay(120);
    }
  }
  const matched = pick();
  if (!matched.length) return [];

  // Allow brief window for multi-file batch download triggers, then await completion
  await delay(250);
  const allMatched = pick();
  const pendingPromises = allMatched
    .filter((d) => d.record.state === "progressing")
    .map((d) => d.donePromise);

  if (pendingPromises.length > 0) {
    await Promise.race([Promise.allSettled(pendingPromises), delay(maxFinishMs)]);
  }
  return pick().map((d) => ({ ...d.record }));
}

function formatDownloadsBlock(records: BrowserDownloadRecord[]): string {
  if (!records.length) return "";
  const lines = records.map((r) => {
    const size = formatBytes(r.totalBytes || r.receivedBytes);
    const mime = r.mimeType ? `, ${r.mimeType}` : "";
    const statusLabel =
      r.state === "completed" ? "已完成" : r.state === "progressing" ? "下载中" : `状态:${r.state}`;
    return `- ${r.fileName} (${statusLabel}, ${size}${mime})\n  路径: ${r.savePath}`;
  });
  return [
    "## 已自动下载的附件",
    ...lines,
    '提示：可直接调用 Read({ path: "<上面路径>" }) 打开读取该附件（支持图片视觉识别，以及日志/文本/JSON/CSV/XML/PDF/DOCX/XLSX/ZIP 解析）。',
  ].join("\n");
}

function waitForNavigationSettle(wc: WebContents, timeoutMs = 12_000): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wc.removeListener("did-stop-loading", onDone);
      wc.removeListener("did-fail-load", onDone);
      resolve();
    };
    const onDone = () => {
      setTimeout(finish, 450);
    };
    const timer = setTimeout(finish, timeoutMs);
    wc.once("did-stop-loading", onDone);
    wc.once("did-fail-load", onDone);
  });
}

/**
 * Wait smartly after a click/type for SPA hydration or navigation to settle,
 * finishing quickly when the DOM becomes quiescent instead of wasting fixed waits.
 */
async function waitForPageSettle(wc: WebContents, prevUrl: string, maxWaitMs = 3200): Promise<void> {
  await delay(250);
  if (wc.isLoadingMainFrame()) {
    await waitForNavigationSettle(wc, Math.max(8000, maxWaitMs));
    return;
  }
  const nowUrl = wc.getURL();
  if (nowUrl !== prevUrl) {
    await delay(550);
    return;
  }
  try {
    await wc.executeJavaScript(
      `new Promise((resolve) => {
        let quietTimer = null;
        let sawMutation = false;
        const done = () => {
          observer.disconnect();
          clearTimeout(hardTimer);
          if (quietTimer) clearTimeout(quietTimer);
          resolve(true);
        };
        const observer = new MutationObserver(() => {
          sawMutation = true;
          if (quietTimer) clearTimeout(quietTimer);
          quietTimer = setTimeout(done, 350);
        });
        if (document.body) {
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        }
        const hardTimer = setTimeout(done, ${maxWaitMs});
        quietTimer = setTimeout(() => { if (!sawMutation) done(); }, 450);
      })`,
      true,
    );
  } catch {
    await delay(450);
  }
}

/**
 * Shared JS helper preamble injected into live Chromium frames:
 * traverses document and open Shadow DOM roots (cross-origin & same-origin iframes are
 * iterated from the Electron main process via WebContents.mainFrame.framesInSubtree).
 */
const DOM_HELPERS_JS = `
  function collectRoots(startDoc) {
    const roots = [];
    const seen = new Set();
    function visit(root, doc) {
      if (!root || seen.has(root)) return;
      seen.add(root);
      roots.push({ root, doc });
      let all = [];
      try { all = Array.from(root.querySelectorAll("*")); } catch {}
      for (const el of all) {
        if (el.shadowRoot) visit(el.shadowRoot, doc);
      }
    }
    visit(startDoc, startDoc);
    return roots;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const win = el.ownerDocument?.defaultView || window;
    const style = win.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return (rect.width > 0 && rect.height > 0) || el.offsetParent !== null;
  }

  function clean(s) {
    return String(s || "").replace(/\\u00a0/g, " ").replace(/[ \\t]+/g, " ").replace(/\\n{3,}/g, "\\n\\n").trim();
  }

  function isInChromeArea(el) {
    return Boolean(el.closest && el.closest("nav, header, footer, aside, [role='navigation'], [role='banner'], [role='contentinfo']"));
  }

  function rowSnippetFor(el) {
    const row = el.closest && el.closest("tr, [role='row'], li, article, .ant-table-row, .el-table__row, .ms-List-cell");
    if (!row || row === el) return "";
    const txt = clean(row.innerText).replace(/\\n+/g, " | ");
    return txt.length > 260 ? txt.slice(0, 257) + "…" : txt;
  }

  function labelFor(doc, el) {
    if (el.id) {
      try {
        const lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl) return clean(lbl.innerText);
      } catch {}
    }
    const parentLabel = el.closest && el.closest("label");
    if (parentLabel) return clean(parentLabel.innerText);
    const aria = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name");
    if (aria) return clean(aria);
    const prev = el.previousElementSibling;
    if (prev && prev.innerText && prev.innerText.length < 60) return clean(prev.innerText);
    return "";
  }

  function isClickableEl(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "a" || tag === "button" || tag === "input" || tag === "textarea" || tag === "select") return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (role === "button" || role === "link" || role === "tab" || role === "menuitem" || role === "option" || role === "checkbox") {
      return true;
    }
    if (el.hasAttribute("onclick") || el.tabIndex >= 0) return true;
    try {
      const win = el.ownerDocument?.defaultView || window;
      const cur = win.getComputedStyle(el).cursor;
      if (cur === "pointer") return true;
    } catch {}
    return false;
  }

  function resolveClickTarget(el) {
    if (!el) return null;
    const tag = el.tagName.toLowerCase();
    if (tag === "tr" || tag === "td" || tag === "th" || el.getAttribute("role") === "row" || el.getAttribute("role") === "gridcell") {
      const inner = el.querySelector("a, button, [role='link'], [role='button']");
      if (inner && isVisible(inner)) return inner;
    }
    if (isClickableEl(el)) return el;
    const anc = el.closest && el.closest("a, button, [role='link'], [role='button'], [role='tab'], [role='menuitem'], [role='row'], td, tr");
    return anc && isVisible(anc) ? anc : el;
  }

  function flashHighlight(el) {
    try {
      const prev = el.style.outline;
      const prevOff = el.style.outlineOffset;
      el.style.outline = "2px solid #2ee6a6";
      el.style.outlineOffset = "2px";
      setTimeout(() => {
        el.style.outline = prev;
        el.style.outlineOffset = prevOff;
      }, 650);
    } catch {}
  }
`;

interface DomScanCandidate extends FuzzyCandidate {
  ref: string;
  tag: string;
  href?: string;
}

interface FrameReadoutData {
  url: string;
  title: string;
  contentType?: string;
  hasPasswordInput?: boolean;
  canScrollMore?: boolean;
  searchInputs?: string[];
  formFields?: string[];
  tables?: string[];
  text?: string;
  interactive?: string[];
  candidates?: DomScanCandidate[];
  images?: string[];
  nextRef: number;
}

interface PageReadoutData {
  url: string;
  title: string;
  hasPasswordInput?: boolean;
  canScrollMore?: boolean;
  searchInputs?: string[];
  formFields?: string[];
  tables?: string[];
  text?: string;
  interactive?: string[];
  candidates?: DomScanCandidate[];
  images?: string[];
  savedInlineImagePath?: string;
}

function buildReadFrameScript(startRef: number, frameLabel: string, maxInteractive: number): string {
  return `((startRef, frameLabel, MAX_INTERACTIVE) => {
  ${DOM_HELPERS_JS}
  const MAX_FIELDS = 50;

  function tableToMarkdown(table) {
    const rows = Array.from(table.querySelectorAll("tr")).filter(isVisible);
    if (!rows.length) return "";
    const matrix = [];
    for (const row of rows.slice(0, 60)) {
      const cells = Array.from(row.children)
        .filter((c) => (c.tagName === "TD" || c.tagName === "TH") && isVisible(c))
        .map((c) => {
          const refEl = c.hasAttribute("data-wanwu-ref") ? c : c.querySelector("[data-wanwu-ref]");
          const ref = refEl ? refEl.getAttribute("data-wanwu-ref") : "";
          const txt = clean(c.innerText).replace(/\\|/g, "\\\\|").replace(/\\n+/g, " / ").slice(0, 180);
          return ref && txt ? "[" + ref + "] " + txt : txt;
        });
      if (cells.some(Boolean)) matrix.push(cells);
    }
    if (!matrix.length) return "";
    const cols = Math.max(...matrix.map((r) => r.length));
    const norm = matrix.map((r) => [...r, ...Array(Math.max(0, cols - r.length)).fill("")]);
    const head = "| " + norm[0].join(" | ") + " |";
    const sep = "| " + norm[0].map(() => "---").join(" | ") + " |";
    const body = norm.slice(1).map((r) => "| " + r.join(" | ") + " |");
    return [head, sep, ...body].join("\\n");
  }

  const roots = collectRoots(document);
  let refCounter = startRef;
  const searchInputs = [];
  const formFields = [];
  const tables = [];
  const textParts = [];
  const rawInteractive = [];
  const candidates = [];
  const images = [];
  let hasPasswordInput = false;

  for (const { root } of roots) {
    try {
      root.querySelectorAll("[data-wanwu-ref]").forEach((el) => el.removeAttribute("data-wanwu-ref"));
    } catch {}
  }

  // Pass 1: Assign refs prioritizing search inputs & main content first
  const allCtrlEntries = [];
  for (const { root, doc } of roots) {
    if (root.querySelector && root.querySelector('input[type="password"]')) {
      const pw = root.querySelector('input[type="password"]');
      if (pw && isVisible(pw)) hasPasswordInput = true;
    }

    const els = Array.from(
      root.querySelectorAll(
        "a, button, input:not([type='hidden']), textarea, select, [role='button'], [role='link'], [role='tab'], [role='menuitem'], [role='searchbox'], [role='gridcell'], td, [onclick]"
      )
    );
    const seenEl = new Set();
    for (const el of els) {
      if (seenEl.has(el) || !isVisible(el)) continue;
      seenEl.add(el);
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "hidden") continue;

      if (tag === "td" || el.getAttribute("role") === "gridcell") {
        if (el.querySelector("a, button, [role='link'], [role='button']")) continue;
        if (!isClickableEl(el)) continue;
      }

      const label = clean(
        el.innerText ||
          el.getAttribute("aria-label") ||
          el.getAttribute("title") ||
          el.getAttribute("placeholder") ||
          el.getAttribute("value") ||
          labelFor(doc, el) ||
          el.getAttribute("name") ||
          ""
      ).slice(0, 120);
      const isInput = tag === "input" || tag === "textarea" || tag === "select" || el.getAttribute("role") === "searchbox";
      if (!label && !isInput) continue;

      const inMain = !isInChromeArea(el);
      const isSearch =
        isInput &&
        (type === "search" ||
          el.getAttribute("role") === "searchbox" ||
          /search|搜|查|filter|筛选|关键字|关键词|工单|案例|case|ticket|sr/i.test(
            label + " " + (el.getAttribute("placeholder") || "") + " " + (el.getAttribute("name") || "") + " " + (el.id || "")
          ));

      allCtrlEntries.push({ el, doc, tag, type, label, inMain, isSearch, isInput });
    }
  }

  allCtrlEntries.sort((a, b) => {
    if (a.isSearch !== b.isSearch) return a.isSearch ? -1 : 1;
    if (a.inMain !== b.inMain) return a.inMain ? -1 : 1;
    return 0;
  });

  for (const item of allCtrlEntries) {
    if (rawInteractive.length >= MAX_INTERACTIVE) break;
    const ref = "e" + (++refCounter);
    item.el.setAttribute("data-wanwu-ref", ref);
    const href = item.tag === "a" ? (item.el.getAttribute("href") || "").slice(0, 100) : "";
    const rowCtx = item.inMain ? rowSnippetFor(item.el) : "";
    const valPreview = item.isInput && item.type !== "password" ? clean(item.el.value || "").slice(0, 60) : "";
    const frameTag = frameLabel ? "[" + frameLabel + "] " : "";

    const line =
      "[" + ref + "] " + frameTag +
      item.tag + (item.type ? "(" + item.type + ")" : "") +
      (item.label ? ' "' + item.label + '"' : "") +
      (valPreview ? ' val="' + valPreview + '"' : "") +
      (href && href !== "#" && !href.startsWith("javascript:") ? " -> " + href : "") +
      (rowCtx && rowCtx.length > item.label.length + 6 ? " | 行: " + rowCtx.slice(0, 140) : "");

    rawInteractive.push(line);
    if (item.isSearch) searchInputs.push(line);

    candidates.push({
      id: ref,
      ref,
      tag: item.tag,
      text: item.label || valPreview || href,
      rowText: rowCtx || undefined,
      href: href || undefined,
      isInteractive: true,
      inMain: item.inMain,
    });
  }

  // Pass 2: Extract form fields, tables (with inline [eN] refs), visible content images, and body text
  for (const { root, doc } of roots) {
    const fieldEls = Array.from(root.querySelectorAll("input, textarea, select, [contenteditable='true']"));
    for (const el of fieldEls) {
      if (formFields.length >= MAX_FIELDS) break;
      if (!isVisible(el)) continue;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "hidden" || type === "password" || type === "submit" || type === "button") continue;
      const lbl = labelFor(doc, el) || el.getAttribute("name") || el.id || tag;
      let val = "";
      if (tag === "select") {
        const opt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
        val = opt ? clean(opt.text) : String(el.value || "");
      } else if (type === "checkbox" || type === "radio") {
        val = el.checked ? "checked" : "unchecked";
      } else if (el.isContentEditable) {
        val = clean(el.innerText);
      } else {
        val = clean(el.value);
      }
      if (val) {
        const ref = el.getAttribute("data-wanwu-ref");
        formFields.push((ref ? "[" + ref + "] " : "") + (frameLabel ? "[" + frameLabel + "] " : "") + lbl + ": " + val.slice(0, 600));
      }
    }

    const tableEls = Array.from(root.querySelectorAll("table")).filter((t) => isVisible(t) && !t.querySelector("table"));
    for (const t of tableEls.slice(0, 6)) {
      const md = tableToMarkdown(t);
      if (md && md.length > 20) tables.push(md);
    }

    const imgEls = Array.from(root.querySelectorAll("img"));
    for (const img of imgEls) {
      if (images.length >= 8) break;
      if (!isVisible(img)) continue;
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w < 120 || h < 80) continue;
      const alt = clean(img.getAttribute("alt") || img.getAttribute("title") || "");
      const src = (img.currentSrc || img.getAttribute("src") || "").slice(0, 140);
      images.push((alt ? alt + " " : "") + "(" + w + "x" + h + ")" + (src && !src.startsWith("data:") ? " " + src : ""));
    }

    if (root === doc && doc.body) {
      const mainContainer = doc.querySelector("main, [role='main'], .main-content, #main");
      const primaryText = mainContainer && isVisible(mainContainer) ? clean(mainContainer.innerText) : "";
      const bodyText = primaryText.length >= 120 ? primaryText : clean(doc.body.innerText);
      if (bodyText) {
        textParts.push((frameLabel ? "--- " + frameLabel + " ---\\n" : "") + bodyText);
      }
    }
  }

  const maxText = tables.length ? 6500 : 10500;
  const canScrollMore = (document.documentElement?.scrollHeight || 0) > window.innerHeight + window.scrollY + 80;

  return {
    url: location.href,
    title: document.title || "",
    contentType: document.contentType || "",
    hasPasswordInput,
    canScrollMore,
    searchInputs: searchInputs.slice(0, 6),
    formFields,
    tables: tables.slice(0, 5),
    text: textParts.join("\\n\\n").slice(0, maxText),
    interactive: rawInteractive,
    candidates,
    images,
    nextRef: refCounter,
  };
})(${JSON.stringify(startRef)}, ${JSON.stringify(frameLabel)}, ${JSON.stringify(maxInteractive)})`;
}

/** Deep DOM fuzzy candidate scanner (runs inside each live frame across Shadow DOM, modals, drawers, and tables). */
function buildDeepScanFrameScript(startIdx: number, frameLabel: string): string {
  return `((startIdx, frameLabel) => {
    ${DOM_HELPERS_JS}
    const roots = collectRoots(document);
    const items = [];
    const searchInputs = [];
    const seen = new Set();
    let idx = startIdx;

    for (const { root, doc } of roots) {
      try {
        root.querySelectorAll("[data-wanwu-match]").forEach((el) => el.removeAttribute("data-wanwu-match"));
      } catch {}

      for (const inp of Array.from(root.querySelectorAll("input:not([type='hidden']), [role='searchbox']"))) {
        if (!isVisible(inp)) continue;
        const type = (inp.getAttribute("type") || "").toLowerCase();
        if (type === "password" || type === "checkbox" || type === "radio" || type === "submit" || type === "button") continue;
        const lbl = labelFor(doc, inp) || inp.getAttribute("placeholder") || inp.getAttribute("name") || "";
        if (type === "search" || inp.getAttribute("role") === "searchbox" || /search|搜|查|filter|筛选|工单|案例|case|ticket|sr/i.test(lbl + " " + (inp.id || ""))) {
          const ref = inp.getAttribute("data-wanwu-ref") || ("s" + (searchInputs.length + 1));
          inp.setAttribute("data-wanwu-ref", ref);
          searchInputs.push("[" + ref + '] input "' + (lbl || "搜索框") + '"');
        }
      }

      const nodes = Array.from(
        root.querySelectorAll(
          "a, button, [role='link'], [role='button'], [role='tab'], [role='menuitem'], td, th, [role='gridcell'], tr, [role='row'], li, h1, h2, h3, h4, label, p, span, div, [title], [aria-label]"
        )
      );

      for (const el of nodes) {
        if (seen.has(el) || !isVisible(el)) continue;
        const tag = el.tagName.toLowerCase();
        if ((tag === "div" || tag === "span" || tag === "p") && el.children.length > 3 && !isClickableEl(el)) continue;
        const rawText = clean(
          el.innerText ||
            el.getAttribute("aria-label") ||
            el.getAttribute("title") ||
            el.getAttribute("value") ||
            ""
        );
        if (!rawText || rawText.length > 320) continue;

        if (tag === "div" || tag === "span" || tag === "td") {
          const innerClick = el.querySelector("a, button, [role='link'], [role='button']");
          if (innerClick && clean(innerClick.innerText) === rawText) continue;
        }

        seen.add(el);
        const mid = "m" + (++idx);
        el.setAttribute("data-wanwu-match", mid);
        const rowText = rowSnippetFor(el);
        const href = tag === "a" ? (el.getAttribute("href") || "").slice(0, 120) : "";

        items.push({
          id: mid,
          ref: mid,
          tag,
          text: rawText.slice(0, 200),
          rowText: rowText && rowText !== rawText ? (frameLabel ? "[" + frameLabel + "] " + rowText : rowText) : undefined,
          href: href || undefined,
          isInteractive: isClickableEl(el) || Boolean(resolveClickTarget(el) && isClickableEl(resolveClickTarget(el))),
          inMain: !isInChromeArea(el),
        });
      }
    }

    const canScrollMore = (document.documentElement?.scrollHeight || 0) > window.innerHeight + window.scrollY + 80;
    return {
      url: location.href,
      title: document.title || "",
      canScrollMore,
      searchInputs: searchInputs.slice(0, 5),
      items,
      nextIdx: idx,
    };
  })(${JSON.stringify(startIdx)}, ${JSON.stringify(frameLabel)})`;
}

async function saveInlineImageDocument(wc: WebContents, mimeType: string): Promise<string | undefined> {
  try {
    const dir = getBrowserDownloadsDir();
    const urlPath = (() => {
      try {
        return path.basename(new URL(wc.getURL()).pathname) || "inline-image";
      } catch {
        return "inline-image";
      }
    })();
    const savePath = allocateUniqueDownloadPath(dir, urlPath, mimeType);
    const dataUrl = (await wc.executeJavaScript(
      `(async () => {
        try {
          const res = await fetch(location.href, { credentials: "include" });
          const blob = await res.blob();
          return await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : "");
            reader.readAsDataURL(blob);
          });
        } catch {
          return "";
        }
      })()`,
      true,
    )) as string;
    const match = typeof dataUrl === "string" ? dataUrl.match(/^data:[^;]+;base64,(.+)$/) : null;
    if (match?.[1]) {
      await fs.writeFile(savePath, Buffer.from(match[1], "base64"));
      return savePath;
    }
    const img = await wc.capturePage();
    await fs.writeFile(savePath, img.toPNG());
    return savePath;
  } catch {
    return undefined;
  }
}

function formatPageReadout(data: PageReadoutData, filterQuery?: string): string {
  const sections: string[] = [
    `URL: ${data.url}`,
    `Title: ${data.title || "(无标题)"}`,
  ];
  if (data.savedInlineImagePath) {
    sections.push(
      `[图片页面已自动保存] ${data.savedInlineImagePath}\n请直接调用 Read({ path: "${data.savedInlineImagePath}" }) 查看并分析该图片内容。`,
    );
  }
  if (data.hasPasswordInput) {
    sections.push(
      "[提示] 当前页面检测到登录/密码输入框。如需人工登录或扫码/验证码，请暂停并告知用户在内置浏览器面板中完成登录后继续。",
    );
  }
  if (filterQuery?.trim() && data.candidates?.length) {
    const matched = rankBrowserCandidates(filterQuery, data.candidates, 8);
    if (matched.length) {
      sections.push(
        `## 关键词 "${filterQuery}" 模糊匹配结果（可直接用 target="eN" 或 target="${filterQuery}" 点击）\n` +
          matched
            .map(
              (m) =>
                `- [${m.candidate.ref}] (${m.reason}) ${m.candidate.text}` +
                (m.candidate.rowText ? ` | 行: ${m.candidate.rowText}` : ""),
            )
            .join("\n"),
      );
    } else {
      sections.push(
        `## 关键词 "${filterQuery}" 未在当前可见交互元素中直接命中` +
          (data.searchInputs?.length ? `\n可用搜索框：${data.searchInputs.join("；")}` : ""),
      );
    }
  }
  if (data.searchInputs?.length) {
    sections.push(`## 页面搜索框（可用 type + pressEnter=true 一键搜索）\n${data.searchInputs.map((s) => `- ${s}`).join("\n")}`);
  }
  if (data.formFields?.length) {
    sections.push(`## 页面表单/字段值\n${data.formFields.map((f) => `- ${f}`).join("\n")}`);
  }
  if (data.tables?.length) {
    sections.push(`## 页面表格\n${data.tables.join("\n\n")}`);
  }
  if (data.text) {
    sections.push(`## 页面可见内容\n${data.text}`);
  }
  if (data.images?.length) {
    sections.push(`## 页面可见图片\n${data.images.map((i) => `- ${i}`).join("\n")}`);
  }
  if (data.interactive?.length) {
    sections.push(
      `## 可交互元素（优先主内容区，含跨域 iframe；支持用 target="e1" 或模糊关键词如 "5329" / "TOOLKIT" / "获取附件" 直接点击）\n${data.interactive.slice(0, 90).join("\n")}`,
    );
  }
  if (data.canScrollMore) {
    sections.push("[页面底部还有更多内容，可调用 scroll(direction='down') 加载]");
  }
  return sections.join("\n\n");
}

async function readCurrentPage(wc: WebContents, filterQuery?: string): Promise<HostBrowserResult> {
  const url = wc.getURL();
  if (!url || url === "about:blank") {
    return {
      ok: true,
      text: "当前内置浏览器尚未打开网页（about:blank）。请让用户在内置浏览器地址栏输入目标网址并登录，或由你调用 Browser({ action: 'navigate', url: 'https://...' }) 打开目标页面。",
    };
  }

  const frames = getAllLiveFrames(wc);
  let refCursor = 0;
  let mainTitle = "";
  let mainUrl = url;
  let mainContentType = "";
  let hasPasswordInput = false;
  let canScrollMore = false;
  const searchInputs: string[] = [];
  const formFields: string[] = [];
  const tables: string[] = [];
  const textParts: string[] = [];
  const interactive: string[] = [];
  const candidates: DomScanCandidate[] = [];
  const images: string[] = [];

  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const isMain = i === 0;
    const frameLabel = isMain ? "" : `iframe#${i}`;
    const budget = isMain ? 100 : 30;
    try {
      const part = (await frame.executeJavaScript(buildReadFrameScript(refCursor, frameLabel, budget), true)) as FrameReadoutData;
      refCursor = part.nextRef;
      if (isMain) {
        mainTitle = part.title || "";
        mainUrl = part.url || url;
        mainContentType = part.contentType || "";
        canScrollMore = Boolean(part.canScrollMore);
      }
      if (part.hasPasswordInput) hasPasswordInput = true;
      if (part.searchInputs?.length) searchInputs.push(...part.searchInputs);
      if (part.formFields?.length) formFields.push(...part.formFields);
      if (part.tables?.length) tables.push(...part.tables);
      if (part.text) textParts.push(part.text);
      if (part.interactive?.length) interactive.push(...part.interactive);
      if (part.candidates?.length) candidates.push(...part.candidates);
      if (part.images?.length) images.push(...part.images);
    } catch {
      /* frame may have navigated or detached mid-scan */
    }
  }

  let savedInlineImagePath: string | undefined;
  if (mainContentType.toLowerCase().startsWith("image/")) {
    savedInlineImagePath = await saveInlineImageDocument(wc, mainContentType);
  }

  const combinedText = textParts.join("\n\n").slice(0, tables.length ? 7500 : 11500);
  const aggregated: PageReadoutData = {
    url: mainUrl,
    title: mainTitle,
    hasPasswordInput,
    canScrollMore,
    searchInputs: searchInputs.slice(0, 8),
    formFields: formFields.slice(0, 60),
    tables: tables.slice(0, 6),
    text: combinedText,
    interactive: interactive.slice(0, 120),
    candidates,
    images: images.slice(0, 8),
    savedInlineImagePath,
  };
  const pageTicket =
    extractTicketNumber(mainUrl) ??
    extractTicketNumber(mainTitle) ??
    extractUnambiguousTicketNumber(combinedText);
  if (pageTicket) reportDetectedTicket(pageTicket);
  return { ok: true, text: formatPageReadout(aggregated, filterQuery) };
}

async function clickByAttr(
  wc: WebContents,
  attrName: "data-wanwu-ref" | "data-wanwu-match",
  attrValue: string,
  doubleClick = false,
): Promise<{ ok: boolean; label?: string; reason?: string }> {
  const script = `((attrName, attrValue, doubleClick) => {
    ${DOM_HELPERS_JS}
    const roots = collectRoots(document);
    let rawEl = null;
    for (const { root } of roots) {
      rawEl = root.querySelector('[' + attrName + '="' + attrValue + '"]');
      if (rawEl) break;
    }
    if (!rawEl) return { ok: false, notFound: true };
    const el = resolveClickTarget(rawEl) || rawEl;
    el.scrollIntoView({ block: "center", behavior: "instant" });
    flashHighlight(el);
    if (typeof el.focus === "function") el.focus();
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
    el.click();
    if (doubleClick) {
      el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    }
    return { ok: true, label: clean(el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || el.tagName).slice(0, 100) };
  })(${JSON.stringify(attrName)}, ${JSON.stringify(attrValue)}, ${JSON.stringify(doubleClick)})`;

  for (const frame of getAllLiveFrames(wc)) {
    try {
      const res = (await frame.executeJavaScript(script, true)) as {
        ok: boolean;
        notFound?: boolean;
        label?: string;
        reason?: string;
      };
      if (res?.ok) return res;
    } catch {
      /* ignore detached frame */
    }
  }
  return { ok: false, reason: `元素已失效或不在当前页面：${attrValue}` };
}

async function runDeepFind(
  wc: WebContents,
  query: string,
): Promise<{
  url: string;
  title: string;
  canScrollMore: boolean;
  searchInputs: string[];
  matches: ReturnType<typeof rankBrowserCandidates<DomScanCandidate>>;
}> {
  const frames = getAllLiveFrames(wc);
  let idxCursor = 0;
  let mainUrl = wc.getURL();
  let mainTitle = "";
  let canScrollMore = false;
  const searchInputs: string[] = [];
  const allItems: DomScanCandidate[] = [];

  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const frameLabel = i === 0 ? "" : `iframe#${i}`;
    try {
      const scan = (await frame.executeJavaScript(buildDeepScanFrameScript(idxCursor, frameLabel), true)) as {
        url: string;
        title: string;
        canScrollMore: boolean;
        searchInputs: string[];
        items: DomScanCandidate[];
        nextIdx: number;
      };
      idxCursor = scan.nextIdx;
      if (i === 0) {
        mainUrl = scan.url || mainUrl;
        mainTitle = scan.title || "";
        canScrollMore = Boolean(scan.canScrollMore);
      }
      if (scan.searchInputs?.length) searchInputs.push(...scan.searchInputs);
      if (scan.items?.length) allItems.push(...scan.items);
    } catch {
      /* ignore inaccessible or navigated frame */
    }
  }

  const matches = rankBrowserCandidates(query, allItems, 10);
  if (matches.length) {
    const idList = matches.map((m) => m.candidate.id);
    const promoteScript = `((ids) => {
      ${DOM_HELPERS_JS}
      const roots = collectRoots(document);
      ids.forEach((mid, i) => {
        for (const { root } of roots) {
          const el = root.querySelector('[data-wanwu-match="' + mid + '"]');
          if (el) {
            el.setAttribute("data-wanwu-ref", "m" + (i + 1));
            if (i === 0) flashHighlight(el);
            break;
          }
        }
      });
    })(${JSON.stringify(idList)})`;
    for (const frame of frames) {
      try {
        await frame.executeJavaScript(promoteScript, true);
      } catch {
        /* ignore */
      }
    }
  }

  return {
    url: mainUrl,
    title: mainTitle,
    canScrollMore,
    searchInputs: searchInputs.slice(0, 6),
    matches,
  };
}

export async function executeHostBrowserAction(
  params: HostBrowserParams,
  getWin: () => BrowserWindow | null,
): Promise<HostBrowserResult> {
  currentGetWin = getWin;
  configureBrowserSession();
  const action = (params.action || "read").toLowerCase();

  if (action === "downloads") {
    const activePending = recentDownloads
      .filter((d) => d.record.state === "progressing")
      .map((d) => d.donePromise);
    if (activePending.length) {
      await Promise.race([Promise.allSettled(activePending), delay(10_000)]);
    }
    const dir = getBrowserDownloadsDir();
    const diskFiles = await listDownloadedFilesOnDisk(dir, 20);
    const byPath = new Map<string, { fileName: string; savePath: string; info: string }>();
    for (const d of recentDownloads) {
      const r = d.record;
      const size = formatBytes(r.totalBytes || r.receivedBytes);
      const mime = r.mimeType ? `, ${r.mimeType}` : "";
      byPath.set(path.resolve(r.savePath), {
        fileName: r.fileName,
        savePath: r.savePath,
        info: `${r.state === "completed" ? "已完成" : r.state}, ${size}${mime}`,
      });
    }
    for (const f of diskFiles) {
      const key = path.resolve(f.savePath);
      if (!byPath.has(key)) {
        const ts = new Date(f.mtimeMs).toLocaleString("zh-CN", { hour12: false });
        byPath.set(key, {
          fileName: f.fileName,
          savePath: f.savePath,
          info: `${formatBytes(f.sizeBytes)}, ${ts}`,
        });
      }
    }
    const entries = [...byPath.values()].slice(0, 20);
    if (!entries.length) {
      return {
        ok: true,
        text: `浏览器附件下载目录为空（${dir}）。如需获取工单附件，请先在页面点击 TOOLKIT → 获取附件（或对应下载按钮）。`,
      };
    }
    return {
      ok: true,
      text: [
        `浏览器已下载附件（目录：${dir}，按最新排序）：`,
        ...entries.map((e, i) => `${i + 1}. ${e.fileName} (${e.info})\n   路径: ${e.savePath}`),
        "",
        '提示：请调用 Read({ path: "<上面路径>" }) 打开读取图片或文件内容。',
      ].join("\n"),
    };
  }

  if (action === "navigate") {
    const valid = validateBrowserUrl(String(params.url ?? ""));
    if (!valid.ok) return { ok: false, text: valid.reason };
    const hadActive = Boolean(getActiveWebContents());
    const wc = await ensureActiveWebContents(getWin, valid.url);
    if (!wc) {
      return { ok: false, text: "无法启动内置浏览器面板，请先点击顶部「浏览器」按钮打开面板后重试。" };
    }
    const startedAt = Date.now() - 50;
    const currentUrl = wc.getURL();
    const alreadyNavigating = !hadActive && (currentUrl === valid.url || wc.isLoadingMainFrame());
    const waitNav = waitForNavigationSettle(wc, 14_000);
    if (!alreadyNavigating) {
      await wc.loadURL(valid.url).catch(() => undefined);
    }
    await waitNav;
    await delay(300);
    const downloads = await waitForDownloadsSince(startedAt, 300, 20_000);
    const snap = await readCurrentPage(wc, params.query);
    const dlBlock = formatDownloadsBlock(downloads);
    return { ok: snap.ok, text: dlBlock ? `${dlBlock}\n\n${snap.text}` : snap.text };
  }

  const wc = await ensureActiveWebContents(getWin);
  if (!wc) {
    return { ok: false, text: "内置浏览器尚未打开，请先点击顶部「浏览器」按钮并打开目标网页。" };
  }

  if (action === "tabs") {
    return { ok: true, text: formatTabsSummary() };
  }

  if (action === "new_tab") {
    const rawUrl = String(params.url ?? "").trim();
    let targetUrl = "";
    if (rawUrl) {
      const valid = validateBrowserUrl(rawUrl);
      if (!valid.ok) return { ok: false, text: valid.reason };
      targetUrl = valid.url;
    }
    const prevTabId = syncedActiveTabId;
    const prevWcId = activeWebContentsId;
    if (!sendTabCommand({ action: "open", url: targetUrl, activate: true })) {
      return { ok: false, text: "无法向内置浏览器发送新建标签页指令" };
    }
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      await delay(120);
      if (
        (syncedActiveTabId && syncedActiveTabId !== prevTabId && activeWebContentsId != null) ||
        (activeWebContentsId != null && activeWebContentsId !== prevWcId)
      ) {
        break;
      }
    }
    const nextWc = getActiveWebContents();
    if (!nextWc) {
      return { ok: true, text: `已新建标签页。\n\n${formatTabsSummary()}` };
    }
    if (targetUrl) {
      if (nextWc.isLoadingMainFrame() || nextWc.getURL() === "about:blank") {
        await waitForNavigationSettle(nextWc, 12_000);
        await delay(300);
      }
      const snap = await readCurrentPage(nextWc, params.query);
      return { ok: snap.ok, text: `已在新标签页打开 ${targetUrl}\n\n${snap.text}` };
    }
    return { ok: true, text: `已新建空白标签页。\n\n${formatTabsSummary()}` };
  }

  if (action === "switch_tab") {
    const needle = String(params.target ?? params.query ?? params.text ?? "").trim();
    if (!needle) {
      return { ok: false, text: `switch_tab 需要提供 target（标签页序号如 '1'/'2' 或标题/网址关键词）。\n\n${formatTabsSummary()}` };
    }
    const hit = matchSyncedTab(needle);
    if (!hit) {
      return { ok: false, text: `未找到与 "${needle}" 匹配的标签页。\n\n${formatTabsSummary()}` };
    }
    sendTabCommand({ action: "switch", tabId: hit.id });
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      if (syncedActiveTabId === hit.id) break;
      await delay(80);
    }
    const switchedWc = getActiveWebContents();
    if (!switchedWc) {
      return { ok: true, text: `已切换到标签页：${hit.title || hit.url || "新标签页"}` };
    }
    const snap = await readCurrentPage(switchedWc, params.query);
    return { ok: snap.ok, text: `已切换到标签页「${hit.title || hit.url || "新标签页"}」\n\n${snap.text}` };
  }

  if (action === "close_tab") {
    const needle = String(params.target ?? params.query ?? params.text ?? "").trim();
    const targetTab = needle ? matchSyncedTab(needle) : syncedTabs.find((t) => t.id === syncedActiveTabId);
    if (!targetTab) {
      return { ok: false, text: `未找到可关闭的标签页${needle ? `：${needle}` : ""}。\n\n${formatTabsSummary()}` };
    }
    sendTabCommand({ action: "close", tabId: targetTab.id });
    await delay(250);
    return { ok: true, text: `已关闭标签页「${targetTab.title || targetTab.url || "新标签页"}」。\n\n${formatTabsSummary()}` };
  }

  if (action === "read" || action === "snapshot") {
    return readCurrentPage(wc, params.query);
  }

  if (action === "find") {
    const q = String(params.query ?? params.target ?? params.text ?? "").trim();
    if (!q) return { ok: false, text: "find 需要提供 query（如工单尾号 '5329'、'TOOLKIT' 或 '获取附件'）" };
    const found = await runDeepFind(wc, q);
    if (!found.matches.length) {
      const hints = [
        `当前页面（${found.title || found.url}）未匹配到 "${q}"。`,
        ...(found.searchInputs.length
          ? [`建议直接用页面搜索框查找（一次完成）：${found.searchInputs.join("；")}，例如 Browser({ action: "type", target: "搜索框", text: "${q}", pressEnter: true })。`]
          : []),
        ...(found.canScrollMore ? ["当前页面还可向下滚动，也可以先尝试 scroll(direction='down')。"] : []),
      ];
      return { ok: true, text: hints.join("\n") };
    }
    const lines = [
      `在当前页面找到 ${found.matches.length} 条与 "${q}" 匹配的元素（可直接用 target="m1" 点击）：`,
      "",
      ...found.matches.map((m, idx) => {
        const tag = `[m${idx + 1}]`;
        const rowPart = m.candidate.rowText ? `\n    行内容: ${m.candidate.rowText}` : "";
        return `${tag} (${m.reason}, ${m.candidate.tag}${m.candidate.isInteractive ? ", 可点击" : ""}) ${m.candidate.text}${rowPart}`;
      }),
    ];
    return { ok: true, text: lines.join("\n") };
  }

  if (action === "click") {
    const target = String(params.target ?? params.query ?? params.text ?? "").trim();
    const selector = String(params.selector ?? "").trim();
    const dbl = params.doubleClick === true;
    if (!target && !selector) {
      return { ok: false, text: "click 需要提供 target（元素编号如 e1/m1、完整或部分工单号如 '5329'、或按钮文字如 'TOOLKIT'/'获取附件'）或 selector" };
    }

    const prevUrl = wc.getURL();
    const clickStartedAt = Date.now() - 50;
    const normRef = target.replace(/^\[|\]$/g, "").trim();

    const finishClick = async (header: string, labelForHint: string): Promise<HostBrowserResult> => {
      const prevTabId = syncedActiveTabId;
      const prevWcId = wc.id;
      await waitForPageSettle(wc, prevUrl);
      const waitFirst = isAttachmentTriggerText(`${target} ${labelForHint}`) ? 2800 : 550;
      const downloads = await waitForDownloadsSince(clickStartedAt, waitFirst, 25_000);
      const shownPopups = getShownPopupsSince(clickStartedAt);

      // If clicking a target="_blank" link opened a new foreground tab in BrowserPane, wait briefly
      // for the new tab's webview to become active & settle so we read the opened page seamlessly!
      let readWc = wc;
      if (lastForegroundTabOpenAt >= clickStartedAt) {
        const switchDeadline = Date.now() + 4000;
        while (Date.now() < switchDeadline) {
          const current = getActiveWebContents();
          if (current && (current.id !== prevWcId || (syncedActiveTabId && syncedActiveTabId !== prevTabId))) {
            readWc = current;
            break;
          }
          await delay(100);
        }
        if (readWc !== wc && (readWc.isLoadingMainFrame() || readWc.getURL() === "about:blank")) {
          await waitForNavigationSettle(readWc, 10_000);
          await delay(300);
        }
      } else {
        const activeNow = getActiveWebContents();
        if (activeNow) readWc = activeNow;
      }

      const snap = await readCurrentPage(readWc);
      const dlBlock = formatDownloadsBlock(downloads);
      const tabOpenedNote =
        readWc !== wc ? `[已在新标签页打开] ${readWc.getTitle() || readWc.getURL()}（原标签页已保留，可用 switch_tab 切回）` : "";
      const popupBlock = shownPopups.length
        ? shownPopups
            .map(
              (p) =>
                `[已打开新窗口] ${p.title} (${p.url})\n提示：如果是登录/验证页，请在弹出窗口中完成；如包含下载链接可直接点击，附件会自动保存到下载目录。`,
            )
            .join("\n")
        : "";
      const blocks = [header, dlBlock, tabOpenedNote, popupBlock, snap.text].filter(Boolean);
      return {
        ok: snap.ok,
        text: blocks.join("\n\n"),
      };
    };

    // 1. Direct ref click (e1 / m1 / s1)
    if (/^[ems]\d+$/i.test(normRef)) {
      const res = await clickByAttr(wc, "data-wanwu-ref", normRef.toLowerCase(), dbl);
      if (!res.ok) return { ok: false, text: res.reason || `未找到元素 ${normRef}` };
      return finishClick(`已点击 [${normRef}] ${res.label || ""}`.trim(), res.label || "");
    }

    // 2. Explicit CSS selector click
    if (selector) {
      let clickedRes: { ok: boolean; label?: string; reason?: string } = { ok: false, reason: `未找到选择器匹配元素：${selector}` };
      const script = `((selector, dbl) => {
        ${DOM_HELPERS_JS}
        const roots = collectRoots(document);
        let el = null;
        for (const { root } of roots) {
          try { el = root.querySelector(selector); } catch {}
          if (el && isVisible(el)) break;
        }
        if (!el) return { ok: false };
        const hit = resolveClickTarget(el) || el;
        hit.scrollIntoView({ block: "center", behavior: "instant" });
        flashHighlight(hit);
        hit.click();
        if (dbl) hit.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
        return { ok: true, label: clean(hit.innerText || selector).slice(0, 100) };
      })(${JSON.stringify(selector)}, ${JSON.stringify(dbl)})`;
      for (const frame of getAllLiveFrames(wc)) {
        try {
          const r = (await frame.executeJavaScript(script, true)) as { ok: boolean; label?: string };
          if (r?.ok) {
            clickedRes = r;
            break;
          }
        } catch {
          /* ignore */
        }
      }
      if (!clickedRes.ok) return { ok: false, text: clickedRes.reason || "点击失败" };
      return finishClick(`已点击 ${clickedRes.label || selector}`, clickedRes.label || selector);
    }

    // 3. Fuzzy match click across all rendered frames (main + Shadow DOM + cross-origin iframes + tables + rows)
    const found = await runDeepFind(wc, target);
    if (!found.matches.length) {
      const hints = [
        `当前页面未找到与 "${target}" 匹配的可点击元素。`,
        ...(found.searchInputs.length
          ? [`页面搜索框：${found.searchInputs.join("；")} —— 可直接调用 Browser({ action: "type", target: "搜索框", text: "${target}", pressEnter: true }) 搜索。`]
          : []),
        ...(found.canScrollMore ? ["当前页面还可向下滚动，可先 scroll(direction='down') 再试。"] : []),
      ];
      return { ok: false, text: hints.join("\n") };
    }

    const best = found.matches[0]!;
    const second = found.matches[1];
    const isAmbiguous =
      second &&
      best.score - second.score <= 2 &&
      best.candidate.text.toLowerCase() !== second.candidate.text.toLowerCase() &&
      (!best.candidate.rowText || best.candidate.rowText !== second.candidate.rowText);

    if (isAmbiguous) {
      const list = found.matches
        .slice(0, 6)
        .map(
          (m, i) =>
            `[m${i + 1}] ${m.candidate.text}${m.candidate.rowText ? ` | 行: ${m.candidate.rowText}` : ""}`,
        )
        .join("\n");
      return {
        ok: true,
        text: `找到多个与 "${target}" 近似匹配的结果，请调用 click(target="m1") 等明确编号继续：\n${list}`,
      };
    }

    const clicked = await clickByAttr(wc, "data-wanwu-match", best.candidate.id, dbl);
    if (!clicked.ok) {
      return { ok: false, text: clicked.reason || `点击 "${target}" 失败` };
    }
    const clickedTicket =
      extractTicketNumber(best.candidate.text) ??
      extractTicketNumber(clicked.label) ??
      extractUnambiguousTicketNumber(best.candidate.rowText);
    if (clickedTicket) reportDetectedTicket(clickedTicket);
    return finishClick(
      `已模糊匹配并点击 "${best.candidate.text}"（匹配方式: ${best.reason}）`,
      `${best.candidate.text} ${clicked.label || ""}`,
    );
  }

  if (action === "type") {
    const target = String(params.target ?? "").trim();
    const selector = String(params.selector ?? "").trim();
    const value = String(params.text ?? "");
    const pressEnter = params.pressEnter === true;
    if (!target && !selector) return { ok: false, text: "type 需要提供 target（元素编号/标签/“搜索框”）或 selector" };

    const prevUrl = wc.getURL();
    const script = `((target, selector, value, pressEnter) => {
      ${DOM_HELPERS_JS}
      const roots = collectRoots(document);
      const normRef = target.replace(/^\\[|\\]$/g, "").trim();
      const wantsSearch = /^(?:search|searchbox|搜索|搜索框|查找|筛选|过滤)$/i.test(normRef);
      let el = null;

      for (const { root, doc } of roots) {
        if (!el && /^[ems]\\d+$/i.test(normRef)) {
          el = root.querySelector('[data-wanwu-ref="' + normRef.toLowerCase() + '"]');
        }
        if (!el && selector) {
          try { el = root.querySelector(selector); } catch {}
        }
        if (!el && target) {
          const needle = target.toLowerCase();
          const cands = Array.from(root.querySelectorAll("input:not([type='hidden']), textarea, [contenteditable='true'], [role='searchbox']")).filter(isVisible);
          el = cands.find((c) => {
            const type = (c.getAttribute("type") || "").toLowerCase();
            if (type === "submit" || type === "button" || type === "checkbox" || type === "radio") return false;
            const hay = [
              labelFor(doc, c),
              c.getAttribute("aria-label"),
              c.getAttribute("placeholder"),
              c.getAttribute("title"),
              c.getAttribute("name"),
              c.id,
            ].filter(Boolean).join(" ").toLowerCase();
            if (wantsSearch) {
              return type === "search" || c.getAttribute("role") === "searchbox" || /search|搜|查|filter|筛选|关键字|关键词|工单|案例|case|ticket|sr/i.test(hay);
            }
            return hay.includes(needle);
          }) || null;
          if (!el && wantsSearch && cands.length === 1) el = cands[0];
        }
        if (el) break;
      }
      if (!el) return { ok: false };

      el.scrollIntoView({ block: "center", behavior: "instant" });
      flashHighlight(el);
      el.focus();
      if (el.isContentEditable) {
        el.innerText = value;
      } else {
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));

      if (pressEnter) {
        const keyInit = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
        el.dispatchEvent(new KeyboardEvent("keydown", keyInit));
        el.dispatchEvent(new KeyboardEvent("keypress", keyInit));
        el.dispatchEvent(new KeyboardEvent("keyup", keyInit));
        const form = el.closest && el.closest("form");
        if (form) {
          const submitBtn = form.querySelector("button[type='submit'], input[type='submit']");
          if (submitBtn && isVisible(submitBtn)) submitBtn.click();
          else if (typeof form.requestSubmit === "function") {
            try { form.requestSubmit(); } catch {}
          }
        }
      }
      return { ok: true, label: clean(el.getAttribute("placeholder") || el.getAttribute("aria-label") || el.name || target).slice(0, 60) };
    })(${JSON.stringify(target)}, ${JSON.stringify(selector)}, ${JSON.stringify(value)}, ${JSON.stringify(pressEnter)})`;

    let res: { ok: boolean; label?: string; reason?: string } = { ok: false, reason: `未找到输入框：${selector || target}` };
    for (const frame of getAllLiveFrames(wc)) {
      try {
        const r = (await frame.executeJavaScript(script, true)) as { ok: boolean; label?: string };
        if (r?.ok) {
          res = r;
          break;
        }
      } catch {
        /* ignore */
      }
    }
    if (!res.ok) return { ok: false, text: res.reason || "输入失败" };
    await waitForPageSettle(wc, prevUrl, pressEnter ? 3500 : 1200);
    const snap = await readCurrentPage(wc, pressEnter ? value : undefined);
    return {
      ok: snap.ok,
      text: `已在 "${res.label || target}" 输入 "${value}"${pressEnter ? " 并触发回车搜索" : ""}\n\n${snap.text}`,
    };
  }

  if (action === "scroll") {
    const dir = String(params.direction ?? "down").toLowerCase();
    const script = `((dir) => {
      const h = Math.max(420, Math.round(window.innerHeight * 0.8));
      const scrollables = Array.from(document.querySelectorAll("main, [role='main'], .ant-table-body, .el-table__body-wrapper, div"))
        .filter((el) => {
          const st = window.getComputedStyle(el);
          return (st.overflowY === "auto" || st.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 60 && el.clientHeight > 180;
        })
        .sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth);
      const targetEl = scrollables[0] || null;
      const move = (el) => {
        if (dir === "top") el.scrollTo(0, 0);
        else if (dir === "bottom") el.scrollTo(0, el.scrollHeight);
        else if (dir === "up") el.scrollBy(0, -h);
        else el.scrollBy(0, h);
      };
      if (targetEl) move(targetEl);
      if (dir === "top") window.scrollTo(0, 0);
      else if (dir === "bottom") window.scrollTo(0, document.body.scrollHeight);
      else if (dir === "up") window.scrollBy(0, -h);
      else window.scrollBy(0, h);
      return true;
    })(${JSON.stringify(dir)})`;
    for (const frame of getAllLiveFrames(wc)) {
      try {
        await frame.executeJavaScript(script, true);
      } catch {
        /* ignore detached/cross-origin frame errors */
      }
    }
    await delay(450);
    return readCurrentPage(wc, params.query);
  }

  if (action === "wait") {
    const timeoutMs = Math.min(15_000, Math.max(500, Number(params.waitMs) || 5000));
    const needle = String(params.text ?? params.query ?? "").trim();
    const selector = String(params.selector ?? "").trim();
    const waitStartedAt = Date.now() - 50;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!needle && !selector) {
        await delay(timeoutMs);
        break;
      }
      let found = false;
      for (const frame of getAllLiveFrames(wc)) {
        try {
          found = (await frame.executeJavaScript(
            `((needle, selector) => {
              if (selector && document.querySelector(selector)) return true;
              if (needle && (document.body?.innerText || "").toLowerCase().includes(needle.toLowerCase())) return true;
              return false;
            })(${JSON.stringify(needle)}, ${JSON.stringify(selector)})`,
            true,
          )) as boolean;
          if (found) break;
        } catch {
          /* ignore */
        }
      }
      if (found) break;
      await delay(300);
    }
    const downloads = await waitForDownloadsSince(waitStartedAt, 200, 15_000);
    const snap = await readCurrentPage(wc, needle || undefined);
    const dlBlock = formatDownloadsBlock(downloads);
    return { ok: snap.ok, text: dlBlock ? `${dlBlock}\n\n${snap.text}` : snap.text };
  }

  if (action === "download") {
    const startedAt = Date.now() - 50;
    const directUrl = String(params.url ?? "").trim();
    if (directUrl) {
      const decision = classifyPopupRequest({ url: directUrl });
      if (decision.kind === "deny" || decision.kind === "open-external") {
        return {
          ok: false,
          text: decision.kind === "deny" ? decision.reason : `不支持直接下载外部协议链接：${directUrl}`,
        };
      }
      wc.downloadURL(directUrl);
      const downloads = await waitForDownloadsSince(startedAt, 5000, 30_000);
      if (!downloads.length) {
        return { ok: false, text: `未能从该地址触发附件下载：${directUrl}` };
      }
      return { ok: true, text: formatDownloadsBlock(downloads) };
    }

    const target = String(params.target ?? params.query ?? params.text ?? "").trim();
    const selector = String(params.selector ?? "").trim();
    if (!target && !selector) {
      const pageUrl = wc.getURL();
      if (!/^https?:\/\//i.test(pageUrl)) {
        return { ok: false, text: "download 需要提供 url、target（链接文字/元素编号）或当前已打开的 http(s) 页面" };
      }
      wc.downloadURL(pageUrl);
      const downloads = await waitForDownloadsSince(startedAt, 4000, 30_000);
      if (!downloads.length) {
        return { ok: false, text: `未能下载当前页面：${pageUrl}` };
      }
      return { ok: true, text: formatDownloadsBlock(downloads) };
    }

    // Try extracting a direct http(s)/blob/data href from the matched element first
    let resolvedHref = "";
    const normRef = target.replace(/^\[|\]$/g, "").trim();
    const extractHrefScript = `((normRef, selector) => {
      ${DOM_HELPERS_JS}
      const roots = collectRoots(document);
      let el = null;
      for (const { root } of roots) {
        if (!el && /^[ems]\\d+$/i.test(normRef)) {
          el = root.querySelector('[data-wanwu-ref="' + normRef.toLowerCase() + '"]');
        }
        if (!el && selector) {
          try { el = root.querySelector(selector); } catch {}
        }
        if (el) break;
      }
      if (!el) return "";
      const link = el.tagName?.toLowerCase() === "a" ? el : el.closest?.("a") || el.querySelector?.("a[href]");
      const href = link?.href || "";
      return /^https?:\\/\\/|^blob:https?:\\/\\/|^data:/i.test(href) ? href : "";
    })(${JSON.stringify(normRef)}, ${JSON.stringify(selector)})`;

    if (/^[ems]\d+$/i.test(normRef) || selector) {
      for (const frame of getAllLiveFrames(wc)) {
        try {
          const href = (await frame.executeJavaScript(extractHrefScript, true)) as string;
          if (href) {
            resolvedHref = href;
            break;
          }
        } catch {
          /* ignore */
        }
      }
    } else {
      const found = await runDeepFind(wc, target);
      const best = found.matches[0];
      if (best?.candidate.href) {
        try {
          const abs = new URL(best.candidate.href, found.url).toString();
          if (/^https?:\/\//i.test(abs)) resolvedHref = abs;
        } catch {
          /* ignore */
        }
      }
    }

    if (resolvedHref) {
      const decision = classifyPopupRequest({ url: resolvedHref });
      if (decision.kind === "deny" || decision.kind === "open-external") {
        return {
          ok: false,
          text: decision.kind === "deny" ? decision.reason : `不支持直接下载外部协议链接：${resolvedHref}`,
        };
      }
      wc.downloadURL(resolvedHref);
      const downloads = await waitForDownloadsSince(startedAt, 5000, 30_000);
      if (downloads.length) {
        return { ok: true, text: formatDownloadsBlock(downloads) };
      }
    }

    // Fallback: click the element so JS/redirect-popup download flow runs natively
    return executeHostBrowserAction({ ...params, action: "click" }, getWin);
  }

  if (action === "screenshot") {
    const root = currentGetRoot();
    const img = await wc.capturePage();
    if (root && params.path) {
      const rel = String(params.path).replace(/^\/+/, "");
      const abs = resolveInsideRoot(root, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, img.toPNG());
      return { ok: true, text: `已保存页面截图：${rel}（可调用 Read({ path: "${rel}" }) 查看）` };
    }
    const savePath = allocateUniqueDownloadPath(getBrowserDownloadsDir(), "page-screenshot.png", "image/png");
    await fs.writeFile(savePath, img.toPNG());
    return { ok: true, text: `已保存页面截图：${savePath}（可调用 Read({ path: "${savePath}" }) 查看）` };
  }

  return { ok: false, text: `不支持的浏览器动作：${action}` };
}

export function registerBrowserIpc(
  getRoot: () => string | null,
  getWin: () => BrowserWindow | null,
): void {
  currentGetRoot = getRoot;
  currentGetWin = getWin;
  configureBrowserSession();

  ipcMain.handle("browser:register", (_e, id: number) => {
    activeWebContentsId = Number(id);
    return true;
  });

  ipcMain.handle("browser:unregister", (_e, id: number) => {
    if (activeWebContentsId === Number(id)) activeWebContentsId = null;
    return true;
  });

  ipcMain.handle(
    "browser:syncTabs",
    (
      _e,
      payload: {
        activeTabId: string;
        tabs: SyncedBrowserTab[];
      },
    ) => {
      syncedTabs = Array.isArray(payload?.tabs) ? payload.tabs : [];
      syncedActiveTabId = typeof payload?.activeTabId === "string" ? payload.activeTabId : null;
      const active = syncedTabs.find((t) => t.id === syncedActiveTabId) ?? syncedTabs[0];
      if (active && typeof active.webContentsId === "number") {
        activeWebContentsId = active.webContentsId;
      } else if (!syncedTabs.length) {
        activeWebContentsId = null;
      }
      return true;
    },
  );

  ipcMain.handle("browser:readPage", async () => {
    return executeHostBrowserAction({ action: "read" }, getWin);
  });

  ipcMain.handle("browser:listDownloads", async () => {
    const disk = await listDownloadedFilesOnDisk(getBrowserDownloadsDir(), 12);
    const seen = new Set<string>();
    const out: BrowserDownloadRecord[] = [];
    for (const d of recentDownloads) {
      const key = path.resolve(d.record.savePath);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...d.record });
    }
    for (const f of disk) {
      const key = path.resolve(f.savePath);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: `disk-${f.fileName}`,
        fileName: f.fileName,
        savePath: f.savePath,
        url: "",
        mimeType: "",
        totalBytes: f.sizeBytes,
        receivedBytes: f.sizeBytes,
        state: "completed",
        startedAt: f.mtimeMs,
        completedAt: f.mtimeMs,
      });
    }
    return out.slice(0, 12);
  });

  ipcMain.handle("browser:openDownload", async (_e, savePath: string) => {
    if (!savePath || !isInsideDownloadsDir(savePath)) {
      return { ok: false, error: "仅允许打开浏览器下载目录内的附件" };
    }
    const err = await shell.openPath(path.resolve(savePath));
    return err ? { ok: false, error: err } : { ok: true };
  });

  ipcMain.handle("browser:revealDownload", async (_e, savePath: string) => {
    if (!savePath || !isInsideDownloadsDir(savePath)) {
      return { ok: false, error: "仅允许查看浏览器下载目录内的附件" };
    }
    shell.showItemInFolder(path.resolve(savePath));
    return { ok: true };
  });

  ipcMain.handle("browser:openDownloadsDir", async () => {
    const dir = getBrowserDownloadsDir();
    await fs.mkdir(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true, path: dir };
  });

  ipcMain.handle("browser:openExternal", async (_e, rawUrl: string) => {
    const checked = validateBrowserUrl(String(rawUrl ?? ""));
    if (!checked.ok) return { ok: false, error: checked.reason };
    await shell.openExternal(checked.url);
    return { ok: true };
  });

  ipcMain.handle("browser:downloadCurrent", async () => {
    const wc = getActiveWebContents();
    if (!wc) return { ok: false, error: "当前内置浏览器未打开页面" };
    const pageUrl = wc.getURL();
    const decision = classifyPopupRequest({ url: pageUrl });
    if (decision.kind === "deny" || (decision.kind === "allow-hidden-popup" && decision.isBlankInitial)) {
      return { ok: false, error: "当前页面地址不可直接下载" };
    }
    wc.downloadURL(pageUrl);
    return { ok: true };
  });
}
