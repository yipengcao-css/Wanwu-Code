import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  decodeTextBuffer,
  extractDocxTextAndImages,
  extractXlsxText,
  extractZipArchive,
  readFileOrAttachment,
} from "./attachmentReader.js";

/** Build a valid minimal ZIP archive in memory (stored or deflate) for testing. */
function makeZip(files: Array<{ name: string; data: Buffer; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const method = f.deflate ? 8 : 0;
    const payload = f.deflate ? deflateRawSync(f.data) : f.data;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(f.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe("attachmentReader", () => {
  it("reads PNG image files as multimodal base64 imagePart", () => {
    const dir = mkdtempSync(join(tmpdir(), "wanwu-att-img-"));
    try {
      const pngPath = join(dir, "error-shot.png");
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
        "base64",
      );
      writeFileSync(pngPath, tinyPng);
      const res = readFileOrAttachment(pngPath);
      expect(res.ok).toBe(true);
      expect(res.text).toContain("error-shot.png");
      expect(res.attachments).toHaveLength(1);
      expect(res.attachments?.[0]?.type).toBe("image");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("decodes UTF-16LE BOM Windows logs cleanly", () => {
    const body = Buffer.from("VPN Gateway status: Disconnected\r\n错误代码 403", "utf16le");
    const withBom = Buffer.concat([Buffer.from([0xff, 0xfe]), body]);
    expect(decodeTextBuffer(withBom)).toContain("VPN Gateway status: Disconnected");
    expect(decodeTextBuffer(withBom)).toContain("错误代码 403");
  });

  it("extracts text and embedded images from DOCX files", () => {
    const dlDir = mkdtempSync(join(tmpdir(), "wanwu-att-dl-"));
    const prev = process.env.WANWU_BROWSER_DOWNLOAD_DIR;
    process.env.WANWU_BROWSER_DOWNLOAD_DIR = dlDir;
    try {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
        "base64",
      );
      const docXml = `<w:document><w:body><w:p><w:r><w:t>WAF 规则拦截详情</w:t></w:r></w:p><w:p><w:r><w:t>RuleId: 942100</w:t></w:r></w:p></w:body></w:document>`;
      const docx = makeZip([
        { name: "word/document.xml", data: Buffer.from(docXml, "utf8"), deflate: true },
        { name: "word/media/image1.png", data: tinyPng },
      ]);
      const res = extractDocxTextAndImages(docx, join(dlDir, "case.docx"));
      expect(res.ok).toBe(true);
      expect(res.text).toContain("WAF 规则拦截详情");
      expect(res.text).toContain("RuleId: 942100");
      expect(res.attachments).toHaveLength(1);
    } finally {
      if (prev === undefined) delete process.env.WANWU_BROWSER_DOWNLOAD_DIR;
      else process.env.WANWU_BROWSER_DOWNLOAD_DIR = prev;
      rmSync(dlDir, { recursive: true, force: true });
    }
  });

  it("extracts rows from XLSX spreadsheets", () => {
    const shared = `<sst><si><t>Resource</t></si><si><t>Status</t></si><si><t>vpn-gw-01</t></si></sst>`;
    const sheet = `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>502</v></c></row></sheetData></worksheet>`;
    const xlsx = makeZip([
      { name: "xl/sharedStrings.xml", data: Buffer.from(shared, "utf8"), deflate: true },
      { name: "xl/worksheets/sheet1.xml", data: Buffer.from(sheet, "utf8"), deflate: true },
    ]);
    const res = extractXlsxText(xlsx, "report.xlsx");
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Resource\tStatus");
    expect(res.text).toContain("vpn-gw-01\t502");
  });

  it("extracts ZIP archives, previews logs, and attaches inner screenshots", () => {
    const dlDir = mkdtempSync(join(tmpdir(), "wanwu-att-zip-"));
    const prev = process.env.WANWU_BROWSER_DOWNLOAD_DIR;
    process.env.WANWU_BROWSER_DOWNLOAD_DIR = dlDir;
    try {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
        "base64",
      );
      const zip = makeZip([
        { name: "logs/error.log", data: Buffer.from("ERROR 502 Bad Gateway on AppGw", "utf8"), deflate: true },
        { name: "shots/capture.png", data: tinyPng },
      ]);
      const res = extractZipArchive(zip, join(dlDir, "attachments.zip"));
      expect(res.ok).toBe(true);
      expect(res.text).toContain("logs/error.log");
      expect(res.text).toContain("ERROR 502 Bad Gateway on AppGw");
      expect(res.text).toContain("shots/capture.png");
      expect(res.attachments).toHaveLength(1);
    } finally {
      if (prev === undefined) delete process.env.WANWU_BROWSER_DOWNLOAD_DIR;
      else process.env.WANWU_BROWSER_DOWNLOAD_DIR = prev;
      rmSync(dlDir, { recursive: true, force: true });
    }
  });
});
