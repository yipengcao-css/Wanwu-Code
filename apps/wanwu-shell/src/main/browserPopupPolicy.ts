export interface PopupRequestInput {
  url: string;
  disposition?: string;
  frameName?: string;
  features?: string;
  hasPostBody?: boolean;
}

export type PopupRequestDecision =
  | { kind: "allow-hidden-popup"; isBlankInitial: boolean; reason: string }
  | { kind: "direct-download"; url: string; reason: string }
  | { kind: "open-external"; url: string; reason: string }
  | { kind: "deny"; reason: string };

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::254",
]);

const DIRECT_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "text/plain",
  "text/csv",
  "text/tab-separated-values",
  "text/xml",
  "text/markdown",
  "text/x-log",
  "application/json",
  "application/xml",
  "application/octet-stream",
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/vnd.rar",
  "message/rfc822",
  "application/msword",
  "application/x-x509-ca-cert",
  "application/pkix-cert",
  "application/x-pkcs12",
]);

const DIRECT_ATTACHMENT_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".svg",
  ".ico",
  ".tif",
  ".tiff",
  ".pdf",
  ".txt",
  ".log",
  ".csv",
  ".tsv",
  ".json",
  ".xml",
  ".yaml",
  ".yml",
  ".zip",
  ".gz",
  ".tgz",
  ".tar",
  ".7z",
  ".rar",
  ".docx",
  ".xlsx",
  ".pptx",
  ".doc",
  ".xls",
  ".ppt",
  ".eml",
  ".msg",
  ".har",
  ".pcap",
  ".pcapng",
  ".cap",
  ".cer",
  ".crt",
  ".pem",
  ".pfx",
  ".rdp",
  ".md",
  ".ini",
  ".conf",
  ".cfg",
  ".sql",
  ".kql",
  ".ps1",
  ".sh",
  ".bat",
]);

const AUTH_OR_SSO_URL_RE =
  /\/(?:login|signin|sign-in|oauth|oauth2|authorize|saml|adfs|sso|mfa|auth|sts)\b|login\.microsoftonline|login\.chinacloudapi|login\.partner\.microsoftonline|sts\./i;

const POPUP_FEATURES_RE =
  /(?:^|,)\s*(?:width|height|left|top|popup|dialog|modal|menubar|toolbar)\s*=/i;

const ATTACHMENT_VIEWER_PATH_RE =
  /(?:attach|attachment|download|preview|viewer|toolkit|export|filedownload|getfile|blob)/i;

function isBlockedMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return BLOCKED_METADATA_HOSTS.has(host);
}

/**
 * Decide how the built-in browser should handle a new-window / popup / target="_blank" request.
 * Uses a hidden managed popup window for http(s) and about:blank so corporate redirect chains,
 * async `window.open("", "_blank")` + `win.location = signedUrl`, POST forms, Referer headers,
 * and SSO cookies all work natively without losing the current page.
 */
export function classifyPopupRequest(input: PopupRequestInput): PopupRequestDecision {
  const raw = String(input.url ?? "").trim();
  if (!raw || raw.toLowerCase() === "about:blank") {
    return { kind: "allow-hidden-popup", isBlankInitial: true, reason: "blank-opener-redirect" };
  }

  if (/^blob:https?:\/\//i.test(raw)) {
    return { kind: "direct-download", url: raw, reason: "blob-download" };
  }

  if (/^data:/i.test(raw)) {
    if (/^data:text\/html\b/i.test(raw)) {
      return { kind: "allow-hidden-popup", isBlankInitial: false, reason: "data-html-popup" };
    }
    return { kind: "direct-download", url: raw, reason: "data-download" };
  }

  if (/^mailto:/i.test(raw)) {
    return { kind: "open-external", url: raw, reason: "mailto-protocol" };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { kind: "deny", reason: `无效跳转地址：${raw}` };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { kind: "deny", reason: `禁止访问非 http(s) 协议：${parsed.protocol}` };
  }

  if (isBlockedMetadataHost(parsed.hostname)) {
    return { kind: "deny", reason: `安全策略禁止访问云元数据地址：${parsed.hostname}` };
  }

  return { kind: "allow-hidden-popup", isBlankInitial: false, reason: "http-popup-or-redirect" };
}

/** Validate any mid-chain redirect or navigation URL inside a managed browser popup. */
export function isSafePopupNavigationUrl(rawUrl: string): boolean {
  const raw = String(rawUrl ?? "").trim();
  if (!raw || raw.toLowerCase() === "about:blank") return true;
  if (/^blob:https?:\/\//i.test(raw) || /^data:/i.test(raw)) return true;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return !isBlockedMetadataHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Detect whether a settled popup document is an inline-rendered attachment (e.g. an Azure Blob
 * SAS image/PDF/log served without `Content-Disposition: attachment`) that should be saved
 * automatically to `~/.wanwu/browser-downloads/` instead of left open in a popup window.
 */
export function isDirectAttachmentContentType(contentType: string | undefined, url?: string): boolean {
  const cleanType = String(contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (cleanType === "text/html" || cleanType === "application/xhtml+xml") {
    return false;
  }
  if (cleanType) {
    if (
      cleanType.startsWith("image/") ||
      cleanType.startsWith("video/") ||
      cleanType.startsWith("audio/") ||
      cleanType.startsWith("application/vnd.openxmlformats-") ||
      cleanType.startsWith("application/vnd.ms-") ||
      DIRECT_ATTACHMENT_MIMES.has(cleanType)
    ) {
      return true;
    }
  }

  if (url) {
    try {
      const pathname = new URL(url).pathname.toLowerCase();
      const dot = pathname.lastIndexOf(".");
      if (dot >= 0) {
        const ext = pathname.slice(dot);
        if (DIRECT_ATTACHMENT_EXTS.has(ext)) return true;
      }
    } catch {
      /* ignore invalid url */
    }
  }

  return false;
}

/**
 * Decide whether a settled HTML popup should open as a new tab inside the built-in browser
 * (e.g. `<a target="_blank">` or Middle/Ctrl-click to a ticket detail page, docs, or portal page)
 * vs stay visible in its own Electron popup window (SSO/OAuth login, POST form, `window.open("", "_blank")`,
 * or explicitly sized popup dialog that may depend on `window.opener`).
 */
export function resolveHtmlPopupAction(
  details: {
    url?: string;
    disposition?: string;
    features?: string;
    hasPostBody?: boolean;
    isBlankInitial?: boolean;
  },
  finalUrl: string,
): { kind: "open-tab"; activate: boolean } | { kind: "show-popup" } {
  const target = String(finalUrl ?? "").trim();
  if (!target || target.toLowerCase() === "about:blank") return { kind: "show-popup" };
  if (!/^https?:\/\//i.test(target)) return { kind: "show-popup" };
  if (details.hasPostBody || details.isBlankInitial) return { kind: "show-popup" };
  if (details.disposition === "new-window") return { kind: "show-popup" };
  if (details.features && POPUP_FEATURES_RE.test(details.features)) return { kind: "show-popup" };
  if (AUTH_OR_SSO_URL_RE.test(target)) return { kind: "show-popup" };
  return { kind: "open-tab", activate: details.disposition !== "background-tab" };
}

/**
 * Legacy helper preserved for single-webview compatibility.
 */
export function shouldAdoptHtmlPopupIntoMainWebview(
  openerUrl: string,
  details: {
    url?: string;
    disposition?: string;
    features?: string;
    hasPostBody?: boolean;
    isBlankInitial?: boolean;
  },
  finalUrl: string,
): boolean {
  const target = String(finalUrl ?? "").trim();
  if (!target || target.toLowerCase() === "about:blank") return false;
  if (!/^https?:\/\//i.test(target)) return false;

  if (details.hasPostBody || details.isBlankInitial) return false;
  if (details.disposition === "new-window") return false;
  if (details.features && POPUP_FEATURES_RE.test(details.features)) return false;
  if (AUTH_OR_SSO_URL_RE.test(target)) return false;

  try {
    const opener = new URL(openerUrl);
    const dest = new URL(target);
    if (opener.origin !== dest.origin) return false;
    if (ATTACHMENT_VIEWER_PATH_RE.test(`${dest.pathname}${dest.search}`)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Convert an inline or absent `Content-Disposition` header into `attachment` while preserving
 * any `filename` / `filename*` parameters so Chromium hands the initial 200 OK response directly
 * to `will-download` without issuing a second request (critical for single-use signed URLs and POST downloads).
 */
export function rewriteContentDispositionForAttachment(existingHeader: string | undefined): string {
  const raw = String(existingHeader ?? "").trim();
  if (!raw) return "attachment";
  if (/^attachment\b/i.test(raw)) return raw;
  if (/^inline\b/i.test(raw)) {
    return raw.replace(/^inline\b/i, "attachment");
  }
  return `attachment; ${raw}`;
}
