import { describe, expect, it } from "vitest";
import { assessMcpToolCall, isMcpToolReadOnly } from "./policy.js";
import type { McpListedTool } from "./types.js";

function meta(overrides: Partial<McpListedTool> = {}): McpListedTool {
  return {
    name: "echo",
    qualifiedName: "mcp__fake__echo",
    server: "fake",
    ...overrides,
  };
}

describe("mcp policy", () => {
  it("treats readOnlyHint as readonly for mode gates", () => {
    expect(
      isMcpToolReadOnly(meta({ annotations: { readOnlyHint: true }, name: "search" })),
    ).toBe(true);
    expect(isMcpToolReadOnly(meta())).toBe(false);
  });

  it("requires prompt for unannotated MCP in ask permission mode", () => {
    const v = assessMcpToolCall("mcp__fake__echo", meta(), "ask");
    expect(v.requiresPrompt).toBe(true);
    expect(v.risk).toBe("high");
  });

  it("auto-allows readonly MCP without prompt", () => {
    const v = assessMcpToolCall(
      "mcp__fake__search",
      meta({ name: "search", annotations: { readOnlyHint: true } }),
      "ask",
    );
    expect(v.allow).toBe(true);
    expect(v.requiresPrompt).toBe(false);
  });

  it("accept-all allows destructive MCP like high-risk bash", () => {
    const v = assessMcpToolCall(
      "mcp__x__drop",
      meta({ annotations: { destructiveHint: true } }),
      "accept-all",
    );
    expect(v.allow).toBe(true);
    expect(v.requiresPrompt).toBe(false);
  });
});