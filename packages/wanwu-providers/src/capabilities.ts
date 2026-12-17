import type { ProviderConfig, ProviderId } from "@wanwu/config";
import type { ContentPart } from "./content.js";
import { hasImages } from "./content.js";
import { ProviderError } from "./types.js";

export interface ProviderCapabilities {
  imageInput: boolean;
  imageInputModes: ("base64" | "url")[];
  videoInput: "none" | "frames" | "native";
  tools: boolean;
  stream: boolean;
}

// videoInput is "none" everywhere until a frames/native pipeline exists —
// capabilities must not advertise unimplemented surface.
const DEFAULTS: Record<ProviderId, ProviderCapabilities> = {
  openai: {
    imageInput: true,
    imageInputModes: ["base64", "url"],
    videoInput: "none",
    tools: true,
    stream: true,
  },
  anthropic: {
    imageInput: true,
    imageInputModes: ["base64", "url"],
    videoInput: "none",
    tools: true,
    stream: true,
  },
  xai: {
    imageInput: true,
    imageInputModes: ["base64", "url"],
    videoInput: "none",
    tools: true,
    stream: true,
  },
  ollama: {
    imageInput: false,
    imageInputModes: [],
    videoInput: "none",
    tools: true,
    stream: true,
  },
  custom: {
    imageInput: false,
    imageInputModes: [],
    videoInput: "none",
    tools: true,
    stream: true,
  },
};

export function getProviderCapabilities(
  providerId: ProviderId,
  _model?: string,
  providerConfig?: ProviderConfig,
): ProviderCapabilities {
  const base = DEFAULTS[providerId] ?? DEFAULTS.custom;
  if (typeof providerConfig?.imageInput === "boolean") {
    return {
      ...base,
      imageInput: providerConfig.imageInput,
      imageInputModes: providerConfig.imageInput ? ["base64", "url"] : [],
    };
  }
  return base;
}

export function assertMediaSupported(
  providerId: ProviderId,
  parts: ContentPart[],
  model?: string,
  providerConfig?: ProviderConfig,
): void {
  const caps = getProviderCapabilities(providerId, model, providerConfig);
  if (hasImages(parts) && !caps.imageInput) {
    throw new ProviderError({
      code: "bad_request",
      message: `provider ${providerId} does not support image input`,
      hint: "Remove images, switch to a vision-capable provider, or set image_input = true under [providers.<id>].",
      provider: providerId,
    });
  }
}
