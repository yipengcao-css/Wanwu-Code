import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildSystem, parseEditorContext } from "./agentPrompt.js";

describe("parseEditorContext", () => {
  it("extracts active file and open tabs", () => {
    const prompt = `[MODE=agent]
[EDITOR_CONTEXT]
Active file: src/a.ts
Open tabs: src/a.ts, src/b.ts, README.md
Preview:
\`\`\`
const x = 1
\`\`\`
[/EDITOR_CONTEXT]
fix the bug`;
    const ctx = parseEditorContext(prompt);
    expect(ctx.activePath).toBe("src/a.ts");
    expect(ctx.openTabs).toEqual(["src/a.ts", "src/b.ts", "README.md"]);
  });

  it("accepts legacy Open file label", () => {
    const ctx = parseEditorContext("[EDITOR_CONTEXT]\nOpen file: foo.ts\n[/EDITOR_CONTEXT]");
    expect(ctx.activePath).toBe("foo.ts");
    expect(ctx.openTabs).toEqual(["foo.ts"]);
  });

  it("returns empty when no block", () => {
    expect(parseEditorContext("hello")).toEqual({ openTabs: [] });
  });

  it("extracts the current selection", () => {
    const ctx = parseEditorContext(`[EDITOR_CONTEXT]
Active file: src/a.ts
Selection (src/a.ts:10-12):
\`\`\`
const x = 1
\`\`\`
[/EDITOR_CONTEXT]`);
    expect(ctx.selection).toEqual({
      path: "src/a.ts",
      startLine: 10,
      endLine: 12,
      text: "const x = 1",
    });
  });

  it("extracts the caret window and active-file diagnostics", () => {
    const ctx = parseEditorContext(`[EDITOR_CONTEXT]
Active file: src/a.ts
Cursor: src/a.ts:40:2
Around cursor (src/a.ts:16-64):
\`\`\`
40|const x = 1
\`\`\`
Diagnostics:
src/a.ts:40:2 error boom
[/EDITOR_CONTEXT]`);
    expect(ctx.cursor).toEqual({
      path: "src/a.ts",
      line: 40,
      column: 2,
      startLine: 16,
      endLine: 64,
      text: "40|const x = 1",
    });
    expect(ctx.diagnostics).toBe("src/a.ts:40:2 error boom");
    expect(ctx.recentFiles).toBeUndefined();
  });

  it("extracts recently viewed files without the active file requirement", () => {
    const ctx = parseEditorContext(`[EDITOR_CONTEXT]
Active file: src/a.ts
Recent files: src/b.ts, src/c.ts
[/EDITOR_CONTEXT]`);
    expect(ctx.recentFiles).toEqual(["src/b.ts", "src/c.ts"]);
  });

  it("keeps a drive-letter path on the caret", () => {
    const ctx = parseEditorContext(`[EDITOR_CONTEXT]
Cursor: C:/foo/a.ts:40:3
Around cursor (C:/foo/a.ts:16-64):
\`\`\`
40|const x = 1
\`\`\`
[/EDITOR_CONTEXT]`);
    expect(ctx.cursor).toEqual({
      path: "C:/foo/a.ts",
      line: 40,
      column: 3,
      startLine: 16,
      endLine: 64,
      text: "40|const x = 1",
    });
  });
});

describe("buildSystem skills", () => {
  it("includes catalog every turn and full body when name is mentioned", () => {
    const home = mkdtempSync(join(tmpdir(), "wanwu-sys-skills-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const pack = join(home, ".wanwu", "skill-packs", "azure-ops", "kusto-adx");
    mkdirSync(pack, { recursive: true });
    writeFileSync(
      join(pack, "SKILL.md"),
      "---\nname: kusto-adx\ndescription: ADX ops\n---\n\nFull kusto skill body marker XYZ.\n",
      "utf8",
    );
    const root = mkdtempSync(join(tmpdir(), "wanwu-sys-ws-"));
    const sys = buildSystem(
      {
        workspaceRoot: root,
        sessionId: "s1",
        permissionMode: "ask",
        mode: "agent",
      },
      "agent",
      [],
      { openTabs: [] },
      "run kusto-adx probe",
    );
    expect(sys).toContain("Available skills");
    expect(sys).toContain("kusto-adx");
    expect(sys).toContain("Full kusto skill body marker XYZ");
    vi.unstubAllEnvs();
  });
});
