import { useCallback, useEffect, useRef, useState } from "react";
import { computeRms, encodePcmWav, mixToMono, resampleMono, uint8ToBase64 } from "./wavEncoder";

export type VoicePhase = "idle" | "starting" | "listening" | "transcribing";
export type ActiveVoiceEngine = "api" | "windows-winrt" | "windows-dictation" | null;

export interface VoiceNotice {
  text: string;
  code?: string;
}

const BAR_COUNT = 12;
const IDLE_BARS = Array.from({ length: BAR_COUNT }, () => 0.12);

export function useVoiceInput(opts: {
  enabled: boolean;
  onTranscript: (text: string, meta: { autoSend: boolean }) => void;
  onFocusComposer: () => void;
  onStatus?: (msg: string) => void;
}) {
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [activeEngine, setActiveEngine] = useState<ActiveVoiceEngine>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [levels, setLevels] = useState<number[]>(IDLE_BARS);
  const [partialText, setPartialText] = useState("");
  const [confirmedText, setConfirmedText] = useState("");
  const [notice, setNotice] = useState<VoiceNotice | null>(null);
  const [isWindows, setIsWindows] = useState(true);

  const phaseRef = useRef<VoicePhase>("idle");
  phaseRef.current = phase;
  const activeEngineRef = useRef<ActiveVoiceEngine>(null);
  activeEngineRef.current = activeEngine;

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const micGenRef = useRef(0);
  const cancelledRef = useRef(false);
  const autoSendRef = useRef(false);
  const languageRef = useRef("zh-CN");
  const confirmedRef = useRef("");
  const partialRef = useRef("");
  const onTranscriptRef = useRef(opts.onTranscript);
  onTranscriptRef.current = opts.onTranscript;
  const onFocusRef = useRef(opts.onFocusComposer);
  onFocusRef.current = opts.onFocusComposer;
  const onStatusRef = useRef(opts.onStatus);
  onStatusRef.current = opts.onStatus;

  const stopAudioMeterAndTracks = useCallback(() => {
    micGenRef.current += 1;
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current != null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      }
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    setLevels(IDLE_BARS);
  }, []);

  const startTimer = useCallback(() => {
    setElapsedSec(0);
    if (timerRef.current != null) clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      setElapsedSec((s) => s + 1);
    }, 1000);
  }, []);

  const startMicVisualizer = useCallback(
    async (keepStream: boolean): Promise<MediaStream | null> => {
      const gen = ++micGenRef.current;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        // If stopped/cancelled while getUserMedia was pending, release tracks immediately.
        if (micGenRef.current !== gen || cancelledRef.current) {
          for (const track of stream.getTracks()) {
            try {
              track.stop();
            } catch {
              /* ignore */
            }
          }
          return null;
        }
        streamRef.current = stream;
        const ctx = new AudioContext();
        audioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(analyser);

        const freq = new Uint8Array(analyser.frequencyBinCount);
        let lastFrame = 0;
        const tick = (ts: number) => {
          if (!audioCtxRef.current) return;
          if (ts - lastFrame > 45) {
            lastFrame = ts;
            analyser.getByteFrequencyData(freq);
            const next: number[] = [];
            const binStep = Math.max(1, Math.floor((freq.length * 0.65) / BAR_COUNT));
            for (let i = 0; i < BAR_COUNT; i += 1) {
              const v = (freq[i * binStep] ?? 0) / 255;
              next.push(Math.max(0.12, Math.min(1, v * 1.35)));
            }
            setLevels(next);
          }
          rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
        return keepStream ? stream : null;
      } catch {
        return null;
      }
    },
    [],
  );

  // Subscribe to WinRT streaming speech events from Electron main
  useEffect(() => {
    return window.wanwu.voice.onEvent((evt) => {
      if (activeEngineRef.current !== "windows-winrt") return;
      if (evt.type === "ready") {
        setPhase("listening");
        startTimer();
        onStatusRef.current?.(`正在聆听（Windows 语音 · ${evt.lang || "zh-CN"}）…`);
      } else if (evt.type === "partial" && evt.text) {
        partialRef.current = evt.text;
        setPartialText(evt.text);
      } else if (evt.type === "final" && evt.text) {
        confirmedRef.current = `${confirmedRef.current}${confirmedRef.current ? " " : ""}${evt.text}`.trim();
        partialRef.current = "";
        setConfirmedText(confirmedRef.current);
        setPartialText("");
      } else if (evt.type === "error") {
        stopAudioMeterAndTracks();
        setPhase("idle");
        setActiveEngine(null);
        setNotice({ text: evt.message || "Windows 语音识别失败", code: evt.code });
      } else if (evt.type === "stopped") {
        stopAudioMeterAndTracks();
        const combined = `${confirmedRef.current} ${partialRef.current}`.trim();
        const wasCancelled = cancelledRef.current;
        cancelledRef.current = false;
        confirmedRef.current = "";
        partialRef.current = "";
        setConfirmedText("");
        setPartialText("");
        setPhase("idle");
        setActiveEngine(null);
        if (!wasCancelled && combined) {
          onTranscriptRef.current(combined, { autoSend: autoSendRef.current });
          onStatusRef.current?.("语音识别完成");
        }
      }
    });
  }, [startTimer, stopAudioMeterAndTracks]);

  const stop = useCallback(async () => {
    if (phaseRef.current !== "listening" && phaseRef.current !== "starting") return;
    cancelledRef.current = false;

    if (activeEngineRef.current === "windows-winrt") {
      setPhase("transcribing");
      await window.wanwu.voice.stopWinrt();
      return;
    }

    if (activeEngineRef.current === "api") {
      const rec = recorderRef.current;
      if (rec && rec.state !== "inactive") {
        setPhase("transcribing");
        rec.stop();
      } else {
        stopAudioMeterAndTracks();
        setPhase("idle");
        setActiveEngine(null);
      }
    }
  }, [stopAudioMeterAndTracks]);

  const cancel = useCallback(async () => {
    cancelledRef.current = true;
    confirmedRef.current = "";
    partialRef.current = "";
    setConfirmedText("");
    setPartialText("");
    setNotice(null);

    if (activeEngineRef.current === "windows-winrt") {
      stopAudioMeterAndTracks();
      setPhase("idle");
      setActiveEngine(null);
      await window.wanwu.voice.stopWinrt();
      return;
    }

    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    }
    stopAudioMeterAndTracks();
    setPhase("idle");
    setActiveEngine(null);
    onStatusRef.current?.("已取消语音输入");
  }, [stopAudioMeterAndTracks]);

  const triggerSystemDictation = useCallback(async () => {
    setNotice(null);
    onFocusRef.current();
    await new Promise((r) => setTimeout(r, 60));
    const res = await window.wanwu.voice.triggerSystemDictation();
    if (res.ok) {
      onStatusRef.current?.("已唤起 Windows 语音听写（Win + H），请直接说话…");
    } else {
      setNotice({ text: res.error || "请手动按 Win + H 启动 Windows 语音输入" });
    }
  }, []);

  const start = useCallback(async () => {
    if (!opts.enabled) return;
    if (phaseRef.current !== "idle") return;
    setNotice(null);
    cancelledRef.current = false;
    confirmedRef.current = "";
    partialRef.current = "";
    setConfirmedText("");
    setPartialText("");

    try {
      const cfg = await window.wanwu.voice.getConfig(true);
      setIsWindows(cfg.isWindows);
      autoSendRef.current = cfg.autoSend;
      languageRef.current = cfg.language;
      const engine = cfg.engine === "auto" ? cfg.resolvedAutoEngine : cfg.engine;

      if (engine === "windows-dictation") {
        await triggerSystemDictation();
        return;
      }

      if (engine === "windows-winrt") {
        setActiveEngine("windows-winrt");
        setPhase("starting");
        void startMicVisualizer(false);
        const started = await window.wanwu.voice.startWinrt(cfg.language);
        if (!started.ok) {
          stopAudioMeterAndTracks();
          setPhase("idle");
          setActiveEngine(null);
          setNotice({ text: started.error || "无法启动 Windows 实时语音", code: started.code });
        }
        return;
      }

      // OpenAI-compatible Audio API mode: record via MediaRecorder + real-time waveform
      setActiveEngine("api");
      setPhase("starting");
      const stream = await startMicVisualizer(true);
      if (!stream) {
        setPhase("idle");
        setActiveEngine(null);
        setNotice({
          text: "无法访问麦克风，请检查 Windows 麦克风权限或确认麦克风已连接。",
          code: "no_mic",
        });
        return;
      }

      chunksRef.current = [];
      const preferredMime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : "";
      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        const blobs = chunksRef.current.slice();
        chunksRef.current = [];
        recorderRef.current = null;
        stopAudioMeterAndTracks();

        if (cancelledRef.current) {
          cancelledRef.current = false;
          setPhase("idle");
          setActiveEngine(null);
          return;
        }

        void (async () => {
          try {
            const rawBlob = new Blob(blobs, { type: preferredMime || "audio/webm" });
            const arrayBuf = await rawBlob.arrayBuffer();
            const decodeCtx = new AudioContext();
            let audioBuf: AudioBuffer;
            try {
              audioBuf = await decodeCtx.decodeAudioData(arrayBuf.slice(0));
            } finally {
              void decodeCtx.close().catch(() => undefined);
            }
            const channels: Float32Array[] = [];
            for (let c = 0; c < audioBuf.numberOfChannels; c += 1) {
              channels.push(audioBuf.getChannelData(c));
            }
            const mono = mixToMono(channels);
            const resampled = resampleMono(mono, audioBuf.sampleRate, 16_000);
            if (resampled.length < 3200 || computeRms(resampled) < 0.0015) {
              setNotice({ text: "未检测到明显语音，请靠近麦克风说话后再试。", code: "no_speech" });
              return;
            }
            const wav = encodePcmWav(resampled, 16_000);
            const wavBase64 = uint8ToBase64(wav);
            const res = await window.wanwu.voice.transcribeWav({
              wavBase64,
              language: languageRef.current,
            });
            if (res.ok && res.text) {
              onTranscriptRef.current(res.text, { autoSend: autoSendRef.current });
              onStatusRef.current?.("语音指令已识别");
            } else {
              setNotice({
                text: res.error || "语音转写失败",
                code: res.code,
              });
            }
          } catch (err) {
            setNotice({
              text: `录音解码失败：${err instanceof Error ? err.message : String(err)}`,
            });
          } finally {
            setPhase("idle");
            setActiveEngine(null);
          }
        })();
      };

      recorder.start(250);
      setPhase("listening");
      startTimer();
      onStatusRef.current?.("正在录音（说完后点击「完成」或按 Alt+V 识别）…");
    } catch (err) {
      stopAudioMeterAndTracks();
      setPhase("idle");
      setActiveEngine(null);
      setNotice({
        text: err instanceof Error ? err.message : String(err),
      });
    }
  }, [opts.enabled, startMicVisualizer, startTimer, stopAudioMeterAndTracks, triggerSystemDictation]);

  const toggle = useCallback(() => {
    if (phaseRef.current === "idle") {
      void start();
    } else if (phaseRef.current === "listening" || phaseRef.current === "starting") {
      void stop();
    }
  }, [start, stop]);

  // Global Alt+V hotkey from Electron main window
  useEffect(() => {
    return window.wanwu.shell.onToggleVoice(() => toggle());
  }, [toggle]);

  // Escape cancels active listening
  useEffect(() => {
    if (phase !== "listening" && phase !== "starting") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void cancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, cancel]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      cancelledRef.current = true;
      stopAudioMeterAndTracks();
      if (activeEngineRef.current === "windows-winrt") {
        void window.wanwu.voice.stopWinrt();
      }
    };
  }, [stopAudioMeterAndTracks]);

  return {
    phase,
    activeEngine,
    elapsedSec,
    levels,
    partialText,
    confirmedText,
    notice,
    isWindows,
    toggle,
    start,
    stop,
    cancel,
    dismissNotice: () => setNotice(null),
    triggerSystemDictation,
    openPrivacySettings: () => void window.wanwu.voice.openPrivacySettings(),
  };
}
