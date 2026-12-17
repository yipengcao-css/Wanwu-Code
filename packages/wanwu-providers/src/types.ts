import type { ProviderId, WanwuConfig } from "@wanwu/config";

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatMessage {
  role: ChatRole;
  content: string | import("./content.js").ContentPart[];
  toolCallId?: string;
  name?: string;
  toolCalls?: ToolCall[];
  /** Provider reasoning that must be echoed on the next tool-call turn (DeepSeek thinking). */
  reasoning?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  messages: ChatMessage[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  tools?: ToolSpec[];
  toolChoice?: "auto" | "none";
  /** Enable SSE streaming when the provider supports it. */
  stream?: boolean;
}

export interface StreamChunk {
  text?: string;
  /** Provider reasoning / thinking delta (not shown as the answer). */
  thought?: string;
  toolCalls?: ToolCall[];
  done: boolean;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Prompt tokens served from provider KV/prompt cache (when reported). */
  cacheReadTokens?: number;
  /** Prompt tokens written into provider prompt cache (Anthropic). */
  cacheCreationTokens?: number;
}

export interface ChatResponse {
  text: string;
  provider: ProviderId;
  model: string;
  toolCalls?: ToolCall[];
  /** Thinking-mode text that must be sent back with tool_calls. */
  reasoning?: string;
  usage?: Usage;
  raw?: unknown;
}

export type ProviderErrorCode =
  | "auth"
  | "rate_limit"
  | "network"
  | "bad_request"
  | "unreachable"
  | "config"
  | "unknown";

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly provider: ProviderId;
  readonly hint: string;
  readonly status?: number;

  constructor(opts: {
    code: ProviderErrorCode;
    message: string;
    hint: string;
    provider: ProviderId;
    status?: number;
  }) {
    super(opts.message);
    this.name = "ProviderError";
    this.code = opts.code;
    this.hint = opts.hint;
    this.provider = opts.provider;
    this.status = opts.status;
  }
}

export interface ResolvedProvider {
  id: ProviderId;
  model: string;
  apiKey?: string;
  baseUrl: string;
  kind: "openai-compat" | "anthropic";
}

export type FetchLike = typeof fetch;

export interface CompleteChatOptions {
  config: WanwuConfig;
  request: ChatRequest;
  providerId?: ProviderId;
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface StreamChatOptions extends CompleteChatOptions {
  onChunk?: (chunk: StreamChunk) => void;
}
