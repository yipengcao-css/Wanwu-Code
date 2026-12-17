import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ARTIFACT_MARKER_END, ARTIFACT_MARKER_START, toolCreateArtifact } from "./artifacts.js";
import { normalizeAskQuestions, toolAskUser } from "./askUserRpc.js";
import { normalizeSteps, toolUpdateFocus, toolUpdateSteps } from "./progressTools.js";

describe("Phase 2 Antigravity-grade tools", () => {
  it("normalizes and renders UpdateSteps / UpdateFocus", () => {
    const steps = normalizeSteps([
      { title: "检查配置", status: "done" },
      { title: "运行测试", status: "in_progress" },
      { title: "打包发布", status: "pending" },
    ]);
    expect(steps).toHaveLength(3);
    const res = toolUpdateSteps("s1", steps);
    expect(res.ok).toBe(true);
    expect(res.text).toContain("1/3 done");
    expect(res.text).toContain("运行测试");

    const focus = toolUpdateFocus("s1", "正在检查 Kusto VPN 日志");
    expect(focus.ok).toBe(true);
    expect(focus.text).toBe("正在检查 Kusto VPN 日志");
  });

  it("writes Markdown artifact under .wanwu/artifacts and embeds structured marker", () => {
    const root = mkdtempSync(join(tmpdir(), "wanwu-art-"));
    try {
      const res = toolCreateArtifact(root, "s1", {
        name: "../escape/../../plan_vpn.md",
        title: "VPN 网关排查计划",
        summary: "分三步排查隧道断连原因",
        kind: "plan",
        requestFeedback: true,
        content: "# VPN 网关排查计划\n\n> [!IMPORTANT]\n> 先查 Kusto 日志\n",
      });
      expect(res.ok).toBe(true);
      expect(res.text).toContain(".wanwu/artifacts/plan_vpn.md");
      expect(res.text).toContain(ARTIFACT_MARKER_START);
      expect(res.text).toContain(ARTIFACT_MARKER_END);
      const disk = readFileSync(join(root, ".wanwu", "artifacts", "plan_vpn.md"), "utf8");
      expect(disk).toContain("先查 Kusto 日志");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("normalizes AskUser questions and falls back gracefully outside ACP stdio", async () => {
    const qs = normalizeAskQuestions([
      {
        question: "邮件使用哪个模板？",
        options: ["(推荐) Sev C 中文首响", "Sev B 中文首响", "Convert 英文转微软"],
      },
    ]);
    expect(qs).toHaveLength(1);
    const prev = process.env.WANWU_ACP_STDIO;
    delete process.env.WANWU_ACP_STDIO;
    try {
      const res = await toolAskUser("s1", qs);
      expect(res.ok).toBe(false);
      expect(res.text).toContain("邮件使用哪个模板");
    } finally {
      if (prev !== undefined) process.env.WANWU_ACP_STDIO = prev;
    }
  });
});
