import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, relative } from "node:path";
import { imagePart, type ContentPart, type ImageMediaType } from "@wanwu/providers";
import { resolveAttachment } from "../media/resolveAttachment.js";
import { readFileOrAttachment } from "./attachmentReader.js";
import { isIgnoredPath } from "./ignore.js";
import { assertInsideWorkspace } from "./workspacePaths.js";

export type PromptImageInput = {
  path?: string;
  data?: string;
  mediaType?: string;
};

const IMAGE_MIME: Record<string, ImageMediaType> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/webp": "image/webp",
  "image/gif": "image/gif",
};

const MAX_FILE_BLOCK_CHARS = 24_000;
const MAX_TOTAL_FILES_CHARS = 56_000;

export function normalizeImageMediaType(raw?: string): ImageMediaType | undefined {
  if (!raw) return undefined;
  return IMAGE_MIME[raw.trim().toLowerCase()];
}

export function normalizePromptText(params: { prompt?: unknown; text?: unknown }): string {
  if (typeof params.prompt === "string") return params.prompt;
  if (typeof params.text === "string") return params.text;
  if (Array.isArray(params.prompt)) {
    return params.prompt
      .map((block) => {
        if (typeof block === "string") return block;
        if (!block || typeof block !== "object") return "";
        const rec = block as { type?: string; text?: string };
        return typeof rec.text === "string" ? rec.text : "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function collectImagePaths(params: { images?: unknown }): string[] {
  if (!Array.isArray(params.images)) return [];
  return params.images.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
}

export function collectFilePaths(params: { files?: unknown }): string[] {
  if (!Array.isArray(params.files)) return [];
  return params.files.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
}

function asImageInput(value: unknown): PromptImageInput | undefined {
  if (!value || typeof value !== "object") return undefined;
  const rec = value as Record<string, unknown>;
  const path = typeof rec.path === "string" ? rec.path : undefined;
  const data = typeof rec.data === "string" ? rec.data : undefined;
  const mediaType =
    typeof rec.mediaType === "string"
      ? rec.mediaType
      : typeof rec.mimeType === "string"
        ? rec.mimeType
        : undefined;
  if (!path && !data) return undefined;
  return { path, data, mediaType };
}

export function collectInlineAttachments(params: {
  attachments?: unknown;
  prompt?: unknown;
}): PromptImageInput[] {
  const out: PromptImageInput[] = [];
  if (Array.isArray(params.attachments)) {
    for (const item of params.attachments) {
      const parsed = asImageInput(item);
      if (parsed) out.push(parsed);
    }
  }
  if (Array.isArray(params.prompt)) {
    for (const block of params.prompt) {
      if (!block || typeof block !== "object") continue;
      const rec = block as Record<string, unknown>;
      if (rec.type !== "image" && rec.type !== "image_url") continue;
      const parsed = asImageInput(rec);
      if (parsed) out.push(parsed);
    }
  }
  return out;
}

function resolveExistingPath(workspaceRoot: string, raw: string): string | undefined {
  try {
    const abs = assertInsideWorkspace(workspaceRoot, raw, {
      allowBrowserDownloads: true,
      allowAttachments: true,
    });
    return existsSync(abs) ? abs : undefined;
  } catch {
    return undefined;
  }
}

export function resolvePromptAttachments(
  workspaceRoot: string,
  params: { images?: unknown; attachments?: unknown; prompt?: unknown },
): ContentPart[] {
  const parts: ContentPart[] = [];
  const seen = new Set<string>();

  const pushPath = (raw: string): void => {
    const abs = resolveExistingPath(workspaceRoot, raw);
    if (!abs || seen.has(abs)) return;
    seen.add(abs);
    parts.push(resolveAttachment(abs));
  };

  for (const raw of collectImagePaths(params)) pushPath(raw);

  for (const att of collectInlineAttachments(params)) {
    const mediaType = normalizeImageMediaType(att.mediaType);
    if (att.data && mediaType) {
      const key = `b64:${mediaType}:${att.data.slice(0, 24)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      parts.push(imagePart({ kind: "base64", data: att.data, mediaType }));
      continue;
    }
    if (att.path) pushPath(att.path);
  }

  return parts;
}

/**
 * Resolve user-attached non-image files (logs, text, code, DOCX, XLSX, PPTX, PDF, ZIP, etc.)
 * into structured context blocks plus any embedded images (e.g. screenshots inside DOCX/ZIP).
 */
export function resolvePromptFileContext(
  workspaceRoot: string,
  params: { files?: unknown },
): { contextBlock: string; embeddedImages: ContentPart[] } {
  const rawPaths = collectFilePaths(params);
  if (!rawPaths.length) return { contextBlock: "", embeddedImages: [] };

  const blocks: string[] = [];
  const embeddedImages: ContentPart[] = [];
  const seen = new Set<string>();
  let totalChars = 0;

  for (const raw of rawPaths) {
    let abs: string;
    try {
      abs = assertInsideWorkspace(workspaceRoot, raw, { allowAttachments: true });
    } catch (err) {
      blocks.push(`[已附加文件: ${basename(raw)}]\n(无法读取：${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    if (seen.has(abs)) continue;
    seen.add(abs);

    const rel = relative(workspaceRoot, abs).replace(/\\/g, "/");
    const inWorkspace = !rel.startsWith("..") && !isAbsolute(rel);
    if (inWorkspace && isIgnoredPath(workspaceRoot, rel, false)) {
      blocks.push(`[已附加文件: ${rel}]\n(被 .wanwuignore 忽略，未读取)`);
      continue;
    }
    if (!existsSync(abs) || statSync(abs).isDirectory()) {
      blocks.push(`[已附加文件: ${raw}]\n(文件不存在或为目录)`);
      continue;
    }

    const res = readFileOrAttachment(abs);
    if (res.attachments?.length) {
      for (const part of res.attachments) {
        if (part.type === "image" && embeddedImages.length < 4) {
          embeddedImages.push(part);
        }
      }
    }

    const displayPath = inWorkspace ? rel : abs;
    const budget = Math.min(MAX_FILE_BLOCK_CHARS, Math.max(2000, MAX_TOTAL_FILES_CHARS - totalChars));
    let body = res.text;
    if (body.length > budget) {
      body = `${body.slice(0, budget)}\n…(内容已截断，如需查看后续行请调用 Read({ path: "${displayPath}" }))`;
    }
    totalChars += body.length;
    blocks.push(`--- 附件: ${basename(abs)} (${displayPath}) ---\n${body}`);
    if (totalChars >= MAX_TOTAL_FILES_CHARS) break;
  }

  if (!blocks.length) return { contextBlock: "", embeddedImages };
  return {
    contextBlock: `[ATTACHED_FILES]\n用户本轮附加了以下 ${blocks.length} 个文件，已自动解析内容供直接分析：\n\n${blocks.join("\n\n")}\n[/ATTACHED_FILES]`,
    embeddedImages,
  };
}
