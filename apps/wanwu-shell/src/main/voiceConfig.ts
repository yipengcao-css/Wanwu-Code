export type VoiceEngineMode = "auto" | "api" | "windows-winrt" | "windows-dictation";

export interface VoiceConfig {
  engine: VoiceEngineMode;
  language: string;
  apiBaseUrl: string;
  apiModel: string;
  autoSend: boolean;
}

export interface VoiceConfigSnapshot extends VoiceConfig {
  hasApiKey: boolean;
  hasProviderApi: boolean;
  providerBaseUrl: string;
  isWindows: boolean;
  winrtPrivacyAccepted: boolean;
  resolvedAutoEngine: Exclude<VoiceEngineMode, "auto">;
}

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  engine: "auto",
  language: "zh-CN",
  apiBaseUrl: "",
  apiModel: "whisper-1",
  autoSend: false,
};

export const VOICE_DOMAIN_PROMPT =
  "Azure, WAF, VPN, Kusto, Sev A, Sev B, Sev C, Convert, TOOLKIT, Outlook, SR工单, 案例编号, 附件";

const VALID_ENGINES = new Set<VoiceEngineMode>(["auto", "api", "windows-winrt", "windows-dictation"]);

export function normalizeVoiceConfig(raw?: Partial<VoiceConfig> | null): VoiceConfig {
  const engine =
    raw?.engine && VALID_ENGINES.has(raw.engine) ? raw.engine : DEFAULT_VOICE_CONFIG.engine;
  const language =
    typeof raw?.language === "string" && raw.language.trim()
      ? raw.language.trim()
      : DEFAULT_VOICE_CONFIG.language;
  const apiBaseUrl = typeof raw?.apiBaseUrl === "string" ? raw.apiBaseUrl.trim() : "";
  const apiModel =
    typeof raw?.apiModel === "string" && raw.apiModel.trim()
      ? raw.apiModel.trim()
      : DEFAULT_VOICE_CONFIG.apiModel;
  const autoSend = raw?.autoSend === true;
  return { engine, language, apiBaseUrl, apiModel, autoSend };
}

/**
 * Resolve the target OpenAI-compatible audio transcription URL from a base URL or full endpoint.
 * Supports:
 * - Standard OpenAI / compatible gateways: `https://api.openai.com/v1` -> `.../audio/transcriptions`
 * - Bare host without `/v1`: `https://asr.corp.local` -> `https://asr.corp.local/v1/audio/transcriptions`
 * - Full Azure OpenAI / custom URL already ending in `/audio/transcriptions` (with query string): preserved verbatim!
 */
export function resolveTranscriptionEndpoint(baseOrEndpoint: string): {
  url: string;
  isAzure: boolean;
} {
  const trimmed = baseOrEndpoint.trim();
  if (!trimmed) return { url: "", isAzure: false };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { url: "", isAzure: false };
  }
  const host = parsed.hostname.toLowerCase();
  const isAzure =
    host.endsWith(".openai.azure.com") ||
    host.endsWith(".openai.azure.cn") ||
    host.endsWith(".cognitiveservices.azure.com");

  const pathLower = parsed.pathname.toLowerCase().replace(/\/+$/, "");
  if (pathLower.endsWith("/audio/transcriptions") || pathLower.endsWith("/transcriptions")) {
    return { url: parsed.toString(), isAzure };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (!cleanPath || cleanPath === "/") {
    parsed.pathname = "/v1/audio/transcriptions";
  } else {
    parsed.pathname = `${cleanPath}/audio/transcriptions`;
  }
  return { url: parsed.toString(), isAzure };
}

/** Map UI language code ("zh-CN", "en-US", "auto") to ISO-639-1 for Whisper API. */
export function whisperLanguageCode(language: string): string | undefined {
  const norm = language.trim().toLowerCase();
  if (!norm || norm === "auto") return undefined;
  if (norm.startsWith("zh")) return "zh";
  if (norm.startsWith("en")) return "en";
  if (norm.startsWith("ja")) return "ja";
  return norm.split(/[-_]/)[0] || undefined;
}

/** Map UI language code to Windows WinRT SpeechRecognizer BCP-47 tag. */
export function winrtLanguageTag(language: string): string {
  const norm = language.trim().toLowerCase();
  if (norm.startsWith("en")) return "en-US";
  return "zh-Hans-CN";
}

/** Decide which concrete engine to run when config.engine === "auto". */
export function resolveAutoVoiceEngine(opts: {
  hasDedicatedApi: boolean;
  hasProviderApi: boolean;
  isWindows: boolean;
  winrtPrivacyAccepted: boolean;
}): Exclude<VoiceEngineMode, "auto"> {
  if (opts.hasDedicatedApi) return "api";
  if (opts.isWindows && opts.winrtPrivacyAccepted) return "windows-winrt";
  if (opts.hasProviderApi) return "api";
  return opts.isWindows ? "windows-dictation" : "api";
}

/** Clean minor ASR whitespace artifacts without altering commands or code/SR identifiers. */
export function cleanTranscriptText(raw: string): string {
  return String(raw || "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\s+([，。！？；：、,.!?;:])/g, "$1")
    .trim();
}
