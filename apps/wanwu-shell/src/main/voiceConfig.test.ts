import assert from "node:assert/strict";
import {
  cleanTranscriptText,
  normalizeVoiceConfig,
  resolveAutoVoiceEngine,
  resolveTranscriptionEndpoint,
  whisperLanguageCode,
  winrtLanguageTag,
} from "./voiceConfig.ts";

// Endpoint resolution
assert.deepEqual(resolveTranscriptionEndpoint("https://api.openai.com/v1"), {
  url: "https://api.openai.com/v1/audio/transcriptions",
  isAzure: false,
});
assert.deepEqual(resolveTranscriptionEndpoint("https://asr.corp.local/"), {
  url: "https://asr.corp.local/v1/audio/transcriptions",
  isAzure: false,
});
assert.deepEqual(
  resolveTranscriptionEndpoint(
    "https://myres.openai.azure.cn/openai/deployments/whisper/audio/transcriptions?api-version=2024-06-01",
  ),
  {
    url: "https://myres.openai.azure.cn/openai/deployments/whisper/audio/transcriptions?api-version=2024-06-01",
    isAzure: true,
  },
);
assert.equal(resolveTranscriptionEndpoint("not-a-url").url, "");

// Language mapping
assert.equal(whisperLanguageCode("zh-CN"), "zh");
assert.equal(whisperLanguageCode("en-US"), "en");
assert.equal(whisperLanguageCode("auto"), undefined);
assert.equal(winrtLanguageTag("zh-CN"), "zh-Hans-CN");
assert.equal(winrtLanguageTag("en-US"), "en-US");

// Auto-engine selection
assert.equal(
  resolveAutoVoiceEngine({
    hasDedicatedApi: true,
    hasProviderApi: true,
    isWindows: true,
    winrtPrivacyAccepted: true,
  }),
  "api",
);
assert.equal(
  resolveAutoVoiceEngine({
    hasDedicatedApi: false,
    hasProviderApi: true,
    isWindows: true,
    winrtPrivacyAccepted: true,
  }),
  "windows-winrt",
);
assert.equal(
  resolveAutoVoiceEngine({
    hasDedicatedApi: false,
    hasProviderApi: true,
    isWindows: true,
    winrtPrivacyAccepted: false,
  }),
  "api",
);
assert.equal(
  resolveAutoVoiceEngine({
    hasDedicatedApi: false,
    hasProviderApi: false,
    isWindows: true,
    winrtPrivacyAccepted: false,
  }),
  "windows-dictation",
);

// Normalization & cleanup
const cfg = normalizeVoiceConfig({ engine: "invalid" as never, apiModel: "  ", autoSend: true });
assert.equal(cfg.engine, "auto");
assert.equal(cfg.apiModel, "whisper-1");
assert.equal(cfg.autoSend, true);

assert.equal(cleanTranscriptText("  帮我查一下 5329 工单 ，生成 Sev C 邮件 。 "), "帮我查一下 5329 工单，生成 Sev C 邮件。");

console.log("voiceConfig tests passed");
