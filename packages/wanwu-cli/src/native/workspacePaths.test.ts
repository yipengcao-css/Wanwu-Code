import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertInsideWorkspace, PathSandboxError } from "./workspacePaths.js";
import { minimalBashEnv, toolListDir, toolRead } from "./tools.js";

describe("workspacePaths", () => {
  it("allows normal in-workspace paths", () => {
    const root = mkdtempSync(join(tmpdir(), "wanwu-ws-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "x", "utf8");
    expect(assertInsideWorkspace(root, "src/a.ts")).toContain("src");
  });

  it("rejects .. escape", () => {
    const root = mkdtempSync(join(tmpdir(), "wanwu-ws-"));
    expect(() => assertInsideWorkspace(root, "../outside")).toThrow(PathSandboxError);
  });

  it("allows paths under WANWU_SKILLS_ROOT", () => {
    const root = mkdtempSync(join(tmpdir(), "wanwu-ws-"));
    const packParent = mkdtempSync(join(tmpdir(), "wanwu-pack-"));
    const pack = join(packParent, ".wanwu", "skill-packs", "azure-ops");
    mkdirSync(join(pack, "_shared", "scripts"), { recursive: true });
    writeFileSync(join(pack, "_shared", "scripts", "q.py"), "print(1)", "utf8");
    const prev = process.env.WANWU_SKILLS_ROOT;
    process.env.WANWU_SKILLS_ROOT = pack;
    try {
      const abs = assertInsideWorkspace(root, join(pack, "_shared", "scripts", "q.py"));
      expect(abs).toContain("q.py");
      // Even when nested under a `.wanwu` parent folder outside workspace, Read & ListDir must not be blocked by workspace .wanwuignore
      const readRes = toolRead(root, join(pack, "_shared", "scripts", "q.py"));
      expect(readRes.ok).toBe(true);
      expect(readRes.text).toContain("print(1)");
      const listRes = toolListDir(root, join(pack, "_shared"));
      expect(listRes.ok).toBe(true);
      expect(listRes.text).toContain("scripts/");
    } finally {
      if (prev === undefined) delete process.env.WANWU_SKILLS_ROOT;
      else process.env.WANWU_SKILLS_ROOT = prev;
    }
  });

  it("allows reading browser downloads but blocks writing to them", () => {
    const root = mkdtempSync(join(tmpdir(), "wanwu-ws-"));
    const dlDir = mkdtempSync(join(tmpdir(), "wanwu-bdown-"));
    const imgPath = join(dlDir, "shot.png");
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
      "base64",
    );
    writeFileSync(imgPath, tinyPng);
    const prev = process.env.WANWU_BROWSER_DOWNLOAD_DIR;
    process.env.WANWU_BROWSER_DOWNLOAD_DIR = dlDir;
    try {
      const readRes = toolRead(root, imgPath);
      expect(readRes.ok).toBe(true);
      expect(readRes.attachments).toHaveLength(1);
      expect(readRes.attachments?.[0]?.type).toBe("image");
      expect(() => assertInsideWorkspace(root, imgPath)).toThrow(PathSandboxError);
    } finally {
      if (prev === undefined) delete process.env.WANWU_BROWSER_DOWNLOAD_DIR;
      else process.env.WANWU_BROWSER_DOWNLOAD_DIR = prev;
    }
  });

  it("rejects symlink escape", () => {
    const root = mkdtempSync(join(tmpdir(), "wanwu-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "wanwu-out-"));
    writeFileSync(join(outside, "secret.txt"), "secret", "utf8");
    symlinkSync(outside, join(root, "link"), "dir");
    expect(() => assertInsideWorkspace(root, "link/secret.txt")).toThrow(PathSandboxError);
  });
});

describe("minimalBashEnv", () => {
  it("strips API keys and tokens", () => {
    const env = minimalBashEnv({
      PATH: "/usr/bin",
      OPENAI_API_KEY: "sk-x",
      ANTHROPIC_API_KEY: "sk-y",
      MY_TOKEN: "t",
      NODE_ENV: "test",
    } as NodeJS.ProcessEnv);
    expect(env.PATH).toBe("/usr/bin");
    expect(env.NODE_ENV).toBe("test");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.MY_TOKEN).toBeUndefined();
  });
});
