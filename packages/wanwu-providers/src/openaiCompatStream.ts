import { flattenText } from "./content.js";
import { mapHttpError, mapNetworkError } from "./errors.js";
import { sanitizeToolArguments, uniquifyToolCalls } from "./toolCalls.js";
import { fetchWithRetry, readStreamChunk } from "./http.js";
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

function emitReasoning(baseUrl: string): boolean {
  return !/api\.openai\.com/i.test(baseUrl);
}

function toApiMessages(messages: ChatRequest["messages"], baseUrl: string): unknown[] {
  const passReasoning = emitReasoning(baseUrl);
  return messages.map((m) => {
    if (m.role === "tool") {
      return {
        role: "tool",
        tool_call_id: m.toolCallId,
        content: flattenText(m.content),
      };
    }
    if (m.role === "assistant" && (m.toolCalls?.length || m.reasoning)) {
      const payload: Record<string, unknown> = {
        role: "assistant",
        content: typeof m.content === "string" ? m.content || null : m.content,
      };
      if (m.toolCalls?.length) {
        payload.tool_calls = m.toolCalls.map((t) => ({
          id: t.id,
          type: "function",
          function: { name: t.name, arguments: sanitizeToolArguments(t.arguments) },
        }));
      }
      if (passReasoning && m.reasoning) payload.reasoning_content = m.reasoning;
      return payload;
    }
    if (Array.isArray(m.content)) {
      return {
        role: m.role,
        content: m.content.map((p) => {
          if (p.type === "text") return { type: "text", text: p.text };
          if (p.type === "image" && p.source.kind === "base64") {
            return {
              type: "image_url",
              image_url: {
                url: `data:${p.source.mediaType};base64,${p.source.data}`,
              },
            };
          }
          if (p.type === "image" && p.source.kind === "url") {
            return { type: "image_url", image_url: { url: p.source.url } };
          }
          return { type: "text", text: "" };
        }),
      };
    }
    return { role: m.role, content: m.content };
  });
}

/**
 * OpenAI-compat streaming chat (SSE).
 * Emits text deltas via onChunk; assembles tool_calls at the end.
 */
export async function completeOpenAiCompatStream(
  resolved: ResolvedProvider,
  request: ChatRequest,
  fetchImpl: FetchLike = fetch,
  onChunk?: (chunk: StreamChunk) => void,
  opts?: { signal?: AbortSignal; streamUsage?: boolean },
): Promise<ChatResponse> {
  const model = request.model ?? resolved.model;
  const url = `${resolved.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (resolved.apiKey) {
    headers.authorization = `Bearer ${resolved.apiKey}`;
  }

  const body: Record<string, unknown> = {
    model,
    messages: toApiMessages(request.messages, resolved.baseUrl),
    temperature: request.temperature ?? 0.2,
    max_tokens: request.maxTokens ?? 2048,
    stream: true,
    ...(opts?.streamUsage !== false ? { stream_options: { include_usage: true } } : {}),
  };

  if (request.tools?.length) {
    body.tools = request.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
    body.tool_choice = request.toolChoice ?? "auto";
  }

  let res: Response;
  try {
    res = await fetchWithRetry(
      fetchImpl,
      url,
      {
        method: "POST",
        headers,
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
  const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
  let lastImplicitToolIndex = -1;

  const processDataLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === "[DONE]") {
      onChunk?.({ done: true });
      return;
    }
    let parsed: {
      error?: { message?: string; code?: string | number; type?: string };
      choices?: Array<{
        delta?: {
          content?: string;
          reasoning_content?: string;
          reasoning?: string;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string;
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
        prompt_cache_hit_tokens?: number;
      };
    };
    try {
      parsed = JSON.parse(data) as typeof parsed;
    } catch {
      return;
    }
    if (parsed.error) {
      const msg = parsed.error.message || JSON.stringify(parsed.error);
      throw new ProviderError({
        code: "unknown",
        provider: resolved.id,
        message: `${resolved.id} stream error: ${msg}`,
        hint: "Upstream provider returned an inline error inside the SSE stream; retry or inspect model/gateway.",
      });
    }
    if (parsed.usage) {
      const u = parsed.usage;
      const inputTokens = u.prompt_tokens ?? 0;
      const outputTokens = u.completion_tokens ?? 0;
      const cacheReadTokens =
        typeof u.prompt_tokens_details?.cached_tokens === "number"
          ? u.prompt_tokens_details.cached_tokens
          : typeof u.prompt_cache_hit_tokens === "number"
            ? u.prompt_cache_hit_tokens
            : undefined;
      usage = {
        inputTokens,
        outputTokens,
        totalTokens: u.total_tokens ?? inputTokens + outputTokens,
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      };
    }
    const delta = parsed.choices?.[0]?.delta;
    const thought = delta?.reasoning_content || delta?.reasoning;
    if (thought) {
      reasoning += thought;
      onChunk?.({ thought, done: false });
    }
    if (delta?.content) {
      text += delta.content;
      onChunk?.({ text: delta.content, done: false });
    }
    for (const tc of delta?.tool_calls ?? []) {
      let i: number;
      if (typeof tc.index === "number") {
        i = tc.index;
      } else if (tc.id) {
        const matched = [...toolCalls.entries()].find(([, v]) => v.id === tc.id);
        i = matched ? matched[0] : toolCalls.size;
        lastImplicitToolIndex = i;
      } else {
        i = lastImplicitToolIndex >= 0 ? lastImplicitToolIndex : 0;
      }
      const existing = toolCalls.get(i) ?? { id: "", name: "", arguments: "" };
      if (tc.id) existing.id = tc.id;
      if (tc.function?.name) existing.name = tc.function.name;
      if (tc.function?.arguments) existing.arguments += tc.function.arguments;
      toolCalls.set(i, existing);
    }
  };

  for (;;) {
    const { done, value } = await readStreamChunk(reader, { signal: opts?.signal });
    if (done) {
      buffer += decoder.decode();
      break;
    }
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      processDataLine(line);
    }
  }
  if (buffer.trim()) {
    for (const tailLine of buffer.replace(/\r\n/g, "\n").split("\n")) {
      processDataLine(tailLine);
    }
  }

  const finalToolCalls: ToolCall[] = uniquifyToolCalls(
    [...toolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, t]) => t)
      .filter((t) => t.name)
      .map((t) => ({ id: t.id || `call_${t.name}`, name: t.name, arguments: t.arguments })),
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
