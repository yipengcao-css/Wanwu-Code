import { useState, type ReactElement } from "react";

export type LiveStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface LiveStepRow {
  title: string;
  status: LiveStepStatus;
}

function stepMark(status: LiveStepStatus): string {
  switch (status) {
    case "done":
      return "✓";
    case "in_progress":
      return "◐";
    case "failed":
      return "✕";
    case "skipped":
      return "−";
    default:
      return "○";
  }
}

export function LiveProgressBar(props: {
  focus: string;
  steps: LiveStepRow[];
  busy: boolean;
}): ReactElement | null {
  const [expanded, setExpanded] = useState(true);
  if (!props.focus && props.steps.length === 0) return null;

  const doneCount = props.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const total = props.steps.length;
  const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;
  const activeStep = props.steps.find((s) => s.status === "in_progress");

  return (
    <div className={`live-progress-bar${props.busy ? " busy" : ""}`} role="status" aria-live="polite">
      <div className="live-progress-head">
        <span className={`live-focus-dot${props.busy ? " pulse" : ""}`} aria-hidden />
        <span className="live-focus-text">
          {props.focus || activeStep?.title || (doneCount === total && total > 0 ? "全部步骤已完成" : "执行中")}
        </span>
        {total > 0 ? (
          <button
            type="button"
            className="live-steps-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <span className="live-steps-mini-bar" aria-hidden>
              <span style={{ width: `${pct}%` }} />
            </span>
            <span>
              {doneCount}/{total} 步骤 {expanded ? "▾" : "▸"}
            </span>
          </button>
        ) : null}
      </div>
      {total > 0 && expanded ? (
        <ul className="live-steps-list">
          {props.steps.map((s, idx) => (
            <li key={`${s.title}-${idx}`} className={`live-step-row status-${s.status}`}>
              <span className="live-step-mark">{stepMark(s.status)}</span>
              <span className="live-step-title">{s.title}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
