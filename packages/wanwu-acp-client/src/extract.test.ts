import { describe, expect, it } from "vitest";
import {
  extractArtifact,
  extractFocus,
  extractSteps,
  extractText,
  extractThought,
  extractTool,
  extractWorkflowState,
  formatPermissionSummary,
} from "./extract.js";

describe("acp extract", () => {
  it("does not treat tool dumps as chat text", () => {
    expect(
      extractText({
        update: {
          sessionUpdate: "tool_call",
          title: "Read",
          status: "completed",
          content: { type: "text", text: "1|# huge file\n2|const x = 1\n" },
        },
      }),
    ).toBeUndefined();
  });

  it("keeps thoughts off the answer stream", () => {
    expect(
      extractText({
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "planning" },
        },
      }),
    ).toBeUndefined();
    expect(
      extractThought({
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "planning" },
        },
      }),
    ).toBe("planning");
  });

  it("reads assistant chunks and tool chips", () => {
    expect(
      extractText({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello" },
        },
      }),
    ).toBe("hello");
    const chip = extractTool({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "Read",
        status: "completed",
        content: { type: "text", text: "ok" },
      },
    });
    expect(chip?.title).toBe("Read");
    expect(chip?.detail).toBe("ok");
    const child = extractTool({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t2",
        title: "Read",
        status: "completed",
        content: { type: "text", text: "ok", subagentId: "sub-1" },
      },
    });
    expect(child?.subagentId).toBe("sub-1");
    const long = "q".repeat(500);
    const kept = extractTool({
      update: {
        sessionUpdate: "tool_call",
        title: "WebSearch",
        status: "pending",
        content: { type: "text", text: long },
      },
    });
    expect(kept?.detail?.length).toBe(500);
  });

  it("reads workflow_state updates", () => {
    expect(
      extractWorkflowState({
        update: { sessionUpdate: "workflow_state", workflowState: "acting" },
      }),
    ).toBe("acting");
    expect(
      extractWorkflowState({
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } },
      }),
    ).toBeUndefined();
  });

  it("formats bash JSON into a readable command", () => {
    expect(formatPermissionSummary("Bash", JSON.stringify({ command: "pnpm test" }), "shell")).toBe(
      "将运行命令\npnpm test\n原因：shell",
    );
    expect(formatPermissionSummary("Edit", "src/a.ts")).toContain("src/a.ts");
    expect(formatPermissionSummary("WebFetch", "https://example.com")).toContain("将访问网络");
  });

  it("extracts Phase 2 steps_update, focus_update, and artifact_update", () => {
    const steps = extractSteps({
      update: {
        sessionUpdate: "steps_update",
        steps: [
          { title: "Step A", status: "done" },
          { title: "Step B", status: "in_progress" },
        ],
      },
    });
    expect(steps).toEqual([
      { title: "Step A", status: "done" },
      { title: "Step B", status: "in_progress" },
    ]);
    expect(
      extractFocus({ update: { sessionUpdate: "focus_update", focus: "Running tests" } }),
    ).toBe("Running tests");
    const art = extractArtifact({
      update: {
        sessionUpdate: "artifact_update",
        artifact: {
          id: "art-1",
          name: "plan.md",
          title: "Plan",
          summary: "Summary",
          kind: "plan",
          path: ".wanwu/artifacts/plan.md",
          content: "# Plan",
          requestFeedback: true,
          createdAt: "2026-12-17T00:00:00Z",
        },
      },
    });
    expect(art?.kind).toBe("plan");
    expect(art?.requestFeedback).toBe(true);
  });
});
