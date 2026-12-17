import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { extractShellCommand } from "../agent/markdownLite";

type TermSession = { id: string; title: string };

let termSeq = 1;

const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "Process",
  "Dead",
  "CapsLock",
  "ModeChange",
  "Lang1",
  "Lang2",
  "KanaMode",
  "KanjiMode",
  "Convert",
  "NonConvert",
]);

function TerminalInstance(props: {
  id: string;
  active: boolean;
  resetTick: number;
  onOutput?: (data: string) => void;
  onCtrlK?: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const resetImeRef = useRef<((refocus?: boolean) => void) | null>(null);
  const activeRef = useRef(props.active);
  const onOutputRef = useRef(props.onOutput);
  const onCtrlKRef = useRef(props.onCtrlK);
  activeRef.current = props.active;
  onOutputRef.current = props.onOutput;
  onCtrlKRef.current = props.onCtrlK;

  useEffect(() => {
    const host = hostRef.current;
    if (!host || termRef.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily:
        '"JetBrains Mono", "Cascadia Mono", "Consolas", "Microsoft YaHei UI", "Microsoft YaHei", ui-monospace, monospace',
      fontSize: 12,
      theme: {
        background: "#05080f",
        foreground: "#e7eef9",
        cursor: "#2ee6a6",
        selectionBackground: "rgba(123, 97, 255, 0.35)",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;

    const textarea = term.textarea;
    let isComposing = false;
    let lastCompUpdate = 0;
    let imeCheckTimer: ReturnType<typeof setTimeout> | undefined;

    const clearImeTimer = () => {
      if (imeCheckTimer) {
        clearTimeout(imeCheckTimer);
        imeCheckTimer = undefined;
      }
    };

    const resetStuckIme = (forceRefocus = false) => {
      clearImeTimer();
      if (!textarea) {
        if (forceRefocus) term.focus();
        return;
      }
      if (isComposing) {
        isComposing = false;
        textarea.value = "";
        try {
          textarea.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
        } catch {
          /* ignore */
        }
      } else if (textarea.value) {
        textarea.value = "";
      }
      if (forceRefocus) {
        textarea.blur();
        requestAnimationFrame(() => {
          if (activeRef.current) term.focus();
        });
      }
    };
    resetImeRef.current = resetStuckIme;

    const onCompStart = () => {
      isComposing = true;
      lastCompUpdate = Date.now();
      clearImeTimer();
    };
    const onCompUpdate = () => {
      isComposing = true;
      lastCompUpdate = Date.now();
    };
    const onCompEnd = () => {
      isComposing = false;
      clearImeTimer();
    };
    const onTextareaKeyDown = (ev: KeyboardEvent) => {
      // Windows Electron + xterm.js: switching Chinese->English IME can drop compositionend,
      // leaving xterm's CompositionHelper stuck and swallowing all subsequent keys.
      if (isComposing && !ev.isComposing && ev.keyCode !== 229 && !MODIFIER_KEYS.has(ev.key)) {
        resetStuckIme(false);
      }
    };
    const onTextareaKeyUp = (ev: KeyboardEvent) => {
      if (
        ev.key === "Shift" ||
        ev.key === "Control" ||
        ev.key === "Meta" ||
        ev.key === "Alt" ||
        ev.key === "CapsLock"
      ) {
        clearImeTimer();
        imeCheckTimer = setTimeout(() => {
          if (isComposing && textarea && textarea.value.length === 0 && Date.now() - lastCompUpdate >= 50) {
            resetStuckIme(false);
          }
        }, 60);
      }
    };
    const onTextareaBlur = () => {
      if (isComposing) resetStuckIme(false);
    };

    if (textarea) {
      textarea.setAttribute("autocomplete", "off");
      textarea.setAttribute("autocorrect", "off");
      textarea.setAttribute("autocapitalize", "off");
      textarea.setAttribute("spellcheck", "false");
      textarea.addEventListener("compositionstart", onCompStart, true);
      textarea.addEventListener("compositionupdate", onCompUpdate, true);
      textarea.addEventListener("compositionend", onCompEnd, true);
      textarea.addEventListener("keydown", onTextareaKeyDown, true);
      textarea.addEventListener("keyup", onTextareaKeyUp, true);
      textarea.addEventListener("blur", onTextareaBlur, true);
    }

    term.attachCustomKeyEventHandler((ev) => {
      // Never intercept active IME composition events (keyCode 229 / Process).
      if (ev.isComposing || ev.keyCode === 229) return true;
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k" && ev.type === "keydown") {
        onCtrlKRef.current?.();
        return false;
      }
      return true;
    });

    void window.wanwu.term.start(props.id, term.cols, term.rows);
    const off = window.wanwu.term.onData((payload) => {
      if (payload.id === props.id) {
        term.write(payload.data);
        onOutputRef.current?.(payload.data);
      }
    });
    const disp = term.onData((data) => {
      void window.wanwu.term.write(props.id, data);
    });

    let rafFit = 0;
    const safeFit = () => {
      if (!activeRef.current || !host.offsetWidth || !host.offsetHeight) return;
      try {
        fit.fit();
        void window.wanwu.term.resize(props.id, term.cols, term.rows);
      } catch {
        /* ignore fit race during unmount */
      }
    };
    const scheduleFit = () => {
      if (rafFit) cancelAnimationFrame(rafFit);
      rafFit = requestAnimationFrame(safeFit);
    };

    const ro = new ResizeObserver(scheduleFit);
    ro.observe(host);
    window.addEventListener("resize", scheduleFit);

    const onWinFocus = () => {
      if (isComposing && textarea && !textarea.value) resetStuckIme(false);
    };
    window.addEventListener("focus", onWinFocus);

    const focusTimer = setTimeout(() => {
      if (activeRef.current) {
        safeFit();
        term.focus();
      }
    }, 80);

    return () => {
      clearTimeout(focusTimer);
      clearImeTimer();
      if (rafFit) cancelAnimationFrame(rafFit);
      ro.disconnect();
      window.removeEventListener("resize", scheduleFit);
      window.removeEventListener("focus", onWinFocus);
      if (textarea) {
        textarea.removeEventListener("compositionstart", onCompStart, true);
        textarea.removeEventListener("compositionupdate", onCompUpdate, true);
        textarea.removeEventListener("compositionend", onCompEnd, true);
        textarea.removeEventListener("keydown", onTextareaKeyDown, true);
        textarea.removeEventListener("keyup", onTextareaKeyUp, true);
        textarea.removeEventListener("blur", onTextareaBlur, true);
      }
      resetImeRef.current = null;
      off();
      disp.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      void window.wanwu.term.stop(props.id);
    };
  }, [props.id]);

  // Refit and focus when becoming visible again.
  useEffect(() => {
    if (props.active && termRef.current && fitRef.current) {
      const t = setTimeout(() => {
        try {
          fitRef.current?.fit();
          if (termRef.current) {
            void window.wanwu.term.resize(props.id, termRef.current.cols, termRef.current.rows);
            termRef.current.focus();
          }
        } catch {
          /* ignore */
        }
      }, 50);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [props.active, props.id]);

  useEffect(() => {
    if (props.active && props.resetTick > 0) {
      resetImeRef.current?.(true);
    }
  }, [props.active, props.resetTick]);

  return (
    <div
      ref={hostRef}
      style={{ height: "100%", width: "100%", display: props.active ? "block" : "none" }}
      onPointerDown={() => {
        resetImeRef.current?.(false);
        requestAnimationFrame(() => termRef.current?.focus());
      }}
    />
  );
}

/** Multi-terminal drawer: tabs of independent PTYs. */
export function TerminalPane(props: { active: boolean; onOutput?: (data: string) => void }) {
  const [sessions, setSessions] = useState<TermSession[]>([{ id: "t1", title: "终端 1" }]);
  const [activeId, setActiveId] = useState("t1");
  const [askOpen, setAskOpen] = useState(false);
  const [ask, setAsk] = useState("");
  const [askBusy, setAskBusy] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [imeResetTick, setImeResetTick] = useState(0);
  const tailRef = useRef("");
  const askRef = useRef<HTMLInputElement>(null);

  if (!props.active) return null;

  const handleOutput = (data: string): void => {
    const clean = data.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    if (clean) tailRef.current = `${tailRef.current}${clean}`.slice(-4000);
    props.onOutput?.(data);
  };

  async function runAsk(): Promise<void> {
    const instruction = ask.trim();
    if (!instruction || askBusy) return;
    setAskBusy(true);
    setAskError(null);
    try {
      const r = await window.wanwu.ai.terminalAsk({
        instruction,
        output: tailRef.current,
      });
      if (r.error) {
        setAskError(r.error);
        return;
      }
      const command = extractShellCommand(r.text ?? "");
      if (!command) {
        setAskError("没有生成可运行的命令");
        return;
      }
      setPreview(command);
    } catch (err) {
      setAskError(err instanceof Error ? err.message : String(err));
    } finally {
      setAskBusy(false);
    }
  }

  async function commitPreview(): Promise<void> {
    if (!preview) return;
    const command = preview.endsWith("\n") ? preview : `${preview}\n`;
    await window.wanwu.term.write(activeId, command);
    setPreview(null);
    setAsk("");
    setAskOpen(false);
  }

  function dismissAsk(): void {
    setAskOpen(false);
    setPreview(null);
    setAskError(null);
  }

  const addTerminal = (): void => {
    const id = `t${++termSeq}`;
    setSessions((prev) => [...prev, { id, title: `终端 ${prev.length + 1}` }]);
    setActiveId(id);
  };

  const closeTerminal = (id: string): void => {
    void window.wanwu.term.stop(id);
    const next = sessions.filter((s) => s.id !== id);
    if (!next.length) {
      const fresh = `t${++termSeq}`;
      setSessions([{ id: fresh, title: "终端 1" }]);
      setActiveId(fresh);
      return;
    }
    if (activeId === id) setActiveId(next[next.length - 1]!.id);
    setSessions(next);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div
        style={{
          display: "flex",
          gap: 4,
          padding: "4px 8px",
          borderBottom: "1px solid var(--ww-border, #2c313c)",
          alignItems: "center",
        }}
      >
        {sessions.map((s) => (
          <span key={s.id} style={{ display: "inline-flex", alignItems: "center" }}>
            <button
              type="button"
              className="btn"
              style={{
                padding: "1px 8px",
                fontSize: 11,
                opacity: s.id === activeId ? 1 : 0.55,
              }}
              onClick={() => setActiveId(s.id)}
            >
              {s.title}
            </button>
            {sessions.length > 1 ? (
              <button
                type="button"
                className="btn"
                style={{ padding: "0 4px", fontSize: 11, opacity: 0.5 }}
                onClick={() => closeTerminal(s.id)}
                title="关闭终端"
              >
                ×
              </button>
            ) : null}
          </span>
        ))}
        <button
          type="button"
          className="btn"
          style={{ padding: "1px 8px", fontSize: 11 }}
          onClick={addTerminal}
          title="新建终端"
        >
          ＋
        </button>
        <button
          type="button"
          className="btn"
          style={{ padding: "1px 8px", fontSize: 11, marginLeft: "auto" }}
          onClick={() => setImeResetTick((n) => n + 1)}
          title="输入法切换卡住或看不见输入时，点击重置终端输入焦点"
        >
          重置输入
        </button>
        <button
          type="button"
          className="btn"
          style={{ padding: "1px 8px", fontSize: 11 }}
          onClick={() => {
            setAskOpen(true);
            setAskError(null);
            setPreview(null);
            requestAnimationFrame(() => askRef.current?.focus());
          }}
          title="Ctrl/Cmd+K 根据终端输出生成命令"
        >
          Ctrl+K
        </button>
      </div>
      {askOpen ? (
        <div className="term-ask" role="dialog" aria-label="终端内联命令">
          <input
            ref={askRef}
            value={ask}
            disabled={askBusy}
            placeholder="描述要生成的命令（Enter 预览 · Esc 取消）"
            autoFocus
            onChange={(e) => {
              setAsk(e.target.value);
              setPreview(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                dismissAsk();
              }
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && preview) {
                e.preventDefault();
                void commitPreview();
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                void runAsk();
              }
            }}
          />
          <button type="button" className="btn primary" disabled={askBusy || !ask.trim()} onClick={() => void runAsk()}>
            {askBusy ? "生成中…" : "预览"}
          </button>
          {askError ? <span className="term-ask-error">{askError}</span> : null}
        </div>
      ) : null}
      {askOpen && preview ? (
        <div className="term-ask-preview" role="region" aria-label="命令预览">
          <pre>{preview}</pre>
          <button type="button" className="btn primary" onClick={() => void commitPreview()}>
            运行
          </button>
          <button type="button" className="btn" onClick={() => setPreview(null)}>
            取消
          </button>
        </div>
      ) : null}
      <div style={{ flex: 1, minHeight: 0 }}>
        {sessions.map((s) => (
          <TerminalInstance
            key={s.id}
            id={s.id}
            active={s.id === activeId}
            resetTick={imeResetTick}
            onOutput={handleOutput}
            onCtrlK={() => {
              setAskOpen(true);
              setAskError(null);
              setPreview(null);
              requestAnimationFrame(() => askRef.current?.focus());
            }}
          />
        ))}
      </div>
    </div>
  );
}
