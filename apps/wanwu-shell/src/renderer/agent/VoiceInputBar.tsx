import type { ActiveVoiceEngine, VoiceNotice, VoicePhase } from "./useVoiceInput";

function formatClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function MicIcon(props: { active?: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={props.active ? "voice-mic-svg active" : "voice-mic-svg"}
    >
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10v2a7 7 0 0 0 14 0v-2" />
      <line x1="12" y1="19" x2="12" y2="22" />
      <line x1="8" y1="22" x2="16" y2="22" />
    </svg>
  );
}

export function VoiceInputBar(props: {
  phase: VoicePhase;
  activeEngine: ActiveVoiceEngine;
  elapsedSec: number;
  levels: number[];
  partialText: string;
  confirmedText: string;
  notice: VoiceNotice | null;
  isWindows: boolean;
  onStop: () => void;
  onCancel: () => void;
  onDismissNotice: () => void;
  onTriggerSystemDictation: () => void;
  onOpenPrivacySettings: () => void;
  onOpenSettings?: () => void;
}) {
  if (props.phase === "idle" && !props.notice) return null;

  const livePreview = `${props.confirmedText}${props.confirmedText && props.partialText ? " " : ""}${props.partialText}`.trim();
  const engineLabel =
    props.activeEngine === "windows-winrt"
      ? "Windows 实时语音"
      : props.activeEngine === "api"
        ? "语音 API"
        : "语音识别";

  if (props.phase !== "idle") {
    return (
      <div className={`voice-bar ${props.phase}`} role="status" aria-live="polite">
        <div className="voice-bar-main">
          <span className={`voice-dot ${props.phase}`} aria-hidden="true" />
          <span className="voice-label">
            {props.phase === "starting"
              ? `正在启动${engineLabel}…`
              : props.phase === "transcribing"
                ? "正在转写语音指令…"
                : `${engineLabel} · ${formatClock(props.elapsedSec)}`}
          </span>
          {props.phase === "listening" ? (
            <div className="voice-wave" aria-hidden="true">
              {props.levels.map((lv, idx) => (
                <span
                  key={idx}
                  className="voice-wave-bar"
                  style={{ height: `${Math.round(4 + lv * 16)}px` }}
                />
              ))}
            </div>
          ) : null}
          {livePreview ? (
            <span className="voice-live-preview" title={livePreview}>
              “{livePreview}”
            </span>
          ) : null}
        </div>
        <div className="voice-bar-actions">
          {props.phase === "listening" || props.phase === "starting" ? (
            <>
              <button
                type="button"
                className="scm-mini-btn browser-ai-btn"
                onClick={props.onStop}
                title="结束录音并填入指令（Alt+V）"
              >
                完成识别
              </button>
              <button
                type="button"
                className="scm-mini-btn"
                onClick={props.onCancel}
                title="取消语音输入（Esc）"
              >
                取消
              </button>
            </>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="voice-bar notice" role="alert">
      <div className="voice-bar-main">
        <span className="voice-notice-text">{props.notice?.text}</span>
      </div>
      <div className="voice-bar-actions">
        {props.isWindows ? (
          <button
            type="button"
            className="scm-mini-btn browser-ai-btn"
            onClick={props.onTriggerSystemDictation}
            title="立即唤起 Windows 11 系统听写（Win + H）"
          >
            系统听写 (Win+H)
          </button>
        ) : null}
        {props.isWindows &&
        (props.notice?.code === "privacy_not_accepted" ||
          props.notice?.code === "endpoint_unsupported" ||
          props.notice?.code === "no_api") ? (
          <button
            type="button"
            className="scm-mini-btn"
            onClick={props.onOpenPrivacySettings}
            title="打开 Windows 语音隐私设置开启联机语音识别"
          >
            开启 Windows 语音
          </button>
        ) : null}
        {props.onOpenSettings ? (
          <button
            type="button"
            className="scm-mini-btn"
            onClick={() => {
              props.onDismissNotice();
              props.onOpenSettings?.();
            }}
          >
            配置语音 API
          </button>
        ) : null}
        <button type="button" className="scm-mini-btn" onClick={props.onDismissNotice} title="关闭提示">
          ×
        </button>
      </div>
    </div>
  );
}
