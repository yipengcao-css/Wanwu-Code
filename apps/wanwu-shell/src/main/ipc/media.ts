import { BrowserWindow, dialog, ipcMain, shell } from "electron";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveInsideRoot } from "../pathSandbox.js";

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MAX_PREVIEW_BYTES = 16 * 1024 * 1024;
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const pickedImages = new Set<string>();

export interface StagedAttachment {
  kind: "image" | "file";
  name: string;
  path: string;
  sizeBytes: number;
  ext: string;
  preview?: string;
}

function getUserAttachmentsDir(): string {
  const override = process.env.WANWU_ATTACHMENTS_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".wanwu", "attachments");
}

function getBrowserDownloadsDir(): string {
  const override = process.env.WANWU_BROWSER_DOWNLOAD_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".wanwu", "browser-downloads");
}

function isInsideDir(rootDir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function safeFileName(name: string, fallback = "attachment"): string {
  const base = path.basename(String(name || "").replace(/\\/g, "/")).trim();
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 100);
  return cleaned || fallback;
}

async function buildImagePreview(absPath: string, mime: string, sizeBytes: number): Promise<string | undefined> {
  if (sizeBytes > MAX_PREVIEW_BYTES) return undefined;
  try {
    const buf = await fs.readFile(absPath);
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
}

function isSensitiveHostPath(absPath: string): boolean {
  const norm = path.resolve(absPath).toLowerCase();
  const home = os.homedir().toLowerCase();
  const sshDir = path.join(home, ".ssh");
  const awsDir = path.join(home, ".aws");
  const wanwuCred = path.join(home, ".wanwu", "credentials.env");
  const wanwuOauth = path.join(home, ".wanwu", "mcp-oauth.json");
  return (
    norm === sshDir ||
    norm.startsWith(`${sshDir}${path.sep}`) ||
    norm === awsDir ||
    norm.startsWith(`${awsDir}${path.sep}`) ||
    norm === wanwuCred ||
    norm === wanwuOauth
  );
}

async function stageHostFile(
  sourcePath: string,
  getRoot: () => string | null,
): Promise<StagedAttachment> {
  const absSrc = path.resolve(sourcePath);
  let realSrc = absSrc;
  try {
    realSrc = await fs.realpath(absSrc);
  } catch {
    /* keep resolved path; stat will report missing file */
  }
  if (isSensitiveHostPath(absSrc) || isSensitiveHostPath(realSrc)) {
    throw new Error(`安全策略拒绝附加敏感凭据文件：${path.basename(absSrc)}`);
  }
  const st = await fs.stat(absSrc);
  if (!st.isFile()) throw new Error(`只能附加文件（暂不支持直接附加文件夹）：${path.basename(absSrc)}`);
  if (st.size > MAX_FILE_BYTES) {
    throw new Error(`文件过大（上限 30 MB）：${path.basename(absSrc)}`);
  }
  const origName = path.basename(absSrc);
  const ext = path.extname(origName).toLowerCase();
  const imgMime = MIME_BY_EXT[ext];
  const kind: "image" | "file" = imgMime ? "image" : "file";

  // If a non-image file is already inside the open workspace (outside .wanwu/.git/node_modules),
  // reference it directly by workspace-relative path so the agent sees the real repo path!
  const root = getRoot();
  if (kind === "file" && root && isInsideDir(root, absSrc)) {
    const rel = path.relative(root, absSrc).split(path.sep).join("/");
    const firstSeg = rel.split("/")[0] ?? "";
    if (firstSeg !== ".wanwu" && firstSeg !== ".git" && firstSeg !== "node_modules") {
      return {
        kind: "file",
        name: origName,
        path: rel,
        sizeBytes: st.size,
        ext,
      };
    }
  }

  // Otherwise stage a copy under ~/.wanwu/attachments so it works without a workspace,
  // never hits .wanwuignore, never dirties git status, and survives SR# workspace renames.
  const destDir = getUserAttachmentsDir();
  await fs.mkdir(destDir, { recursive: true });
  const destName = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${safeFileName(origName)}`;
  const destAbs = path.join(destDir, destName);
  await fs.copyFile(absSrc, destAbs);

  if (kind === "image" && imgMime) {
    pickedImages.add(path.resolve(destAbs));
    const preview = await buildImagePreview(destAbs, imgMime, st.size);
    return {
      kind: "image",
      name: origName,
      path: destAbs,
      sizeBytes: st.size,
      ext,
      preview,
    };
  }

  return {
    kind: "file",
    name: origName,
    path: destAbs,
    sizeBytes: st.size,
    ext,
  };
}

export function registerMediaIpc(getRoot: () => string | null): void {
  ipcMain.handle(
    "media:saveImage",
    async (_e, payload: { name?: string; mime?: string; dataBase64: string }) => {
      if (!payload?.dataBase64) throw new Error("dataBase64 required");
      const ext = EXT_BY_MIME[(payload.mime ?? "").toLowerCase()] ?? ".png";
      let name = safeFileName(payload.name ?? `paste${ext}`, `paste${ext}`);
      if (!/\.(png|jpe?g|webp|gif)$/i.test(name)) name += ext;
      const destDir = getUserAttachmentsDir();
      await fs.mkdir(destDir, { recursive: true });
      const abs = path.join(destDir, `${Date.now()}-${name}`);
      await fs.writeFile(abs, Buffer.from(payload.dataBase64, "base64"));
      pickedImages.add(path.resolve(abs));
      return abs;
    },
  );

  ipcMain.handle("media:pickImages", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts = {
      properties: ["openFile" as const, "multiSelections" as const],
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif"] }],
    };
    const result =
      win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts);
    if (result.canceled) return [];
    const stagedPaths: string[] = [];
    for (const p of result.filePaths) {
      const staged = await stageHostFile(p, getRoot);
      pickedImages.add(path.resolve(staged.path));
      stagedPaths.push(staged.path);
    }
    return stagedPaths;
  });

  ipcMain.handle("media:pickFiles", async (event): Promise<StagedAttachment[]> => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts = {
      title: "选择要附加给 Agent 的文件或图片",
      properties: ["openFile" as const, "multiSelections" as const],
      filters: [
        { name: "所有文件", extensions: ["*"] },
        {
          name: "文档 / 日志 / 压缩包",
          extensions: [
            "txt",
            "log",
            "md",
            "json",
            "csv",
            "tsv",
            "xml",
            "yaml",
            "yml",
            "pdf",
            "docx",
            "xlsx",
            "pptx",
            "zip",
            "har",
            "eml",
            "kql",
            "sql",
          ],
        },
        { name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] },
        {
          name: "代码与脚本",
          extensions: ["ts", "tsx", "js", "jsx", "py", "ps1", "sh", "bat", "go", "rs", "java", "c", "cpp", "h", "css", "html"],
        },
      ],
    };
    const result =
      win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts);
    if (result.canceled || !result.filePaths.length) return [];
    const out: StagedAttachment[] = [];
    for (const filePath of result.filePaths) {
      out.push(await stageHostFile(filePath, getRoot));
    }
    return out;
  });

  ipcMain.handle(
    "media:saveFile",
    async (
      _e,
      payload: { name?: string; mime?: string; dataBase64?: string; sourcePath?: string },
    ): Promise<StagedAttachment> => {
      if (payload?.sourcePath?.trim()) {
        return stageHostFile(payload.sourcePath.trim(), getRoot);
      }
      if (!payload?.dataBase64) throw new Error("需要提供文件内容或路径");
      const buf = Buffer.from(payload.dataBase64, "base64");
      if (buf.length > MAX_FILE_BYTES) {
        throw new Error(`文件过大（上限 30 MB）：${payload.name || "附件"}`);
      }
      const mimeLower = (payload.mime ?? "").toLowerCase();
      const inferredExt = EXT_BY_MIME[mimeLower] ?? "";
      let origName = safeFileName(payload.name || `attachment${inferredExt}`, `attachment${inferredExt}`);
      if (!path.extname(origName) && inferredExt) origName += inferredExt;
      const ext = path.extname(origName).toLowerCase();
      const imgMime = MIME_BY_EXT[ext] ?? (mimeLower.startsWith("image/") ? EXT_BY_MIME[mimeLower] ? mimeLower : undefined : undefined);
      const kind: "image" | "file" = imgMime ? "image" : "file";

      const destDir = getUserAttachmentsDir();
      await fs.mkdir(destDir, { recursive: true });
      const destAbs = path.join(destDir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${origName}`);
      await fs.writeFile(destAbs, buf);

      if (kind === "image" && imgMime) {
        pickedImages.add(path.resolve(destAbs));
        const preview = buf.length <= MAX_PREVIEW_BYTES ? `data:${imgMime};base64,${payload.dataBase64}` : undefined;
        return {
          kind: "image",
          name: origName,
          path: destAbs,
          sizeBytes: buf.length,
          ext,
          preview,
        };
      }

      return {
        kind: "file",
        name: origName,
        path: destAbs,
        sizeBytes: buf.length,
        ext,
      };
    },
  );

  ipcMain.handle("media:readDataUrl", async (_e, rawPath: string) => {
    if (!rawPath || typeof rawPath !== "string") throw new Error("path required");
    const ext = path.extname(rawPath).toLowerCase();
    const mime = MIME_BY_EXT[ext];
    if (!mime) throw new Error("unsupported image type");
    let abs: string;
    const resolved = path.resolve(rawPath);
    if (
      path.isAbsolute(rawPath) &&
      (pickedImages.has(resolved) ||
        isInsideDir(getUserAttachmentsDir(), resolved) ||
        isInsideDir(getBrowserDownloadsDir(), resolved))
    ) {
      abs = resolved;
    } else {
      const root = getRoot();
      if (!root) throw new Error("no workspace open");
      abs = resolveInsideRoot(root, rawPath);
    }
    const stat = await fs.stat(abs);
    if (stat.size > MAX_PREVIEW_BYTES) throw new Error("image too large to preview");
    const buf = await fs.readFile(abs);
    return `data:${mime};base64,${buf.toString("base64")}`;
  });

  ipcMain.handle("media:openFile", async (_e, rawPath: string) => {
    if (!rawPath || typeof rawPath !== "string") return { ok: false, error: "path required" };
    let abs: string;
    if (path.isAbsolute(rawPath)) {
      const resolved = path.resolve(rawPath);
      const root = getRoot();
      const allowed =
        isInsideDir(getUserAttachmentsDir(), resolved) ||
        isInsideDir(getBrowserDownloadsDir(), resolved) ||
        (root ? isInsideDir(root, resolved) : false);
      if (!allowed) return { ok: false, error: "仅允许打开工作区或附件目录内的文件" };
      abs = resolved;
    } else {
      const root = getRoot();
      if (!root) return { ok: false, error: "no workspace open" };
      abs = resolveInsideRoot(root, rawPath);
    }
    const err = await shell.openPath(abs);
    return err ? { ok: false, error: err } : { ok: true };
  });
}
