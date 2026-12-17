import { ipcMain, shell, type BrowserWindow } from "electron";
import { execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as readline from "node:readline";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { loadUserCredentials, loadWanwuConfig, userConfigPath } from "@wanwu/config";
import { resolveProvider } from "@wanwu/providers";
import {
  cleanTranscriptText,
  DEFAULT_VOICE_CONFIG,
  normalizeVoiceConfig,
  resolveAutoVoiceEngine,
  resolveTranscriptionEndpoint,
  VOICE_DOMAIN_PROMPT,
  whisperLanguageCode,
  winrtLanguageTag,
  type VoiceConfig,
  type VoiceConfigSnapshot,
  type VoiceEngineMode,
} from "../voiceConfig.js";

const VOICE_KEY_ENV = "WANWU_VOICE_API_KEY";

let winrtChild: ChildProcessWithoutNullStreams | null = null;
let cachedPrivacy: { value: boolean; checkedAt: number } | null = null;

function voiceConfigPath(): string {
  return path.join(os.homedir(), ".wanwu", "voice.json");
}

function readVoiceConfig(): VoiceConfig {
  try {
    const raw = fs.readFileSync(voiceConfigPath(), "utf8");
    return normalizeVoiceConfig(JSON.parse(raw) as Partial<VoiceConfig>);
  } catch {
    return { ...DEFAULT_VOICE_CONFIG };
  }
}

function writeVoiceConfig(patch: Partial<VoiceConfig>): VoiceConfig {
  const next = normalizeVoiceConfig({ ...readVoiceConfig(), ...patch });
  const file = voiceConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), "utf8");
  return next;
}

function getStoredVoiceApiKey(): string {
  const creds = loadUserCredentials();
  return (creds[VOICE_KEY_ENV] ?? process.env[VOICE_KEY_ENV] ?? "").trim();
}

function saveStoredVoiceApiKey(apiKey: string): void {
  const file = path.join(path.dirname(userConfigPath()), "credentials.env");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const lines = existing.split(/\r?\n/).filter((l) => !l.startsWith(`${VOICE_KEY_ENV}=`));
  const trimmed = apiKey.trim();
  if (trimmed) {
    lines.push(`${VOICE_KEY_ENV}=${trimmed}`);
  }
  const content = `${lines.filter((l, i, arr) => l.length > 0 || i < arr.length - 1).join("\n").trimEnd()}\n`;
  fs.writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
}

function checkWinrtPrivacyAccepted(force = false): boolean {
  if (process.platform !== "win32") return false;
  if (!force && cachedPrivacy && Date.now() - cachedPrivacy.checkedAt < 8_000) {
    return cachedPrivacy.value;
  }
  try {
    const res = spawnSync(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Speech_OneCore\\Settings\\OnlineSpeechPrivacy", "/v", "HasAccepted"],
      { encoding: "utf8", timeout: 2500, windowsHide: true },
    );
    const accepted = res.status === 0 && /HasAccepted\s+REG_DWORD\s+0x1\b/i.test(res.stdout ?? "");
    cachedPrivacy = { value: accepted, checkedAt: Date.now() };
    return accepted;
  } catch {
    return false;
  }
}

function resolveProviderAudioFallback(cwd: string): { baseUrl: string; apiKey: string } | null {
  try {
    const { config } = loadWanwuConfig(cwd);
    const env = { ...process.env, ...loadUserCredentials() };
    const resolved = resolveProvider(config, { env });
    if (resolved.kind !== "openai-compat") return null;
    if (!resolved.baseUrl) return null;
    if (resolved.id !== "ollama" && !resolved.apiKey) return null;
    return { baseUrl: resolved.baseUrl, apiKey: resolved.apiKey ?? "" };
  } catch {
    return null;
  }
}

function buildSnapshot(cwd: string, forcePrivacyCheck = false): VoiceConfigSnapshot {
  const cfg = readVoiceConfig();
  const hasVoiceKey = Boolean(getStoredVoiceApiKey());
  const providerFallback = resolveProviderAudioFallback(cwd);
  const isWindows = process.platform === "win32";
  const winrtPrivacyAccepted = checkWinrtPrivacyAccepted(forcePrivacyCheck);
  const resolvedAutoEngine = resolveAutoVoiceEngine({
    hasDedicatedApi: Boolean(cfg.apiBaseUrl),
    hasProviderApi: Boolean(providerFallback),
    isWindows,
    winrtPrivacyAccepted,
  });
  return {
    ...cfg,
    hasApiKey: hasVoiceKey,
    hasProviderApi: Boolean(providerFallback),
    providerBaseUrl: providerFallback?.baseUrl ?? "",
    isWindows,
    winrtPrivacyAccepted,
    resolvedAutoEngine,
  };
}

function emitVoiceEvent(getWin: () => BrowserWindow | null, payload: Record<string, unknown>): void {
  const win = getWin();
  if (win && !win.isDestroyed()) {
    win.webContents.send("voice:event", payload);
  }
}

const WINRT_SPEECH_SCRIPT = `
param([string]$LangTag = "zh-Hans-CN")
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"

function Emit-Json($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 4
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [void][Windows.Media.SpeechRecognition.SpeechRecognizer, Windows.Media.SpeechRecognition, ContentType=WindowsRuntime]
  [void][Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]

  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
  })[0]
  $asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
  })[0]

  $recognizer = $null
  try {
    $recognizer = [Windows.Media.SpeechRecognition.SpeechRecognizer]::new([Windows.Globalization.Language]::new($LangTag))
  } catch {
    $recognizer = [Windows.Media.SpeechRecognition.SpeechRecognizer]::new()
  }

  $compileOp = $recognizer.CompileConstraintsAsync()
  $compileTask = $asTaskGeneric.MakeGenericMethod([Windows.Media.SpeechRecognition.SpeechRecognitionCompilationResult]).Invoke($null, @($compileOp))
  $compileRes = $compileTask.GetAwaiter().GetResult()
  if ($compileRes.Status.ToString() -ne "Success") {
    Emit-Json @{ type = "error"; code = "compile_failed"; message = ("Windows 语音语法初始化失败：" + $compileRes.Status.ToString()) }
    exit 1
  }

  $session = $recognizer.ContinuousRecognitionSession
  $session.AutoStopSilenceTimeout = [TimeSpan]::FromSeconds(45)

  $null = Register-ObjectEvent -InputObject $recognizer -EventName "HypothesisGenerated" -SourceIdentifier "WanwuHyp"
  $null = Register-ObjectEvent -InputObject $session -EventName "ResultGenerated" -SourceIdentifier "WanwuRes"
  $null = Register-ObjectEvent -InputObject $session -EventName "Completed" -SourceIdentifier "WanwuDone"

  $startTask = $asTaskAction.Invoke($null, @($session.StartAsync()))
  $startTask.GetAwaiter().GetResult()
  Emit-Json @{ type = "ready"; lang = $recognizer.CurrentLanguage.LanguageTag }

  $readTask = [Console]::In.ReadLineAsync()
  while ($true) {
    if ($readTask.IsCompleted) {
      $line = $readTask.GetAwaiter().GetResult()
      if ($null -eq $line -or $line.Trim() -eq "STOP") {
        break
      }
      $readTask = [Console]::In.ReadLineAsync()
    }
    $ev = Get-Event -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($ev) {
      Remove-Event -EventIdentifier $ev.EventIdentifier -ErrorAction SilentlyContinue
      if ($ev.SourceIdentifier -eq "WanwuHyp") {
        $t = $ev.SourceEventArgs.Hypothesis.Text
        if ($t) { Emit-Json @{ type = "partial"; text = $t } }
      } elseif ($ev.SourceIdentifier -eq "WanwuRes") {
        $t = $ev.SourceEventArgs.Result.Text
        if ($t) { Emit-Json @{ type = "final"; text = $t } }
      } elseif ($ev.SourceIdentifier -eq "WanwuDone") {
        Emit-Json @{ type = "completed"; status = $ev.SourceEventArgs.Status.ToString() }
      }
    } else {
      Start-Sleep -Milliseconds 40
    }
  }

  try {
    $stopTask = $asTaskAction.Invoke($null, @($session.StopAsync()))
    $stopTask.GetAwaiter().GetResult()
  } catch {}
  Start-Sleep -Milliseconds 120
  foreach ($ev in (Get-Event -ErrorAction SilentlyContinue)) {
    Remove-Event -EventIdentifier $ev.EventIdentifier -ErrorAction SilentlyContinue
    if ($ev.SourceIdentifier -eq "WanwuRes") {
      $t = $ev.SourceEventArgs.Result.Text
      if ($t) { Emit-Json @{ type = "final"; text = $t } }
    }
  }
  Emit-Json @{ type = "stopped" }
} catch {
  $msg = $_.Exception.Message
  $full = $_.Exception.ToString()
  if ($full -match "privacy policy|80045509") {
    Emit-Json @{ type = "error"; code = "privacy_not_accepted"; message = "Windows 尚未开启「联机语音识别」权限，点击下方按钮一键打开设置开启，或直接使用 Win+H 系统听写。" }
  } elseif ($full -match "microphone|audio|capture|8004550A|80070005") {
    Emit-Json @{ type = "error"; code = "no_mic"; message = "未检测到可用麦克风或系统拒绝访问麦克风，请检查 Windows 麦克风隐私设置。" }
  } else {
    Emit-Json @{ type = "error"; code = "winrt_error"; message = ("Windows 语音识别启动失败：" + $msg) }
  }
  exit 1
} finally {
  if ($recognizer) {
    try { $recognizer.Dispose() } catch {}
  }
}
`;

function ensureWinrtScriptPath(): string {
  const dir = path.join(os.homedir(), ".wanwu");
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, "winrt-speech-v1.ps1");
  fs.writeFileSync(scriptPath, `\ufeff${WINRT_SPEECH_SCRIPT}`, { encoding: "utf8", mode: 0o600 });
  return scriptPath;
}

export function disposeVoice(): void {
  const child = winrtChild;
  winrtChild = null;
  if (!child) return;
  try {
    child.stdin.write("STOP\n");
    child.stdin.end();
  } catch {
    /* ignore */
  }
  setTimeout(() => {
    try {
      if (!child.killed) child.kill();
    } catch {
      /* ignore */
    }
  }, 500);
}

export function registerVoiceIpc(
  getRoot: () => string | null,
  getWin: () => BrowserWindow | null,
): void {
  ipcMain.handle("voice:getConfig", (_e, forcePrivacyCheck?: boolean): VoiceConfigSnapshot => {
    return buildSnapshot(getRoot() ?? process.cwd(), forcePrivacyCheck === true);
  });

  ipcMain.handle(
    "voice:saveConfig",
    (
      _e,
      patch: {
        engine?: VoiceEngineMode;
        language?: string;
        apiBaseUrl?: string;
        apiModel?: string;
        apiKey?: string;
        clearApiKey?: boolean;
        autoSend?: boolean;
      },
    ): VoiceConfigSnapshot => {
      writeVoiceConfig({
        engine: patch.engine,
        language: patch.language,
        apiBaseUrl: patch.apiBaseUrl,
        apiModel: patch.apiModel,
        autoSend: patch.autoSend,
      });
      if (patch.clearApiKey) {
        saveStoredVoiceApiKey("");
      } else if (typeof patch.apiKey === "string" && patch.apiKey.trim()) {
        saveStoredVoiceApiKey(patch.apiKey);
      }
      return buildSnapshot(getRoot() ?? process.cwd(), true);
    },
  );

  ipcMain.handle(
    "voice:transcribeWav",
    async (
      _e,
      payload: { wavBase64: string; language?: string },
    ): Promise<{ ok: boolean; text?: string; engine?: string; code?: string; error?: string }> => {
      if (!payload?.wavBase64) {
        return { ok: false, code: "empty_audio", error: "未录到有效语音数据" };
      }
      const cwd = getRoot() ?? process.cwd();
      const cfg = readVoiceConfig();
      const dedicatedKey = getStoredVoiceApiKey();
      const providerFallback = resolveProviderAudioFallback(cwd);

      const rawBase = cfg.apiBaseUrl || providerFallback?.baseUrl || "";
      const apiKey = dedicatedKey || providerFallback?.apiKey || "";
      if (!rawBase) {
        return {
          ok: false,
          code: "no_api",
          error:
            "尚未配置语音识别 API（当前对话模型提供商未提供 OpenAI 兼容语音端点）。可点击下方按钮使用 Windows 语音听写，或在「设置 → 语音输入」填写 Whisper/FunASR 接口。",
        };
      }

      const endpoint = resolveTranscriptionEndpoint(rawBase);
      if (!endpoint.url) {
        return { ok: false, code: "invalid_url", error: `语音识别 Base URL 无效：${rawBase}` };
      }

      const wavBytes = Buffer.from(payload.wavBase64, "base64");
      if (wavBytes.length < 100) {
        return { ok: false, code: "empty_audio", error: "录音时长过短，请再试一次" };
      }

      const form = new FormData();
      form.append("file", new Blob([wavBytes], { type: "audio/wav" }), "voice.wav");
      form.append("model", cfg.apiModel || "whisper-1");
      const lang = whisperLanguageCode(payload.language ?? cfg.language);
      if (lang) form.append("language", lang);
      form.append("prompt", VOICE_DOMAIN_PROMPT);
      form.append("response_format", "json");

      const headers: Record<string, string> = {};
      if (apiKey) {
        if (endpoint.isAzure) headers["api-key"] = apiKey;
        else headers.Authorization = `Bearer ${apiKey}`;
      }

      try {
        const res = await fetch(endpoint.url, {
          method: "POST",
          headers,
          body: form,
          signal: AbortSignal.timeout(45_000),
        });
        const rawText = await res.text();
        if (!res.ok) {
          if (res.status === 404 || res.status === 405 || res.status === 501) {
            return {
              ok: false,
              code: "endpoint_unsupported",
              error: `当前接口（${endpoint.url}）不支持语音转写（HTTP ${res.status}）。可一键改用 Windows 系统听写，或在「设置 → 语音输入」中配置独立的 Whisper / Azure / FunASR 语音端点。`,
            };
          }
          if (res.status === 401 || res.status === 403) {
            return {
              ok: false,
              code: "auth_error",
              error: `语音识别鉴权失败（HTTP ${res.status}），请检查语音 API Key 是否有效。`,
            };
          }
          return {
            ok: false,
            code: "http_error",
            error: `语音识别失败（HTTP ${res.status}）：${rawText.slice(0, 200)}`,
          };
        }

        let transcript = "";
        try {
          const parsed = JSON.parse(rawText) as { text?: string; transcript?: string };
          transcript = parsed.text ?? parsed.transcript ?? "";
        } catch {
          transcript = rawText;
        }
        const cleaned = cleanTranscriptText(transcript);
        if (!cleaned) {
          return { ok: false, code: "no_speech", error: "未识别到清晰人声，请靠近麦克风重试" };
        }
        return { ok: true, text: cleaned, engine: "api" };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: "network_error",
          error: `无法连接语音识别服务：${msg}`,
        };
      }
    },
  );

  ipcMain.handle("voice:startWinrt", async (_e, language?: string) => {
    if (process.platform !== "win32") {
      return { ok: false, code: "unsupported_os", error: "Windows 原生实时语音仅支持 Windows 系统" };
    }
    disposeVoice();
    const cfg = readVoiceConfig();
    const langTag = winrtLanguageTag(language ?? cfg.language);
    const scriptPath = ensureWinrtScriptPath();

    const child = spawn(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-LangTag", langTag],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    winrtChild = child;

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (winrtChild !== child) return;
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const evt = JSON.parse(trimmed) as Record<string, unknown>;
        if (evt.type === "error" && evt.code === "privacy_not_accepted") {
          cachedPrivacy = { value: false, checkedAt: Date.now() };
        } else if (evt.type === "ready") {
          cachedPrivacy = { value: true, checkedAt: Date.now() };
        }
        emitVoiceEvent(getWin, evt);
      } catch {
        /* ignore malformed line */
      }
    });

    let stderrBuf = "";
    child.stderr.on("data", (chunk: Buffer) => {
      if (winrtChild !== child) return;
      stderrBuf += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (winrtChild !== child) return;
      winrtChild = null;
      rl.close();
      emitVoiceEvent(getWin, {
        type: "error",
        code: "winrt_spawn",
        message: `无法启动 Windows 语音进程：${err.message}`,
      });
      emitVoiceEvent(getWin, { type: "stopped" });
    });

    child.on("close", (code) => {
      rl.close();
      if (winrtChild !== child) return;
      winrtChild = null;
      if (code && code !== 0 && stderrBuf.trim()) {
        emitVoiceEvent(getWin, {
          type: "error",
          code: "winrt_exit",
          message: stderrBuf.trim().slice(0, 260),
        });
      }
      emitVoiceEvent(getWin, { type: "stopped" });
    });

    return { ok: true, lang: langTag };
  });

  ipcMain.handle("voice:stopWinrt", async () => {
    disposeVoice();
    return { ok: true };
  });

  ipcMain.handle("voice:triggerSystemDictation", async () => {
    if (process.platform !== "win32") {
      return { ok: false, error: "系统听写快捷触发仅支持 Windows 10/11" };
    }
    const win = getWin();
    if (win && !win.isDestroyed()) {
      win.focus();
      win.webContents.focus();
    }
    const ps = [
      'Add-Type -TypeDefinition @"',
      "using System;",
      "using System.Runtime.InteropServices;",
      "public static class WanwuWinH {",
      '  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);',
      "  public static void Trigger() {",
      "    keybd_event(0x5B, 0, 0, UIntPtr.Zero);",
      "    keybd_event(0x48, 0, 0, UIntPtr.Zero);",
      "    keybd_event(0x48, 0, 2, UIntPtr.Zero);",
      "    keybd_event(0x5B, 0, 2, UIntPtr.Zero);",
      "  }",
      "}",
      '"@',
      "[WanwuWinH]::Trigger()",
    ].join("\n");
    try {
      await execFileAsync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
      });
      return { ok: true };
    } catch {
      return { ok: false, error: "无法自动唤起系统听写，请手动按 Win + H 开启 Windows 语音输入" };
    }
  });

  ipcMain.handle("voice:openPrivacySettings", async () => {
    if (process.platform !== "win32") return { ok: false };
    cachedPrivacy = null;
    await shell.openExternal("ms-settings:privacy-speech");
    return { ok: true };
  });
}
