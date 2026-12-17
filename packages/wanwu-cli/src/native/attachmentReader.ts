import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, normalize, relative, resolve } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import { imagePart, type ContentPart, type ImageMediaType } from "@wanwu/providers";
import { getBrowserDownloadRoot } from "./workspacePaths.js";

const IMAGE_MIME_BY_EXT: Record<string, ImageMediaType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_EXTRACT_ENTRIES = 30;
const MAX_EXTRACT_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_CHARS = 80_000;

export interface AttachmentReadResult {
  ok: boolean;
  text: string;
  attachments?: ContentPart[];
}

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatNumbered(lines: string[], start: number): string {
  return lines.map((line, i) => `${String(start + i).padStart(6)}|${line}`).join("\n");
}

function paginateText(text: string, opts?: { offset?: number; limit?: number }): string {
  const lines = text.split(/\r?\n/);
  const paged = opts?.offset !== undefined || opts?.limit !== undefined;
  const start = Math.max(1, Math.floor(opts?.offset ?? 1));
  const count = paged ? Math.max(1, Math.floor(opts?.limit ?? 200)) : lines.length;
  const slice = lines.slice(start - 1, start - 1 + count);
  let numbered = formatNumbered(slice, start);
  const remaining = lines.length - (start - 1 + slice.length);
  if (numbered.length > MAX_TEXT_CHARS) {
    numbered = numbered.slice(0, MAX_TEXT_CHARS);
    return `${numbered}\n…(truncated at 80k chars; ${lines.length} lines — use offset/limit)`;
  }
  const more = remaining > 0 ? `\n…(${remaining} more lines; use offset/limit)` : "";
  return numbered + more;
}

/** Decode text buffer supporting UTF-8 BOM, UTF-16LE/BE (Windows PowerShell logs), UTF-8, and GB18030/GBK. */
export function decodeTextBuffer(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(buf.subarray(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(buf.subarray(2));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(buf);
    } catch {
      return buf.toString("utf8");
    }
  }
}

export function looksBinaryBuffer(buf: Buffer): boolean {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    return false; // UTF-16 BOM text
  }
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  let suspicious = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const b = sample[i]!;
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) suspicious += 1;
  }
  return sample.length > 0 && suspicious / sample.length > 0.15;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    });
}

/** Pure-TS ZIP central directory reader (supports stored=0 and deflate=8). */
export function parseZipEntries(buf: Buffer): ZipEntry[] {
  // Locate End of Central Directory signature (0x06054b50) within last 65KB
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("invalid zip archive (EOCD not found)");
  }
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries && cursor + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    entries.push({ name, compressionMethod, compressedSize, uncompressedSize, localHeaderOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function extractZipEntryBuffer(buf: Buffer, entry: ZipEntry): Buffer | undefined {
  if (entry.uncompressedSize > MAX_EXTRACT_TOTAL_BYTES) return undefined;
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) return undefined;
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) return undefined;
  const raw = buf.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return raw.byteLength <= MAX_EXTRACT_TOTAL_BYTES ? Buffer.from(raw) : undefined;
  }
  if (entry.compressionMethod === 8) {
    return inflateRawSync(raw, { maxOutputLength: MAX_EXTRACT_TOTAL_BYTES });
  }
  return undefined;
}

function safeExtractedPath(baseDir: string, entryName: string): string | undefined {
  const norm = entryName.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || norm.endsWith("/")) return undefined;
  const parts = norm.split("/").filter((p) => p && p !== ".");
  if (!parts.length || parts.some((p) => p === "..")) return undefined;
  const dest = normalize(resolve(baseDir, ...parts));
  const rel = relative(baseDir, dest);
  if (!rel || rel.startsWith("..") || rel.includes("..")) return undefined;
  return dest;
}

function extractionDirFor(absPath: string): string {
  const stem = basename(absPath, extname(absPath))
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "_")
    .slice(0, 48) || "archive";
  const hash = createHash("sha1").update(absPath).digest("hex").slice(0, 8);
  return join(getBrowserDownloadRoot(), "extracted", `${stem}-${hash}`);
}

export function extractDocxTextAndImages(buf: Buffer, sourcePath: string): AttachmentReadResult {
  let entries: ZipEntry[];
  try {
    entries = parseZipEntries(buf);
  } catch (err) {
    return { ok: false, text: `无法解析 DOCX 文件：${err instanceof Error ? err.message : String(err)}` };
  }

  const xmlNames = entries
    .map((e) => e.name)
    .filter((n) => /^word\/(?:document|header\d*|footer\d*|footnotes)\.xml$/i.test(n))
    .sort((a, b) => (a === "word/document.xml" ? -1 : b === "word/document.xml" ? 1 : a.localeCompare(b)));

  const sections: string[] = [];
  for (const name of xmlNames) {
    const entry = entries.find((e) => e.name === name);
    if (!entry) continue;
    const raw = extractZipEntryBuffer(buf, entry);
    if (!raw) continue;
    const xml = raw.toString("utf8");
    const parsed = xml
      .replace(/<w:tab\b[^>]*\/>/g, "\t")
      .replace(/<w:(?:br|cr)\b[^>]*\/>/g, "\n")
      .replace(/<\/w:tc>/g, "\t")
      .replace(/<\/w:(?:p|tr)>/g, "\n")
      .replace(/<[^>]+>/g, "");
    const text = decodeXmlEntities(parsed)
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (text) sections.push(text);
  }

  // Also extract embedded screenshots inside word/media/* so the agent can visually inspect them!
  const mediaEntries = entries.filter((e) => /^word\/media\/.+\.(?:png|jpe?g|webp|gif)$/i.test(e.name));
  const attachments: ContentPart[] = [];
  const extractedImages: string[] = [];
  if (mediaEntries.length) {
    const outDir = extractionDirFor(sourcePath);
    for (const media of mediaEntries.slice(0, 4)) {
      const data = extractZipEntryBuffer(buf, media);
      if (!data || data.length > MAX_IMAGE_BYTES) continue;
      const dest = safeExtractedPath(outDir, basename(media.name));
      if (dest) {
        try {
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, data);
          extractedImages.push(dest);
        } catch {
          /* ignore write error */
        }
      }
      const mime = IMAGE_MIME_BY_EXT[extname(media.name).toLowerCase()];
      if (mime && attachments.length < 3) {
        attachments.push(imagePart({ kind: "base64", data: data.toString("base64"), mediaType: mime }));
      }
    }
  }

  const header = `[DOCX 文档] ${basename(sourcePath)} (${formatSize(buf.length)})`;
  const mediaNote = extractedImages.length
    ? `\n\n[文档内嵌图片已提取并附带预览（${extractedImages.length} 张）]\n${extractedImages.map((p) => `- ${p}`).join("\n")}`
    : "";
  const body = sections.join("\n\n---\n\n") || "(文档中未提取到纯文本内容)";
  return {
    ok: true,
    text: `${header}\n\n${body}${mediaNote}`.slice(0, MAX_TEXT_CHARS),
    ...(attachments.length ? { attachments } : {}),
  };
}

export function extractXlsxText(buf: Buffer, sourcePath: string): AttachmentReadResult {
  let entries: ZipEntry[];
  try {
    entries = parseZipEntries(buf);
  } catch (err) {
    return { ok: false, text: `无法解析 XLSX 文件：${err instanceof Error ? err.message : String(err)}` };
  }

  const sharedStrings: string[] = [];
  const ssEntry = entries.find((e) => e.name === "xl/sharedStrings.xml");
  if (ssEntry) {
    const raw = extractZipEntryBuffer(buf, ssEntry);
    if (raw) {
      const xml = raw.toString("utf8");
      for (const m of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
        const inner = m[1] ?? "";
        const pieces = [...inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => decodeXmlEntities(t[1] ?? ""));
        sharedStrings.push(pieces.join(""));
      }
    }
  }

  const sheetEntries = entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .slice(0, 5);

  const sheetBlocks: string[] = [];
  for (const sheet of sheetEntries) {
    const raw = extractZipEntryBuffer(buf, sheet);
    if (!raw) continue;
    const xml = raw.toString("utf8");
    const rows: string[] = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (rows.length >= 200) {
        rows.push("...(后续行已省略)");
        break;
      }
      const cells: string[] = [];
      for (const cMatch of (rowMatch[1] ?? "").matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cMatch[1] ?? "";
        const body = cMatch[2] ?? "";
        const type = attrs.match(/\bt="([^"]+)"/)?.[1] ?? "";
        let val = "";
        if (type === "s") {
          const idx = Number(body.match(/<v>(\d+)<\/v>/)?.[1] ?? "");
          val = Number.isInteger(idx) && idx >= 0 ? (sharedStrings[idx] ?? "") : "";
        } else if (type === "inlineStr") {
          val = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => decodeXmlEntities(t[1] ?? "")).join("");
        } else {
          val = decodeXmlEntities(body.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "");
        }
        cells.push(val.replace(/\r?\n/g, " ").trim());
      }
      if (cells.some(Boolean)) rows.push(cells.join("\t"));
    }
    if (rows.length) {
      sheetBlocks.push(`### ${basename(sheet.name, ".xml")}\n${rows.join("\n")}`);
    }
  }

  return {
    ok: true,
    text: `[XLSX 表格] ${basename(sourcePath)} (${formatSize(buf.length)})\n\n${sheetBlocks.join("\n\n") || "(未提取到单元格内容)"}`.slice(
      0,
      MAX_TEXT_CHARS,
    ),
  };
}

export function extractPptxText(buf: Buffer, sourcePath: string): AttachmentReadResult {
  let entries: ZipEntry[];
  try {
    entries = parseZipEntries(buf);
  } catch (err) {
    return { ok: false, text: `无法解析 PPTX 文件：${err instanceof Error ? err.message : String(err)}` };
  }
  const slides = entries
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .slice(0, 40);
  const out: string[] = [];
  for (const slide of slides) {
    const raw = extractZipEntryBuffer(buf, slide);
    if (!raw) continue;
    const text = [...raw.toString("utf8").matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)]
      .map((m) => decodeXmlEntities(m[1] ?? "").trim())
      .filter(Boolean)
      .join(" ");
    if (text) out.push(`[${basename(slide.name, ".xml")}] ${text}`);
  }
  return {
    ok: true,
    text: `[PPTX 演示文稿] ${basename(sourcePath)} (${formatSize(buf.length)})\n\n${out.join("\n") || "(未提取到文字内容)"}`.slice(
      0,
      MAX_TEXT_CHARS,
    ),
  };
}

export function extractZipArchive(buf: Buffer, sourcePath: string): AttachmentReadResult {
  let entries: ZipEntry[];
  try {
    entries = parseZipEntries(buf);
  } catch (err) {
    return { ok: false, text: `无法解析 ZIP 压缩包：${err instanceof Error ? err.message : String(err)}` };
  }

  const files = entries.filter((e) => !e.name.endsWith("/") && !e.name.startsWith("__MACOSX/"));
  const outDir = extractionDirFor(sourcePath);
  let extractedBytes = 0;
  const extractedList: string[] = [];
  const textPreviews: string[] = [];
  const imageAttachments: ContentPart[] = [];

  for (const entry of files.slice(0, MAX_EXTRACT_ENTRIES)) {
    const dest = safeExtractedPath(outDir, entry.name);
    if (!dest) continue;
    let data: Buffer | undefined;
    try {
      data = extractZipEntryBuffer(buf, entry);
    } catch {
      continue;
    }
    if (!data) continue;
    if (extractedBytes + data.length > MAX_EXTRACT_TOTAL_BYTES) {
      extractedList.push(`- ${entry.name} (${formatSize(entry.uncompressedSize)}, 超过解压体积上限未展开)`);
      continue;
    }
    extractedBytes += data.length;
    try {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data);
    } catch {
      continue;
    }
    extractedList.push(`- ${entry.name} (${formatSize(data.length)})\n  路径: ${dest}`);

    const ext = extname(entry.name).toLowerCase();
    const mime = IMAGE_MIME_BY_EXT[ext];
    if (mime && data.length <= MAX_IMAGE_BYTES && imageAttachments.length < 3) {
      imageAttachments.push(imagePart({ kind: "base64", data: data.toString("base64"), mediaType: mime }));
    } else if (textPreviews.length < 4 && data.length <= 24_000 && !looksBinaryBuffer(data)) {
      const snippet = decodeTextBuffer(data).trim().slice(0, 2000);
      if (snippet) {
        textPreviews.push(`--- ${entry.name} ---\n${snippet}`);
      }
    }
  }

  const sections = [
    `[ZIP 压缩包已自动解压] ${basename(sourcePath)} (${formatSize(buf.length)}, 共 ${files.length} 个文件)`,
    `解压目录: ${outDir}`,
    "",
    "文件列表：",
    ...(extractedList.length ? extractedList : ["(空压缩包)"]),
  ];
  if (imageAttachments.length) {
    sections.push("", `已自动附带前 ${imageAttachments.length} 张图片进行视觉查看；其余文件可调用 Read({ path: "<上面路径>" }) 读取。`);
  } else if (extractedList.length) {
    sections.push("", '提示：可调用 Read({ path: "<上面路径>" }) 读取压缩包内的任意图片或文档。');
  }
  if (textPreviews.length) {
    sections.push("", "## 压缩包内文本预览", ...textPreviews);
  }
  return {
    ok: true,
    text: sections.join("\n").slice(0, MAX_TEXT_CHARS),
    ...(imageAttachments.length ? { attachments: imageAttachments } : {}),
  };
}

function decodePdfLiteralString(raw: string): string {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\");
}

function extractPdfTextPureNode(buf: Buffer): string {
  const chunks: string[] = [];
  const latin = buf.toString("latin1");

  const collectFromStream = (content: string): void => {
    // Match (text) Tj and [(a) -10 (b)] TJ operators
    for (const m of content.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g)) {
      const t = decodePdfLiteralString(m[1] ?? "").trim();
      if (t) chunks.push(t);
    }
    for (const m of content.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
      const parts = [...(m[1] ?? "").matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)].map((p) =>
        decodePdfLiteralString(p[1] ?? ""),
      );
      const joined = parts.join("").trim();
      if (joined) chunks.push(joined);
    }
  };

  let cursor = 0;
  let streamsChecked = 0;
  while (cursor < latin.length && streamsChecked < 200) {
    const start = latin.indexOf("stream", cursor);
    if (start < 0) break;
    let dataStart = start + 6;
    if (latin[dataStart] === "\r" && latin[dataStart + 1] === "\n") dataStart += 2;
    else if (latin[dataStart] === "\n") dataStart += 1;
    const end = latin.indexOf("endstream", dataStart);
    if (end < 0) break;
    streamsChecked += 1;
    const streamBuf = buf.subarray(dataStart, end);
    try {
      const inflated = inflateSync(streamBuf, { maxOutputLength: MAX_EXTRACT_TOTAL_BYTES }).toString("latin1");
      collectFromStream(inflated);
    } catch {
      collectFromStream(streamBuf.toString("latin1"));
    }
    cursor = end + 9;
  }

  return chunks.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function extractPdfText(buf: Buffer, sourcePath: string): AttachmentReadResult {
  // 1. Prefer pdftotext when installed (handles CJK fonts/ToUnicode maps reliably)
  const cli = spawnSync("pdftotext", ["-enc", "UTF-8", sourcePath, "-"], {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  if (!cli.error && cli.status === 0 && cli.stdout?.trim()) {
    return {
      ok: true,
      text: `[PDF 文档] ${basename(sourcePath)} (${formatSize(buf.length)})\n\n${cli.stdout.trim()}`.slice(
        0,
        MAX_TEXT_CHARS,
      ),
    };
  }

  // 2. Pure-Node FlateDecode PDF text fallback
  const fallback = extractPdfTextPureNode(buf);
  if (fallback) {
    return {
      ok: true,
      text: `[PDF 文档] ${basename(sourcePath)} (${formatSize(buf.length)})\n\n${fallback}`.slice(
        0,
        MAX_TEXT_CHARS,
      ),
    };
  }

  return {
    ok: true,
    text: `[PDF 文档] ${basename(sourcePath)} (${formatSize(buf.length)}, 路径: ${sourcePath})\n未能直接提取出纯文本（可能是扫描件/纯图片 PDF，或使用了自定义编码字体）。`,
  };
}

function convertBmpToPngBase64(absPath: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  const script = [
    "Add-Type -AssemblyName System.Drawing",
    "$img = [System.Drawing.Image]::FromFile($env:WANWU_BMP_PATH)",
    "$ms = New-Object System.IO.MemoryStream",
    "$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)",
    "$img.Dispose()",
    "[Convert]::ToBase64String($ms.ToArray())",
  ].join("; ");
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 8000,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, WANWU_BMP_PATH: absPath },
  });
  if (r.status === 0 && r.stdout?.trim()) {
    return r.stdout.trim();
  }
  return undefined;
}

/**
 * Unified reader for workspace files & browser-downloaded attachments:
 * - Images (.png/.jpg/.jpeg/.webp/.gif/.bmp) -> returns multimodal base64 imagePart for vision models
 * - Office & Archives (.docx/.xlsx/.pptx/.zip/.pdf) -> extracts clean text + embedded images
 * - Plain text/logs/configs -> auto-detects UTF-8 / UTF-16LE / GB18030 and paginates with line numbers
 */
export function readFileOrAttachment(
  absPath: string,
  opts?: { offset?: number; limit?: number },
): AttachmentReadResult {
  const st = statSync(absPath);
  const ext = extname(absPath).toLowerCase();

  // 1. Standard images -> base64 imagePart
  const imageMime = IMAGE_MIME_BY_EXT[ext];
  if (imageMime) {
    if (st.size > MAX_IMAGE_BYTES) {
      return {
        ok: false,
        text: `图片文件过大（${formatSize(st.size)}，上限 10 MB）：${absPath}`,
      };
    }
    const buf = readFileSync(absPath);
    return {
      ok: true,
      text: `[图片文件已读取] ${basename(absPath)} (${imageMime}, ${formatSize(buf.length)}, 路径: ${absPath})\n已将图片内容附带给模型进行视觉识别与分析。`,
      attachments: [imagePart({ kind: "base64", data: buf.toString("base64"), mediaType: imageMime })],
    };
  }

  // 2. Windows BMP image -> convert to PNG on Windows
  if (ext === ".bmp") {
    if (st.size > MAX_IMAGE_BYTES) {
      return { ok: false, text: `BMP 图片过大（${formatSize(st.size)}）：${absPath}` };
    }
    const pngB64 = convertBmpToPngBase64(absPath);
    if (pngB64) {
      return {
        ok: true,
        text: `[图片文件已读取] ${basename(absPath)} (BMP 已转为 PNG, ${formatSize(st.size)}, 路径: ${absPath})\n已将图片内容附带给模型进行视觉识别与分析。`,
        attachments: [imagePart({ kind: "base64", data: pngB64, mediaType: "image/png" })],
      };
    }
    return { ok: true, text: `[BMP 图片] ${basename(absPath)} (${formatSize(st.size)}, 路径: ${absPath}) — 当前环境无法自动转码 BMP。` };
  }

  // 3. Structured document & archive attachments
  if (ext === ".docx" || ext === ".xlsx" || ext === ".pptx" || ext === ".zip" || ext === ".pdf") {
    if (st.size > 30 * 1024 * 1024) {
      return { ok: false, text: `附件体积过大（${formatSize(st.size)}，上限 30 MB）：${absPath}` };
    }
    const buf = readFileSync(absPath);
    if (ext === ".docx") return extractDocxTextAndImages(buf, absPath);
    if (ext === ".xlsx") return extractXlsxText(buf, absPath);
    if (ext === ".pptx") return extractPptxText(buf, absPath);
    if (ext === ".zip") return extractZipArchive(buf, absPath);
    return extractPdfText(buf, absPath);
  }

  // 4. Text / logs / configs / code (with UTF-16LE & GB18030 auto-detection + binary guard)
  const MAX_TEXT_FILE_BYTES = 20 * 1024 * 1024;
  if (st.size > MAX_TEXT_FILE_BYTES) {
    return {
      ok: false,
      text: `文本文件过大（${formatSize(st.size)}，上限 20 MB）：${absPath}。请先筛选日志或拆分后读取。`,
    };
  }
  const buf = readFileSync(absPath);
  if (looksBinaryBuffer(buf)) {
    return {
      ok: true,
      text: `[二进制文件] ${basename(absPath)} (${formatSize(buf.length)}, ${ext || "未知扩展名"}, 路径: ${absPath})\n该文件为非文本二进制格式，无法直接以纯文本展示。`,
    };
  }
  const text = decodeTextBuffer(buf);
  return {
    ok: true,
    text: paginateText(text, opts),
  };
}
