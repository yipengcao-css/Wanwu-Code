import { flattenText } from "./content.js";
import { mapHttpError, mapNetworkError } from "./errors.js";
import { fetchWithRetry, readStreamChunk } from "./http.js";
import { uniquifyToolCalls } from "./toolCalls.js";
import {
  ProviderError,
  type ChatRequest,
  type ChatResponse,
  type FetchLike,
  type ResolvedProvider,
  type StreamChunk,
  type ToolCall,
  type Usage,
} from "./types.js";

type AnthropicContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source:
        | { type: "base64"; media_type: string; data: string }
        | { type: "url"; url: string };
    }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };

function toAnthropicMessages(messages: ChatRequest["messages"]): Array<{
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}> {
  const out: Array<{ role: "user" | "assistant"; content: string | AnthropicContentBlock[] }> = [];

  for (const m of messages) {
    if (m.role === "system") continue;

    if (m.role === "tool") {
      out.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: m.toolCallId ?? "",
            content: typeof m.content === "string" ? m.content : "",
          },
        ],
      });
      continue;
    }

    if (m.role === "assistant" && m.toolCalls?.length) {
      const blocks: AnthropicContentBlock[] = [];
      const text = typeof m.content === "string" ? m.content : "";
      if (text.trim()) {
        blocks.push({ type: "text", text });
      }
      for (const tc of m.toolCalls) {
        let input: Record<string, unknown> = {};
        try {
          input = JSON.parse(tc.arguments || "{}") as Record<string, unknown>;
        } catch {
          input = {};
        }
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input,
        });
      }
      out.push({ role: "assistant", content: blocks });
      continue;
    }

    if (Array.isArray(m.content)) {
      const blocks: AnthropicContentBlock[] = [];
      for (const p of m.content) {
        if (p.type === "text") {
          blocks.push({ type: "text", text: p.text });
        } else if (p.type === "image" && p.source.kind === "base64") {
          blocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: p.source.mediaType,
              data: p.source.data,
            },
          });
        } else if (p.type === "image" && p.source.kind === "url") {
          blocks.push({
            type: "image",
            source: { type: "url", url: p.source.url },
          });
        }
      }
      out.push({
        role: m.role === "assistant" ? "assistant" : "user",
        content: blocks,
      });
      continue;
    }

    out.push({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content,
    });
  }

  const merged: typeof out = [];
  for (const msg of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      const prevBlocks = Array.isArray(prev.content)
        ? prev.content
        : prev.content.trim()
          ? [{ type: "text" as const, text: prev.content }]
          : [];
      const msgBlocks = Array.isArray(msg.content)
        ? msg.content
        : msg.content.trim()
          ? [{ type: "text" as const, text: msg.content }]
          : [];
      prev.content = [...prevBlocks, ...msgBlocks];
    } else {
      merged.push(msg);
    }
  }
  return merged;
}

/**
 * Anthropic streaming chat (SSE).
 * Emits text deltas via onChunk; assembles tool_use blocks at the end.
 */
export async function completeAnthropicStream(
  resolved: ResolvedProvider,
  request: ChatRequest,
  fetchImpl: FetchLike = fetch,
  onChunk?: (chunk: StreamChunk) => void,
  opts?: { signal?: AbortSignal; promptCaching?: boolean },
): Promise<ChatResponse> {
  const model = request.model ?? resolved.model;
  const url = `${resolved.baseUrl.replace(/\/$/, "")}/v1/messages`;
  const system = request.messages
    .filter((m) => m.role === "system")
    .map((m) => flattenText(m.content))
    .filter(Boolean)
    .join("\n\n");
  const enableCache = opts?.promptCaching !== false && process.env.WANWU_PROMPT_CACHE !== "0";

  const body: Record<string, unknown> = {
    model,
    max_tokens: request.maxTokens ?? 2048,
    temperature: request.temperature ?? 0.2,
    system: system
      ? enableCache
        ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }]
        : system
      : undefined,
    messages: toAnthropicMessages(request.messages),
    stream: true,
  };

  if (request.tools?.length) {
    body.tools = request.tools.map((t, idx) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(enableCache && idx === request.tools!.length - 1
        ? { cache_control: { type: "ephemeral" } }
        : {}),
    }));
    body.tool_choice = request.toolChoice === "none" ? { type: "none" } : { type: "auto" };
  }

  let res: Response;
  try {
    res = await fetchWithRetry(
      fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": resolved.apiKey ?? "",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      },
      { signal: opts?.signal },
    );
  } catch (err) {
    throw mapNetworkError(resolved.id, err);
  }

  if (!res.ok) {
    const bodyText = await res.text();
    throw mapHttpError(resolved.id, res.status, bodyText);
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw mapNetworkError(resolved.id, new Error("no response body"));
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let reasoning = "";
  let usage: Usage | undefined;
  const toolCalls = new Map<number, { id: string; name: string; inputJson: string }>();
  let currentToolIndex = -1;

  for (;;) {
    const { done, value } = await readStreamChunk(reader, { signal: opts?.signal });
    if (done) {
      buffer += decoder.decode().replace(/\r\n/g, "\n");
      if (buffer.trim()) buffer += "\n\n";
    } else {
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    }

    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const lines = raw.split("\n");
      let event = "";
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
      const data = dataLines.join("\n").trim();
      if (!data) continue;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(data) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (event === "error" || parsed.type === "error") {
        const errObj = (parsed.error as { type?: string; message?: string } | undefined) ?? {};
        const errType = errObj.type ?? "stream_error";
        const errMsg = errObj.message ?? data.slice(0, 300);
        throw new ProviderError({
          code: errType === "rate_limit_error" ? "rate_limit" : errType === "authentication_error" ? "auth" : "unknown",
          provider: resolved.id,
          message: `anthropic stream error (${errType}): ${errMsg}`,
          hint: "Anthropic stream returned an error event; retry or check provider status.",
        });
      }

      if (event === "message_start") {
        const u = (
          parsed.message as {
            usage?: {
              input_tokens?: number;
              output_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            };
          }
        )?.usage;
        if (u) {
          const inputTokens = u.input_tokens ?? 0;
          const outputTokens = u.output_tokens ?? 0;
          usage = {
            inputTokens,
            outputTokens,
            totalTokens: inputTokens + outputTokens,
            ...(typeof u.cache_read_input_tokens === "number"
              ? { cacheReadTokens: u.cache_read_input_tokens }
              : {}),
            ...(typeof u.cache_creation_input_tokens === "number"
              ? { cacheCreationTokens: u.cache_creation_input_tokens }
              : {}),
          };
        }
      } else if (event === "message_delta") {
        const u = parsed.usage as { output_tokens?: number } | undefined;
        if (u?.output_tokens !== undefined) {
          usage = {
            ...usage,
            inputTokens: usage?.inputTokens ?? 0,
            outputTokens: u.output_tokens,
            totalTokens: (usage?.inputTokens ?? 0) + u.output_tokens,
          };
        }
      } else if (event === "content_block_start") {
        const block = parsed.content_block as { type?: string; id?: string; name?: string };
        if (block?.type === "tool_use") {
          currentToolIndex = typeof parsed.index === "number" ? parsed.index : toolCalls.size;
          toolCalls.set(currentToolIndex, {
            id: block.id ?? "",
            name: block.name ?? "",
            inputJson: "",
          });
        }
      } else if (event === "content_block_delta") {
        const delta = parsed.delta as
          | { type?: string; text?: string; thinking?: string; partial_json?: string }
          | undefined;
        if (delta?.type === "text_delta" && delta.text) {
          text += delta.text;
          onChunk?.({ text: delta.text, done: false });
        } else if (delta?.type === "thinking_delta" && delta.thinking) {
          reasoning += delta.thinking;
          onChunk?.({ thought: delta.thinking, done: false });
        } else if (delta?.type === "input_json_delta" && delta.partial_json) {
          const toolIdx = typeof parsed.index === "number" ? parsed.index : currentToolIndex;
          const existing = toolCalls.get(toolIdx);
          if (existing) existing.inputJson += delta.partial_json;
        }
      } else if (event === "message_stop") {
        onChunk?.({ done: true });
      }
    }
    if (done) break;
  }

  const finalToolCalls: ToolCall[] = uniquifyToolCalls(
    [...toolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, t]) => t)
      .filter((t) => t.name)
      .map((t) => ({
        id: t.id || `toolu_${t.name}`,
        name: t.name,
        arguments: t.inputJson || "{}",
      })),
  );

  return {
    text: text.trim(),
    provider: resolved.id,
    model,
    toolCalls: finalToolCalls.length ? finalToolCalls : undefined,
    reasoning: reasoning || undefined,
    usage,
  };
}
