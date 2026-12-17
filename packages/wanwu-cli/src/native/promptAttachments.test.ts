import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectFilePaths,
  collectImagePaths,
  normalizeImageMediaType,
  normalizePromptText,
  resolvePromptAttachments,
  resolvePromptFileContext,
} from "./promptAttachments.js";

describe("promptAttachments", () => {
  it("reads string prompt and image paths", () => {
    expect(normalizePromptText({ prompt: "hello" })).toBe("hello");
    expect(collectImagePaths({ images: ["a.png", "", 1] })).toEqual(["a.png"]);
  });

  it("flattens ACP content-block prompts", () => {
    expect(
      normalizePromptText({
        prompt: [
          { type: "text", text: "看这张图" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      }),
    ).toBe("看这张图");
  });

  it("resolves file paths and inline base64", () => {
    const dir = mkdtempSync(join(tmpdir(), "wanwu-prompt-att-"));
    const png = join(dir, "shot.png");
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const parts = resolvePromptAttachments(dir, {
      images: ["shot.png", "missing.png"],
      attachments: [{ data: "QQ==", mediaType: "image/jpeg" }],
    });
    expect(parts).toHaveLength(2);
    expect(parts[0]?.type).toBe("image");
    expect(parts[1]?.type).toBe("image");
  });

  it("normalizes jpg alias", () => {
    expect(normalizeImageMediaType("image/jpg")).toBe("image/jpeg");
    expect(normalizeImageMediaType("application/pdf")).toBeUndefined();
  });

  it("resolves attached non-image files from workspace and WANWU_ATTACHMENTS_DIR", () => {
    const ws = mkdtempSync(join(tmpdir(), "wanwu-att-ws-"));
    const attDir = mkdtempSync(join(tmpdir(), "wanwu-att-user-"));
    writeFileSync(join(ws, "notes.txt"), "VPN tunnel error 502\n", "utf8");
    const extFile = join(attDir, "20261217-trace.log");
    writeFileSync(extFile, "ERROR: handshake timeout on peer 10.0.0.1\n", "utf8");
    const prev = process.env.WANWU_ATTACHMENTS_DIR;
    process.env.WANWU_ATTACHMENTS_DIR = attDir;
    try {
      expect(collectFilePaths({ files: ["notes.txt", "", 42] })).toEqual(["notes.txt"]);
      const resolved = resolvePromptFileContext(ws, { files: ["notes.txt", extFile] });
      expect(resolved.contextBlock).toContain("[ATTACHED_FILES]");
      expect(resolved.contextBlock).toContain("VPN tunnel error 502");
      expect(resolved.contextBlock).toContain("handshake timeout on peer 10.0.0.1");
      expect(resolved.contextBlock).toContain("[/ATTACHED_FILES]");
    } finally {
      if (prev === undefined) delete process.env.WANWU_ATTACHMENTS_DIR;
      else process.env.WANWU_ATTACHMENTS_DIR = prev;
    }
  });
});
