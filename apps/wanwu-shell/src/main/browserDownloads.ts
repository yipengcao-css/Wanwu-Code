import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface BrowserDownloadRecord {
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
}

export interface DiskDownloadEntry {
  fileName: string;
  savePath: string;
  sizeBytes: number;
  mtimeMs: number;
}

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/tab-separated-values": ".tsv",
  "text/markdown": ".md",
  "text/html": ".html",
  "text/xml": ".xml",
  "application/xml": ".xml",
  "application/json": ".json",
  "application/zip": ".zip",
  "application/x-zip-compressed": ".zip",
  "application/gzip": ".gz",
  "application/x-gzip": ".gz",
  "application/x-7z-compressed": ".7z",
  "application/x-rar-compressed": ".rar",
  "message/rfc822": ".eml",
  "application/msword": ".doc",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
};

const GENERIC_DOWNLOAD_STEMS = new Set([
  "",
  "download",
  "downloads",
  "file",
  "files",
  "attachment",
  "attachments",
  "getfile",
  "getattachment",
  "downloadfile",
  "downloadattachment",
  "blob",
  "index",
  "unnamed",
  "export",
  "view",
  "open",
  "redirect",
]);

const SERVER_SCRIPT_EXTS = new Set([".aspx", ".ashx", ".asmx", ".php", ".jsp", ".do", ".cgi", ".cfm", ".html", ".htm"]);

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseFilenameFromContentDisposition(headerValue: string): string | undefined {
  const star = headerValue.match(/filename\*\s*=\s*(?:UTF-8''|utf-8''|)([^;\r\n]+)/i);
  if (star?.[1]) {
    const decoded = safeDecode(star[1].trim().replace(/^["']|["']$/g, ""));
    if (decoded) return decoded;
  }
  const plain = headerValue.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i);
  const candidate = (plain?.[1] || plain?.[2] || "").trim().replace(/^["']|["']$/g, "");
  return candidate ? safeDecode(candidate) : undefined;
}

/**
 * Resolve the cleanest raw filename for redirect-based downloads (e.g. Azure Blob SAS URLs,
 * SharePoint / corporate attachment gateways) where `DownloadItem.getFilename()` may be
 * percent-encoded or a generic endpoint name like `download` / `getfile.aspx`.
 */
export function inferDownloadFileName(
  rawFilename: string | undefined,
  url?: string,
  mimeType?: string,
): string {
  const decodedRaw = safeDecode(String(rawFilename ?? "").trim());
  const rawBase = path.basename(decodedRaw.replace(/\\/g, "/")).trim();
  const rawExt = path.extname(rawBase).toLowerCase();
  const rawStem = (rawExt ? rawBase.slice(0, -rawExt.length) : rawBase).toLowerCase();
  const rawIsGeneric = !rawBase || GENERIC_DOWNLOAD_STEMS.has(rawStem) || SERVER_SCRIPT_EXTS.has(rawExt);

  if (!rawIsGeneric && rawExt) {
    return rawBase;
  }

  if (url) {
    try {
      const parsed = new URL(url);
      for (const key of ["response-content-disposition", "rscd", "content-disposition", "disposition"]) {
        const val = parsed.searchParams.get(key);
        if (val) {
          const fromDisp = parseFilenameFromContentDisposition(val);
          if (fromDisp) return fromDisp;
        }
      }
      for (const key of ["filename", "fileName", "file", "name", "attname", "download", "title"]) {
        const val = parsed.searchParams.get(key)?.trim();
        if (val) {
          const decoded = safeDecode(val);
          const candidate = path.basename(decoded.replace(/\\/g, "/")).trim();
          if (candidate && !GENERIC_DOWNLOAD_STEMS.has(candidate.toLowerCase())) {
            return candidate;
          }
        }
      }
      const pathBase = safeDecode(path.basename(parsed.pathname || "")).trim();
      const pathExt = path.extname(pathBase).toLowerCase();
      if (pathBase && pathExt && !SERVER_SCRIPT_EXTS.has(pathExt)) {
        return pathBase;
      }
    } catch {
      /* ignore invalid url */
    }
  }

  if (rawBase && !SERVER_SCRIPT_EXTS.has(rawExt)) {
    return rawBase;
  }
  const fallbackExt = extensionFromMime(mimeType);
  return fallbackExt ? `attachment${fallbackExt}` : "attachment";
}

export function getBrowserDownloadsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.WANWU_BROWSER_DOWNLOAD_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".wanwu", "browser-downloads");
}

export function extensionFromMime(mimeType?: string): string {
  if (!mimeType) return "";
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_TO_EXT[clean] ?? "";
}

function formatStamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

/** Sanitize a download filename and prepend a compact timestamp to prevent overwrites. */
export function buildDownloadFileName(
  rawName: string | undefined,
  mimeType?: string,
  now: Date = new Date(),
): string {
  const base = path.basename(String(rawName ?? "").replace(/\\/g, "/")).trim();
  let cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .trim();

  if (!cleaned) cleaned = "attachment";
  const ext = path.extname(cleaned);
  const inferred = !ext ? extensionFromMime(mimeType) : "";
  const finalExt = (ext || inferred).slice(0, 16);
  const stem = (ext ? cleaned.slice(0, -ext.length) : cleaned).slice(0, 88).trim() || "attachment";
  return `${formatStamp(now)}-${stem}${finalExt}`;
}

/** Synchronously allocate a guaranteed unique path inside `dir` for Electron's will-download hook. */
export function allocateUniqueDownloadPath(
  dir: string,
  rawName: string | undefined,
  mimeType?: string,
  now: Date = new Date(),
): string {
  fsSync.mkdirSync(dir, { recursive: true });
  const initial = buildDownloadFileName(rawName, mimeType, now);
  const ext = path.extname(initial);
  const stem = ext ? initial.slice(0, -ext.length) : initial;
  let candidate = path.join(dir, initial);
  let counter = 2;
  while (fsSync.existsSync(candidate) && counter < 1000) {
    candidate = path.join(dir, `${stem}-${counter}${ext}`);
    counter += 1;
  }
  return candidate;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isAttachmentTriggerText(text: string): boolean {
  return /附件|下载|download|attachment|toolkit|获取|导出|export|\.(?:png|jpe?g|webp|gif|bmp|pdf|txt|log|csv|json|xml|zip|docx?|xlsx?|har|eml)\b/i.test(
    text,
  );
}

export function isInsideDownloadsDir(targetPath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const root = path.resolve(getBrowserDownloadsDir(env));
  const resolved = path.resolve(targetPath);
  const rel = path.relative(root, resolved);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export async function listDownloadedFilesOnDisk(
  dir: string = getBrowserDownloadsDir(),
  limit = 20,
): Promise<DiskDownloadEntry[]> {
  try {
    const names = await fs.readdir(dir);
    const entries: DiskDownloadEntry[] = [];
    for (const name of names) {
      if (name.endsWith(".crdownload") || name.endsWith(".tmp")) continue;
      const full = path.join(dir, name);
      try {
        const st = await fs.stat(full);
        if (!st.isFile()) continue;
        entries.push({
          fileName: name,
          savePath: full,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
        });
      } catch {
        /* ignore disappearing file */
      }
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return entries.slice(0, limit);
  } catch {
    return [];
  }
}
