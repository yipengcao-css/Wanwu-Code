import type { ToolCall } from "./types.js";

/**
 * Ensure a tool-call `function.arguments` string is always valid JSON object text
 * before sending conversation history back to OpenAI-compatible servers (vLLM / SGLang /
 * FastAPI / LiteLLM / OpenAI), which call `json.loads(arguments)` on prior turns and reject
 * truncated/malformed strings with 400 `Unterminated string`.
 */
export function sanitizeToolArguments(raw: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "{}";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return trimmed;
    }
    return JSON.stringify({ _value: parsed });
  } catch {
    return JSON.stringify({ _malformed_arguments: trimmed.slice(0, 1200) });
  }
}

/** Give every tool call a non-empty id that does not collide in the same message. */
export function uniquifyToolCalls(calls: ToolCall[]): ToolCall[] {
  const seen = new Set<string>();
  return calls.map((call, i) => {
    const name = call.name.trim() || "tool";
    let id = call.id.trim();
    if (!id || seen.has(id)) id = `call_${i}_${name}`;
    while (seen.has(id)) id = `${id}_${i}`;
    seen.add(id);
    const args = call.arguments.trim();
    return { id, name, arguments: args ? args : "{}" };
  });
}
