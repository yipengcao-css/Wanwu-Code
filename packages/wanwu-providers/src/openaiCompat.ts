import { flattenText } from "./content.js";
import { mapHttpError, mapNetworkError } from "./errors.js";
import { sanitizeToolArguments, uniquifyToolCalls } from "./toolCalls.js";
import { fetchWithRetry } from "./http.js";
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  FetchLike,
  ResolvedProvider,
  ToolCall,
  Usage,
} from "./types.js";

function parseOpenAiUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    prompt_cache_hit_tokens?: number;
  };
  if (typeof u.prompt_tokens !== "number" && typeof u.completion_tokens !== "number") {
    return undefined;
  }
  const inputTokens = u.prompt_tokens ?? 0;
  const outputTokens = u.completion_tokens ?? 0;
  const cacheReadTokens =
    typeof u.prompt_tokens_details?.cached_tokens === "number"
      ? u.prompt_tokens_details.cached_tokens
      : typeof u.prompt_cache_hit_tokens === "number"
        ? u.prompt_cache_hit_tokens
        : undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens: u.total_tokens ?? inputTokens + outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
  };
}

function emitReasoning(baseUrl: string): boolean {
  return !/api\.openai\.com/i.test(baseUrl);
}

function toApiMessages(messages: ChatMessage[], baseUrl: string): unknown[] {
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

export async function completeOpenAiCompat(
  resolved: ResolvedProvider,
  request: ChatRequest,
  fetchImpl: FetchLike = fetch,
  opts?: { signal?: AbortSignal },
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

  const bodyText = await res.text();
  if (!res.ok) {
    throw mapHttpError(resolved.id, res.status, bodyText);
  }

  let data: {
    choices?: Array<{
      message?: {
        content?: string | Array<{ text?: string }> | null;
        reasoning_content?: string;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
    }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  try {
    data = JSON.parse(bodyText) as typeof data;
  } catch {
    throw mapHttpError(resolved.id, res.status, bodyText);
  }

  const message = data.choices?.[0]?.message;
  const content = message?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((c) => c.text ?? "").join("")
        : "";

  const toolCalls: ToolCall[] = uniquifyToolCalls(
    (message?.tool_calls ?? [])
      .map((tc, i) => ({
        id: tc.id ?? `call_${i}`,
        name: tc.function?.name ?? "",
        arguments: tc.function?.arguments ?? "{}",
      }))
      .filter((t) => t.name),
  );

  if (!text.trim() && toolCalls.length === 0) {
    throw mapHttpError(resolved.id, res.status, bodyText || "empty assistant content");
  }

  return {
    text: text.trim(),
    provider: resolved.id,
    model,
    toolCalls: toolCalls.length ? toolCalls : undefined,
    reasoning: typeof message?.reasoning_content === "string" ? message.reasoning_content : undefined,
    usage: parseOpenAiUsage(data.usage),
    raw: data,
  };
}
