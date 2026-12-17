import { describe, expect, it } from "vitest";
import { sanitizeToolArguments, uniquifyToolCalls } from "./toolCalls.js";

describe("uniquifyToolCalls", () => {
  it("gives two same-named calls different ids", () => {
    const calls = uniquifyToolCalls([
      { id: "call_WebSearch", name: "WebSearch", arguments: '{"query":"a"}' },
      { id: "call_WebSearch", name: "WebSearch", arguments: "" },
    ]);
    expect(calls.map((c) => c.id)).toEqual(["call_WebSearch", "call_1_WebSearch"]);
    expect(calls[1]?.arguments).toBe("{}");
  });
});

describe("sanitizeToolArguments", () => {
  it("keeps valid JSON objects verbatim and wraps truncated/malformed JSON safely", () => {
    expect(sanitizeToolArguments('{"path":"README.md"}')).toBe('{"path":"README.md"}');
    expect(sanitizeToolArguments("")).toBe("{}");

    const broken = '{"action":"click","target":"获取附件并读取';
    const fixed = sanitizeToolArguments(broken);
    expect(() => JSON.parse(fixed)).not.toThrow();
    expect(JSON.parse(fixed)).toEqual({ _malformed_arguments: broken });

    expect(JSON.parse(sanitizeToolArguments("[1,2,3]"))).toEqual({ _value: [1, 2, 3] });
  });
});
